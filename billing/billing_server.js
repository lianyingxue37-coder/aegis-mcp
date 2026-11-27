'use strict';

/**
 * Aegis-MCP billing & license server.
 *
 * Zero npm dependencies on purpose: Node's built-in http + global fetch talk to
 * Stripe, Supabase (PostgREST) and Resend directly. Every integration degrades
 * gracefully so the server runs locally with no keys at all.
 *
 *   POST /api/checkout          { plan: "pro" | "team" }
 *   POST /webhook/stripe        Stripe webhook (raw body, signature verified)
 *   GET  /api/license/verify    ?key=AEGIS-...
 *   POST /api/license/activate  { key, node }
 *   GET  /api/health
 *   GET  /                      -> web/index.html
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8787);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
// Where Stripe sends the buyer back. Defaults to the billing host itself.
const FRONTEND_URL = (process.env.FRONTEND_URL || PUBLIC_BASE_URL).replace(/\/$/, '');
const WEB_DIR = path.join(__dirname, '..', 'web');

const PLANS = {
  pro: { tier: 'pro', priceEnv: 'STRIPE_PRICE_PRO', amount: 2900, label: 'Pro' },
  team: { tier: 'team', priceEnv: 'STRIPE_PRICE_TEAM', amount: 9900, label: 'Team' },
};

// ------------------------------------------------------------------ storage

/**
 * PostgREST client for the `aegis_licenses` table.
 * Without SUPABASE_URL we fall back to a process-local Map so local dev works.
 */
const memory = new Map();

function supabaseConfigured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

async function dbInsert(row) {
  if (!supabaseConfigured()) {
    memory.set(row.key, row);
    return row;
  }
  const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/aegis_licenses`, {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      'content-type': 'application/json',
      prefer: 'return=representation',
    },
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`supabase insert failed: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  return rows[0] || row;
}

async function dbFind(key) {
  if (!supabaseConfigured()) return memory.get(key) || null;
  const url = `${process.env.SUPABASE_URL}/rest/v1/aegis_licenses?key=eq.${encodeURIComponent(key)}&limit=1`;
  const res = await fetch(url, {
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) throw new Error(`supabase select failed: ${res.status}`);
  const rows = await res.json();
  return rows[0] || null;
}

async function dbFindBySession(sessionId) {
  if (!supabaseConfigured()) {
    for (const row of memory.values()) if (row.stripe_session_id === sessionId) return row;
    return null;
  }
  const url = `${process.env.SUPABASE_URL}/rest/v1/aegis_licenses?stripe_session_id=eq.${encodeURIComponent(sessionId)}&limit=1`;
  const res = await fetch(url, {
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) throw new Error(`supabase select failed: ${res.status}`);
  const rows = await res.json();
  return rows[0] || null;
}

async function dbRevokeByCustomer(customerId) {
  if (!supabaseConfigured()) {
    let changed = 0;
    for (const [key, row] of memory) {
      if (row.stripe_customer_id === customerId) { memory.set(key, { ...row, status: 'revoked' }); changed += 1; }
    }
    return changed;
  }
  const res = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/aegis_licenses?stripe_customer_id=eq.${encodeURIComponent(customerId)}`,
    {
      method: 'PATCH',
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        'content-type': 'application/json',
        prefer: 'return=representation',
      },
      body: JSON.stringify({ status: 'revoked' }),
    },
  );
  if (!res.ok) throw new Error(`supabase revoke failed: ${res.status}`);
  const rows = await res.json();
  return Array.isArray(rows) ? rows.length : 0;
}

async function dbPatch(key, patch) {
  if (!supabaseConfigured()) {
    const row = memory.get(key);
    if (row) memory.set(key, { ...row, ...patch });
    return;
  }
  const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/aegis_licenses?key=eq.${encodeURIComponent(key)}`, {
    method: 'PATCH',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`supabase patch failed: ${res.status}`);
}

// ------------------------------------------------------------------ licenses

function issueKey(tier) {
  const random = crypto.randomBytes(18).toString('base64url').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24);
  return `AEGIS-${String(tier).toUpperCase()}-${random.match(/.{1,6}/g).join('-')}`;
}

async function createLicense({ tier, email, source, stripeSessionId, customerId }) {
  const key = issueKey(tier);
  const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  const row = {
    key,
    tier,
    email: email || null,
    status: 'active',
    source: source || 'stripe',
    stripe_session_id: stripeSessionId || null,
    stripe_customer_id: customerId || null,
    issued_at: new Date().toISOString(),
    expires_at: expiresAt,
    activations: 0,
    last_node: null,
  };
  await dbInsert(row);
  return row;
}

// ------------------------------------------------------------------ email

async function sendLicenseMail({ to, key, tier }) {
  const subject = `你的 Aegis-MCP ${tier.toUpperCase()} License`;
  const text = [
    `感谢购买 Aegis-MCP ${tier.toUpperCase()}。`,
    '',
    `License Key: ${key}`,
    '',
    '接入方式（Claude Desktop / Cursor 的 mcp.json）：',
    '{',
    '  "mcpServers": {',
    '    "aegis-filesystem": {',
    '      "command": "npx",',
    '      "args": ["-y", "@aegis-mcp/cli", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "C:\\\\work"],',
    '      "env": { "AEGIS_KEY": "' + key + '" }',
    '    }',
    '  }',
    '}',
    '',
    '文档：https://github.com/aegis-mcp/aegis-mcp',
  ].join('\n');

  if (!process.env.RESEND_API_KEY) {
    console.log(`[mail:fallback] to=${to} subject=${subject}\n${text}\n`);
    return { delivered: false, reason: 'RESEND_API_KEY missing (printed to console)' };
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: process.env.MAIL_FROM || 'Aegis-MCP <license@aegis-mcp.dev>',
      to: [to],
      subject,
      text,
      html: `<pre style="font:14px/1.6 ui-monospace,monospace">${text.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</pre>`,
    }),
  });
  if (!res.ok) throw new Error(`resend failed: ${res.status} ${await res.text()}`);
  return { delivered: true };
}

