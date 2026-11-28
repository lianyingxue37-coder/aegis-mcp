'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { createHttpProxy } = require('../lib/http_proxy');
const { SnapshotStore } = require('../lib/snapshots');

const execute = promisify(execFile);
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function bind(server, cleanup) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('HTTP gateway streams events, carries session headers, and intercepts requests', { timeout: 10_000 }, async (t) => {
  let seen;
  let posts = 0;
  let streamClosed;
  const closed = new Promise((resolve) => { streamClosed = resolve; });
  const upstream = http.createServer((req, res) => {
    seen = { method: req.method, headers: req.headers, url: req.url };
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'local-session' });
      res.write('data: first\n\n');
      const timer = setInterval(() => res.write('data: next\n\n'), 50);
      res.once('close', () => { clearInterval(timer); streamClosed(); });
    } else {
      if (req.method === 'POST') posts++;
      req.resume();
      res.writeHead(202).end();
    }
  });
  const origin = await bind(upstream, (fn) => t.after(fn));
  const proxy = createHttpProxy({
    upstream: new URL(origin + '/mcp'),
    guard: {
      async inspect(message) {
        return message.params?.name === 'deny_fixture'
          ? { action: 'block', response: rpcError(message.id, -32001, 'Blocked by test guard') }
          : { action: 'forward' };
      },
    },
    rpcError,
  });
  const url = await bind(proxy, (fn) => t.after(fn));
  const sse = await fetch(url + '/mcp', { headers: { accept: 'text/event-stream', 'last-event-id': 'last-1' } });
  assert.equal(sse.headers.get('x-accel-buffering'), 'no');
  assert.equal(sse.headers.get('mcp-session-id'), 'local-session');
  assert.equal(seen.headers['last-event-id'], 'last-1');
  assert.equal(seen.headers['accept-encoding'], 'identity');
  const reader = sse.body.getReader();
  let chunks = '';
  const decoder = new TextDecoder();
  while (!chunks.includes('data: next')) chunks += decoder.decode((await reader.read()).value);
  assert.match(chunks, /data: first/);
  await reader.cancel();
  await closed;

  const post = (name) => fetch(url + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'mcp-session-id': 'local-session' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name } }),
  });
  const rejected = await post('deny_fixture');
  assert.equal((await rejected.json()).error.code, -32001);
  assert.equal(posts, 0);
  assert.equal((await post('allow_fixture')).status, 202);
  assert.equal(seen.headers['mcp-session-id'], 'local-session');
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 202);
  assert.equal(seen.method, 'DELETE');
  const oversized = await fetch(url, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 8) });
  assert.equal(oversized.status, 413);
  await oversized.json();
  const badOrigin = await fetch(url, { headers: { origin: 'https://example.invalid' } });
  assert.equal(badOrigin.status, 403);
  await badOrigin.json();
});

test('rollback restores bytes only for a snapshot in the configured directory', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-snapshot-test-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const home = path.join(scratch, 'state');
  const root = path.join(scratch, 'workspace');
  fs.mkdirSync(root);
  const store = new SnapshotStore(root, home);
  const file = path.join(root, 'sample.bin');
  const expected = Buffer.from([1, 2, 0, 255, 13, 10]);
  fs.writeFileSync(file, expected);
  assert.equal(store.capture('write_file', { path: '../outside' }), null);
  assert.equal(store.capture('read_file', { path: file }), null);
  const id = store.capture('edit_file', { path: file });
  assert.equal(store.ids()[0], id);
  fs.writeFileSync(file, 'changed');
  await execute(process.execPath, [path.join(__dirname, '..', 'cli.js'), 'rollback', id, '--snapshot-root', root], {
    env: { ...process.env, AEGIS_HOME: home },
  });
  assert.deepEqual(fs.readFileSync(file), expected);
  fs.unlinkSync(file);
  store.restore(id);
  assert.deepEqual(fs.readFileSync(file), expected);
  assert.throws(() => store.restore('../not-an-id'), /snapshot ID/);
});
