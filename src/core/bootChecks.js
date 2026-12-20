/**
 * core/bootChecks.js — what came back after a reboot, recorded for status and
 * announced once when something did not (docs-rev/operator-contract.md 1.4.18).
 *
 * Daemon-side only: `recordBootCheck` writes the `boot-checks` SQLite key
 * (`{ pm2?, nginx?, notifiedAt? }`), publishes a `notification:new` event and
 * sends it through the configured channels at most once per record `at`.
 * Every collaborator is injectable so suites never touch real state.
 */

import fs from 'node:fs';
import path from 'node:path';

import { dbGet, dbSet } from './db.js';
import { publish as defaultPublish } from './jobs/bus.js';
import { sendNotification as defaultSendNotification } from './notifier.js';
import { createBootCheckEvent } from './events.js';
import { resolveChannelIds } from './notifications/dispatch.js';

const KINDS = Object.freeze(['pm2', 'nginx']);
const STATUS_INTERVAL_MS = 30_000;
const STATUS_WINDOW_MS = 20 * 60 * 1000;

/** The stored boot checks, or an empty object when none were recorded yet. */
export function readBootChecks(deps = {}) {
  try {
    const value = (deps.dbGet ?? dbGet)('boot-checks');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

const listText = (value) => (Array.isArray(value) ? value.map(String).join(', ') : '');

/** The notification message for a failed PM2 boot check. */
export function pm2BootMessage(record = {}) {
  const online = Number.isFinite(Number(record.online)) ? Number(record.online) : 0;
  const expected = Number.isFinite(Number(record.expected)) ? Number(record.expected) : 0;
  const missing = listText(record.missing);
  const reason = typeof record.reason === 'string' && record.reason.trim()
    ? record.reason.trim()
    : 'unknown error';
  return `PM2 apps did not come back after reboot: ${online} of ${expected} online (missing: ${missing}) \u2014 ${reason}`;
}

/** The notification message for a failed nginx boot check. */
export function nginxBootMessage(record = {}) {
  const error = record?.error ?? record?.reason ?? 'unknown error';
  return `nginx did not start at boot: ${error}`;
}

/**
 * Stores one boot check under its kind and, for a failed record, announces it
 * once per `at`. Never throws.
 *
 * @param {'pm2'|'nginx'} kind
 * @param {Object} record
 * @param {{ dbGet?: Function, dbSet?: Function, publish?: Function,
 *   sendNotification?: Function, now?: Function|number }} [deps]
 */
export function recordBootCheck(kind, record, deps = {}) {
  try {
    if (!KINDS.includes(kind)) return null;
    const get = deps.dbGet ?? dbGet;
    const set = deps.dbSet ?? dbSet;
    const nowValue = typeof deps.now === 'function' ? deps.now() : (deps.now ?? Date.now());
    const recordedAt = new Date(Number.isFinite(Number(nowValue)) ? Number(nowValue) : Date.now()).toISOString();
    const existingRaw = get('boot-checks');
    const existing = existingRaw && typeof existingRaw === 'object' ? existingRaw : {};
    const stored = { ...(record ?? {}), recordedAt };
    const notifiedAt = { ...(existing.notifiedAt && typeof existing.notifiedAt === 'object' ? existing.notifiedAt : {}) };
    const next = { ...existing, [kind]: stored, notifiedAt };

    let notify = false;
    if (record?.ok === false) {
      const atKey = record?.at ?? recordedAt;
      if (notifiedAt[kind] !== atKey) {
        notifiedAt[kind] = atKey;
        notify = true;
      }
    }
    set('boot-checks', next);

    if (notify) {
      const message = kind === 'pm2' ? pm2BootMessage(stored) : nginxBootMessage(stored);
      const event = createBootCheckEvent({ kind, message });
      const publish = deps.publish ?? defaultPublish;
      try { publish('notification:new', event); } catch { /* publish never breaks a check */ }
      const send = deps.sendNotification ?? defaultSendNotification;
      try {
        // The same channels as "nginx is down": a server-wide event, not a domain's.
        let channelIds = deps.channelIds;
        if (!Array.isArray(channelIds)) {
          try { channelIds = resolveChannelIds(null, 'nginx_down'); } catch { channelIds = []; }
        }
        const sent = send(event, channelIds);
        if (sent && typeof sent.catch === 'function') sent.catch(() => {});
      } catch { /* notification failure never escapes */ }
    }
    return stored;
  } catch {
    return null;
  }
}

/**
 * Watches the operator helper's status.json for its own `bootRestore` record:
 * read now, then every 30 s for 20 minutes. A `final` record whose `at` is not
 * the stored one is recorded as the pm2 boot check. Returns a stop function.
 */
export function watchHelperBootRestore({ dataDir, deps = {} } = {}) {
  const intervalMs = Number.isFinite(deps.intervalMs) && deps.intervalMs > 0 ? Number(deps.intervalMs) : STATUS_INTERVAL_MS;
  const windowMs = Number.isFinite(deps.windowMs) && deps.windowMs > 0 ? Number(deps.windowMs) : STATUS_WINDOW_MS;
  const file = path.join(String(dataDir), 'operator-helper', 'status.json');
  let stopped = false;
  let interval = null;
  let expiry = null;

  const check = () => {
    if (stopped) return;
    try {
      const raw = typeof deps.readStatus === 'function'
        ? deps.readStatus(file)
        : fs.readFileSync(file, 'utf8');
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const record = parsed && typeof parsed === 'object' ? parsed.bootRestore : null;
      if (!record || typeof record !== 'object') return;
      if (record.final !== true) return;
      const stored = readBootChecks(deps);
      if (stored?.pm2 && stored.pm2.at === record.at) return;
      recordBootCheck('pm2', { ...record, source: 'helper' }, deps);
    } catch {
      /* unreadable or half-written status is ignored silently */
    }
  };

  check();
  if (!stopped) {
    interval = setInterval(check, intervalMs);
    interval.unref?.();
    expiry = setTimeout(() => stop(), windowMs);
    expiry.unref?.();
  }

  function stop() {
    stopped = true;
    if (interval) { clearInterval(interval); interval = null; }
    if (expiry) { clearTimeout(expiry); expiry = null; }
  }
  return stop;
}
