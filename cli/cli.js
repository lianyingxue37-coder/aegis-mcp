#!/usr/bin/env node
'use strict';

/**
 * Aegis-MCP CLI
 * Transparent JSON-RPC proxy in front of any MCP server.
 *
 * stdio mode:  aegis -- <server command...>
 * http  mode:  aegis --http --url https://host/mcp --port 8790
 *
 * Every tools/call is evaluated against rules.json, checked against the daily
 * budget, optionally approved by a human over Telegram, then audited.
 */

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { RuleEngine, digest } = require('./lib/rules');
const { Budget } = require('./lib/budget');
const { Approver } = require('./lib/approval');
const { Audit } = require('./lib/audit');
const { resolveLicense } = require('./lib/license');
const { createHttpProxy } = require('./lib/http_proxy');
const { SnapshotStore } = require('./lib/snapshots');

const VERSION = require('./package.json').version;

// ---------------------------------------------------------------- args

function parseArgv(argv) {
  const opts = {
    command: [],
    key: process.env.AEGIS_KEY || '',
    apiBase: process.env.AEGIS_API_BASE || '',
    rulesFile: '',
    allowTools: [],
    denyTools: [],
    disabledRules: [],
    dailyCalls: null,
    dailyBudget: null,
    costPerCall: null,
    approvalTimeoutMs: null,
    snapshotRoot: process.env.AEGIS_SNAPSHOT_ROOT || '',
    rollbackId: '',
    http: false,
    url: '',
    port: 8790,
    demo: false,
    help: false,
    version: false,
  };
  const take = (name) => {
    const value = argv.shift();
    if (value === undefined) throw new Error(`missing value for ${name}`);
    return value;
  };
  let inCommand = false;
  while (argv.length) {
    const arg = argv.shift();
    if (inCommand) {
      opts.command.push(arg);
      continue;
    }
    if (arg === '--') {
      inCommand = true;
      continue;
    }
    switch (arg) {
      case '-h': case '--help': opts.help = true; break;
      case '-v': case '--version': opts.version = true; break;
      case '--key': opts.key = take(arg); break;
      case '--api': opts.apiBase = take(arg); break;
      case '--rules': opts.rulesFile = take(arg); break;
      case '--allow-tool': opts.allowTools.push(take(arg)); break;
      case '--deny-tool': opts.denyTools.push(take(arg)); break;
      case '--disable-rule': opts.disabledRules.push(take(arg)); break;
      case '--daily-calls': opts.dailyCalls = Number(take(arg)); break;
      case '--daily-budget': opts.dailyBudget = Number(take(arg)); break;
      case '--cost-per-call': opts.costPerCall = Number(take(arg)); break;
      case '--approval-timeout': opts.approvalTimeoutMs = Number(take(arg)); break;
      case '--snapshot-root': opts.snapshotRoot = take(arg); break;
      case '--http': opts.http = true; break;
      case '--url': opts.url = take(arg); break;
      case '--port': opts.port = Number(take(arg)); break;
      case '--demo': opts.demo = true; break;
      case 'rollback':
        if (opts.command.length) opts.command.push(arg);
        else opts.rollbackId = take(arg);
        break;
      default:
        // Allow `aegis <command...>` without the explicit dash-dash.
        if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
        opts.command.push(arg);
    }
  }
  return opts;
}

const HELP = `
Aegis-MCP ${VERSION} — zero-trust gateway for MCP servers

Usage
  aegis -- <server command...>          stdio proxy (Claude Desktop / Cursor)
  aegis --http --url <mcp url>          HTTP proxy on --port (default 8790)
  aegis --demo                          local sandbox, no upstream
  aegis rollback <snapshotId> --snapshot-root <directory>

Options
  --key <license>          license key (or AEGIS_KEY)
  --api <base>             control plane (or AEGIS_API_BASE)
  --rules <file>           custom rules.json
  --allow-tool <name>      skip rules for a tool (repeatable)
  --deny-tool <name>       always block a tool (repeatable)
  --disable-rule <id>      disable one rule by id (repeatable)
  --daily-calls <n>        audit cap (free tier default 1000)
  --daily-budget <usd>     cost circuit breaker
  --cost-per-call <usd>    cost attributed per call (default 0.002)
  --approval-timeout <ms>  human approval timeout (default 120000)
  --snapshot-root <path>   opt in to local file snapshots under this directory
  -h, --help               this help

Exit codes: 0 ok · 2 config error · 3 upstream died
`;

