/**
 * core/actionLog.js — local actions for the Hub's per-server action log
 * (1.4.10, Part D P1).
 *
 * The dashboard and the CLI record what a person did locally; the Hub agent,
 * which usually runs in a DIFFERENT process (the daemon), emits each entry as
 * `action:log { at, source, actor?, action, target? }`. The daemon's IPC
 * accepts nothing from clients by design (core/daemon/ipc.js), so the hand-off
 * is this append-only file in the data directory, which the agent tails.
 *
 *   <dataDir>/action-log.jsonl
 *
 * What is recorded is deliberately small: WHO (a source and an optional actor
 * name), WHAT (an action id such as `nginx.reload`), and WHICH (a target name
 * such as a domain or an app id). Never a payload, a config text, an env value,
 * a token or a path. Values are clipped and stripped of control characters.
 *
 * Bounded: when the file passes MAX_BYTES it is cut to its newest half. A
 * reader that finds the file shorter than its offset starts again from 0, so a
 * cut can at worst re-send recent entries, which the agent dedupes by id.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { getDataDir } from './platform.js';

export const ACTION_LOG_FILE = 'action-log.jsonl';
export const MAX_BYTES = 512 * 1024;
const SOURCES = new Set(['dashboard', 'cli']);
const FIELD_MAX = 120;

function clean(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text ? text.slice(0, FIELD_MAX) : null;
}

/** An action id: dotted lower-case words, e.g. `ssl.renew`, `deploy.run`. */
const ACTION_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){0,3}$/;

export function actionLogPath(dataDir = getDataDir()) {
  return path.join(dataDir, ACTION_LOG_FILE);
}

/**
 * Appends one entry. Never throws: recording must not fail the action it
 * describes. Returns the entry, or null when refused or not written.
 */
export function recordLocalAction({ source, actor = null, action, target = null }, {
  dataDir, now = Date.now(), fsApi = fs,
} = {}) {
  try {
    if (!SOURCES.has(source)) return null;
    if (typeof action !== 'string' || !ACTION_ID.test(action)) return null;
    const entry = {
      id: crypto.randomBytes(8).toString('hex'),
      at: new Date(now).toISOString(),
      source,
      action,
    };
    const who = clean(actor);
    const what = clean(target);
    if (who) entry.actor = who;
    if (what) entry.target = what;
    const file = actionLogPath(dataDir);
    fsApi.appendFileSync(file, `${JSON.stringify(entry)}\n`);
    trim(file, fsApi);
    return entry;
  } catch {
    return null;
  }
}

function trim(file, fsApi) {
  let size = 0;
  try { size = fsApi.statSync(file).size; } catch { return; }
  if (size <= MAX_BYTES) return;
  try {
    const text = fsApi.readFileSync(file, 'utf8');
    const keep = text.slice(Math.floor(text.length / 2));
    const firstNewline = keep.indexOf('\n');
    fsApi.writeFileSync(file, firstNewline >= 0 ? keep.slice(firstNewline + 1) : '');
  } catch { /* best effort */ }
}

/**
 * Entries written after `offset` (a byte position from a previous call).
 * @returns {{ entries: Array, offset: number }}
 */
export function readActionsSince(offset = 0, { dataDir, fsApi = fs } = {}) {
  const file = actionLogPath(dataDir);
  let size;
  try { size = fsApi.statSync(file).size; } catch { return { entries: [], offset: 0 }; }
  const start = Number.isInteger(offset) && offset >= 0 && offset <= size ? offset : 0;
  if (start === size) return { entries: [], offset: size };
  let text;
  try {
    const fd = fsApi.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(size - start, MAX_BYTES * 2));
      const read = fsApi.readSync(fd, buf, 0, buf.length, start);
      text = buf.subarray(0, read).toString('utf8');
    } finally { fsApi.closeSync(fd); }
  } catch { return { entries: [], offset: start }; }
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline < 0) return { entries: [], offset: start };
  const complete = text.slice(0, lastNewline + 1);
  const entries = [];
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && SOURCES.has(e.source) && typeof e.action === 'string' && ACTION_ID.test(e.action)) entries.push(e);
    } catch { /* a torn line is skipped */ }
  }
  return { entries, offset: start + Buffer.byteLength(complete, 'utf8') };
}

/** The wire shape for `action:log` — exactly the documented fields. */
export function toActionLogPayload(entry) {
  const out = { at: entry.at, source: entry.source, action: entry.action };
  if (entry.actor) out.actor = entry.actor;
  if (entry.target) out.target = entry.target;
  return out;
}
