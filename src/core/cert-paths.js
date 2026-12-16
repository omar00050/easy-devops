/**
 * core/cert-paths.js — Part D.10: backslash certificate paths.
 *
 * Windows nginx accepts forward slashes in certificate paths, and nginx's
 * config lexer treats a backslash as an escape character. This module:
 *   - normalises stored settings (`ssl.certPath` / `ssl.keyPath`) to forward
 *     slashes, without touching any nginx file;
 *   - checks the REAL nginx file text for backslash certificate directives
 *     (the only source for the warning — stored settings may be stale);
 *   - converts active managed files that still contain backslash directives
 *     through the shared apply pipeline: backup, write, one `nginx -t`,
 *     reload, restore on a failed test, pending marker on a failed reload.
 *
 * Hand-edited files are never rewritten here; they are reported only.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { loadConfig } from './config.js';
import {
  getConfDDir,
  buildConf,
  withManagedHeader,
  CERT_PATH_STYLES,
  deployHookPortFor,
} from './nginx-conf-generator.js';
import { backupFile, snapshotFiles } from './nginxBackups.js';
import { runNginxTest, runNginxReload } from './nginx-service.js';
import {
  confStatusForDomain,
  nginxRunningNow,
  describeReloadFailure,
  markNginxStopped,
  markReloadFailed,
  markReloadOk,
} from './nginx-apply.js';
import { readPendingApply } from './nginx-pending.js';

function backupOptions(reason, deps = {}) {
  const options = { reason };
  if (deps?.dataDir !== undefined) options.dataDir = deps.dataDir;
  if (deps?.fsApi !== undefined) options.fsApi = deps.fsApi;
  if (deps?.now !== undefined) options.now = deps.now;
  return options;
}

function confOptions(domain, config) {
  const name = typeof domain === 'string' ? domain : domain?.name;
  return {
    acmeChallengePort: config.acmeChallengePort,
    deployHookPort: name ? deployHookPortFor(name, config) : null,
  };
}

/**
 * Normalises one certificate path string to forward slashes. Non-strings are
 * returned unchanged.
 * @param {unknown} value
 * @returns {unknown}
 */
export function normalizeCertPathValue(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\\/g, '/');
}

/**
 * Returns a domain copy whose ssl.certPath/keyPath use forward slashes.
 * Never mutates the input.
 * @param {Object} domain
 * @returns {Object}
 */
export function normalizeDomainCertPaths(domain) {
  if (!domain || typeof domain !== 'object') return domain;
  const ssl = domain.ssl;
  if (!ssl || typeof ssl !== 'object') return { ...domain };
  const nextSsl = { ...ssl };
  if (typeof nextSsl.certPath === 'string') nextSsl.certPath = normalizeCertPathValue(nextSsl.certPath);
  if (typeof nextSsl.keyPath === 'string') nextSsl.keyPath = normalizeCertPathValue(nextSsl.keyPath);
  return { ...domain, ssl: nextSsl };
}

/** Replaces `#` comments with spaces while preserving quoted strings. */
function stripNginxComments(text) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * True when the real nginx config text has an `ssl_certificate` or
 * `ssl_certificate_key` directive whose value contains a backslash. Comments
 * are ignored; other directives are not inspected.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function confHasBackslashCertPaths(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const stripped = stripNginxComments(text);
  const directive = /\bssl_certificate(?:_key)?\s+([^;]+?)\s*;/g;
  let match;
  while ((match = directive.exec(stripped)) !== null) {
    if (match[1].includes('\\')) return true;
  }
  return false;
}

/**
 * Reads `<nginxDir>/conf.d/<name>.conf` and checks its certificate directives.
 * Missing or unreadable files read as false (no warning from a file that is
 * not there).
 *
 * @param {Object|string} domain
 * @param {{ deps?: { nginxDir?: string, fsApi?: Object } }} [options]
 * @returns {Promise<boolean>}
 */
export async function domainConfHasBackslashPaths(domain, { deps = {} } = {}) {
  const name = typeof domain === 'string' ? domain : domain?.name;
  if (!name || typeof name !== 'string') return false;
  const config = deps?.nginxDir ? null : loadConfig();
  const nginxDir = deps?.nginxDir ?? config.nginxDir;
  const file = path.join(getConfDDir(nginxDir), `${name}.conf`);
  try {
    const fsApi = deps?.fsApi;
    const text = fsApi?.readFile
      ? String(await fsApi.readFile(file, 'utf8'))
      : await fs.readFile(file, 'utf8');
    return confHasBackslashCertPaths(text);
  } catch {
    return false;
  }
}

