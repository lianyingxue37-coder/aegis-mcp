'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');

const DIR = process.env.AEGIS_HOME || path.join(os.homedir(), '.aegis');
const CACHE = path.join(DIR, 'license.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

const TIERS = {
  community: { tier: 'community', nodes: 1, dailyCalls: 1000, approval: false, budget: false, snapshot: false },
  pro: { tier: 'pro', nodes: 3, dailyCalls: Infinity, approval: true, budget: true, snapshot: false },
  team: { tier: 'team', nodes: 15, dailyCalls: Infinity, approval: true, budget: true, snapshot: true },
};

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE, 'utf8'));
  } catch {
    return null;
  }
}

function writeCache(value) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify(value, null, 2));
}

function requestJson(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { timeout: 10000 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: data ? JSON.parse(data) : null });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/**
 * Resolve the active license.
 * - no key            -> community
 * - cached & fresh    -> cached tier
 * - server reachable  -> verify, cache, return
 * - server down but within offline grace -> cached tier
 * - otherwise         -> community (fail closed for paid features)
 */
async function resolveLicense({ key, apiBase }) {
  const licenseKey = String(key || process.env.AEGIS_KEY || '').trim();
  const base = String(apiBase || process.env.AEGIS_API_BASE || 'https://api.aegis-mcp.dev').replace(/\/$/, '');
  if (!licenseKey) return { ...TIERS.community, source: 'no-key', key: '' };

  const cached = readCache();
  const fresh = cached && cached.key === licenseKey && Date.now() - cached.checkedAt < CACHE_TTL_MS;
  if (fresh) return { ...(TIERS[cached.tier] || TIERS.community), source: 'cache', key: licenseKey };

  try {
    const res = await requestJson(`${base}/api/license/verify?key=${encodeURIComponent(licenseKey)}`);
    if (res.status === 200 && res.json?.valid) {
      const tier = TIERS[res.json.tier] ? res.json.tier : 'community';
      writeCache({ key: licenseKey, tier, checkedAt: Date.now(), expiresAt: res.json.expiresAt || null });
      return { ...TIERS[tier], source: 'server', key: licenseKey, expiresAt: res.json.expiresAt || null };
    }
    if (res.status === 200 && res.json?.valid === false) {
      writeCache({ key: licenseKey, tier: 'community', checkedAt: Date.now(), invalid: true });
      return { ...TIERS.community, source: 'server-invalid', key: licenseKey };
    }
  } catch {
    /* fall through to offline path */
  }

  if (cached && cached.key === licenseKey && Date.now() - cached.checkedAt < OFFLINE_GRACE_MS && !cached.invalid) {
    return { ...(TIERS[cached.tier] || TIERS.community), source: 'offline-grace', key: licenseKey };
  }
  return { ...TIERS.community, source: 'offline-fallback', key: licenseKey };
}

module.exports = { resolveLicense, TIERS };
