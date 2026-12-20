/**
 * core/deploy/failedLogs.js
 *
 * Keeps the project's own log files from a failed release run.
 *
 * A build that fails before the new release is switched in used to have its
 * release folder deleted immediately — including the project's own log files
 * (for example `.kan-runtime\logs\build.log`) — so the real build error could
 * not be read afterwards. Before the folder goes, every regular `*.log` file
 * under it is copied into the app's deploy history:
 *
 *   <app root>/failed-logs/<runId>/<relative path>
 *
 * Each file is size-capped (the newest bytes are kept), the whole run is
 * capped, every copy is redacted with the run's secret snapshot, and only the
 * last KEEP_FAILED_LOG_RUNS failed runs are kept per app. The run record
 * carries the metadata in `failedLogs`, and the dashboard and the Hub read the
 * files through `readFailedLog`.
 *
 * Links and junctions inside the release are never followed, and nothing is
 * written outside `failed-logs/<runId>/`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { appPaths, isId } from './store.js';
import { sanitizeDeployText } from './logSecurity.js';
import { openVerifiedChild } from '../safe-file.js';

/** Newest failures kept per app. */
export const KEEP_FAILED_LOG_RUNS = 3;
/** Most bytes kept from one file (the newest bytes). */
export const MAX_FAILED_LOG_BYTES = 256 * 1024;
/** Most bytes kept across one failed run. */
export const MAX_FAILED_LOGS_TOTAL_BYTES = 1024 * 1024;
/** Most files kept from one failed run. */
export const MAX_FAILED_LOG_FILES = 20;

const SKIP_DIRS = new Set(['node_modules', '.git']);

function failedLogsRoot(appId, dataDir) {
  return appPaths(appId, dataDir).failedLogs;
}

/** `<app root>/failed-logs/<runId>`; throws on an invalid run id. */
export function failedLogsRunDir(appId, runId, dataDir) {
  if (!isId(runId)) throw new Error(`Invalid run id: ${JSON.stringify(runId)}`);
  return path.join(failedLogsRoot(appId, dataDir), runId);
}

