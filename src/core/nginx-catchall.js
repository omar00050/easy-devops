/**
 * core/nginx-catchall.js — reject requests for unknown domains (1.4.10 Part B).
 *
 * The catch-all is a generated nginx config file (CATCHALL_FILENAME) that is
 * the default server on ports 80 and 443:
 *   - port 80 answers 444 (close);
 *   - port 443 uses ssl_reject_handshake on nginx >= 1.19.4, and otherwise a
 *     self-signed certificate generated once with node:crypto.
 *
 * It never touches a configured domain: nginx selects a server by Host /
 * server_name before it considers the default server, so ACME HTTP-01
 * challenges and normal domains keep matching their own server blocks.
 *
 * All file changes are transactional: every changed file is backed up first
 * (core/nginxBackups.js), nginx is tested and reloaded, and any failure puts
 * every file back byte for byte and runs nginx -t/reload again.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

import { loadConfig, saveConfig } from './config.js';
import {
  getDataDir,
  isWindows,
  isNginxTestOk,
  nginxLogPath,
  nginxIsRunningCmd,
  isNginxRunning,
} from './platform.js';
import {
  CATCHALL_FILENAME,
  CATCHALL_LOG_FORMAT_NAME,
  buildCatchAllConf,
  nginxSupportsRejectHandshake,
  findDefaultServers,
  getConfDDir,
  ensureNginxInclude,
  DEFAULT_ACME_CHALLENGE_PORT,
  hasChallengeLocation,
} from './nginx-conf-generator.js';
import * as nginxService from './nginx-service.js';
import { backupFile, backupRoot, writeExact } from './nginxBackups.js';
import { renameWithRetry } from './atomicState.js';
import { markReloadFailed, markNginxStopped, markReloadOk } from './nginx-apply.js';
import { describeNginxAccessDeniedFor, resolveNginxOwnerForDiagnosis } from './nginx-owner.js';
import { run as shellRun } from './shell.js';

const ROOT_FIX = 'Remove the other default_server listener from that file and run `ezz nginx reject-unknown on` again.';
const ROLLBACK_FIX = 'nginx was left with its previous configuration. Fix the reported problem and try again.';
const WINDOWS_PERMISSION_FIX = 'Run Easy DevOps as administrator, then retry.';
const LINUX_ROOT_FIX = 'sudo ezz nginx reject-unknown on';

const MAX_TOTAL_LOG_BYTES = 20 * 1024 * 1024;

// ─── Small filesystem helpers ─────────────────────────────────────────────────

function readBytesOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function exists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function isPermissionError(error) {
  return error?.code === 'EACCES' || error?.code === 'EPERM';
}

function permissionFailure(error) {
  const fix = isWindows ? WINDOWS_PERMISSION_FIX : LINUX_ROOT_FIX;
  return {
    ok: false,
    code: isWindows ? 'needs_permission' : 'needs_root',
    error: error?.message ?? String(error),
    fix,
    restored: true,
  };
}

function samePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return isWindows ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** nginx.conf location: <dir>/conf/nginx.conf on Windows, <dir>/nginx.conf on Linux. */
function nginxConfPath(nginxDir) {
  const primary = isWindows
    ? path.join(nginxDir, 'conf', 'nginx.conf')
    : path.join(nginxDir, 'nginx.conf');
  if (exists(primary)) return primary;
  const alternate = isWindows
    ? path.join(nginxDir, 'nginx.conf')
    : path.join(nginxDir, 'conf', 'nginx.conf');
  return exists(alternate) ? alternate : primary;
}

/** Directories that may hold sites-enabled files; normally <nginxDir>/sites-enabled. */
function sitesEnabledDirs(nginxDir) {
  const candidates = [
    path.join(nginxDir, 'sites-enabled'),
    path.join(nginxDir, 'conf', 'sites-enabled'),
  ];
  return candidates.filter((dir, index) => candidates.indexOf(dir) === index && exists(dir));
}

function catchAllPathFor(nginxDir) {
  return path.join(getConfDDir(nginxDir), CATCHALL_FILENAME);
}

function catchAllLogPath(nginxDir) {
  try {
    return path.join(path.dirname(nginxLogPath(nginxDir, 'access')), 'easy-devops-unknown.log');
  } catch {
    return path.join(nginxDir, 'logs', 'easy-devops-unknown.log');
  }
}

// ─── Context (dependency injection) ──────────────────────────────────────────

function resolveContext(deps = {}) {
  const readConfig = () => {
    if (typeof deps.loadConfig === 'function') return deps.loadConfig();
    if (deps.config) return deps.config;
    return loadConfig();
  };
  const initial = readConfig() ?? {};
  const nginxDir = deps.nginxDir ?? initial.nginxDir;
  const sslDir = deps.sslDir ?? initial.sslDir;
  const dataDir = deps.dataDir ?? getDataDir();

  const writeConfig = (next) => {
    if (typeof deps.saveConfig === 'function') return deps.saveConfig(next);
    if (deps.config) {
      Object.assign(deps.config, next);
      return undefined;
    }
    return saveConfig(next);
  };

  const version = async () => {
    if (typeof deps.version === 'function') return deps.version();
    if (deps.version !== undefined) return deps.version;
    try {
      const status = await nginxService.getStatus();
      return status?.version ?? null;
    } catch {
      return null;
    }
  };

  return {
    nginxDir,
    sslDir,
    dataDir,
    readConfig,
    writeConfig,
    version,
    test: async () => (typeof deps.test === 'function'
      ? deps.test()
      : nginxService.runNginxTest(nginxDir, deps)),
    reload: async () => (typeof deps.reload === 'function' ? deps.reload() : nginxService.reload(deps)),
    backup: (file, options) => (typeof deps.backupFile === 'function'
      ? deps.backupFile(file, options)
      : backupFile(file, options)),
  };
}

function testPassed(result) {
  if (result === true) return true;
  if (!result) return false;
  if (result.ok === true || result.success === true) return true;
  return isNginxTestOk(result);
}

function reloadPassed(result) {
  return result === true || result?.success === true || result?.ok === true;
}

