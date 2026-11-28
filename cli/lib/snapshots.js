'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');

const FILE_TOOLS = new Set(['write_file', 'edit_file', 'delete_file', 'remove_file']);
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_SNAPSHOTS = 50;
const ID_PATTERN = /^\d{13}-[0-9a-f-]{36}$/;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function portableFile(root, requested, store, allowMissing) {
  const file = path.resolve(root, requested);
  const relative = path.relative(root, file);
  if (!inside(root, file) || relative.split(path.sep).some((part) => part.toLowerCase() === '.git')
    || file === store || inside(store, file)) return null;
  try {
    const parent = fs.realpathSync(path.dirname(file));
    if (path.relative(parent, path.dirname(file))) return null;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) return null;
    return stat || allowMissing ? { file, relative, stat } : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

class SnapshotStore {
  constructor(root, home = process.env.AEGIS_HOME || path.join(os.homedir(), '.aegis')) {
    this.root = fs.realpathSync(root);
    if (!fs.statSync(this.root).isDirectory()) throw new Error('Snapshot root must be a directory');
    this.store = path.resolve(home, 'snapshots');
    fs.mkdirSync(this.store, { recursive: true, mode: 0o700 });
    this.store = fs.realpathSync(this.store);
  }

  ids() {
    return fs.readdirSync(this.store, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && ID_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  }

  capture(tool, args) {
    if (!FILE_TOOLS.has(tool)) return null;
    const requested = args?.path ?? args?.file_path;
    if (typeof requested !== 'string' || !requested || requested.includes('\0')) return null;
    const target = portableFile(this.root, requested, this.store, false);
    if (!target) return null;
    if (target.stat.size > MAX_BYTES) throw new Error('Snapshot exceeds 10 MB');
    const bytes = fs.readFileSync(target.file);
    if (bytes.length > MAX_BYTES) throw new Error('Snapshot exceeds 10 MB');

    const id = Date.now() + '-' + randomUUID();
    const directory = path.join(this.store, id);
    fs.mkdirSync(directory, { mode: 0o700 });
    try {
      fs.writeFileSync(path.join(directory, 'data'), bytes, { flag: 'wx', mode: 0o600 });
      fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({
        root: this.root, file: target.relative, mode: target.stat.mode & 0o777, sha256: digest(bytes),
      }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      this.remove(directory);
      throw error;
    }
    const ids = this.ids().filter((candidate) => candidate !== id);
    for (const old of ids.slice(0, Math.max(0, ids.length + 1 - MAX_SNAPSHOTS))) {
      try { this.remove(path.join(this.store, old)); } catch { /* Another process may have pruned it. */ }
    }
    return id;
  }

  remove(directory) {
    for (const file of ['manifest.json', 'data']) {
      try { fs.unlinkSync(path.join(directory, file)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    fs.rmdirSync(directory);
  }

  restore(id) {
    if (!ID_PATTERN.test(id || '')) throw new Error('Provide a valid snapshot ID');
    const directory = path.join(this.store, id);
    if (fs.realpathSync(directory) !== directory) throw new Error('Snapshot directory must not be a symlink');
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    if (manifest.root !== this.root || typeof manifest.file !== 'string' || path.isAbsolute(manifest.file)) {
      throw new Error('Snapshot belongs to a different root');
    }
    const target = portableFile(this.root, manifest.file, this.store, true);
    if (!target) throw new Error('Snapshot target is outside its root, a symlink, or unavailable');
    const bytes = fs.readFileSync(path.join(directory, 'data'));
    if (bytes.length > MAX_BYTES || digest(bytes) !== manifest.sha256) throw new Error('Snapshot checksum mismatch');
    const temporary = path.join(path.dirname(target.file), '.aegis-restore-' + randomUUID());
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: manifest.mode & 0o777 });
      fs.renameSync(temporary, target.file);
    } finally {
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return target.file;
  }
}

module.exports = { SnapshotStore };
