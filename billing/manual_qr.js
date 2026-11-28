'use strict';

const crypto = require('node:crypto');

const BASE = '/api/orders/manual-qr';
const ADMIN = '/api/admin/manual-qr';
const ORDER_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ACCESS_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

function qrImage(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* QR images are configured by the merchant. */ }
  return null;
}

function manualSettings() {
  const token = process.env.MANUAL_QR_ADMIN_TOKEN || '';
  if (token.length < 32) return null;
  if (process.env.NODE_ENV !== 'production' && process.env.MANUAL_QR_DEMO === 'true') {
    return { token, demo: true, images: {} };
  }
  if (process.env.MANUAL_QR_ENABLED !== 'true' || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const images = {
    PRO_MONTHLY: qrImage(process.env.MANUAL_QR_MONTHLY_URL),
    PRO_LIFETIME: qrImage(process.env.MANUAL_QR_LIFETIME_URL),
  };
  return Object.values(images).every(Boolean) ? { token, demo: false, images } : null;
}

function manualOffer(country) {
  const settings = manualSettings();
  return country === 'CN' && settings ? { demo: settings.demo, images: settings.images } : null;
}

function bearer(req) {
  return String(req.headers.authorization || '').match(/^Bearer (\S+)$/i)?.[1] || '';
}

function adminAuthorized(req, settings) {
  const provided = bearer(req);
  return Boolean(provided) && crypto.timingSafeEqual(Buffer.from(hash(provided)), Buffer.from(hash(settings.token)));
}

function orderSummary(row) {
  return {
    id: row.id,
    plan: row.plan,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    createdAt: row.created_at,
  };
}

async function supabase(path, method = 'GET', body) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const response = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/' + path, {
    method,
    headers: {
      apikey: key,
      authorization: 'Bearer ' + key,
      'content-type': 'application/json',
      ...(method === 'POST' && !path.startsWith('rpc/') ? { prefer: 'return=minimal' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Payment storage returned HTTP ' + response.status);
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function createManualQr({ json, readBody, resolveBillingCountry, plans, issueKey, createDemoLicense, sendLicenseMail, publicBaseUrl, clientIp = () => null }) {
  // The demo data store is process-local and is never used for a real order.
  const demoOrders = new Map();
  const demoReferences = new Set();
  const demoConfirmations = new Map();
  const checkoutRate = new Map();

  function allowOrder(req) {
    const now = Date.now();
    for (const [ip, rate] of checkoutRate) {
      if (now >= rate.resetAt) checkoutRate.delete(ip);
    }
    // Behind Render/Cloudflare the socket address is a shared proxy, so key on
    // the trusted visitor IP when one is configured.
    const ip = clientIp(req) || req.socket.remoteAddress || 'unknown';
    const rate = checkoutRate.get(ip) || { resetAt: now + 60_000, count: 0 };
    if (rate.count >= 30) return false;
    rate.count += 1;
    checkoutRate.set(ip, rate);
    return true;
  }

  async function body(req) {
    try {
      const raw = await readBody(req, 8192);
      const data = JSON.parse(raw.toString('utf8'));
      return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    } catch (error) {
      if (error.status === 413) throw error;
      return null;
    }
  }

  async function notifyAdmin(order) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) return;
    const response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: 'Aegis-MCP 有一笔扫码订单待核验\n订单 ' + order.id + '\n金额 ¥' + order.amount / 100
          + '\n管理页 ' + publicBaseUrl + '/admin/manual-qr',
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Telegram notification failed');
  }

  async function makeOrder(req, res, settings) {
    const data = await body(req);
    const plan = data?.plan;
    const email = typeof data?.email === 'string' ? data.email.trim() : '';
    const payerNote = typeof data?.payerNote === 'string' ? data.payerNote.trim() : '';
    if (typeof plan !== 'string' || !Object.hasOwn(plans, plan)
      || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || !payerNote || payerNote.length > 80) {
      return json(res, 400, { error: 'invalid plan, email, or payment note' });
    }
    if (!allowOrder(req)) return json(res, 429, { error: 'too many orders; try again later' });
    if (await resolveBillingCountry(req) !== 'CN') return json(res, 403, { error: 'manual QR is available for CNY orders only' });
    const accessToken = crypto.randomBytes(32).toString('base64url');
    const row = {
      id: crypto.randomUUID(),
      access_hash: hash(accessToken),
      plan,
      email,
      payer_note: payerNote,
      amount: plans[plan].amount.cny,
      currency: 'cny',
      status: 'pending',
      created_at: new Date().toISOString(),
    };
    if (settings.demo) {
      if (demoOrders.size >= 500) return json(res, 503, { error: 'demo store is full; restart the local demo' });
      demoOrders.set(row.id, row);
    } else {
      await supabase('aegis_manual_orders', 'POST', row);
      await notifyAdmin(row).catch(() => console.error('[manual-qr] Telegram notification failed'));
    }
    return json(res, 201, { ...orderSummary(row), accessToken });
  }

  async function lookup(req, res, id, settings) {
    const token = bearer(req);
    if (!ACCESS_TOKEN.test(token)) return json(res, 404, { error: 'order not found' });
    const accessHash = hash(token);
    const row = settings.demo
      ? demoOrders.get(id)
      : (await supabase('aegis_manual_orders?id=eq.' + id + '&access_hash=eq.' + accessHash + '&limit=1'))?.[0];
    if (!row || row.access_hash !== accessHash) return json(res, 404, { error: 'order not found' });
    return json(res, 200, { ...orderSummary(row), ...(row.status === 'paid' ? { key: row.license_key } : {}) });
  }

  async function pending(res, settings) {
    const rows = settings.demo
      ? [...demoOrders.values()].filter((order) => order.status === 'pending').slice(0, 100)
      : await supabase('aegis_manual_orders?status=eq.pending&order=created_at.asc&limit=100');
    return json(res, 200, {
      demo: settings.demo,
      orders: rows.map((order) => ({ ...orderSummary(order), email: order.email, payerNote: order.payer_note })),
    });
  }

  async function confirmDemo(id, reference, amount, expiry) {
    const existing = demoConfirmations.get(id);
    if (existing) await existing;
    const row = demoOrders.get(id);
    if (!row) return { outcome: 'not_found' };
    if (row.amount !== amount) return { outcome: 'amount_mismatch' };
    if (row.status === 'paid') return { outcome: row.payment_hash === reference ? 'already_paid' : 'payment_mismatch' };
    if (demoReferences.has(reference)) return { outcome: 'duplicate_payment' };
    demoReferences.add(reference);
    const issuance = createDemoLicense({ tier: 'pro', email: row.email, source: 'manual_qr_demo', expiresAt: expiry })
      .then((license) => {
        row.status = 'paid';
        row.license_key = license.key;
        row.payment_hash = reference;
      })
      .catch((error) => {
        demoReferences.delete(reference);
        throw error;
      })
      .finally(() => demoConfirmations.delete(id));
    demoConfirmations.set(id, issuance);
    await issuance;
    return { outcome: 'approved' };
  }

  async function confirm(req, res, id, settings) {
    const data = await body(req);
    const reference = typeof data?.paymentReference === 'string' ? data.paymentReference.trim() : '';
    if (!/^[A-Za-z0-9_-]{6,100}$/.test(reference) || !Number.isSafeInteger(data?.amount) || data.currency !== 'cny') {
      return json(res, 400, { error: 'enter the complete payment reference and confirmed CNY amount in fen' });
    }
    const paymentHash = hash(reference.toUpperCase());
    const now = new Date();
    const monthlyExpiry = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    let result;
    if (settings.demo) {
      const expiry = demoOrders.get(id)?.plan === 'PRO_LIFETIME' ? null : monthlyExpiry;
      result = await confirmDemo(id, paymentHash, data.amount, expiry);
    } else {
      [result] = await supabase('rpc/aegis_confirm_manual_order', 'POST', {
        p_id: id, p_reference: paymentHash, p_amount: data.amount,
        p_key: issueKey('pro'), p_monthly_expiry: monthlyExpiry,
      });
    }
    if (result.outcome === 'not_found') return json(res, 404, { error: 'order not found' });
    if (result.outcome === 'already_paid') return json(res, 200, { status: 'paid', alreadyPaid: true });
    if (result.outcome !== 'approved') return json(res, 409, { error: result.outcome });
    if (!settings.demo && process.env.RESEND_API_KEY && result.buyer_email) {
      await sendLicenseMail({ to: result.buyer_email, key: result.issued_key, tier: 'pro' })
        .catch(() => console.error('[manual-qr] License email failed; license remains available on the order page'));
    }
    return json(res, 200, { status: 'paid', alreadyPaid: false });
  }

  return async function handleManualQr(req, res, url) {
    const route = url.pathname;
    if (route !== BASE && !route.startsWith(BASE + '/') && route !== ADMIN && !route.startsWith(ADMIN + '/')) return false;
    res.setHeader('cache-control', 'no-store');
    const settings = manualSettings();
    if (!settings) {
      json(res, 404, { error: 'manual QR is disabled' });
    } else if (route === BASE && req.method === 'POST') {
      await makeOrder(req, res, settings);
    } else if (route.startsWith(BASE + '/') && req.method === 'GET' && ORDER_ID.test(route.slice(BASE.length + 1))) {
      await lookup(req, res, route.slice(BASE.length + 1), settings);
    } else if ((route === ADMIN || route.startsWith(ADMIN + '/')) && !adminAuthorized(req, settings)) {
      json(res, 401, { error: 'administrator authorization required' });
    } else if (route === ADMIN && req.method === 'GET') {
      await pending(res, settings);
    } else if (req.method === 'POST' && route.startsWith(ADMIN + '/') && route.endsWith('/confirm')) {
      const id = route.slice(ADMIN.length + 1, -'/confirm'.length);
      if (ORDER_ID.test(id)) await confirm(req, res, id, settings);
      else json(res, 404, { error: 'order not found' });
    } else {
      json(res, 405, { error: 'method not allowed' });
    }
    return true;
  };
}

module.exports = { createManualQr, manualOffer };
