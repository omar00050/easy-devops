/**
 * core/nginx-pending.js — the saved-but-not-applied marker (1.4.11, Part D.9).
 *
 * Every nginx write goes through one pipeline: backup, write, `nginx -t`,
 * reload, confirm. When the test passes but nginx did not take the change —
 * because it is stopped, or because the reload failed — the tested file stays
 * on disk and this marker records that nginx is still serving something else.
 *
 *   <dataDir>/nginx-pending-apply.json
 *   { pending: true, reason, detail, files, at }
 *
 * `reason` is one of:
 *   reload_failed      — `nginx -t` passed, the reload failed (detail has output)
 *   nginx_stopped      — `nginx -t` passed, nginx is not running, so no reload
 *   service_unreachable — the managed service could not be reached to reload
 *
 * Any successful reload clears it. All writes are atomic through
 * atomicState.replaceStateFile so another process never reads half a document.
 */

import fs from 'node:fs';
import path from 'node:path';

import { getDataDir } from './platform.js';
import { replaceStateFile } from './atomicState.js';

export const PENDING_APPLY_FILENAME = 'nginx-pending-apply.json';

/** The reasons a pending marker may carry. */
export const PENDING_REASONS = Object.freeze([
  'reload_failed',
  'nginx_stopped',
  'service_unreachable',
]);

function resolveDataDir(dataDir) {
  return dataDir ?? getDataDir();
}

/**
 * True when a failed reload actually means no nginx master is running for this
 * prefix (invalid/absent PID file, no OpenEvent to signal) — the "nginx is
 * stopped" case of D.9, not a real reload failure. Access denied is never
 * treated as stopped: that is the Part B wrong-owner case.
 *
 * @param {string} output
 * @returns {boolean}
 */
export function reloadFailureMeansNginxStopped(output) {
  const text = String(output ?? '');
  if (/Access is denied|\(5: Access is denied\)/i.test(text)) return false;
  return /invalid PID number|OpenEvent\([^)]*\) failed \(2:|nginx\.pid"?[^\n]*failed \(2:|No such process/i.test(text);
}

/**
 * Full path of the pending-apply marker for a data directory.
 * @param {string} [dataDir]
 * @returns {string}
 */
export function pendingApplyPath(dataDir) {
  return path.join(resolveDataDir(dataDir), PENDING_APPLY_FILENAME);
}

/**
 * Reads the marker. Missing, unreadable or malformed files read as not
 * pending: a broken marker must never block a save or show a false banner.
 *
 * @param {{ dataDir?: string }} [options]
 * @returns {{ pending: boolean, reason?: string, detail?: string|null, files?: string[], at?: string|null }}
 */
export function readPendingApply({ dataDir } = {}) {
  const file = pendingApplyPath(dataDir);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { pending: false };
  }
  if (!parsed || typeof parsed !== 'object' || parsed.pending !== true) {
    return { pending: false };
  }
  return {
    ...parsed,
    pending: true,
    reason: typeof parsed.reason === 'string' ? parsed.reason : null,
    detail: typeof parsed.detail === 'string' ? parsed.detail : null,
    files: Array.isArray(parsed.files) ? parsed.files.map(String) : [],
    at: typeof parsed.at === 'string' ? parsed.at : null,
  };
}

/**
 * Records that a tested nginx file was saved but nginx did not take it yet.
 *
 * @param {{ reason: string, detail?: string|null, files?: string[], dataDir?: string }} [options]
 * @returns {{ pending: true, reason: string, detail: string|null, files: string[], at: string }}
 */
export function setPendingApply({ reason, detail = null, files = [], dataDir } = {}) {
  if (!PENDING_REASONS.includes(reason)) {
    throw new Error(
      `Unknown pending apply reason ${JSON.stringify(reason)}. Use one of: ${PENDING_REASONS.join(', ')}.`,
    );
  }
  const file = pendingApplyPath(dataDir);
  const record = {
    pending: true,
    reason,
    detail: typeof detail === 'string' ? detail : null,
    files: Array.isArray(files) ? files.map(String) : [],
    at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceStateFile(file, JSON.stringify(record, null, 2));
  return record;
}

/**
 * Clears the marker after a successful reload. Never throws: a successful
 * reload must not be reported as failed because the marker could not be
 * rewritten.
 *
 * @param {{ dataDir?: string }} [options]
 * @returns {boolean}
 */
export function clearPendingApply({ dataDir } = {}) {
  const file = pendingApplyPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceStateFile(file, JSON.stringify({ pending: false }, null, 2));
    return true;
  } catch {
    return false;
  }
}