// ---------------------------------------------------------------- helpers

function log(...args) {
  process.stderr.write(`[aegis] ${args.join(' ')}\n`);
}

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

// ---------------------------------------------------------------- guard

class Guard {
  constructor(opts, license) {
    this.opts = opts;
    this.license = license;
    this.rules = new RuleEngine({
      rulesFile: opts.rulesFile || undefined,
      allowTools: opts.allowTools,
      denyTools: opts.denyTools,
      disabledRules: opts.disabledRules,
    });
    this.budget = new Budget({
      dailyCalls: opts.dailyCalls ?? license.dailyCalls,
      dailyCostUsd: opts.dailyBudget ?? (license.budget ? Number(process.env.AEGIS_DAILY_BUDGET_USD || 0) : 0),
      costPerCallUsd: opts.costPerCall ?? undefined,
    });
    this.approver = new Approver({ timeoutMs: opts.approvalTimeoutMs || undefined });
    this.audit = new Audit({});
    this.snapshots = license.snapshot && opts.snapshotRoot && !opts.demo ? new SnapshotStore(opts.snapshotRoot) : null;
  }

  /** @returns {Promise<{action:'forward'|'block', response?:object, requestId?:string}>} */
  async inspect(message) {
    if (!message || message.method !== 'tools/call') return { action: 'forward' };

    const tool = message.params?.name || 'unknown';
    const args = message.params?.arguments ?? {};
    const requestId = crypto.randomUUID().slice(0, 8);
    const started = Date.now();

    const budget = this.budget.check();
    if (!budget.allowed) {
      const response = rpcError(message.id, -32000, `Aegis: ${budget.reason}`, {
        aegis: { decision: 'block', reason: 'budget', requestId },
      });
      this.budget.record({ blocked: true });
      this.audit.write({
        tool, decision: 'block', reason: 'budget', requestId, ms: Date.now() - started,
        argsDigest: digest(JSON.stringify(args)), tier: this.license.tier,
      });
      return { action: 'block', response, requestId };
    }

    const verdict = this.rules.evaluate(tool, args);
    let decision = verdict.decision;
    let detail = verdict.reason;

    if (decision === 'ask') {
      const canApprove = this.license.approval && this.approver.channel !== 'none';
      if (!canApprove) {
        decision = 'block';
        detail = `${verdict.reason}; approval unavailable on ${this.license.tier} tier or unconfigured channel`;
      } else {
        const approval = await this.approver.ask({
          id: requestId,
          tool,
          severity: verdict.rule?.severity || 'high',
          argsPreview: safePreview(args),
        });
        if (approval.status === 'approved') {
          decision = 'allow';
          detail = `${verdict.reason}; approved by human (${approval.detail})`;
        } else {
          decision = 'block';
          detail = `${verdict.reason}; ${approval.status} (${approval.detail})`;
        }
      }
    }

    let snapshotId;
    if (decision === 'allow' && this.snapshots) {
      try {
        snapshotId = this.snapshots.capture(tool, args);
        if (snapshotId) log('snapshot', snapshotId);
      } catch (error) {
        decision = 'block';
        detail = 'Could not capture file snapshot: ' + error.message;
      }
    }
    this.budget.record({ blocked: decision === 'block' });
    this.audit.write({
      tool,
      decision,
      reason: detail,
      ruleId: verdict.rule?.id || null,
      severity: verdict.rule?.severity || null,
      requestId,
      ms: Date.now() - started,
      argsDigest: digest(JSON.stringify(args)),
      snapshotId: snapshotId || undefined,
      tier: this.license.tier,
    });

    if (decision === 'allow') return { action: 'forward' };

    const response = rpcError(message.id, -32001, `Aegis blocked: ${detail}`, {
      aegis: {
        decision: 'block',
        rule: verdict.rule,
        requestId,
        budget: budget.snapshot,
      },
    });
    return { action: 'block', response, requestId };
  }
}

function safePreview(args) {
  const text = JSON.stringify(args ?? {});
  // Mask anything that looks like a credential before it leaves the box.
  return text
    .replace(/(sk-[A-Za-z0-9]{8})[A-Za-z0-9]+/g, '$1***')
    .replace(/(ghp_[A-Za-z0-9]{6})[A-Za-z0-9]+/g, '$1***')
    .replace(/(AKIA[0-9A-Z]{4})[0-9A-Z]{12}/g, '$1***')
    .slice(0, 800);
}

