/**
 * core/nginxBackups.js — the backup store for every nginx file Easy DevOps
 * writes (1.4.10, Parts B, C and G).
 *
 *   <dataDir>/nginx-backups/<key>/<stamp>.conf     the bytes as they were
 *   <dataDir>/nginx-backups/<key>/<stamp>.json     { source, reason, at, size, sha256 }
 *
 * `key` names the original file: its base name plus a short hash of its full
 * path, so two files with the same name in different folders (conf.d and
 * sites-enabled) never share a history.
 *
 * Rules:
 * - A backup is written BEFORE the file changes, and is verified (re-read and
 *   hashed) before the caller is allowed to go on. A failed backup means the
 *   change must not happen; `backupFile` throws.
 * - Restoring writes the backed-up bytes exactly (Buffer, no encoding).
 * - The newest KEEP backups per file are kept. Pruning never removes the
 *   backup that was just written.
 * - The store lives in the data directory, outside the package folder (rule 8).
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { getDataDir } from './platform.js';
import { renameWithRetry } from './atomicState.js';

export const KEEP = 20;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** The store root; `dataDir` is injectable for tests. */
export function backupRoot(dataDir = getDataDir()) {
  return path.join(dataDir, 'nginx-backups');
}

/** The per-file folder name: `<base>-<8 hex of the full path>`. */
export function backupKey(file) {
  const resolved = path.resolve(file);
  const base = path.basename(resolved).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'file';
  const hash = sha256(Buffer.from(resolved.toLowerCase())).slice(0, 8);
  return `${base}-${hash}`;
}

function stampNow(now) {
  // Sortable, filesystem-safe, unique within a process.
  return `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Backs up one file. Returns null when the file does not exist (nothing to
 * keep: a restore of a new file means deleting it). Throws when the backup
 * cannot be written AND verified.
 *
 * @returns {{ id: string, file: string, path: string, sha256: string, size: number }|null}
 */
export function backupFile(file, { reason = 'save', dataDir, now = Date.now(), fsApi = fs } = {}) {
  let bytes;
  try {
    bytes = fsApi.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Could not read ${file} to back it up (${error.code ?? error.message}); nothing was changed.`);
  }
  const dir = path.join(backupRoot(dataDir), backupKey(file));
  fsApi.mkdirSync(dir, { recursive: true });
  const id = stampNow(now);
  const target = path.join(dir, `${id}.conf`);
  const tmp = `${target}.tmp`;
  const hash = sha256(bytes);
  fsApi.writeFileSync(tmp, bytes, { flag: 'wx' });
  renameWithRetry(tmp, target);
  const check = fsApi.readFileSync(target);
  if (sha256(check) !== hash) {
    throw new Error(`The backup of ${file} did not verify; nothing was changed.`);
  }
  fsApi.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    source: path.resolve(file), reason, at: new Date(now).toISOString(), size: bytes.length, sha256: hash,
  }, null, 2));
  prune(dir, id, fsApi);
  return { id, file: path.resolve(file), path: target, sha256: hash, size: bytes.length };
}

function prune(dir, keepId, fsApi) {
  let ids;
  try {
    ids = fsApi.readdirSync(dir).filter((f) => f.endsWith('.conf')).map((f) => f.slice(0, -5)).sort();
  } catch { return; }
  const excess = ids.length - KEEP;
  for (const id of ids.slice(0, Math.max(0, excess))) {
    if (id === keepId) continue;
    for (const ext of ['.conf', '.json']) {
      try { fsApi.rmSync(path.join(dir, `${id}${ext}`), { force: true }); } catch { /* best effort */ }
    }
  }
}

/** Newest first. */
export function listBackups(file, { dataDir, fsApi = fs } = {}) {
  const dir = path.join(backupRoot(dataDir), backupKey(file));
  let names;
  try { names = fsApi.readdirSync(dir); } catch { return []; }
  return names.filter((f) => f.endsWith('.conf')).map((f) => f.slice(0, -5)).sort().reverse().map((id) => {
    let meta = {};
    try { meta = JSON.parse(fsApi.readFileSync(path.join(dir, `${id}.json`), 'utf8')); } catch { /* bare backup */ }
    return { id, path: path.join(dir, `${id}.conf`), reason: meta.reason ?? null, at: meta.at ?? null, size: meta.size ?? null, sha256: meta.sha256 ?? null };
  });
}

/** The backed-up bytes for one id, or a throw naming what to do. */
export function readBackup(file, id, { dataDir, fsApi = fs } = {}) {
  if (!/^[0-9TZ-]+-[0-9a-f]{6}$/.test(String(id ?? ''))) throw new Error('Choose a backup from the list.');
  const target = path.join(backupRoot(dataDir), backupKey(file), `${id}.conf`);
  try {
    return fsApi.readFileSync(target);
  } catch {
    throw new Error(`That backup no longer exists for ${path.basename(file)}; choose another from the list.`);
  }
}

/**
 * Puts bytes back exactly. `bytes === null` means the file did not exist
 * before, so restoring it is removing it.
 */
export function writeExact(file, bytes, { fsApi = fs } = {}) {
  if (bytes === null) {
    fsApi.rmSync(file, { force: true });
    return;
  }
  const tmp = `${file}.ez-${crypto.randomBytes(4).toString('hex')}.tmp`;
  fsApi.writeFileSync(tmp, bytes);
  renameWithRetry(tmp, file);
}

/**
 * Snapshot of several files' exact bytes, in memory, for an all-or-nothing
 * change. `restore()` puts every one back (and removes the ones that did not
 * exist) and reports any that could not be restored.
 */
export function snapshotFiles(files, { fsApi = fs } = {}) {
  const entries = files.map((file) => {
    try { return { file, bytes: fsApi.readFileSync(file) }; } catch (error) {
      if (error.code === 'ENOENT') return { file, bytes: null };
      throw new Error(`Could not read ${file} (${error.code ?? error.message}); nothing was changed.`);
    }
  });
  return {
    entries,
    restore() {
      const failed = [];
      for (const { file, bytes } of entries) {
        try { writeExact(file, bytes, { fsApi }); } catch (error) { failed.push({ file, reason: error.message }); }
      }
      return { ok: failed.length === 0, failed };
    },
  };
}
