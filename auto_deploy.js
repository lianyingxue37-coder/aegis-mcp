#!/usr/bin/env node
'use strict';

/**
 * Aegis-MCP one-shot release orchestrator.
 *
 *   node auto_deploy.js --dry-run     # print the plan, touch nothing
 *   node auto_deploy.js               # create repos, push, enable Pages, publish npm
 *
 * Required in .env (or the environment):
 *   GITHUB_TOKEN   repo + pages scope
 *   GITHUB_OWNER   user or org
 * Optional:
 *   NPM_TOKEN      publish @aegis-mcp/cli to npm
 *   REPO_NAME      default "aegis-mcp"
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const REPO_NAME = process.env.REPO_NAME || 'aegis-mcp';
const DRY = process.argv.includes('--dry-run');

// ---------------------------------------------------------------- env

function loadEnv(file = path.join(ROOT, '.env')) {
  // `.env.deploy` wins: it is the file the operator fills with short-lived tokens.
  const deployFile = path.join(ROOT, '.env.deploy');
  if (fs.existsSync(deployFile)) loadEnvFile(deployFile);
  if (!fs.existsSync(file)) return;
  loadEnvFile(file);
}

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    if (process.env[key]) continue;
    process.env[key] = raw.replace(/^["']|["']$/g, '');
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`missing ${name} (put it in .env)`);
  return value;
}

// ---------------------------------------------------------------- binaries

/** Resolve git/npm even when the shell PATH has not picked them up yet. */
function resolveBin(name, windowsPaths) {
  const override = process.env[`${name.toUpperCase()}_BIN`];
  if (override) return override;
  for (const candidate of windowsPaths) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

const GIT = resolveBin('git', [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
]);
const NPM = resolveBin('npm', [
  'C:\\Program Files\\nodejs\\npm.cmd',
  'C:\\Program Files (x86)\\nodejs\\npm.cmd',
]);

// ---------------------------------------------------------------- shell

function run(cmd, args, options = {}) {
  const printable = [cmd, ...args].join(' ');
  if (DRY) {
    console.log(`  [dry] ${printable}`);
    return '';
  }
  console.log(`  $ ${printable}`);
  return execFileSync(cmd, args, { cwd: options.cwd || ROOT, encoding: 'utf8', stdio: options.pipe ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
}

function git(args, options = {}) {
  return run(GIT, args, options);
}

// ---------------------------------------------------------------- github

async function gh(pathname, options = {}) {
  const token = requireEnv('GITHUB_TOKEN');
  const res = await fetch(`https://api.github.com${pathname}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'aegis-mcp-deploy',
      'content-type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

async function ensureRepo(owner) {
  if (DRY) {
    console.log(`  [dry] GET /repos/${owner}/${REPO_NAME} (create if 404)`);
    return { full_name: `${owner}/${REPO_NAME}` };
  }
  const existing = await gh(`/repos/${owner}/${REPO_NAME}`);
  if (existing.status === 200) {
    console.log(`  repo exists: ${owner}/${REPO_NAME}`);
    return existing.body;
  }
  if (existing.status !== 404) throw new Error(`github repo lookup failed: ${existing.status} ${JSON.stringify(existing.body)}`);
  if (DRY) {
    console.log(`  [dry] create repo ${owner}/${REPO_NAME}`);
    return { full_name: `${owner}/${REPO_NAME}` };
  }
  const created = await gh('/user/repos', {
    method: 'POST',
    body: JSON.stringify({
      name: REPO_NAME,
      description: 'Aegis-MCP — zero-trust security & budget circuit breaker for AI agents speaking MCP',
      private: false,
      has_issues: true,
      has_wiki: false,
      auto_init: false,
    }),
  });
  if (created.status !== 201) throw new Error(`create repo failed: ${created.status} ${JSON.stringify(created.body)}`);
  console.log(`  created ${created.body.full_name}`);
  return created.body;
}

async function enablePages(owner) {
  const result = await gh(`/repos/${owner}/${REPO_NAME}/pages`, {
    method: 'POST',
    body: JSON.stringify({ source: { branch: 'gh-pages', path: '/' } }),
  });
  if (result.status === 201) {
    console.log(`  pages enabled: ${result.body.html_url}`);
    return result.body.html_url;
  }
  if (result.status === 409) {
    console.log('  pages already enabled');
    return null;
  }
  console.warn(`  pages not enabled (${result.status}); enable manually in repo settings`);
  return null;
}

// ---------------------------------------------------------------- steps

async function main() {
  loadEnv();
  console.log(`Aegis-MCP deploy ${DRY ? '(dry run)' : ''}`);

  const owner = requireEnv('GITHUB_OWNER');
  const token = requireEnv('GITHUB_TOKEN');

  // 1. git baseline
  console.log('\n[1/5] git baseline');
  if (!fs.existsSync(path.join(ROOT, '.git'))) git(['init', '-b', 'main']);
  git(['add', '-A']);
  try {
    git(['commit', '-m', 'chore: aegis-mcp release']);
  } catch {
    console.log('  nothing to commit');
  }

  // 2. repo
  console.log('\n[2/5] github repository');
  await ensureRepo(owner);

  // 3. push
  console.log('\n[3/5] push main');
  const remoteUrl = `https://x-access-token:${DRY ? 'TOKEN' : token}@github.com/${owner}/${REPO_NAME}.git`;
  try { git(['remote', 'remove', 'origin'], { pipe: true }); } catch { /* no remote yet */ }
  if (DRY) {
    console.log(`  [dry] git remote add origin https://github.com/${owner}/${REPO_NAME}.git`);
    console.log('  [dry] git push -u origin main --force');
  } else {
    git(['remote', 'add', 'origin', remoteUrl]);
    git(['push', '-u', 'origin', 'main', '--force']);
  }

  // 4. pages from web/
  console.log('\n[4/5] gh-pages for the marketing site');
  if (DRY) {
    console.log('  [dry] git subtree push --prefix web origin gh-pages');
    console.log('  [dry] POST /repos/:owner/:repo/pages { source: gh-pages }');
  } else {
    try {
      execFileSync(GIT, ['subtree', 'push', '--prefix', 'web', 'origin', 'gh-pages'], { cwd: ROOT, stdio: 'inherit' });
      await enablePages(owner);
    } catch (error) {
      console.warn(`  gh-pages push failed: ${error.message}`);
    }
  }

  // 5. npm publish
  console.log('\n[5/5] npm publish');
  if (!process.env.NPM_TOKEN) {
    console.log('  skipped: NPM_TOKEN not set');
  } else if (DRY) {
    console.log('  [dry] npm publish cli --access public');
  } else {
    try {
      execFileSync(NPM, ['publish', '--access', 'public'], {
        cwd: path.join(ROOT, 'cli'),
        stdio: 'inherit',
        env: { ...process.env, NODE_AUTH_TOKEN: process.env.NPM_TOKEN },
      });
    } catch (error) {
      console.warn(`  npm publish failed: ${error.message}`);
    }
  }

  console.log('\nDone.');
  console.log(`  repo:  https://github.com/${owner}/${REPO_NAME}`);
  console.log(`  site:  https://${owner}.github.io/${REPO_NAME}/`);
}

main().catch((error) => {
  console.error(`\nFAILED: ${error.message}`);
  process.exit(1);
});
