'use strict';

/**
 * End-to-end tests for the Aegis proxy.
 * Runs the real CLI in --demo mode (guard only) and in stdio mode against
 * test/mock-mcp.js, then asserts on the JSON-RPC responses.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const CLI = path.join(__dirname, '..', 'cli.js');
const MOCK = path.join(__dirname, 'mock-mcp.js');
const STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-test-'));
const AUDIT = path.join(STATE_HOME, 'audit.jsonl');

function run(args, messages, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, AEGIS_HOME: STATE_HOME } });
    const responses = [];
    let buffer = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try { responses.push(JSON.parse(line)); } catch { /* ignore non-JSON noise */ }
        if (responses.length === messages.length && !child.stdin.writableEnded) child.stdin.end();
      }
    });
    child.stderr.on('data', (chunk) => (stderr += chunk));

    const timer = setTimeout(() => {
      child.kill();
      resolve({ responses, stderr });
    }, timeoutMs);

    for (const message of messages) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ responses, stderr });
    });
  });
}

const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

async function testDemoGuard() {
  const { responses } = await run(
    ['--demo', '--daily-calls', '4'],
    [
      call(1, 'read_file', { path: 'README.md' }),
      call(2, 'execute_sql', { query: 'DROP TABLE users;' }),
      call(3, 'run_shell', { command: 'rm -rf / --no-preserve-root' }),
      call(4, 'read_file', { path: 'a.txt' }),
      call(5, 'read_file', { path: 'b.txt' }),
    ],
  );
  const byId = Object.fromEntries(responses.map((r) => [r.id, r]));
  assert.ok(byId[1]?.result, 'benign read_file must pass');
  assert.ok(byId[2]?.error, 'DROP TABLE must be blocked');
  assert.match(byId[2].error.message, /Aegis blocked/i);
  assert.ok(byId[3]?.error, 'rm -rf / must be blocked');
  assert.ok(byId[4]?.result, 'second benign call must pass');
  assert.ok(byId[5]?.error, 'daily call limit (3) must stop the 4th audited call');
  assert.match(byId[5].error.message, /daily audit limit|budget/i);
  console.log('  ok  demo guard: allow / block / block / allow / budget-block');
}

async function testStdioPassthrough() {
  const { responses } = await run(
    ['--', process.execPath, MOCK],
    [
      { jsonrpc: '2.0', id: 'init', method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 'list', method: 'tools/list', params: {} },
      call('ok', 'read_file', { path: 'hello.txt' }),
      call('bad', 'execute_sql', { query: 'TRUNCATE TABLE orders' }),
    ],
  );
  const byId = Object.fromEntries(responses.map((r) => [r.id, r]));
  assert.ok(byId.init?.result?.serverInfo?.name === 'mock-mcp', 'initialize must pass through');
  assert.ok(Array.isArray(byId.list?.result?.tools), 'tools/list must pass through');
  assert.match(byId.ok?.result?.content?.[0]?.text || '', /mock:read_file/, 'allowed call reaches upstream');
  assert.ok(byId.bad?.error, 'TRUNCATE must be blocked before upstream');
  console.log('  ok  stdio passthrough: initialize / tools/list / allow / block');
}

async function testAllowToolBypass() {
  const { responses } = await run(
    ['--demo', '--allow-tool', 'execute_sql'],
    [call(1, 'execute_sql', { query: 'DROP TABLE users;' })],
  );
  assert.ok(responses[0]?.result, '--allow-tool must bypass rules');
  console.log('  ok  allow-tool bypass');
}

async function testAuditLog() {
  const before = fs.existsSync(AUDIT) ? fs.statSync(AUDIT).size : 0;
  await run(['--demo'], [call(1, 'execute_sql', { query: 'DROP DATABASE prod' })]);
  const after = fs.statSync(AUDIT).size;
  assert.ok(after > before, 'audit log must grow');
  const last = fs.readFileSync(AUDIT, 'utf8').trim().split('\n').slice(-1)[0];
  const record = JSON.parse(last);
  assert.equal(record.decision, 'block');
  assert.equal(record.ruleId, 'sql.drop');
  assert.ok(record.argsDigest, 'audit must store a digest, not raw args');
  console.log('  ok  audit log: blocked call recorded with rule id + digest');
}

(async () => {
  console.log('Aegis-MCP test suite');
  try {
    await testDemoGuard();
    await testStdioPassthrough();
    await testAllowToolBypass();
    await testAuditLog();
    console.log('\nall tests passed');
  } catch (error) {
    console.error('\nFAILED:', error.message);
    process.exit(1);
  }
})();