// ------------------------------------------------------------------ stripe

async function createCheckoutSession(planKey, origin) {
  const plan = PLANS[planKey];
  if (!plan) throw Object.assign(new Error('unknown plan'), { status: 400 });

  if (!process.env.STRIPE_SECRET_KEY) {
    // Demo mode: no Stripe configured, simulate a successful purchase locally.
    return { url: `${origin}/success?demo=1&plan=${planKey}`, demo: true };
  }

  const price = process.env[plan.priceEnv];
  const body = new URLSearchParams({
    mode: 'subscription',
    success_url: `${FRONTEND_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${FRONTEND_URL}/#pricing`,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(plan.amount),
    'line_items[0][price_data][recurring][interval]': 'month',
    'line_items[0][price_data][product_data][name]': `Aegis-MCP ${plan.label}`,
  });
  if (price) {
    body.delete('line_items[0][price_data][currency]');
    body.delete('line_items[0][price_data][unit_amount]');
    body.delete('line_items[0][price_data][recurring][interval]');
    body.delete('line_items[0][price_data][product_data][name]');
    body.set('line_items[0][price]', price);
  }

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  if (!res.ok) throw new Error(`stripe checkout failed: ${res.status} ${await res.text()}`);
  const session = await res.json();
  return { url: session.url, id: session.id };
}

function verifyStripeSignature(rawBody, header) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return { ok: true, reason: 'no webhook secret configured (dev mode)' };
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')));
  if (!parts.t || !parts.v1) return { ok: false, reason: 'malformed signature header' };
  const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1.padEnd(expected.length).slice(0, expected.length)));
  return { ok, reason: ok ? 'verified' : 'signature mismatch' };
}

// ------------------------------------------------------------------ http helpers

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(res, urlPath) {
  const safe = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(WEB_DIR, safe);
  if (!file.startsWith(WEB_DIR)) return false;
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) return false;
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
  return true;
}

// ------------------------------------------------------------------ routes

