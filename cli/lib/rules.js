'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_RULES = path.join(__dirname, '..', 'rules.json');

class RuleEngine {
  constructor(options = {}) {
    this.rules = [];
    this.allowTools = new Set(options.allowTools || []);
    this.denyTools = new Set(options.denyTools || []);
    this.disabled = new Set(options.disabledRules || []);
    const file = options.rulesFile || DEFAULT_RULES;
    this.reload(file);
  }

  reload(file = DEFAULT_RULES) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    this.rules = (raw.rules || []).map((rule) => ({
      ...rule,
      // JSON rules may carry a Python-style inline flag; JS only accepts flags as the 2nd arg.
      re: new RegExp(String(rule.argRegex).replace(/^\(\?i\)/, ''), 'i'),
    }));
    return this.rules.length;
  }

  /**
   * Evaluate one tools/call.
   * @returns {{decision:'allow'|'ask'|'block', rule:object|null, reason:string}}
   */
  evaluate(toolName, args) {
    const name = String(toolName || '');
    const payload = safeStringify(args);

    if (this.denyTools.has(name)) {
      return { decision: 'block', rule: null, reason: `tool "${name}" is denied by policy` };
    }
    if (this.allowTools.has(name)) {
      return { decision: 'allow', rule: null, reason: `tool "${name}" is allowlisted` };
    }

    let worst = null;
    const rank = { allow: 0, ask: 1, block: 2 };
    for (const rule of this.rules) {
      if (this.disabled.has(rule.id)) continue;
      rule.re.lastIndex = 0;
      if (!rule.re.test(payload)) continue;
      if (!worst || rank[rule.action] > rank[worst.action]) worst = rule;
    }
    if (!worst) return { decision: 'allow', rule: null, reason: 'no rule matched' };
    return {
      decision: worst.action,
      rule: { id: worst.id, name: worst.name, severity: worst.severity, action: worst.action },
      reason: `matched rule ${worst.id} (${worst.name})`,
    };
  }
}

function safeStringify(value) {
  try {
    if (typeof value === 'string') return value;
    return JSON.stringify(value ?? '');
  } catch {
    return String(value);
  }
}

/** Short, stable fingerprint for audit logs (never store raw secrets). */
function digest(text) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

module.exports = { RuleEngine, digest, safeStringify };
