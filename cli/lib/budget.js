'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');

const HOME = process.env.AEGIS_HOME || path.join(os.homedir(), '.aegis');
const STATE = path.join(HOME, 'state.json');

function ensureDir() {
  fs.mkdirSync(HOME, { recursive: true });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function load() {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch {
    return { days: {} };
  }
}

function save(state) {
  ensureDir();
  const tmp = `${STATE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE);
}

class Budget {
  /**
   * @param {{dailyCalls?:number, dailyCostUsd?:number, costPerCallUsd?:number}} limits
   */
  constructor(limits = {}) {
    this.limits = {
      dailyCalls: limits.dailyCalls ?? 1000,
      dailyCostUsd: limits.dailyCostUsd ?? 0,
      costPerCallUsd: limits.costPerCallUsd ?? 0.002,
    };
  }

  snapshot() {
    const state = load();
    const day = state.days[today()] || { calls: 0, blocked: 0, costUsd: 0 };
    return {
      date: today(),
      calls: day.calls,
      blocked: day.blocked,
      costUsd: Number(day.costUsd.toFixed(4)),
      limits: this.limits,
    };
  }

  /** Throw-free check: returns {allowed, reason, snapshot}. */
  check() {
    const snap = this.snapshot();
    if (snap.calls >= this.limits.dailyCalls) {
      return { allowed: false, reason: `daily audit limit reached (${snap.calls}/${this.limits.dailyCalls})`, snapshot: snap };
    }
    if (this.limits.dailyCostUsd > 0 && snap.costUsd >= this.limits.dailyCostUsd) {
      return { allowed: false, reason: `daily budget exhausted ($${snap.costUsd}/$${this.limits.dailyCostUsd})`, snapshot: snap };
    }
    return { allowed: true, reason: 'ok', snapshot: snap };
  }

  record({ blocked = false } = {}) {
    const state = load();
    const day = today();
    state.days[day] = state.days[day] || { calls: 0, blocked: 0, costUsd: 0 };
    state.days[day].calls += 1;
    if (blocked) state.days[day].blocked += 1;
    else state.days[day].costUsd += this.limits.costPerCallUsd;
    // keep 30 days
    const keys = Object.keys(state.days).sort();
    while (keys.length > 30) delete state.days[keys.shift()];
    save(state);
    return state.days[day];
  }
}

module.exports = { Budget, today, HOME };