async function handle(req, res, url) {
  const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || `localhost:${PORT}`}`;

  if (url.pathname === '/api/health') {
    return json(res, 200, {
      ok: true,
      version: require('./package.json').version,
      integrations: {
        stripe: Boolean(process.env.STRIPE_SECRET_KEY),
        supabase: supabaseConfigured(),
        resend: Boolean(process.env.RESEND_API_KEY),
        telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      },
      plans: Object.keys(PLANS),
    });
  }

  if (url.pathname === '/api/checkout' && req.method === 'POST') {
    const raw = await readBody(req);
    const payload = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const session = await createCheckoutSession(payload.plan, origin);
    return json(res, 200, session);
  }

  if (url.pathname === '/api/license/verify' && req.method === 'GET') {
    const key = url.searchParams.get('key') || '';
    const row = key ? await dbFind(key) : null;
    if (!row) return json(res, 200, { valid: false, reason: 'not found' });
    const expired = row.expires_at && new Date(row.expires_at).getTime() < Date.now();
    const inactive = row.status && row.status !== 'active';
    return json(res, 200, {
      valid: !expired && !inactive,
      tier: row.tier,
      expiresAt: row.expires_at,
      status: expired ? 'expired' : row.status,
    });
  }

  if (url.pathname === '/api/license/activate' && req.method === 'POST') {
    const raw = await readBody(req);
    const { key, node } = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const row = key ? await dbFind(key) : null;
    if (!row) return json(res, 404, { ok: false, error: 'license not found' });
    const limit = row.tier === 'team' ? 15 : row.tier === 'pro' ? 3 : 1;
    const activations = (row.activations || 0) + 1;
    if (activations > limit) return json(res, 409, { ok: false, error: `node limit reached (${limit})` });
    await dbPatch(key, { activations, last_node: node || null });
    return json(res, 200, { ok: true, activations, limit });
  }

  if (url.pathname === '/webhook/stripe' && req.method === 'POST') {
    const raw = await readBody(req);
    const signature = req.headers['stripe-signature'];
    const check = verifyStripeSignature(raw.toString('utf8'), signature);
    if (!check.ok) return json(res, 400, { received: false, error: check.reason });

    let event;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      return json(res, 400, { received: false, error: 'bad json' });
    }

    if (event.type === 'checkout.session.completed' || event.type === 'invoice.paid') {
      const object = event.data?.object || {};
      const email = object.customer_details?.email || object.customer_email || null;
      const amount = object.amount_total || object.amount_paid || 0;
      const tier = amount >= 9900 ? 'team' : amount >= 2900 ? 'pro' : 'pro';
      const license = await createLicense({
        tier,
        email,
        source: event.type,
        stripeSessionId: object.id,
        customerId: object.customer,
      });
      if (email) await sendLicenseMail({ to: email, key: license.key, tier });
      console.log(`[webhook] ${event.type} -> ${tier} key=${license.key.slice(0, 18)}… email=${email}`);
    }
    if (event.type === 'customer.subscription.deleted') {
      const customer = event.data?.object?.customer;
      if (customer) {
        const revoked = await dbRevokeByCustomer(customer);
        console.log(`[webhook] subscription.deleted -> revoked ${revoked} license(s) for ${customer}`);
      }
    }

    return json(res, 200, { received: true });
  }

  // success page lookup: turn a Stripe session id into the issued key
  if (url.pathname === '/api/license/by-session' && req.method === 'GET') {
    const sessionId = url.searchParams.get('session_id') || '';
    if (!sessionId) return json(res, 400, { ok: false, error: 'session_id required' });
    const row = await dbFindBySession(sessionId);
    if (!row) return json(res, 404, { ok: false, error: 'license not issued for this session (yet)' });
    return json(res, 200, { ok: true, key: row.key, tier: row.tier, email: row.email, expiresAt: row.expires_at });
  }

  // demo helper: issue a key without Stripe (only when Stripe is unconfigured)
  if (url.pathname === '/api/demo/license' && req.method === 'POST') {
    if (process.env.STRIPE_SECRET_KEY) return json(res, 403, { error: 'demo disabled' });
    const raw = await readBody(req);
    const { plan = 'pro', email = null } = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const license = await createLicense({ tier: plan, email, source: 'demo' });
    return json(res, 200, { key: license.key, tier: license.tier, expiresAt: license.expires_at });
  }

  if (req.method === 'GET' && serveStatic(res, url.pathname === '/' ? '/index.html' : url.pathname)) return;

  return json(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  handle(req, res, url).catch((error) => {
    console.error('[error]', error.message);
    json(res, error.status || 500, { error: error.message });
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Aegis-MCP billing on ${PUBLIC_BASE_URL}`);
    console.log(`  stripe=${process.env.STRIPE_SECRET_KEY ? 'on' : 'demo'} supabase=${supabaseConfigured() ? 'on' : 'memory'} resend=${process.env.RESEND_API_KEY ? 'on' : 'console'}`);
  });
}

module.exports = { server, createLicense, PLANS };