/**
 * Normalises backslashes in stored ssl.certPath/keyPath only (and flat v1
 * certPath/keyPath when present). No nginx file is read or written, no other
 * field is added, removed or reordered, and `updatedAt` is not changed. Saves
 * once when something changed and `persist` is true.
 *
 * By default it works on the RAW stored `domains` value, so an upgrade does not
 * round-trip every record through migrateDomain (which would add default
 * fields and turn a two-path tweak into a whole-record rewrite).
 *
 * @param {{ persist?: boolean, deps?: { getDomains?: Function, saveDomains?: Function } }} [options]
 * @returns {Promise<{ ok: boolean, scanned: number, changed: number }>}
 */
export async function normalizeStoredDomainCertPaths({ persist = true, deps = {} } = {}) {
  try {
    let readDomains;
    let writeDomains;
    if (typeof deps.getDomains === 'function') {
      readDomains = deps.getDomains;
      writeDomains = typeof deps.saveDomains === 'function'
        ? deps.saveDomains
        : async (value) => { const db = await import('./db.js'); db.dbSet('domains', value); };
    } else {
      const db = await import('./db.js');
      readDomains = async () => db.dbGet('domains') ?? [];
      writeDomains = typeof deps.saveDomains === 'function'
        ? deps.saveDomains
        : async (value) => db.dbSet('domains', value);
    }
    const domains = await readDomains();
    const list = Array.isArray(domains) ? domains : [];
    let changed = 0;
    const slash = (value) => stringifySlash(value);
    const next = list.map((domain) => {
      if (!domain || typeof domain !== 'object') return domain;
      let updated = domain;
      for (const key of ['certPath', 'keyPath']) {
        if (typeof updated[key] === 'string' && updated[key].includes('\\')) {
          updated = { ...updated, [key]: slash(updated[key]) };
        }
      }
      const ssl = updated.ssl;
      if (ssl && typeof ssl === 'object') {
        const certHasBackslash = typeof ssl.certPath === 'string' && ssl.certPath.includes('\\');
        const keyHasBackslash = typeof ssl.keyPath === 'string' && ssl.keyPath.includes('\\');
        if (certHasBackslash || keyHasBackslash) {
          updated = { ...updated, ssl: normalizeDomainCertPaths({ ssl }).ssl };
        }
      }
      if (updated === domain) return domain;
      changed += 1;
      return updated;
    });
    if (persist && changed > 0) await writeDomains(next);
    return { ok: true, scanned: list.length, changed };
  } catch (err) {
    return { ok: false, scanned: 0, changed: 0, error: `Could not normalise the stored certificate paths: ${err.message}` };
  }
}

function stringifySlash(value) {
  return String(value).replace(/\\/g, '/');
}

/**
 * Converts active managed nginx files that really contain backslash certificate
 * directives. One backup per file, one `nginx -t`, one reload; a failed test
 * restores every file byte for byte, a failed reload keeps the tested files
 * and writes the pending marker. Disabled files are listed, not converted;
 * hand-edited files are reported only.
 *
 * @param {{ deps?: Object }} [options]
 */