function lstat(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

function walkLogFiles(root) {
  const files = [];
  const visit = (dir, relParts, depth) => {
    if (depth > 24) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name === '.' || name === '..' || /[\0]/.test(name)) continue;
      const full = path.join(dir, name);
      const stat = lstat(full);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (SKIP_DIRS.has(name.toLowerCase())) continue;
        visit(full, [...relParts, name], depth + 1);
        continue;
      }
      if (stat.isFile() && /\.log$/i.test(name)) {
        files.push({ full, rel: [...relParts, name].join('/'), size: stat.size });
      }
    }
  };
  const rootStat = lstat(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return files;
  visit(root, [], 0);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

function readTail(file, maxBytes) {
  const handle = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Refusing a linked or non-regular file: ${file}`);
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    if (buf.length > 0) fs.readSync(handle, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return { text, size, truncated: start > 0 };
  } finally {
    try { fs.closeSync(handle); } catch { /* ignore */ }
  }
}

function ensureRealDirectory(directory) {
  const stat = lstat(directory);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing a linked or non-directory path: ${directory}`);
    }
    return;
  }
  fs.mkdirSync(directory, { recursive: true });
  const created = lstat(directory);
  if (!created || created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Refusing a linked or non-directory path: ${directory}`);
  }
}

/**
 * Copies the release's own `*.log` files into the deploy history.
 * Never throws; returns the metadata recorded on the run (`failedLogs`).
 *
 * @param {{ appId: string, runId: string, dir: string, secrets?: string[], dataDir?: string }} opts
 * @returns {Array<{ path: string, size: number, keptBytes: number, truncated: boolean }>}
 */
export function collectFailedReleaseLogs({ appId, runId, dir, secrets = [], dataDir } = {}) {
  try {
    if (!isId(runId) || typeof dir !== 'string' || !dir) return [];
    const rootStat = lstat(dir);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

    const files = walkLogFiles(dir);
    if (files.length === 0) return [];

    const runDir = failedLogsRunDir(appId, runId, dataDir);
    ensureRealDirectory(failedLogsRoot(appId, dataDir));
    ensureRealDirectory(runDir);

    const kept = [];
    let total = 0;
    for (const file of files) {
      if (kept.length >= MAX_FAILED_LOG_FILES) break;
      if (total >= MAX_FAILED_LOGS_TOTAL_BYTES) break;
      let tail;
      try {
        tail = readTail(file.full, MAX_FAILED_LOG_BYTES);
      } catch {
        continue;
      }
      const redacted = sanitizeDeployText(tail.text, secrets);
      if (!redacted) continue;
      let text = redacted;
      let truncated = tail.truncated;
      const remaining = MAX_FAILED_LOGS_TOTAL_BYTES - total;
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > remaining) {
        const buf = Buffer.from(text, 'utf8');
        let cut = buf.subarray(buf.length - remaining).toString('utf8');
        const nl = cut.indexOf('\n');
        cut = nl === -1 ? '' : cut.slice(nl + 1);
        if (!cut) continue;
        text = cut;
        truncated = true;
      }
      if (total + Buffer.byteLength(text, 'utf8') > MAX_FAILED_LOGS_TOTAL_BYTES) continue;
      if (kept.some((entry) => entry.path === file.rel)) continue;

      const target = path.join(runDir, ...file.rel.split('/'));
      const relCheck = path.relative(runDir, target);
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
      try {
        if (path.dirname(target) !== runDir) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
        }
        const parentStat = lstat(path.dirname(target));
        if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) continue;
        const existing = lstat(target);
        if (existing && (existing.isSymbolicLink() || !existing.isFile())) continue;
        fs.writeFileSync(target, text, { encoding: 'utf8', mode: 0o600 });
      } catch {
        continue;
      }
      const keptBytes = Buffer.byteLength(text, 'utf8');
      total += keptBytes;
      kept.push({ path: file.rel, size: file.size, keptBytes, truncated });
    }
    return kept;
  } catch {
    return [];
  }
}

/** Deletes every kept failed-log folder beyond the newest `keep`. */
export function pruneFailedLogs(appId, { keep = KEEP_FAILED_LOG_RUNS, dataDir } = {}) {
  let root;
  try { root = failedLogsRoot(appId, dataDir); } catch { return 0; }
  const rootStat = lstat(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;
  let names;
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  const ids = names
    .filter((entry) => entry.isDirectory() && isId(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  let removed = 0;
  for (const id of ids.slice(Math.max(0, keep))) {
    try {
      fs.rmSync(path.join(root, id), { recursive: true, force: true });
      removed += 1;
    } catch { /* next time */ }
  }
  return removed;
}

/**
 * Reads one kept log file from the deploy history.
 *
 * @param {string} appId
 * @param {string} runId
 * @param {string} relPath POSIX-relative path as recorded in `failedLogs`
 * @param {{ maxBytes?: number, dataDir?: string }} [opts]
 * @returns {{ text: string, size: number, truncated: boolean } | null}
 */
export function readFailedLog(appId, runId, relPath, { maxBytes = MAX_FAILED_LOG_BYTES, dataDir } = {}) {
  try {
    if (!isId(runId)) return null;
    if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) return null;
    const normalized = relPath.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
    const parts = normalized.split('/');
    if (parts.length === 0 || parts.some((part) => !part || part === '.' || part === '..')) return null;
    const runDir = failedLogsRunDir(appId, runId, dataDir);
    const runStat = lstat(runDir);
    if (!runStat || runStat.isSymbolicLink() || !runStat.isDirectory()) return null;
    const file = path.join(runDir, ...parts);
    const relCheck = path.relative(runDir, file);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
    const parentStat = lstat(path.dirname(file));
    if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) return null;

    const budget = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.min(MAX_FAILED_LOG_BYTES, Math.trunc(Number(maxBytes)))
      : MAX_FAILED_LOG_BYTES;
    const opened = openVerifiedChild(file, { expectedDirectory: path.dirname(file) });
    try {
      const size = opened.opened.size;
      const start = Math.max(0, size - budget);
      const buf = Buffer.alloc(size - start);
      if (buf.length > 0) fs.readSync(opened.fd, buf, 0, buf.length, start);
      let text = buf.toString('utf8');
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);
      return { text, size, truncated: start > 0 };
    } finally {
      opened.close();
    }
  } catch {
    return null;
  }
}