async function catchAllNginxRunning(deps = {}) {
  const source = deps?.nginxRunning;
  if (typeof source === 'function') {
    try {
      const value = await source(deps);
      return value === undefined || value === null ? true : Boolean(value);
    } catch {
      return true;
    }
  }
  if (source !== undefined && source !== null) return Boolean(source);
  if (typeof deps?.run === 'function') {
    try {
      const result = await deps.run(nginxIsRunningCmd());
      return Boolean(isNginxRunning(result));
    } catch {
      return true;
    }
  }
  // Under the test guard without an injected probe, assume nginx is running so
  // existing fake-nginx tests keep exercising the reload path. Tests for the
  // stopped path inject deps.nginxRunning or deps.run.
  if (process.env.EZ_TEST === '1') return true;
  try {
    const result = await shellRun(nginxIsRunningCmd());
    return Boolean(isNginxRunning(result));
  } catch {
    return true;
  }
}

async function describeReloadOutput(output, deps = {}) {
  const text = String(output ?? '');
  if (!/Access is denied|OpenEvent\(.*\) failed/i.test(text)) return text;
  if (/is owned by .*not the Easy DevOps service/.test(text) && /one-click owner fix/.test(text)) return text;
  let owner = deps?.owner ?? deps?.nginxOwner ?? null;
  if (owner === null || owner === undefined) {
    try { owner = await resolveNginxOwnerForDiagnosis({ deps }); } catch { owner = null; }
  }
  const described = describeNginxAccessDeniedFor(text, { deps, owner });
  return (await described) ?? text;
}

// ─── Conflict scan ────────────────────────────────────────────────────────────

function isDistroDefaultFile(file) {
  const base = path.basename(file);
  const parent = path.basename(path.dirname(file));
  return parent === 'sites-enabled' && (base === 'default' || base === '000-default');
}

function scanDefaultServers({ nginxDir }) {
  const catchAllPath = catchAllPathFor(nginxDir);
  const files = [];
  const seen = new Set();
  const add = (file) => {
    if (!file) return;
    if (samePath(file, catchAllPath)) return;
    const key = isWindows ? path.resolve(file).toLowerCase() : path.resolve(file);
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };

  add(nginxConfPath(nginxDir));

  try {
    const confDir = getConfDDir(nginxDir);
    for (const entry of fs.readdirSync(confDir).sort()) {
      if (!entry.endsWith('.conf')) continue;
      if (entry === CATCHALL_FILENAME) continue;
      add(path.join(confDir, entry));
    }
  } catch { /* conf.d may not exist yet */ }

  for (const dir of sitesEnabledDirs(nginxDir)) {
    try {
      for (const entry of fs.readdirSync(dir).sort()) {
        if (entry.startsWith('.')) continue;
        add(path.join(dir, entry));
      }
    } catch { /* sites-enabled may not be readable */ }
  }

  const conflicts = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const hit of findDefaultServers(text)) {
      if (hit.port !== 80 && hit.port !== 443) continue;
      conflicts.push({
        file,
        port: hit.port,
        line: hit.line,
        distroDefault: isDistroDefaultFile(file),
      });
    }
  }
  return conflicts;
}

// ─── Self-signed certificate (node:crypto, no dependency, no openssl) ────────

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag, content) {
  const payload = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(payload.length), payload]);
}

