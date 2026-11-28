'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { after, before, test } = require('node:test');

const token = 'local-test-only-' + crypto.randomBytes(24).toString('hex');
const stripeSecret = 'local-test-webhook';
const env = [
  'NODE_ENV', 'DEFAULT_BILLING_COUNTRY', 'MANUAL_QR_ENABLED', 'MANUAL_QR_DEMO', 'MANUAL_QR_ADMIN_TOKEN',
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'RESEND_API_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
  'TRUSTED_COUNTRY_HEADER', 'TRUSTED_CLIENT_IP_HEADER',
  'ALLOW_DEMO_CHECKOUT',
];
for (const name of env) delete process.env[name];
Object.assign(process.env, {
  NODE_ENV: 'test', DEFAULT_BILLING_COUNTRY: 'CN', MANUAL_QR_DEMO: 'true',
  MANUAL_QR_ADMIN_TOKEN: token, STRIPE_WEBHOOK_SECRET: stripeSecret,
});

const { server } = require('../billing_server');
const ordersPath = '/api/orders/manual-qr';
const adminPath = '/api/admin/manual-qr';
let base;

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise((resolve) => server.close(resolve)));

async function request(path, { body, bearer, method } = {}) {
  const response = await fetch(base + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

function place(plan) {
  return request(ordersPath, { body: { plan, email: 'buyer@example.invalid', payerNote: '1234', amount: 1, currency: 'usd' } });
}

function approve(id, paymentReference, amount = 6900, bearer = token) {
  return request(adminPath + '/' + id + '/confirm', { bearer, body: { paymentReference, amount, currency: 'cny' } });
}

test('CNY manual order locks price, protects the buyer, and issues once under concurrent confirmation', async () => {
  const region = await request('/api/region');
  assert.equal(region.data.currency, 'cny');
  assert.deepEqual(region.data.manualQr, { demo: true, images: {} });
  assert.equal(region.data.checkoutAvailable, false);
  assert.equal((await fetch(base + '/admin/manual-qr')).status, 200);
  assert.equal((await fetch(base + '/manual-qr.js')).status, 200);

  const { status, data: order } = await place('PRO_LIFETIME');
  assert.equal(status, 201);
  assert.equal(order.amount, 6900);
  assert.equal(order.currency, 'cny');
  const statusPath = ordersPath + '/' + order.id;
  assert.equal((await request(statusPath, { bearer: 'a'.repeat(43) })).status, 404);
  const pending = await request(statusPath, { bearer: order.accessToken });
  assert.equal(pending.data.status, 'pending');
  assert.equal('key' in pending.data || 'email' in pending.data, false);
  assert.equal((await request(adminPath)).status, 401);
  assert.equal((await approve(order.id, 'SIM-00001', 6900, 'wrong')).status, 401);
  assert.equal((await approve(order.id, 'SIM-00001', 1500)).status, 409);
  const inbox = await request(adminPath, { bearer: token });
  assert.ok(inbox.data.orders.some((item) => item.id === order.id));

  const results = await Promise.all([approve(order.id, 'SIM-00001'), approve(order.id, 'SIM-00001')]);
  assert.deepEqual(results.map(({ status }) => status), [200, 200]);
  assert.deepEqual(results.map(({ data }) => data.alreadyPaid).sort(), [false, true]);
  const paid = await request(statusPath, { bearer: order.accessToken });
  assert.equal(paid.data.status, 'paid');
  assert.match(paid.data.key, /^AEGIS-PRO-/);
  const license = await request('/api/license/verify?key=' + encodeURIComponent(paid.data.key));
  assert.equal(license.data.valid, true);
  assert.equal(license.data.expiresAt, null);
  assert.equal(license.data.autoRollback, true);

  const other = (await place('PRO_LIFETIME')).data;
  assert.equal((await approve(other.id, 'sim-00001')).data.error, 'duplicate_payment');
});

test('monthly QR access expires and payment methods follow server country and environment', async () => {
  const order = (await place('PRO_MONTHLY')).data;
  assert.equal((await approve(order.id, 'SIM-MONTHLY-1', 1500)).status, 200);
  const { data } = await request(ordersPath + '/' + order.id, { bearer: order.accessToken });
  const { data: verified } = await request('/api/license/verify?key=' + encodeURIComponent(data.key));
  assert.equal(verified.autoRollback, false);
  assert.ok(Date.parse(verified.expiresAt) > Date.now() + 29 * 86400_000);
  process.env.DEFAULT_BILLING_COUNTRY = 'US';
  try {
    assert.equal((await request('/api/region')).data.manualQr, null);
    assert.equal((await place('PRO_MONTHLY')).status, 403);
  } finally {
    process.env.DEFAULT_BILLING_COUNTRY = 'CN';
  }
  process.env.NODE_ENV = 'production';
  try {
    assert.equal((await request('/api/region')).data.manualQr, null);
    assert.equal((await place('PRO_MONTHLY')).status, 404);
  } finally {
    process.env.NODE_ENV = 'test';
  }
});

test('Stripe signatures and legacy license lookup still work', async () => {
  const id = 'cs_test_' + crypto.randomUUID();
  const raw = JSON.stringify({
    type: 'checkout.session.completed',
    data: { object: {
      id, payment_status: 'paid', amount_subtotal: 3900, currency: 'usd', mode: 'payment',
      metadata: { plan_code: 'PRO_LIFETIME', currency: 'usd' },
    } },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac('sha256', stripeSecret).update(timestamp + '.' + raw).digest('hex');
  for (const [value, expected] of [['bad', 400], [signature, 200]]) {
    const response = await fetch(base + '/webhook/stripe', {
      method: 'POST', body: raw, headers: { 'stripe-signature': 't=' + timestamp + ',v1=' + value },
    });
    assert.equal(response.status, expected);
    await response.json();
  }
  const license = await request('/api/license/by-session?session_id=' + encodeURIComponent(id));
  assert.equal(license.data.ok, true);
  assert.match(license.data.key, /^AEGIS-PRO-/);
});

test('deep health checks the license store and fails closed in production', async () => {
  const shallow = await request('/api/health');
  assert.equal(shallow.status, 200);
  assert.equal(shallow.data.clientIpDetected, false);
  assert.equal('database' in shallow.data, false);
  const memory = await request('/api/health?deep=1');
  assert.equal(memory.status, 200);
  assert.equal(memory.data.database, 'memory');
  process.env.NODE_ENV = 'production';
  try {
    assert.equal((await request('/api/health?deep=1')).status, 503);
  } finally {
    process.env.NODE_ENV = 'test';
  }
  Object.assign(process.env, { SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'local-test-only' });
  try {
    const down = await request('/api/health?deep=1');
    assert.equal(down.status, 503);
    assert.equal(down.data.database, 'error');
    assert.deepEqual(down.data.tables, { aegis_licenses: false, aegis_manual_orders: false });
  } finally {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  }
});

test('order rate limit follows the trusted visitor IP, not the shared proxy socket', async () => {
  Object.assign(process.env, { TRUSTED_CLIENT_IP_HEADER: 'cf-connecting-ip', TRUSTED_COUNTRY_HEADER: 'cf-ipcountry' });
  const headers = (ip) => ({ 'content-type': 'application/json', 'cf-connecting-ip': ip, 'cf-ipcountry': 'CN' });
  const order = async (ip) => {
    const response = await fetch(base + ordersPath, {
      method: 'POST',
      headers: headers(ip),
      body: JSON.stringify({ plan: 'PRO_MONTHLY', email: 'buyer@example.invalid', payerNote: '1234' }),
    });
    await response.json();
    return response.status;
  };
  try {
    const health = await (await fetch(base + '/api/health', { headers: headers('203.0.113.10') })).json();
    assert.equal(health.clientIpDetected, true);
    for (let i = 0; i < 30; i += 1) assert.equal(await order('203.0.113.10'), 201);
    assert.equal(await order('203.0.113.10'), 429);
    assert.equal(await order('198.51.100.20'), 201);
  } finally {
    delete process.env.TRUSTED_CLIENT_IP_HEADER;
    delete process.env.TRUSTED_COUNTRY_HEADER;
  }
});