// ---------------------------------------------------------------- stdio mode

function startUpstream(command, args) {
  const options = { stdio: ['pipe', 'pipe', 'inherit'], env: process.env };
  if (process.platform === 'win32') {
    // Native executables take an argument vector, including paths with spaces.
    // Run npm's bundled JS directly to avoid cmd.exe interpreting arguments.
    const shim = /^(npm|npx)(?:\.cmd)?$/i.exec(path.basename(command));
    const npmDir = path.isAbsolute(command) ? path.dirname(command) : path.dirname(process.execPath);
    if (shim) {
      const cli = path.join(npmDir, 'node_modules', 'npm', 'bin', shim[1].toLowerCase() + '-cli.js');
      if (fs.existsSync(cli)) return spawn(process.execPath, [cli, ...args], options);
    }
  }
  return spawn(command, args, options);
}

async function runStdio(opts) {
  if (!opts.command.length && !opts.demo) {
    process.stderr.write(HELP);
    process.exit(2);
  }
  const license = await resolveLicense({ key: opts.key, apiBase: opts.apiBase });
  const guard = new Guard(opts, license);
  log(`v${VERSION} tier=${license.tier} (${license.source}) approval=${license.approval ? guard.approver.channel : 'off'} budget=${license.budget ? 'on' : 'daily-limit'}`);

  if (opts.demo) {
    // Sandbox: answer tools/call locally so the guard can be exercised without upstream.
    const handle = async (message) => {
      const verdict = await guard.inspect(message);
      const response = verdict.action === 'block'
        ? verdict.response
        : { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: `demo: allowed ${message.params?.name}` }] } };
      process.stdout.write(`${JSON.stringify(response)}\n`);
    };
    readLines(process.stdin, (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      handle(message).catch((error) => log('demo error:', error.message));
    });
    return;
  }

  const child = startUpstream(opts.command[0], opts.command.slice(1));

  child.on('exit', (code, signal) => {
    log(`upstream exited code=${code} signal=${signal}`);
    process.exit(code ?? 3);
  });
  child.on('error', (error) => {
    log('failed to start upstream:', error.message);
    process.exit(3);
  });

  readLines(process.stdin, (line) => {
    let message;
    try { message = JSON.parse(line); } catch {
      child.stdin.write(`${line}\n`);
      return;
    }
    guard.inspect(message).then((verdict) => {
      if (verdict.action === 'block') {
        process.stdout.write(`${JSON.stringify(verdict.response)}\n`);
        return;
      }
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }).catch((error) => {
      log('guard error:', error.message);
      child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  });

  child.stdout.on('data', (chunk) => process.stdout.write(chunk));

  const shutdown = () => {
    try { child.kill(); } catch { /* noop */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', () => {
    try { child.stdin.end(); } catch { /* noop */ }
  });
}

function readLines(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '').trim();
      buffer = buffer.slice(index + 1);
      if (line) onLine(line);
    }
  });
}

// ---------------------------------------------------------------- http mode

async function runHttp(opts) {
  if (!opts.url) {
    log('--http requires --url <upstream MCP endpoint>');
    process.exit(2);
  }
  const license = await resolveLicense({ key: opts.key, apiBase: opts.apiBase });
  const guard = new Guard(opts, license);
  const upstream = new URL(opts.url);
  const server = createHttpProxy({ upstream, guard, rpcError });

  server.listen(opts.port, '127.0.0.1', () => {
    log(`http proxy on http://127.0.0.1:${opts.port} -> ${opts.url} (tier=${license.tier})`);
  });
  return server;
}

// ---------------------------------------------------------------- main

(async () => {
  let opts;
  try {
    opts = parseArgv(process.argv.slice(2));
  } catch (error) {
    log(error.message);
    process.exit(2);
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }
  if (opts.rollbackId) {
    if (!opts.snapshotRoot) throw new Error('rollback requires --snapshot-root or AEGIS_SNAPSHOT_ROOT');
    try {
      const restored = new SnapshotStore(opts.snapshotRoot).restore(opts.rollbackId);
      process.stdout.write('Restored ' + restored + '\n');
    } catch (error) {
      log('rollback failed:', error.message);
      process.exitCode = 1;
    }
    return;
  }
  if (opts.http) {
    await runHttp(opts);
    return;
  }
  await runStdio(opts);
})().catch((error) => {
  log('fatal:', error.stack || error.message);
  process.exit(2);
});
