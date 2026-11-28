'use strict';

/**
 * Aegis-MCP billing & license server.
 *
 * Zero npm dependencies on purpose: Node's built-in http + global fetch talk to
 * Stripe, Supabase (PostgREST) and Resend directly. Every integration degrades
 * gracefully so the server runs locally with no keys at all.
 *
 *   POST /api/checkout          { plan: "PRO_MONTHLY" | "PRO_LIFETIME" }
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
const net = require('net');
const { createManualQr, manualOffer } = require('./manual_qr');

const PORT = Number(process.env.PORT || 8787);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
// Where Stripe sends the buyer back. Defaults to the billing host itself.
const FRONTEND_URL = (process.env.FRONTEND_URL || PUBLIC_BASE_URL).replace(/\/$/, '');
const WEB_DIR = path.join(__dirname, '..', 'web');

const PLANS = {
  PRO_MONTHLY: {
    tier: 'pro', billingType: 'subscription', interval: 'month',
    amount: { usd: 900, cny: 1500 }, label: 'Pro Monthly',
  },
  PRO_LIFETIME: {
    tier: 'pro', billingType: 'payment',
    amount: { usd: 3900, cny: 6900 }, label: 'Pro Lifetime',
  },
};

function getPlanCode(value) {
  const code = value === 'pro' ? 'PRO_MONTHLY' : value;
  return typeof code === 'string' && Object.hasOwn(PLANS, code) ? code : null;
}
const COUNTRY_HEADERS = new Set(['cf-ipcountry', 'x-vercel-ip-country']);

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
    if (row.stripe_session_id) {
      for (const current of memory.values()) {
        if (current.stripe_session_id === row.stripe_session_id) return null;
      }
    }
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
  if (res.status === 409 && row.stripe_session_id && await dbFindBySession(row.stripe_session_id)) return null;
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

// Deep health: confirms both tables answer through PostgREST. Cached so a
// public endpoint cannot be used to hammer the database.
const DB_HEALTH_TABLES = ['aegis_licenses?select=key&limit=1', 'aegis_manual_orders?select=id&limit=1'];
let dbHealthCache = { at: 0, value: null };

async function databaseHealth() {
  if (!supabaseConfigured()) return { database: 'memory' };
  if (dbHealthCache.value && Date.now() - dbHealthCache.at < 30_000) return dbHealthCache.value;
  const results = await Promise.all(DB_HEALTH_TABLES.map(async (query) => {
    try {
      const res = await fetch(`${process.env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${query}`, {
        headers: {
          apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
          authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        },
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }));
  const tables = { aegis_licenses: results[0], aegis_manual_orders: results[1] };
  const value = { database: results.every(Boolean) ? 'ok' : 'error', tables };
  dbHealthCache = { at: Date.now(), value };
  return value;
}

async function dbRenewSubscription(subscriptionId, expiry) {
  if (!supabaseConfigured()) {
    let changed = 0;
    for (const [key, row] of memory) {
      if (row.stripe_subscription_id === subscriptionId && row.status === 'active' && row.expires_at < expiry) {
        memory.set(key, { ...row, expires_at: expiry });
        changed += 1;
      }
    }
    return changed;
  }
  const res = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/aegis_licenses?stripe_subscription_id=eq.${encodeURIComponent(subscriptionId)}&status=eq.active&expires_at=lt.${encodeURIComponent(expiry)}`,
    {
      method: 'PATCH',
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        'content-type': 'application/json',
        prefer: 'return=representation',
      },
      body: JSON.stringify({ expires_at: expiry }),
    },
  );
  if (!res.ok) throw new Error(`supabase subscription update failed: ${res.status}`);
  const rows = await res.json();
  return Array.isArray(rows) ? rows.length : 0;
}

async function dbRevokeBySubscription(subscriptionId) {
  if (!supabaseConfigured()) {
    let changed = 0;
    for (const [key, row] of memory) {
      if (row.stripe_subscription_id === subscriptionId) { memory.set(key, { ...row, status: 'revoked' }); changed += 1; }
    }
    return changed;
  }
  const res = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/aegis_licenses?stripe_subscription_id=eq.${encodeURIComponent(subscriptionId)}`,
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

async function createLicense({ tier, email, source, stripeSessionId, customerId, subscriptionId, expiresAt }) {
  const key = issueKey(tier);
  const licenseExpiresAt = expiresAt === undefined
    ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
    : expiresAt;
  const row = {
    key,
    tier,
    email: email || null,
    status: 'active',
    source: source || 'stripe',
    stripe_session_id: stripeSessionId || null,
    stripe_customer_id: customerId || null,
    stripe_subscription_id: subscriptionId || null,
    issued_at: new Date().toISOString(),
    expires_at: licenseExpiresAt,
    activations: 0,
    last_node: null,
  };
  return dbInsert(row);
}

// ------------------------------------------------------------------ email

async function sendLicenseMail({ to, key, tier }) {
  const subject = `你的 Aegis-MCP ${tier.toUpperCase()} License`;
  const text = [
    `感谢购买 Aegis-MCP ${tier.toUpperCase()}。`,
    '',
    `License Key: ${key}`,
    '',
    '从 https://github.com/lianyingxue37-coder/aegis-mcp 下载源码。',
    '在官网接入工具填写本地 cli.js 路径和 License Key，生成 mcp.json。',
    '官网：' + FRONTEND_URL + '/#install',
  ].join('\n');

  if (!process.env.RESEND_API_KEY) {
    return { delivered: false, reason: 'RESEND_API_KEY missing' };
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

function normalizeCountry(value) {
  const country = String(value || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) && country !== 'XX' && country !== 'T1' ? country : null;
}

function isPublicIp(ip) {
  if (!net.isIP(ip)) return false;
  const value = ip.toLowerCase();
  if (value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80:')) return false;
  if (net.isIPv4(value)) {
    const [a, b] = value.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a >= 224);
  }
  return !value.startsWith('::ffff:127.') && !value.startsWith('::ffff:10.') && !value.startsWith('::ffff:192.168.');
}

function getRequestIp(req) {
  const configuredHeader = String(process.env.TRUSTED_CLIENT_IP_HEADER || '').trim().toLowerCase();
  let raw = configuredHeader ? req.headers[configuredHeader] : req.socket.remoteAddress;
  if (Array.isArray(raw)) raw = raw[0];
  // Configure this only when the ingress proxy overwrites the selected header.
  let ip = String(raw || '').split(',')[0].trim().replace(/^\[|\]$/g, '').replace(/%[\w.-]+$/, '');
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return isPublicIp(ip) ? ip : null;
}

async function resolveBillingCountry(req) {
  const countryHeader = String(process.env.TRUSTED_COUNTRY_HEADER || '').trim().toLowerCase();
  if (COUNTRY_HEADERS.has(countryHeader)) {
    const headerValue = req.headers[countryHeader];
    const country = normalizeCountry(Array.isArray(headerValue) ? headerValue[0] : headerValue);
    if (country) return country;
  }

  const ip = getRequestIp(req);
  if (ip) {
    try {
      const response = await fetch(`https://api.country.is/${encodeURIComponent(ip)}`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const result = await response.json();
        const country = normalizeCountry(result.country);
        if (country) return country;
      }
    } catch {
      // Geolocation is best-effort; unknown locations use the configured default.
    }
  }

  return normalizeCountry(process.env.DEFAULT_BILLING_COUNTRY) || 'US';
}

function pricingForCountry(country) {
  const currency = country === 'CN' ? 'cny' : 'usd';
  return {
    country,
    currency,
    prices: {
      PRO_MONTHLY: PLANS.PRO_MONTHLY.amount[currency],
      PRO_LIFETIME: PLANS.PRO_LIFETIME.amount[currency],
    },
  };
}

function demoCheckoutEnabled() {
  return process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEMO_CHECKOUT === 'true';
}

function stripeCheckoutConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET);
}

function checkoutAvailable() {
  return process.env.STRIPE_SECRET_KEY ? stripeCheckoutConfigured() : demoCheckoutEnabled();
}

async function createCheckoutSession(planKey, req) {
  const normalizedPlanKey = getPlanCode(planKey);
  if (!normalizedPlanKey) throw Object.assign(new Error('unknown plan'), { status: 400 });
  if (!checkoutAvailable()) throw Object.assign(new Error('billing is not configured'), { status: 503 });
  const plan = PLANS[normalizedPlanKey];
  const country = await resolveBillingCountry(req);
  const { currency } = pricingForCountry(country);
  const amount = plan.amount[currency];
  const metadata = {
    plan_code: normalizedPlanKey,
    country,
    currency,
  };

  if (!process.env.STRIPE_SECRET_KEY) {
    const query = new URLSearchParams({ demo: '1', plan: normalizedPlanKey });
    return { url: `${FRONTEND_URL}/?${query}`, demo: true, country, currency };
  }

  const body = new URLSearchParams({
    mode: plan.billingType,
    'adaptive_pricing[enabled]': 'false',
    success_url: `${FRONTEND_URL}/?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${FRONTEND_URL}/#pricing`,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': currency,
    'line_items[0][price_data][unit_amount]': String(amount),
    'line_items[0][price_data][product_data][name]': `Aegis-MCP ${plan.label}`,
  });
  for (const [key, value] of Object.entries(metadata)) body.set(`metadata[${key}]`, value);
  if (plan.billingType === 'subscription') {
    body.set('line_items[0][price_data][recurring][interval]', plan.interval);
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
  return { url: session.url, id: session.id, country, currency };
}

function verifyStripeSignature(rawBody, header) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return { ok: false, reason: 'webhook secret missing' };
  const parts = String(header || '').split(',').map((part) => part.trim());
  const timestamp = parts.find((part) => part.startsWith('t='))?.slice(2);
  if (!/^\d+$/.test(timestamp || '') || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    return { ok: false, reason: 'invalid signature timestamp' };
  }
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  const ok = parts.some((part) => /^v1=[0-9a-f]{64}$/i.test(part)
    && crypto.timingSafeEqual(expected, Buffer.from(part.slice(3), 'hex')));
  return { ok, reason: ok ? 'verified' : 'signature mismatch' };
}

// ------------------------------------------------------------------ http helpers

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function applyCors(req, res) {
  const requestOrigin = req.headers.origin;
  if (!requestOrigin) return;
  const allowedOrigins = new Set([FRONTEND_URL, `http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
  let configuredOrigin = FRONTEND_URL;
  try { configuredOrigin = new URL(FRONTEND_URL).origin; } catch { /* FRONTEND_URL is validated by deployment config */ }
  allowedOrigins.add(configuredOrigin);
  if (!allowedOrigins.has(requestOrigin)) return;
  res.setHeader('access-control-allow-origin', requestOrigin);
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, authorization');
  res.setHeader('vary', 'Origin');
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

