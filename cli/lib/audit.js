'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const DIR = process.env.AEGIS_HOME || path.join(os.homedir(), '.aegis');
const FILE = path.join(DIR, 'audit.jsonl');

class Audit {
  constructor(options = {}) {
    this.file = options.file || FILE;
    this.enabled = options.enabled !== false;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  write(entry) {
    if (!this.enabled) return;
    const record = { ts: new Date().toISOString(), ...entry };
    fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`);
  }

  tail(n = 20) {
    try {
      const lines = fs.readFileSync(this.file, 'utf8').trim().split('\n');
      return lines.slice(-n).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }
}

module.exports = { Audit };