export async function convertBackslashCertFiles({ deps = {} } = {}) {
  const config = loadConfig();
  const nginxDir = deps?.nginxDir ?? config.nginxDir;
  const { sslDir } = config;
  const confDir = getConfDDir(nginxDir);
  const pendingNow = () => {
    const read = readPendingApply({ dataDir: deps?.dataDir });
    return read;
  };

  let stored;
  try {
    const readDomains = typeof deps.getDomains === 'function'
      ? deps.getDomains
      : async () => (await import('./domains-db.js')).getDomains();
    stored = await readDomains();
  } catch (err) {
    return {
      ok: false,
      converted: [],
      skippedHandEdited: [],
      skippedDisabled: [],
      restored: false,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: [],
      pendingApply: pendingNow(),
      error: `Could not read the stored domains: ${err.message}`,
    };
  }

  const domains = Array.isArray(stored) ? stored : [];
  const skippedHandEdited = [];
  const skippedDisabled = [];
  const plan = [];

  for (const domain of domains) {
    if (!domain || typeof domain.name !== 'string') continue;
    const activeFile = path.join(confDir, `${domain.name}.conf`);
    const disabledFile = `${activeFile}.disabled`;

    if (domain.enabled === false) {
      skippedDisabled.push({ file: disabledFile, domain: domain.name });
      continue;
    }

    let bytes;
    try {
      bytes = await fs.readFile(activeFile);
    } catch (err) {
      if (err.code === 'ENOENT') {
        // A disabled file is not active; list it rather than converting it.
        try {
          await fs.access(disabledFile);
          skippedDisabled.push({ file: disabledFile, domain: domain.name });
        } catch { /* no file at all for this domain */ }
        continue;
      }
      return {
        ok: false,
        converted: [],
        skippedHandEdited,
        skippedDisabled,
        restored: false,
        saved: false,
        applied: false,
        reloaded: false,
        warnings: [],
        pendingApply: pendingNow(),
        error: `Could not read ${activeFile}: ${err.message}`,
      };
    }

    const text = bytes.toString('utf8');
    if (!confHasBackslashCertPaths(text)) continue;

    const verdict = confStatusForDomain(domain);
    if (verdict.status !== 'managed') {
      skippedHandEdited.push({ file: activeFile, domain: domain.name });
      continue;
    }

    const normalized = normalizeDomainCertPaths(domain);
    let newText;
    try {
      const style = verdict.certPathStyle ?? CERT_PATH_STYLES.FORWARD;
      newText = withManagedHeader(buildConf(normalized, nginxDir, sslDir, {
        ...confOptions(normalized, config),
        certPathStyle: style,
      }));
      // A backslash-style candidate is still a backslash path; the D.10
      // conversion always lands on forward slashes unless nginx itself later
      // needs the escaped Windows fallback on a save.
      if (confHasBackslashCertPaths(newText)) {
        newText = withManagedHeader(buildConf(normalized, nginxDir, sslDir, {
          ...confOptions(normalized, config),
          certPathStyle: CERT_PATH_STYLES.FORWARD,
        }));
      }
    } catch {
      skippedHandEdited.push({ file: activeFile, domain: domain.name });
      continue;
    }
    if (newText === text) continue;
    plan.push({ file: activeFile, domain: domain.name, content: newText });
  }

  if (plan.length === 0) {
    return {
      ok: true,
      converted: [],
      skippedHandEdited,
      skippedDisabled,
      restored: false,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: [],
      pendingApply: pendingNow(),
      error: null,
    };
  }

  const files = plan.map((entry) => entry.file);
  const snapshot = snapshotFiles(files, { fsApi: deps?.fsApi });

  try {
    for (const file of files) {
      backupFile(file, backupOptions('cert-path-backslash', deps));
    }
  } catch (err) {
    return {
      ok: false,
      converted: [],
      skippedHandEdited,
      skippedDisabled,
      restored: false,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: [],
      pendingApply: pendingNow(),
      error: `${err.message} Nothing was changed.`,
    };
  }

  try {
    await fs.mkdir(confDir, { recursive: true });
    for (const entry of plan) {
      await fs.writeFile(entry.file, entry.content, 'utf8');
    }
  } catch (err) {
    const restored = snapshot.restore();
    return {
      ok: false,
      converted: [],
      skippedHandEdited,
      skippedDisabled,
      restored: restored.ok,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: [],
      pendingApply: pendingNow(),
      error: `Could not write the converted configuration: ${err.message}`,
    };
  }

  const tested = await runNginxTest(nginxDir, deps);
  if (!tested.ok) {
    const restored = snapshot.restore();
    return {
      ok: false,
      converted: [],
      skippedHandEdited,
      skippedDisabled,
      restored: restored.ok,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: tested?.warnings ?? [],
      testFailed: true,
      pendingApply: null,
      error: `nginx -t failed: ${tested.output || 'nginx rejected the converted configuration.'}`,
    };
  }

  const warnings = tested?.warnings ?? [];
  const running = await nginxRunningNow(deps);
  if (!running) {
    markNginxStopped({ files, dataDir: deps?.dataDir });
    return {
      ok: true,
      converted: files,
      skippedHandEdited,
      skippedDisabled,
      restored: false,
      saved: true,
      applied: false,
      reloaded: false,
      nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' },
      warnings,
      error: null,
      message: 'Saved; nginx is not running, it will use this when it starts',
    };
  }

  const reloaded = await runNginxReload(nginxDir, deps);
  if (!reloaded.ok) {
    const reloadOutput = String(reloaded.output ?? '');
    const reloadError = describeReloadFailure(reloadOutput);
    markReloadFailed({ detail: reloadOutput, files, dataDir: deps?.dataDir });
    return {
      ok: false,
      code: 'reload_failed',
      converted: files,
      skippedHandEdited,
      skippedDisabled,
      restored: false,
      saved: true,
      applied: false,
      reloaded: false,
      nginxRunning: true,
      pendingApply: { reason: 'reload_failed' },
      error: reloadError,
      applyError: reloadError,
      output: reloadOutput,
      warnings,
    };
  }

  markReloadOk({ dataDir: deps?.dataDir });
  return {
    ok: true,
    converted: files,
    skippedHandEdited,
    skippedDisabled,
    restored: false,
    saved: true,
    applied: true,
    reloaded: true,
    nginxRunning: true,
    pendingApply: null,
    warnings,
    error: null,
    applyError: null,
  };
}