const handleManualQr = createManualQr({
  json, readBody, resolveBillingCountry, plans: PLANS, issueKey,
  createDemoLicense: createLicense, sendLicenseMail, publicBaseUrl: PUBLIC_BASE_URL,
  clientIp: getRequestIp,
});

// ------------------------------------------------------------------ routes

async function handle(req, res, url) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  if (await handleManualQr(req, res, url)) return;

  if (req.method === 'GET' && ['/admin/manual-qr', '/admin/manual-qr.js'].includes(url.pathname)) {
    const name = url.pathname.endsWith('.js') ? 'manual-qr.js' : 'manual-qr.html';
    const file = path.join(__dirname, 'admin', name);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)],
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'",
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  if (url.pathname === '/api/health') {
    res.setHeader('cache-control', 'no-store');
    const payload = {
      ok: true,
      version: require('./package.json').version,
      integrations: {
        stripe: Boolean(process.env.STRIPE_SECRET_KEY),
        supabase: supabaseConfigured(),
        resend: Boolean(process.env.RESEND_API_KEY),
        telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      },
      // True when TRUSTED_CLIENT_IP_HEADER yields a public visitor IP, i.e.
      // regional pricing sees the buyer rather than the platform proxy.
      clientIpDetected: Boolean(getRequestIp(req)),
      plans: Object.keys(PLANS),
    };
    // ?deep=1 is for uptime monitors; Render's own health check stays shallow
    // so a database blip does not restart the instance.
    if (url.searchParams.get('deep') === '1') {
      Object.assign(payload, await databaseHealth());
      const healthy = payload.database === 'ok' || (payload.database === 'memory' && process.env.NODE_ENV !== 'production');
      payload.ok = healthy;
      return json(res, healthy ? 200 : 503, payload);
    }
    return json(res, 200, payload);
  }

  if (url.pathname === '/api/region' && req.method === 'GET') {
    const country = await resolveBillingCountry(req);
    res.setHeader('cache-control', 'no-store');
    return json(res, 200, {
      ...pricingForCountry(country),
      checkoutAvailable: checkoutAvailable(),
      manualQr: manualOffer(country),
    });
  }

  if (url.pathname === '/api/checkout' && req.method === 'POST') {
    const raw = await readBody(req);
    const payload = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const session = await createCheckoutSession(payload?.plan, req);
    return json(res, 200, session);
  }

  if (url.pathname === '/api/license/verify' && req.method === 'GET') {
    res.setHeader('cache-control', 'no-store');
    const key = url.searchParams.get('key') || '';
    const row = key ? await dbFind(key) : null;
    if (!row) return json(res, 200, { valid: false, reason: 'not found' });
    const expired = row.expires_at && new Date(row.expires_at).getTime() < Date.now();
    const inactive = row.status && row.status !== 'active';
    return json(res, 200, {
      valid: !expired && !inactive,
      tier: row.tier,
      expiresAt: row.expires_at,
      autoRollback: !expired && !inactive && (row.tier === 'team' || (row.tier === 'pro' && row.expires_at === null)),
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

    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const object = event.data?.object || {};
      if (object.payment_status !== 'paid' || !object.id) return json(res, 200, { received: true });
      const sessionId = object.id;
      const email = object.customer_details?.email || object.customer_email || null;
      const metadata = object.metadata || {};
      const plan = PLANS[getPlanCode(metadata.plan_code)];
      // Checkouts created before regional pricing returned under this path.
      const legacyCheckout = !metadata.plan_code && object.mode === 'subscription'
        && object.success_url === `${FRONTEND_URL}/success?session_id={CHECKOUT_SESSION_ID}`;
      if (!plan && !legacyCheckout) return json(res, 200, { received: true });
      if (plan && (object.mode !== plan.billingType || !Object.hasOwn(plan.amount, object.currency) || object.currency !== metadata.currency
        || object.amount_subtotal !== plan.amount[metadata.currency])) {
        return json(res, 200, { received: true, priceMismatch: true });
      }
      if (await dbFindBySession(sessionId)) return json(res, 200, { received: true, duplicate: true });
      const tier = plan?.tier || (object.amount_total >= 9900 ? 'team' : 'pro');
      const isLifetime = plan?.billingType === 'payment';
      const subscriptionId = typeof object.subscription === 'string' ? object.subscription : object.subscription?.id;
      const expiresAt = isLifetime ? null : new Date(Date.now() + 35 * 24 * 60 * 60 * 1000).toISOString();
      const license = await createLicense({
        tier,
        email,
        source: 'stripe_checkout',
        stripeSessionId: sessionId,
        customerId: object.customer,
        subscriptionId,
        expiresAt,
      });
      if (!license) return json(res, 200, { received: true, duplicate: true });
      if (email) await sendLicenseMail({ to: email, key: license.key, tier });
      console.log(`[webhook] ${event.type} -> ${tier} license issued`);
    }
    if (event.type === 'invoice.paid') {
      const invoice = event.data?.object || {};
      const subscriptionId = typeof invoice.subscription === 'string'
        ? invoice.subscription
        : invoice.parent?.subscription_details?.subscription;
      const ends = (invoice.lines?.data || []).map((line) => line.period?.end).filter(Number.isFinite);
      if (subscriptionId && ends.length) {
        const expiresAt = new Date(Math.max(...ends) * 1000).toISOString();
        const updated = await dbRenewSubscription(subscriptionId, expiresAt);
        if (updated) console.log(`[webhook] invoice.paid -> renewed ${updated} license(s) until ${expiresAt}`);
      }
    }
    if (event.type === 'customer.subscription.deleted') {
      const subscriptionId = event.data?.object?.id;
      if (subscriptionId) {
        const revoked = await dbRevokeBySubscription(subscriptionId);
        console.log(`[webhook] subscription.deleted -> revoked ${revoked} license(s) for subscription ${subscriptionId}`);
      }
    }

    return json(res, 200, { received: true });
  }

  // success page lookup: turn a Stripe session id into the issued key
  if (url.pathname === '/api/license/by-session' && req.method === 'GET') {
    res.setHeader('cache-control', 'no-store');
    const sessionId = url.searchParams.get('session_id') || '';
    if (!sessionId) return json(res, 400, { ok: false, error: 'session_id required' });
    const row = await dbFindBySession(sessionId);
    if (!row) return json(res, 404, { ok: false, error: 'license not issued for this session (yet)' });
    return json(res, 200, { ok: true, key: row.key, tier: row.tier, email: row.email, expiresAt: row.expires_at });
  }

  // demo helper: issue a key without Stripe (only when Stripe is unconfigured)
  if (url.pathname === '/api/demo/license' && req.method === 'POST') {
    if (process.env.STRIPE_SECRET_KEY || !demoCheckoutEnabled()) return json(res, 403, { error: 'demo disabled' });
    const raw = await readBody(req);
    const { plan: requestedPlan = 'PRO_MONTHLY', email = null } = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const plan = PLANS[getPlanCode(requestedPlan)];
    if (!plan) return json(res, 400, { error: 'unknown plan' });
    const license = await createLicense({
      tier: plan.tier,
      email,
      source: 'demo',
      expiresAt: plan.billingType === 'payment' ? null : undefined,
    });
    return json(res, 200, { key: license.key, tier: license.tier, expiresAt: license.expires_at });
  }

  const staticPath = url.pathname === '/' || url.pathname === '/success' ? '/index.html' : url.pathname;
  if (req.method === 'GET' && serveStatic(res, staticPath)) return;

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