const derSequence = (...items) => der(0x30, Buffer.concat(items));
const derSet = (...items) => der(0x31, Buffer.concat(items));
const derOid = (bytes) => der(0x06, Buffer.from(bytes));
const derUtf8 = (text) => der(0x0c, Buffer.from(String(text), 'utf8'));
const derUtcTime = (date) => {
  const pad = (n) => String(n).padStart(2, '0');
  const text = `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return der(0x17, Buffer.from(text, 'ascii'));
};

function pemFromDer(label, derBytes) {
  const base64 = derBytes.toString('base64');
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function decodePemBody(pem) {
  return Buffer.from(String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
}

function makeSelfSignedCertificate() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  // sha256WithRSAEncryption (1.2.840.113549.1.1.11)
  const sha256Rsa = derSequence(
    derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
    der(0x05, Buffer.alloc(0)),
  );
  // commonName (2.5.4.3)
  const commonName = 'easy-devops-catchall.invalid';
  const name = derSequence(
    derSet(derSequence(derOid([0x55, 0x04, 0x03]), derUtf8(commonName))),
  );

  const now = Date.now();
  const notBefore = new Date(now - 86_400_000);
  const notAfter = new Date(now + 3650 * 86_400_000);
  const validity = derSequence(derUtcTime(notBefore), derUtcTime(notAfter));

  // SubjectAltName (2.5.29.17): dNSName [2] IMPLICIT IA5String.
  const sanValue = derSequence(der(0x82, Buffer.from(commonName, 'ascii')));
  const sanExtension = derSequence(
    derOid([0x55, 0x1d, 0x11]),
    der(0x04, sanValue),
  );
  // BasicConstraints (2.5.29.19), critical, empty SEQUENCE => CA false.
  const basicConstraints = derSequence(
    derOid([0x55, 0x1d, 0x13]),
    der(0x01, Buffer.from([0xff])),
    der(0x04, derSequence()),
  );
  const extensions = der(0xa3, derSequence(basicConstraints, sanExtension));

  const tbsCertificate = derSequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    sha256Rsa,
    name,
    validity,
    name,
    decodePemBody(publicKey),
    extensions,
  );

  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certificate = derSequence(
    tbsCertificate,
    sha256Rsa,
    der(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );

  return {
    certPem: pemFromDer('CERTIFICATE', certificate),
    keyPem: privateKey,
  };
}

/** Generates the catch-all certificate ONCE, reusing an existing pair. */
function ensureSelfSignedCert({ certDir, certPath, keyPath }) {
  let certOk = false;
  let keyOk = false;
  try { certOk = fs.statSync(certPath).size > 0; } catch { certOk = false; }
  try { keyOk = fs.statSync(keyPath).size > 0; } catch { keyOk = false; }
  if (certOk && keyOk) return { created: false, certPath, keyPath };

  fs.mkdirSync(certDir, { recursive: true });
  const { certPem, keyPem } = makeSelfSignedCertificate();
  try {
    fs.writeFileSync(certPath, certPem, 'utf8');
    fs.writeFileSync(keyPath, keyPem, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(keyPath, 0o600); } catch { /* best effort on filesystems without POSIX modes */ }
  } catch (error) {
    try { fs.rmSync(certPath, { force: true }); } catch { /* best effort */ }
    try { fs.rmSync(keyPath, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return { created: true, certPath, keyPath };
}

function removeNewCertFiles(certPaths, certDir) {
  for (const file of certPaths) {
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
  }
  try { fs.rmdirSync(certDir); } catch { /* not empty or already gone */ }
}

// ─── Disabled distro-default record ──────────────────────────────────────────

function disabledRecordPath(dataDir) {
  return path.join(backupRoot(dataDir), 'disabled', 'distro-defaults.json');
}

function readDisabledRecords(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(disabledRecordPath(dataDir), 'utf8'));
    return Array.isArray(parsed?.files) ? parsed.files : [];
  } catch {
    return [];
  }
}

function writeDisabledRecords(dataDir, records) {
  if (!records.length) return;
  try {
    const dir = path.join(backupRoot(dataDir), 'disabled');
    fs.mkdirSync(dir, { recursive: true });
    const file = disabledRecordPath(dataDir);
    const existing = readDisabledRecords(dataDir)
      .filter((old) => !records.some((entry) => samePath(old.file, entry.file)));
    fs.writeFileSync(file, JSON.stringify({ files: [...existing, ...records] }, null, 2), 'utf8');
  } catch { /* reporting only; never fail an enabled catch-all on this */ }
}

function distroReport(dataDir) {
  const files = readDisabledRecords(dataDir);
  if (!files.length) return null;
  const parts = files.map((entry) => {
    if (entry.kind === 'symlink') {
      return `${entry.file} (symlink removed; target kept at ${entry.target}; backup: ${entry.backupPath ?? entry.target})`;
    }
    return `${entry.file} (moved to ${entry.where}; backup: ${entry.backupPath ?? entry.where})`;
  });
  return {
    files,
    note: `The distribution default site is still disabled: ${parts.join('; ')}. `
      + 'Easy DevOps does not re-enable it automatically.',
  };
}

// ─── Status ───────────────────────────────────────────────────────────────────

export async function catchAllStatus(options = {}) {
  const deps = options?.deps ?? options ?? {};
  let config = {};
  try {
    config = resolveContext(deps).readConfig() ?? {};
  } catch { /* report what can be read */ }

  const nginxDir = deps.nginxDir ?? config.nginxDir;
  let present = false;
  let mode = null;
  let conflicts = [];
  let challengePath = true;
  try {
    const file = catchAllPathFor(nginxDir);
    present = exists(file);
    if (present) {
      let text = null;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        text = null;
      }
      if (text === null) {
        challengePath = false;
      } else {
        challengePath = hasChallengeLocation(text);
        if (/\bssl_reject_handshake\s+on\s*;/.test(text)) mode = 'reject_handshake';
        else if (/\bssl_certificate\s+/.test(text)) mode = 'self_signed';
      }
    }
    conflicts = scanDefaultServers({ nginxDir });
  } catch { /* unreadable nginx tree: report conflicts as empty */
    if (present) challengePath = false;
  }

  let version = null;
  try {
    version = await resolveContext(deps).version();
  } catch { version = null; }

  return {
    enabled: present,
    setting: config.rejectUnknownDomains === true,
    notice: config.rejectUnknownNotice === true,
    mode,
    conflicts,
    nginxVersion: version ?? null,
    challengePath,
  };
}

// ─── Enable ───────────────────────────────────────────────────────────────────

/**
 * Moves a file, also across filesystems (/etc and the data directory can be
 * different volumes): rename, or on EXDEV copy, verify the bytes, then remove
 * the original. The original is removed only after the copy verified.
 */
/** Whether any interface (loopback included) has an IPv6 address. */
export function hostHasIpv6(interfaces = null) {
  try {
    const all = interfaces ?? os.networkInterfaces();
    return Object.values(all).flat().some((i) => i && (i.family === 'IPv6' || i.family === 6));
  } catch {
    return false;
  }
}

function moveFileSafely(from, to) {
  try {
    renameWithRetry(from, to);
    return;
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
  }
  const bytes = fs.readFileSync(from);
  fs.writeFileSync(to, bytes, { flag: 'wx' });
  if (!fs.readFileSync(to).equals(bytes)) {
    fs.rmSync(to, { force: true });
    throw new Error(`could not verify the copy of ${from}; it was left in place`);
  }
  fs.rmSync(from, { force: true });
}

export async function enableCatchAll(options = {}) {
  const { confirmDisableDistroDefault = false } = options;
  const deps = options?.deps ?? options ?? {};
  let ctx;
  try {
    ctx = resolveContext(deps);
  } catch (error) {
    return {
      ok: false, code: 'config_unavailable', error: error?.message ?? String(error),
      fix: 'Check the data directory and try again.', restored: true,
    };
  }

  const { nginxDir, sslDir, dataDir } = ctx;
  if (!nginxDir || !sslDir) {
    return {
      ok: false, code: 'config_incomplete', error: 'nginxDir and sslDir are not configured.',
      fix: 'Set nginxDir and sslDir in Settings first.', restored: true,
    };
  }

  // 1. Scan for default_server conflicts before changing anything.
  let conflicts;
  try {
    conflicts = scanDefaultServers({ nginxDir });
  } catch (error) {
    return {
      ok: false, code: 'scan_failed', error: error?.message ?? String(error),
      fix: 'Make sure nginxDir exists and is readable, then try again.', restored: true,
    };
  }

  const nonDistro = conflicts.filter((entry) => !entry.distroDefault);
  if (nonDistro.length > 0) {
    const files = [...new Set(nonDistro.map((entry) => entry.file))];
    return {
      ok: false,
      code: 'default_server_conflict',
      conflicts,
      fix: `${ROOT_FIX} Conflicting file(s): ${files.join(', ')}.`,
      restored: true,
    };
  }

  const distroFiles = [...new Set(conflicts.filter((entry) => entry.distroDefault).map((entry) => entry.file))];
  if (distroFiles.length > 0 && !confirmDisableDistroDefault) {
    return {
      ok: false,
      code: 'needs_confirmation',
      file: distroFiles[0],
      conflicts,
      fix: `${distroFiles[0]} is the distribution default site. Retry with confirmDisableDistroDefault: true to back it up and disable it; the original is never deleted.`,
      restored: true,
    };
  }

  let version = null;
  try { version = await ctx.version(); } catch { version = null; }
  const rejectHandshake = nginxSupportsRejectHandshake(version);

  const confDDir = getConfDDir(nginxDir);
  const catchAllPath = path.join(confDDir, CATCHALL_FILENAME);
  const logPath = catchAllLogPath(nginxDir);
  const nginxConfPathName = nginxConfPath(nginxDir);

  // Rollback state.
  let distroRecords = [];
  const restoreSteps = [];
  const restoreFailures = [];
  let nginxConfBefore = null;
  let nginxConfTouched = false;
  let catchAllBefore = null;
  let catchAllTouched = false;
  let newCert = false;
  let certDir = null;
  let certFiles = [];
  let testOutput = '';
  let stopped = false;
  let warnings = [];
  const pendingFiles = () => {
    const files = [catchAllPath];
    if (nginxConfTouched) files.push(nginxConfPathName);
    for (const file of distroFiles) if (!files.includes(file)) files.push(file);
    return files;
  };

  const rollback = () => {
    if (catchAllTouched) {
      try {
        if (catchAllBefore === null) fs.rmSync(catchAllPath, { force: true });
        else writeExact(catchAllPath, catchAllBefore);
      } catch (error) {
        restoreFailures.push({ file: catchAllPath, reason: error?.message ?? String(error) });
      }
    }
    if (nginxConfTouched) {
      try {
        if (nginxConfBefore === null) fs.rmSync(nginxConfPathName, { force: true });
        else writeExact(nginxConfPathName, nginxConfBefore);
      } catch (error) {
        restoreFailures.push({ file: nginxConfPathName, reason: error?.message ?? String(error) });
      }
    }
    for (const step of restoreSteps.slice().reverse()) {
      try {
        const failure = step();
        if (failure) restoreFailures.push(failure);
      } catch (error) {
        restoreFailures.push({ file: 'distribution default site', reason: error?.message ?? String(error) });
      }
    }
    if (newCert && certFiles.length) removeNewCertFiles(certFiles, certDir);
  };

  try {
    // 2. Backup and disable the distribution default site(s), only after
    //    explicit confirmation.
    for (const file of distroFiles) {
      const stat = fs.lstatSync(file);
      const backup = ctx.backup(file, { reason: 'disable-distro-default', dataDir });
      const backupPath = backup?.path ?? null;

      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        fs.unlinkSync(file);
        distroRecords.push({ file, kind: 'symlink', target, where: target, backupPath });
        restoreSteps.push(() => {
          try {
            if (exists(file)) {
              const current = fs.lstatSync(file);
              if (!current.isSymbolicLink()) fs.rmSync(file, { force: true });
            }
            if (!exists(file)) fs.symlinkSync(target, file);
            return null;
          } catch (error) {
            return { file, reason: error?.message ?? String(error) };
          }
        });
      } else {
        const disabledDir = path.join(backupRoot(dataDir), 'disabled');
        fs.mkdirSync(disabledDir, { recursive: true });
        let destination = path.join(disabledDir, path.basename(file));
        if (exists(destination)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          destination = path.join(disabledDir, `${path.basename(file)}-${stamp}-${crypto.randomBytes(2).toString('hex')}`);
        }
        moveFileSafely(file, destination);
        distroRecords.push({ file, kind: 'file', where: destination, backupPath });
        restoreSteps.push(() => {
          try {
            if (!exists(destination)) return { file, reason: 'the moved file is missing from the disabled backup folder' };
            if (exists(file)) fs.rmSync(file, { force: true });
            moveFileSafely(destination, file);
            return null;
          } catch (error) {
            return { file, reason: error?.message ?? String(error) };
          }
        });
      }
    }

    // 3. Snapshot and back up nginx.conf, then add the include and http-level
    //    log_format the catch-all needs.
    nginxConfBefore = readBytesOrNull(nginxConfPathName);
    if (nginxConfBefore !== null) {
      ctx.backup(nginxConfPathName, { reason: 'catchall-http-level', dataDir });
    }
    nginxConfTouched = true;

    // 4. Generate the fallback certificate once when ssl_reject_handshake is
    //    unavailable (nginx < 1.19.4).
    let certPath = null;
    let keyPath = null;
    if (!rejectHandshake) {
      certDir = path.join(sslDir, '_easy-devops-catchall');
      certPath = path.join(certDir, 'cert.pem');
      keyPath = path.join(certDir, 'key.pem');
      const created = ensureSelfSignedCert({ certDir, certPath, keyPath });
      newCert = created.created;
      certFiles = created.created ? [certPath, keyPath] : [];
    }

    // [::] listens only where the host has IPv6: on a host with IPv6 turned
    // off nginx cannot bind them and `nginx -t` would refuse the whole file.
    const ipv6 = typeof deps.ipv6 === 'boolean' ? deps.ipv6 : hostHasIpv6();
    const challengePort = Number(ctx.readConfig()?.acmeChallengePort) || DEFAULT_ACME_CHALLENGE_PORT;
    const { conf, httpLevel } = buildCatchAllConf({
      rejectHandshake,
      certPath,
      keyPath,
      logPath,
      ipv6,
      challengePort,
    });

    if (isWindows) {
      try { fs.mkdirSync(path.dirname(logPath), { recursive: true }); } catch { /* nginx -t will report */ }
    }

    await ensureNginxInclude(nginxDir);

    // 5. Write the catch-all config.
    catchAllBefore = readBytesOrNull(catchAllPath);
    if (catchAllBefore !== null) {
      ctx.backup(catchAllPath, { reason: 'enable-catchall', dataDir });
    }
    fs.mkdirSync(confDDir, { recursive: true });
    catchAllTouched = true;
    // The log_format is http-level. conf.d/*.conf is included INSIDE the http
    // block, so it lives at the top of this file, outside the server blocks:
    // nginx.conf itself is never edited for it, and removing this file removes
    // the format with it.
    fs.writeFileSync(catchAllPath, httpLevel ? `${httpLevel}
${conf}` : conf, 'utf8');

    // 6. Test and reload.
    const testResult = await ctx.test();
    if (!testPassed(testResult)) {
      const error = new Error(describeResult(testResult) || 'nginx -t failed');
      error.stageCode = 'nginx_test_failed';
      error.output = describeResult(testResult);
      throw error;
    }
    testOutput = String(describeResult(testResult) ?? '');
    warnings = Array.isArray(testResult?.warnings) ? testResult.warnings : [];
    const running = await catchAllNginxRunning(deps);
    if (!running) {
      markNginxStopped({ files: pendingFiles(), dataDir });
      stopped = true;
    } else {
      const reloadResult = await ctx.reload();
      if (!reloadPassed(reloadResult)) {
        const error = new Error(describeResult(reloadResult) || 'nginx reload failed');
        error.stageCode = 'nginx_reload_failed';
        error.output = await describeReloadOutput(describeResult(reloadResult), deps);
        throw error;
      }
      markReloadOk({ dataDir });
    }
  } catch (error) {
    const stageCode = error?.stageCode ?? 'enable_failed';

    // D.9: a reload failure keeps the tested configuration and records it as
    // pending; only a failed nginx -t (or a pre-reload error) restores.
    if (stageCode === 'nginx_reload_failed') {
      const output = error?.output ?? describeResult(error) ?? error?.message ?? String(error);
      try {
        markReloadFailed({ detail: String(output ?? ''), files: pendingFiles(), dataDir });
      } catch { /* the reload failure is still reported */ }
      return {
        ok: false,
        code: stageCode,
        error: output,
        output,
        fix: 'The catch-all passed nginx -t but nginx did not take it. Fix the nginx problem shown above, then run `ezz nginx reject-unknown on` again.',
        restored: false,
        ...(restoreFailures.length ? { restoreFailures } : {}),
        pendingApply: { reason: 'reload_failed' },
      };
    }

    rollback();

    if (isPermissionError(error)) {
      const failure = permissionFailure(error);
      return {
        ...failure,
        restored: restoreFailures.length === 0,
        ...(restoreFailures.length ? { restoreFailures } : {}),
      };
    }

    const output = error?.output ?? describeResult(error) ?? error?.message ?? String(error);
    const fix = stageCode === 'nginx_test_failed'
      ? 'Fix the nginx configuration error shown above, then run `ezz nginx reject-unknown on` again.'
      : stageCode === 'nginx_reload_failed'
        ? 'Check nginx (is it running? are Linux permissions configured?) and run `ezz nginx reject-unknown on` again.'
        : ROLLBACK_FIX;
    return {
      ok: false,
      code: stageCode,
      error: output,
      output,
      fix,
      restored: restoreFailures.length === 0,
      ...(restoreFailures.length ? { restoreFailures } : {}),
    };
  }

  // Success: record disabled distro defaults and save the setting.
  writeDisabledRecords(dataDir, distroRecords);
  try {
    const latest = ctx.readConfig() ?? {};
    ctx.writeConfig({ ...latest, rejectUnknownDomains: true, rejectUnknownNotice: false });
  } catch (error) {
    // The file is written and nginx reloaded; report the config save failure.
    return {
      ok: false,
      code: 'config_save_failed',
      error: error?.message ?? String(error),
      fix: 'The catch-all is active but the setting could not be saved. Check the data directory and save it again.',
      enabled: true,
      restored: false,
      output: testOutput,
    };
  }

  return {
    ok: true,
    enabled: true,
    mode: rejectHandshake ? 'reject_handshake' : 'self_signed',
    nginxVersion: version ?? null,
    file: catchAllPath,
    logPath,
    disabledDistroDefaults: distroRecords,
    output: testOutput,
    saved: true,
    applied: !stopped,
    reloaded: !stopped,
    pendingApply: stopped ? { reason: 'nginx_stopped' } : null,
    ...(stopped ? { message: 'Saved; nginx is not running, it will use this when it starts' } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

// ─── Disable ──────────────────────────────────────────────────────────────────

export async function disableCatchAll(options = {}) {
  const deps = options?.deps ?? options ?? {};
  let ctx;
  try {
    ctx = resolveContext(deps);
  } catch (error) {
    return {
      ok: false, code: 'config_unavailable', error: error?.message ?? String(error),
      fix: 'Check the data directory and try again.', restored: true,
    };
  }
  const { nginxDir, dataDir } = ctx;
  if (!nginxDir) {
    return {
      ok: false, code: 'config_incomplete', error: 'nginxDir is not configured.',
      fix: 'Set nginxDir in Settings first.', restored: true,
    };
  }
  const catchAllPath = catchAllPathFor(nginxDir);
  const before = readBytesOrNull(catchAllPath);
  const report = distroReport(dataDir);

  const withReport = (result) => ({
    ...result,
    distroDefault: report
      ? {
        stillDisabled: true,
        file: report.files[0].file,
        kind: report.files[0].kind,
        backup: report.files[0].backupPath,
        where: report.files[0].where,
        files: report.files,
      }
      : null,
    note: report?.note ?? '',
  });

  if (before === null) {
    // Nothing to remove; still make the stored setting false.
    try {
      const latest = ctx.readConfig() ?? {};
      ctx.writeConfig({ ...latest, rejectUnknownDomains: false });
    } catch (error) {
      return withReport({
        ok: false, code: 'config_save_failed', error: error?.message ?? String(error),
        fix: 'Check the data directory and try again.', restored: true,
      });
    }
    return withReport({
      ok: true, removed: false, enabled: false, output: '',
      saved: true, applied: false, reloaded: false, pendingApply: null,
    });
  }

  try {
    ctx.backup(catchAllPath, { reason: 'disable-catchall', dataDir });
  } catch (error) {
    return withReport({
      ok: false,
      code: 'backup_failed',
      error: error?.message ?? String(error),
      fix: 'The catch-all was not removed because its backup could not be written. Check the data directory and try again.',
      restored: true,
    });
  }

  let testOutput = '';
  let stopped = false;
  let warnings = [];
  try {
    fs.rmSync(catchAllPath, { force: true });
    const testResult = await ctx.test();
    if (!testPassed(testResult)) {
      const error = new Error(describeResult(testResult) || 'nginx -t failed');
      error.stageCode = 'nginx_test_failed';
      error.output = describeResult(testResult);
      throw error;
    }
    testOutput = String(describeResult(testResult) ?? '');
    warnings = Array.isArray(testResult?.warnings) ? testResult.warnings : [];
    const running = await catchAllNginxRunning(deps);
    if (!running) {
      markNginxStopped({ files: [catchAllPath], dataDir });
      stopped = true;
    } else {
      const reloadResult = await ctx.reload();
      if (!reloadPassed(reloadResult)) {
        const error = new Error(describeResult(reloadResult) || 'nginx reload failed');
        error.stageCode = 'nginx_reload_failed';
        error.output = await describeReloadOutput(describeResult(reloadResult), deps);
        throw error;
      }
      markReloadOk({ dataDir });
    }
  } catch (error) {
    const stageCode = error?.stageCode ?? 'disable_failed';
    const output = error?.output ?? describeResult(error) ?? error?.message ?? String(error);

    // D.9: a reload failure keeps the removed catch-all and marks it pending.
    if (stageCode === 'nginx_reload_failed') {
      try {
        markReloadFailed({ detail: String(output ?? ''), files: [catchAllPath], dataDir });
      } catch { /* the reload failure is still reported */ }
      return withReport({
        ok: false,
        code: stageCode,
        error: output,
        output,
        fix: 'The catch-all passed nginx -t but nginx did not take the removal. Fix the nginx problem shown above and try again.',
        restored: false,
        pendingApply: { reason: 'reload_failed' },
      });
    }

    // Restore the catch-all byte for byte; a failed test never reloads.
    let restoreOk = true;
    try {
      writeExact(catchAllPath, before);
    } catch {
      restoreOk = false;
    }
    const restoreFailures = restoreOk ? [] : [{ file: catchAllPath, reason: 'could not restore the previous catch-all file' }];
    if (isPermissionError(error)) {
      return withReport({
        ...permissionFailure(error),
        restored: restoreOk,
        ...(restoreFailures.length ? { restoreFailures } : {}),
      });
    }
    return withReport({
      ok: false,
      code: stageCode,
      error: output,
      output,
      fix: 'The catch-all was restored. Fix the nginx problem shown above and try again.',
      restored: restoreOk,
      ...(restoreFailures.length ? { restoreFailures } : {}),
    });
  }

  try {
    const latest = ctx.readConfig() ?? {};
    ctx.writeConfig({ ...latest, rejectUnknownDomains: false });
  } catch (error) {
    return withReport({
      ok: false,
      code: 'config_save_failed',
      error: error?.message ?? String(error),
      fix: 'The catch-all was removed but the setting could not be saved. Check the data directory and save it again.',
      enabled: false,
      restored: false,
      output: testOutput,
    });
  }

  return withReport({
    ok: true,
    removed: true,
    enabled: false,
    output: testOutput,
    saved: true,
    applied: !stopped,
    reloaded: !stopped,
    pendingApply: stopped ? { reason: 'nginx_stopped' } : null,
    ...(stopped ? { message: 'Saved; nginx is not running, it will use this when it starts' } : {}),
    ...(warnings.length ? { warnings } : {}),
  });
}

// ─── Once-per-version upgrade (D.11) ─────────────────────────────────────────

/**
 * Regenerates an existing catch-all file that predates the ACME challenge
 * location. Backup -> write -> one `nginx -t` -> reload; a failed test restores
 * the old bytes, a failed reload keeps the tested file and writes the pending
 * marker (D.9). Never deletes anything.
 *
 * @param {{ deps?: Object }} [options]
 * @returns {Promise<{ ok: boolean, status: 'done'|'skipped'|'failed', regenerated?: boolean,
 *   reason?: string, error?: string, restored?: boolean, output?: string,
 *   reloaded?: boolean, applied?: boolean, pendingApply?: Object|null, file?: string }>}
 */
export async function upgradeCatchAllConfig(options = {}) {
  const deps = options?.deps ?? options ?? {};
  let ctx;
  try {
    ctx = resolveContext(deps);
  } catch (error) {
    return { ok: false, status: 'failed', error: error?.message ?? String(error), reason: 'config unavailable' };
  }
  const { nginxDir, sslDir, dataDir } = ctx;
  if (!nginxDir || !sslDir) {
    return { ok: false, status: 'failed', error: 'nginxDir and sslDir are not configured.', reason: 'config incomplete' };
  }
  const catchAllPath = catchAllPathFor(nginxDir);
  let beforeBytes = null;
  try {
    beforeBytes = readBytesOrNull(catchAllPath);
  } catch (error) {
    return { ok: false, status: 'failed', error: error?.message ?? String(error), reason: 'could not read catch-all' };
  }
  if (beforeBytes === null) {
    return { ok: true, status: 'skipped', regenerated: false, reason: 'no catch-all', file: catchAllPath };
  }
  const beforeText = beforeBytes.toString('utf8');
  if (hasChallengeLocation(beforeText)) {
    return { ok: true, status: 'skipped', regenerated: false, reason: 'already current', file: catchAllPath };
  }

  let version = null;
  try { version = await ctx.version(); } catch { version = null; }
  const rejectHandshake = nginxSupportsRejectHandshake(version);
  let certPath = null;
  let keyPath = null;
  let certDir = null;
  let certFiles = [];
  let newCert = false;
  if (!rejectHandshake) {
    certDir = path.join(sslDir, '_easy-devops-catchall');
    certPath = path.join(certDir, 'cert.pem');
    keyPath = path.join(certDir, 'key.pem');
    try {
      const created = ensureSelfSignedCert({ certDir, certPath, keyPath });
      newCert = created.created;
      certFiles = created.created ? [certPath, keyPath] : [];
    } catch (error) {
      return {
        ok: false, status: 'failed', error: error?.message ?? String(error),
        reason: 'could not prepare the catch-all certificate',
      };
    }
  }

  let nextText;
  try {
    const ipv6 = typeof deps.ipv6 === 'boolean' ? deps.ipv6 : hostHasIpv6();
    const challengePort = Number(ctx.readConfig()?.acmeChallengePort) || DEFAULT_ACME_CHALLENGE_PORT;
    const logPath = catchAllLogPath(nginxDir);
    const { conf, httpLevel } = buildCatchAllConf({
      rejectHandshake,
      certPath,
      keyPath,
      logPath,
      ipv6,
      challengePort,
    });
    nextText = httpLevel ? `${httpLevel}\n${conf}` : conf;
  } catch (error) {
    return {
      ok: false, status: 'failed', error: error?.message ?? String(error),
      reason: 'could not build the catch-all config',
    };
  }

  try {
    ctx.backup(catchAllPath, { reason: 'upgrade-catchall', dataDir });
  } catch (error) {
    if (newCert && certFiles.length) removeNewCertFiles(certFiles, certDir);
    return {
      ok: false, status: 'failed', error: error?.message ?? String(error),
      reason: 'backup failed',
    };
  }

  try {
    fs.writeFileSync(catchAllPath, nextText, 'utf8');
  } catch (error) {
    if (newCert && certFiles.length) removeNewCertFiles(certFiles, certDir);
    return {
      ok: false, status: 'failed', error: error?.message ?? String(error),
      reason: 'could not write the catch-all',
    };
  }

  const testResult = await ctx.test();
  if (!testPassed(testResult)) {
    const output = String(describeResult(testResult) ?? '');
    try {
      writeExact(catchAllPath, beforeBytes);
    } catch (error) {
      return {
        ok: false, status: 'failed', error: output || 'nginx -t failed',
        reason: `nginx -t failed and the old file could not be restored: ${error?.message ?? error}`,
        restored: false, output, testFailed: true, file: catchAllPath,
      };
    }
    if (newCert && certFiles.length) removeNewCertFiles(certFiles, certDir);
    return {
      ok: false,
      status: 'failed',
      error: `nginx -t failed: ${output || '(no output)'}`,
      reason: `nginx -t failed: ${output || '(no output)'}`,
      restored: true,
      output,
      testFailed: true,
      file: catchAllPath,
    };
  }
  const testOutput = String(describeResult(testResult) ?? '');
  const warnings = Array.isArray(testResult?.warnings) ? testResult.warnings : [];

  const running = await catchAllNginxRunning(deps);
  if (!running) {
    try {
      markNginxStopped({ files: [catchAllPath], dataDir });
    } catch { /* daemon start never fails on a marker */ }
    return {
      ok: true,
      status: 'done',
      regenerated: true,
      applied: false,
      reloaded: false,
      pendingApply: { reason: 'nginx_stopped' },
      output: testOutput,
      file: catchAllPath,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  const reloadResult = await ctx.reload();
  if (!reloadPassed(reloadResult)) {
    const output = await describeReloadOutput(describeResult(reloadResult), deps);
    try {
      markReloadFailed({ detail: String(output ?? ''), files: [catchAllPath], dataDir });
    } catch { /* daemon start never fails on a marker */ }
    return {
      ok: false,
      status: 'failed',
      error: `nginx reload failed: ${String(output ?? '').split('\n')[0]}`,
      reason: `nginx reload failed: ${String(output ?? '').split('\n')[0]}`,
      restored: false,
      output,
      reloaded: false,
      applied: false,
      pendingApply: { reason: 'reload_failed' },
      file: catchAllPath,
    };
  }

  try { markReloadOk({ dataDir }); } catch { /* clearing never fails */ }
  return {
    ok: true,
    status: 'done',
    regenerated: true,
    applied: true,
    reloaded: true,
    pendingApply: null,
    output: testOutput,
    file: catchAllPath,
    ...(warnings.length ? { warnings } : {}),
  };
}

// ─── New-install wiring ──────────────────────────────────────────────────────

/**
 * Called after the first domain config is written. It only enables the
 * catch-all when the setting is on, the file is missing and there is no
 * default_server conflict. A conflict leaves it off and sets the notice; it
 * never asks for confirmation (the caller has no UI).
 */
export async function ensureCatchAllForNewInstall(options = {}) {
  const deps = options?.deps ?? options ?? {};
  try {
    const ctx = resolveContext(deps);
    const config = ctx.readConfig() ?? {};
    if (config.rejectUnknownDomains !== true) {
      return { ok: false, skipped: true, reason: 'disabled', restored: true };
    }
    if (!ctx.nginxDir) {
      return { ok: false, skipped: true, reason: 'nginxDir_missing', restored: true };
    }
    const catchAllPath = catchAllPathFor(ctx.nginxDir);
    if (exists(catchAllPath)) {
      return { ok: true, alreadyEnabled: true, enabled: true };
    }

    const conflicts = scanDefaultServers({ nginxDir: ctx.nginxDir });
    if (conflicts.length > 0) {
      const nonDistro = conflicts.filter((entry) => !entry.distroDefault);
      const code = nonDistro.length > 0 ? 'default_server_conflict' : 'needs_confirmation';
      const latest = ctx.readConfig() ?? {};
      ctx.writeConfig({ ...latest, rejectUnknownNotice: true });
      return {
        ok: false,
        code,
        conflicts,
        file: conflicts[0].file,
        notice: true,
        fix: nonDistro.length > 0
          ? `${ROOT_FIX} Conflicting file(s): ${[...new Set(nonDistro.map((entry) => entry.file))].join(', ')}.`
          : `${conflicts[0].file} is the distribution default site; confirm disabling it from Nginx settings.`,
        restored: true,
      };
    }

    const result = await enableCatchAll({ confirmDisableDistroDefault: false, deps });
    if (!result.ok && (result.code === 'default_server_conflict' || result.code === 'needs_confirmation')) {
      try {
        const latest = ctx.readConfig() ?? {};
        ctx.writeConfig({ ...latest, rejectUnknownNotice: true });
      } catch { /* best effort */ }
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      code: 'ensure_failed',
      error: error?.message ?? String(error),
      fix: 'Enable "Reject unknown domains" from Nginx settings after checking the nginx configuration.',
      restored: true,
    };
  }
}

// ─── Unknown hosts ────────────────────────────────────────────────────────────

function parseNginxTime(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s+([+-]\d{2}:?\d{2})$/.exec(value.trim());
  if (match) {
    const months = {
      Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
      Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
    };
    const month = months[match[2][0].toUpperCase() + match[2].slice(1).toLowerCase()];
    if (month !== undefined) {
      const zone = match[7].includes(':') ? match[7] : `${match[7].slice(0, 3)}:${match[7].slice(3)}`;
      const iso = `${match[3]}-${String(month + 1).padStart(2, '0')}-${String(match[1]).padStart(2, '0')}`
        + `T${match[4]}:${match[5]}:${match[6]}${zone}`;
      const date = new Date(iso);
      if (!Number.isNaN(date.getTime())) return date;
    }
  }
  const fallback = new Date(value);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function parseHostField(line) {
  const quoted = /(?:^|\s)host="([^"]*)"/.exec(line);
  if (quoted) return quoted[1];
  const bare = /(?:^|\s)host=([^\s"]+)/.exec(line);
  if (bare) return bare[1];
  return null;
}

function normalizeHost(value) {
  let host = String(value).trim().toLowerCase();
  if (!host) return '';
  if (/^\[[^\]]+\](?::\d+)?$/.test(host)) host = host.replace(/:\d+$/, '');
  else if (/^[^:]+:\d+$/.test(host)) host = host.replace(/:\d+$/, '');
  const trailing = host.replace(/\.+$/, '');
  return trailing.toLowerCase();
}

function readBoundedTail(file, maxBytes) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) {
    const error = new Error('not a regular file');
    error.code = 'not_file';
    throw error;
  }
  if (stat.size === 0) return { text: '', bytesRead: 0, startsMidFile: false };
  const size = Math.min(stat.size, maxBytes);
  const start = stat.size - size;
  const buffer = Buffer.allocUnsafe(size);
  const fd = fs.openSync(file, 'r');
  let offset = 0;
  try {
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, start + offset);
      if (!read) break;
      offset += read;
    }
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
  return {
    text: buffer.subarray(0, offset).toString('utf8'),
    bytesRead: offset,
    startsMidFile: start > 0,
  };
}

export async function unknownHostsSeen(options = {}) {
  try {
    const deps = options?.deps ?? {};
    let days = Number(options?.days ?? deps.days ?? 7);
    if (!Number.isFinite(days) || days <= 0) days = 7;

    const ctx = resolveContext(deps);
    const nginxDir = ctx.nginxDir;

    // Managed domain names are excluded from the result.
    const managed = new Set();
    try {
      let domains = null;
      if (Array.isArray(deps.domains)) domains = deps.domains;
      else if (typeof deps.getDomains === 'function') domains = deps.getDomains();
      else {
        const mod = await import('./domains-db.js');
        domains = mod.getDomains();
      }
      for (const domain of Array.isArray(domains) ? domains : []) {
        const name = typeof domain === 'string' ? domain : domain?.name;
        if (!name) continue;
        const normalized = normalizeHost(name);
        if (normalized) managed.add(normalized);
        if (typeof domain === 'object' && domain?.www === true) {
          managed.add(`www.${normalized}`);
        }
      }
    } catch { /* no managed list available: still best effort */ }

    const candidates = [];
    const addCandidate = (file) => {
      if (typeof file !== 'string' || !file) return;
      const key = path.resolve(file);
      if (candidates.some((entry) => path.resolve(entry) === key)) return;
      candidates.push(file);
    };
    if (Array.isArray(deps.logPaths)) {
      for (const file of deps.logPaths) addCandidate(file);
    } else if (typeof deps.logPaths === 'string') {
      addCandidate(deps.logPaths);
    } else if (Array.isArray(deps.accessLogPaths)) {
      for (const file of deps.accessLogPaths) addCandidate(file);
    } else if (nginxDir) {
      addCandidate(catchAllLogPath(nginxDir));
      try { addCandidate(nginxLogPath(nginxDir, 'access')); } catch { /* no default path */ }
    }

    const cutoff = Date.now() - days * 86_400_000;
    let budget = MAX_TOTAL_LOG_BYTES;
    const sourcesRead = [];
    const unreadable = [];
    const stats = new Map();

    for (const file of candidates) {
      if (budget <= 0) break;
      try {
        const { text, bytesRead, startsMidFile } = readBoundedTail(file, budget);
        budget -= bytesRead;
        sourcesRead.push(file);
        const lines = text.split(/\r?\n/);
        if (startsMidFile && lines.length > 0) lines.shift();
        for (const line of lines) {
          if (!line) continue;
          const rawHost = parseHostField(line);
          if (rawHost === null) continue;
          const host = normalizeHost(rawHost);
          if (!host || host === '-' || host === '_') continue;

          let seenMs = null;
          const timeMatch = /\[([^\]]+)\]/.exec(line);
          if (timeMatch) {
            const parsed = parseNginxTime(timeMatch[1]);
            if (parsed) seenMs = parsed.getTime();
          }
          if (seenMs !== null && seenMs < cutoff) continue;
          if (managed.has(host)) continue;

          const entry = stats.get(host) ?? { host, count: 0, lastSeenMs: null };
          entry.count += 1;
          if (seenMs !== null && (entry.lastSeenMs === null || seenMs > entry.lastSeenMs)) {
            entry.lastSeenMs = seenMs;
          }
          stats.set(host, entry);
        }
      } catch (error) {
        unreadable.push({ file, code: error?.code ?? 'unreadable' });
      }
    }

    const hosts = [...stats.values()]
      .map((entry) => ({
        host: entry.host,
        count: entry.count,
        lastSeen: entry.lastSeenMs === null ? null : new Date(entry.lastSeenMs).toISOString(),
      }))
      .sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));

    let note = '';
    if (sourcesRead.length === 0) {
      const why = unreadable.length
        ? ` (${unreadable.map((entry) => `${path.basename(entry.file)}: ${entry.code}`).join(', ')})`
        : '';
      note = `No nginx access log could be read${why}. nginx's log format does not record host names; `
        + 'turn the option on to see rejected names ("Reject unknown domains" logs them to easy-devops-unknown.log).';
    } else if (hosts.length === 0) {
      note = "No unknown hosts were seen in the logs that were read. If the catch-all is off, nginx's log format does not record host names; "
        + 'turn the option on to see rejected names ("Reject unknown domains").';
    }

    return {
      hosts,
      source: sourcesRead.join(', '),
      note,
    };
  } catch (error) {
    return {
      hosts: [],
      source: '',
      note: `Could not inspect nginx logs (${error?.message ?? String(error)}). nginx's log format does not record host names; `
        + 'turn the option on to see rejected names ("Reject unknown domains").',
    };
  }
}

// ─── Misc ─────────────────────────────────────────────────────────────────────

function describeResult(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  return result.output ?? result.error ?? result.stderr ?? result.stdout ?? '';
}
