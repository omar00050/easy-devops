import fs from 'fs/promises';
import path from 'path';
import { run } from './shell.js';
import { loadConfig } from './config.js';
import {
  ensureNginxInclude,
  getConfDDir,
  confStatus,
  deployHookPortFor,
} from './nginx-conf-generator.js';
import {
  isWindows,
  getNginxExe,
  nginxTestCmd,
  nginxServiceReloadCmd,
  nginxIsRunningCmd,
  isNginxRunning,
  combineOutput,
  isNginxTestOk,
  nginxLogPath,
  powerShellLiteral,
} from './platform.js';
import { completeLogLines, readBoundedTailSync } from './service/logTail.js';
import { backupFile, listBackups, readBackup, writeExact, snapshotFiles } from './nginxBackups.js';
import { unifiedDiff } from './textDiff.js';
import { setPendingApply, clearPendingApply, reloadFailureMeansNginxStopped } from './nginx-pending.js';
import {
  runNginxControl,
  describeNginxAccessDenied,
  describeNginxAccessDeniedFor,
  resolveNginxOwnerForDiagnosis,
} from './nginx-owner.js';

// ─── Error Types ──────────────────────────────────────────────────────────────

export class NginxNotFoundError extends Error { }

export class NginxConfigError extends Error {
  constructor(output) {
    super(output);
    this.output = output;
  }
}

export class InvalidFilenameError extends Error { }

/** Each stream capture and nginx log read has a hard, exported byte budget. */
export const NGINX_LOG_TAIL_MAX_BYTES = 1024 * 1024;
export const NGINX_LOG_TAIL_CHUNK_BYTES = 64 * 1024;
export const NGINX_LOG_MAX_LINES = 5000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function clampLogLines(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 100;
  return Math.max(1, Math.min(NGINX_LOG_MAX_LINES, Math.trunc(parsed)));
}

function tailHasEnoughLines(text, requested, startsMidFile) {
  const parts = text.split('\n');

  // The first entry can be the tail of a line that began before the bounded
  // read. Exclude it so every count represents a complete line.
  if (startsMidFile && parts.length > 0) parts.shift();
  return parts.filter(Boolean).length >= requested;
}

function readErrorTail(file, lines) {
  try {
    return completeLogLines(readBoundedTailSync(file), lines).join('\n');
  } catch {
    return '';
  }
}

async function readBoundedLogTail(handle, size, requested) {
  const truncated = size > NGINX_LOG_TAIL_MAX_BYTES;
  const contentBudget = truncated
    ? NGINX_LOG_TAIL_MAX_BYTES - 1
    : NGINX_LOG_TAIL_MAX_BYTES;
  const floor = Math.max(0, size - contentBudget);
  let end = size;
  let bytes = 0;
  const chunks = [];

  while (end > floor) {
    const start = Math.max(floor, end - NGINX_LOG_TAIL_CHUNK_BYTES);
    const buffer = Buffer.allocUnsafe(end - start);
    let offset = 0;

    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        start + offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    if (offset === 0) break;
    chunks.unshift(buffer.subarray(0, offset));
    bytes += offset;
    end = start;

    const text = Buffer.concat(chunks, bytes).toString('utf8');
    if (end === 0 || tailHasEnoughLines(text, requested, end > 0)) break;
  }

  const text = Buffer.concat(chunks, bytes).toString('utf8');
  const parts = text.split('\n');

  if (end > 0) {
    // The byte immediately before the bounded window tells us whether the
    // first entry is a complete line or the tail of an older one.
    const boundary = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(boundary, 0, 1, end - 1);
    if (bytesRead !== 1 || boundary[0] !== 0x0a) parts.shift();
  }

  return parts.filter(Boolean).slice(-requested);
}

function getNginxDir() {
  const { nginxDir } = loadConfig();
  return nginxDir;
}

export function validateFilename(filename) {
  if (
    filename.includes('..') ||
    filename.startsWith('/') ||
    /^[A-Za-z]:[/\\]/.test(filename)
  ) {
    throw new InvalidFilenameError('Invalid filename');
  }
  const nginxDir = getNginxDir();
  const confDir = getConfDDir(nginxDir);
  const resolved = path.resolve(path.join(confDir, filename));
  if (!resolved.startsWith(path.resolve(confDir))) {
    throw new InvalidFilenameError('Invalid filename');
  }
}

function extractWarnings(output) {
  return String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\[warn\]/i.test(line));
}

function normalizeTestResult(result) {
  let base;
  if (result && typeof result === 'object') {
    if (typeof result.ok === 'boolean') {
      base = { ok: result.ok, output: String(result.output ?? '') };
    } else if (typeof result.success === 'boolean' || 'stdout' in result || 'stderr' in result) {
      base = { ok: isNginxTestOk(result), output: combineOutput(result) };
    } else {
      base = { ok: Boolean(result), output: '' };
    }
  } else {
    base = { ok: Boolean(result), output: '' };
  }
  return { ...base, warnings: extractWarnings(base.output) };
}

function normalizeReloadResult(result) {
  let base;
  if (result && typeof result === 'object') {
    if (typeof result.ok === 'boolean') {
      base = { ok: result.ok, output: String(result.output ?? '') };
    } else if (typeof result.success === 'boolean') {
      base = {
        ok: result.success,
        output: String(result.output ?? combineOutput(result)),
      };
    } else {
      base = { ok: Boolean(result), output: '' };
    }
  } else {
    base = { ok: Boolean(result), output: '' };
  }
  return { ...base, warnings: extractWarnings(base.output) };
}

async function rewriteReloadAccessDenied(output, deps = {}) {
  const text = String(output ?? '');
  if (!/Access is denied|OpenEvent\(.*\) failed/i.test(text)) return text;
  if (/is owned by .*not the Easy DevOps service/.test(text) && /one-click owner fix/.test(text)) return text;
  let owner = deps?.owner ?? deps?.nginxOwner ?? null;
  if (owner === null || owner === undefined) {
    try { owner = await resolveNginxOwnerForDiagnosis({ deps }); } catch { owner = null; }
  }
  return await describeNginxAccessDeniedFor(text, { deps, owner })
    ?? describeNginxAccessDenied(text, owner)
    ?? text;
}

async function finishReloadResult(normalized, deps = {}) {
  let result = normalized;
  if (!result.ok) {
    const rewritten = await rewriteReloadAccessDenied(result.output, deps);
    if (rewritten !== result.output) result = { ...result, output: rewritten, accessDenied: true };
    return { ...result, warnings: extractWarnings(result.output) };
  }
  try { clearPendingApply({ dataDir: deps?.dataDir }); } catch { /* clearing never fails a reload */ }
  return { ...result, warnings: extractWarnings(result.output) };
}

/**
 * Runs `nginx -t` for a prefix. `deps.test` (or `deps.run`) is injectable so
 * tests can drive every accept/reject branch without a real nginx.
 * @returns {Promise<{ ok: boolean, output: string, warnings: string[] }>}
 */
export async function runNginxTest(nginxDir, deps = {}) {
  const routed = await runNginxControl('test', { deps });
  if (routed) {
    const normalized = normalizeTestResult(routed);
    return {
      ...normalized,
      ...(routed.code ? { code: routed.code } : {}),
      ...(routed.fix ? { fix: routed.fix } : {}),
    };
  }
  if (typeof deps?.test === 'function') {
    return normalizeTestResult(await deps.test(nginxDir, deps));
  }
  const runner = typeof deps?.run === 'function' ? deps.run : run;
  const cmd = isWindows ? nginxTestCmd(nginxDir) : `${await findNginxPath(runner)} -t`;
  const result = await runner(cmd, { cwd: nginxDir });
  const rawOutput = combineOutput(result);
  const output = !isWindows && isSudoPermissionError(result) ? SUDO_PERMISSION_MSG : rawOutput;
  // One rule for "valid config, tested without root": platform.isNginxTestOk.
  // An inline copy here still failed on nginx 1.26's `[emerg] open() "/run/nginx.pid"`
  // and made every dashboard domain write a 403 (1.4.20 real Linux test).
  const ok = result?.success === true || (!isWindows && isNginxTestOk(result));
  return { ok, output, warnings: extractWarnings(output) };
}

/**
 * Reloads nginx through the existing reload() path. `deps.reload` is injectable
 * for tests.
 * @returns {Promise<{ ok: boolean, output: string, warnings: string[] }>}
 */
export async function runNginxReload(nginxDir, deps = {}) {
  const routed = await runNginxControl('reload', { deps });
  if (routed) return finishReloadResult(normalizeReloadResult(routed), deps);
  if (typeof deps?.reload === 'function') {
    return finishReloadResult(normalizeReloadResult(await deps.reload(nginxDir, deps)), deps);
  }
  if (typeof deps?.run === 'function') {
    const result = await deps.run(nginxServiceReloadCmd(nginxDir), { cwd: nginxDir });
    return finishReloadResult(normalizeReloadResult(result), deps);
  }
  return finishReloadResult(normalizeReloadResult(await reload(deps)), deps);
}

function backupOptions(reason, deps = {}) {
  const options = { reason };
  if (deps?.dataDir !== undefined) options.dataDir = deps.dataDir;
  if (deps?.fsApi !== undefined) options.fsApi = deps.fsApi;
  if (deps?.now !== undefined) options.now = deps.now;
  return options;
}

function restoreSnapshot(snapshot) {
  try {
    return snapshot.restore();
  } catch {
    return { ok: false, failed: [] };
  }
}

function reloadFailureMessage(confPath, testOutput, reloadResult, restoreResult, recheck, again) {
  return [
    `nginx accepted the configuration in ${confPath} but the reload failed.`,
    restoreResult.ok
      ? 'The previous version was restored, tested and reloaded again.'
      : 'WARNING: the previous version could not be fully restored; check the file by hand.',
    `Configuration test output:\n${testOutput || '(no output)'}`,
    `Reload failure:\n${reloadResult.output || '(no output)'}`,
    `Config test after restoring: ${recheck.ok ? 'ok' : 'FAILED'}${recheck.output ? `\n${recheck.output}` : ''}`,
    `Reload after restoring: ${again.ok ? 'ok' : 'FAILED'}${again.output ? `\n${again.output}` : ''}`,
    'Check nginx, run `nginx -t`, then reload nginx again.',
  ].join('\n');
}

const SUDO_PERMISSION_MSG = 'Linux permissions not configured. Open Settings → Setup Linux Permissions.';

function isSudoPermissionError(result) {
  const output = (result.stderr || result.stdout || '');
  return (
    output.includes('password is required') ||
    output.includes('a terminal is required') ||
    output.includes('sudo:')
  );
}

async function findNginxPath(runner = run) {
  const result = await runner('which nginx');
  if (result.success && result.stdout.trim()) {
    return result.stdout.trim().split('\n')[0].trim();
  }
  throw new Error('nginx binary not found');
}

/** Checks if nginx is installed and throws NginxNotFoundError if not. */
async function assertNginxInstalled(nginxExe, runner = run) {
  const versionResult = await runner(`${nginxExe} -v`);
  if (!versionResult.success && !versionResult.stderr.includes('nginx/')) {
    throw new NginxNotFoundError('nginx binary not found');
  }
}

async function nginxRunningForDeps(deps = {}) {
  const source = deps?.nginxRunning;
  if (typeof source === 'function') {
    try {
      const value = await source(deps);
      if (value === undefined || value === null) return true;
      return Boolean(value);
    } catch {
      return true;
    }
  }
  if (source !== undefined && source !== null) return Boolean(source);
  if (process.env.EZ_TEST === '1' && typeof deps?.run !== 'function') return true;
  try {
    const runner = typeof deps?.run === 'function' ? deps.run : run;
    const result = await runner(nginxIsRunningCmd());
    return Boolean(isNginxRunning(result));
  } catch {
    return true;
  }
}

function routedResult(routed) {
  return {
    success: routed.ok === true,
    output: routed.output,
    ...(routed.code ? { code: routed.code } : {}),
    ...(routed.fix ? { fix: routed.fix } : {}),
  };
}

// ─── US1: Status ──────────────────────────────────────────────────────────────

export async function getStatus() {
  const nginxDir = getNginxDir();
  const nginxExe = getNginxExe(nginxDir);
  const versionResult = await run(`${nginxExe} -v`);

  if (!versionResult.success && !versionResult.stderr.includes('nginx/')) {
    throw new NginxNotFoundError('nginx binary not found');
  }

  const versionMatch = versionResult.stderr.match(/nginx\/[\d.]+/);
  const version = versionMatch ? versionMatch[0] : null;

  let running = false;
  let pid = null;

  if (isWindows) {
    const result = await run('tasklist /FI "IMAGENAME eq nginx.exe" /NH');
    const output = combineOutput(result);
    running = output.toLowerCase().includes('nginx.exe');
    if (running) {
      const match = output.match(/nginx\.exe\s+(\d+)/i);
      pid = match ? parseInt(match[1], 10) : null;
    }
  } else {
    const result = await run('pgrep -x nginx');
    running = result.success && result.stdout.trim().length > 0;
    if (running) {
      const firstLine = result.stdout.trim().split('\n')[0];
      pid = firstLine ? parseInt(firstLine, 10) : null;
    }
  }

  return { running, version, pid };
}

// ─── US2: Control ─────────────────────────────────────────────────────────────

export async function reload(deps = {}) {
  const routed = await runNginxControl('reload', { deps });
  if (routed) {
    const result = routedResult(routed);
    if (result.success) {
      try { clearPendingApply({ dataDir: deps?.dataDir }); } catch { /* clearing never fails a reload */ }
    } else {
      result.output = await rewriteReloadAccessDenied(result.output, deps);
    }
    const warnings = extractWarnings(result.output);
    return { ...result, ...(warnings.length ? { warnings } : {}) };
  }
  const nginxDir = getNginxDir();
  const nginxExe = getNginxExe(nginxDir);
  const runner = typeof deps?.run === 'function' ? deps.run : run;
  await assertNginxInstalled(nginxExe, runner);

  const result = isWindows
    ? await runner(`${nginxExe} -s reload`, { cwd: nginxDir, timeout: 15000 })
    : await runner('sudo -n /usr/bin/systemctl reload nginx');
  if (!result.success && !isWindows && isSudoPermissionError(result)) {
    return { success: false, output: SUDO_PERMISSION_MSG };
  }
  let output = combineOutput(result) || '';
  if (!result.success) {
    output = await rewriteReloadAccessDenied(output, deps);
  } else {
    try { clearPendingApply({ dataDir: deps?.dataDir }); } catch { /* clearing never fails a reload */ }
  }
  return { success: result.success, output };
}

export async function restart(deps = {}) {
  const routed = await runNginxControl('restart', { deps });
  if (routed) return routedResult(routed);
  const nginxDir = getNginxDir();
  const nginxExe = getNginxExe(nginxDir);
  const runner = typeof deps?.run === 'function' ? deps.run : run;
  await assertNginxInstalled(nginxExe, runner);

  if (isWindows) {
    const stopResult = await runner('taskkill /f /IM nginx.exe');
    await new Promise(resolve => setTimeout(resolve, 2000));
    const startResult = await runner(nginxExe, { cwd: nginxDir, timeout: 15000 });
    const output = [combineOutput(stopResult), combineOutput(startResult)]
      .filter(Boolean)
      .join('\n')
      .trim();
    return { success: startResult.success, output };
  }

  const result = await runner('sudo -n /usr/bin/systemctl restart nginx');
  if (!result.success && isSudoPermissionError(result)) {
    return { success: false, output: SUDO_PERMISSION_MSG };
  }
  return { success: result.success, output: combineOutput(result) || '' };
}

export async function start(deps = {}) {
  const routed = await runNginxControl('start', { deps });
  if (routed) return routedResult(routed);
  const nginxDir = getNginxDir();
  const nginxExe = getNginxExe(nginxDir);
  const runner = typeof deps?.run === 'function' ? deps.run : run;
  await assertNginxInstalled(nginxExe, runner);

  // Ensure required directories exist on Windows
  if (isWindows) {
    await fs.mkdir(path.join(nginxDir, 'logs'), { recursive: true });
    await fs.mkdir(path.join(nginxDir, 'temp'), { recursive: true });
  }

  // Test config before starting
  await ensureNginxInclude(nginxDir);
  const nginxPath = isWindows ? null : await findNginxPath(runner);
  const testResult = isWindows
    ? await runner(nginxTestCmd(nginxDir), { cwd: nginxDir })
    : await runner(`${nginxPath} -t`);
  if (!isNginxTestOk(testResult)) {
    return {
      success: false,
      output: !isWindows && isSudoPermissionError(testResult) ? SUDO_PERMISSION_MSG : combineOutput(testResult),
    };
  }

  // Start nginx
  if (isWindows) {
    const confPath = path.join(nginxDir, 'conf', 'nginx.conf');
    const startCmd = `Start-Process -FilePath ${powerShellLiteral(path.join(nginxDir, 'nginx.exe'))} -ArgumentList @('-c', ${powerShellLiteral(confPath)}) -WorkingDirectory ${powerShellLiteral(nginxDir)} -WindowStyle Hidden`;
    await runner(startCmd, { cwd: nginxDir, timeout: 10000 });
  } else {
    const result = await runner('sudo -n /usr/bin/systemctl start nginx');
    if (!result.success) {
      return { success: false, output: isSudoPermissionError(result) ? SUDO_PERMISSION_MSG : combineOutput(result) || '' };
    }
  }

  // Wait briefly then verify nginx is running
  await new Promise(r => setTimeout(r, 1500));

  let running = false;
  if (isWindows) {
    const check = await runner('tasklist /FI "IMAGENAME eq nginx.exe" /NH');
    running = check.success && check.stdout.toLowerCase().includes('nginx.exe');
  } else {
    const check = await runner('systemctl is-active nginx');
    running = check.stdout.trim() === 'active';
  }

  if (running) {
    return { success: true, output: 'nginx started successfully' };
  }

  // Didn't start — surface error log
  const logPath = nginxLogPath(nginxDir, 'error');
  const logTail = readErrorTail(logPath, 20);

  return {
    success: false,
    output: 'nginx did not start\n\n' + (logTail || '(no error log)'),
  };
}

export async function stop(deps = {}) {
  const routed = await runNginxControl('stop', { deps });
  if (routed) return routedResult(routed);
  const nginxDir = getNginxDir();
  const nginxExe = getNginxExe(nginxDir);
  const runner = typeof deps?.run === 'function' ? deps.run : run;
  await assertNginxInstalled(nginxExe, runner);

  const result = isWindows
    ? await runner('taskkill /f /IM nginx.exe')
    : await runner('sudo -n /usr/bin/systemctl stop nginx');

  if (!result.success && !isWindows && isSudoPermissionError(result)) {
    return { success: false, output: SUDO_PERMISSION_MSG };
  }
  return { success: result.success, output: combineOutput(result) || 'nginx stopped' };
}

// ─── US3: Test Config ─────────────────────────────────────────────────────────

export async function test(deps = {}) {
  const routed = await runNginxControl('test', { deps });
  if (routed) {
    const output = routed.output;
    return {
      success: routed.ok === true,
      output,
      warnings: extractWarnings(output),
      ...(routed.code ? { code: routed.code } : {}),
      ...(routed.fix ? { fix: routed.fix } : {}),
    };
  }
  const nginxDir = getNginxDir();
  const nginxExe = getNginxExe(nginxDir);
  const runner = typeof deps?.run === 'function' ? deps.run : run;
  await assertNginxInstalled(nginxExe, runner);

  await ensureNginxInclude(nginxDir);
  const nginxPath = isWindows ? null : await findNginxPath(runner);
  const result = isWindows
    ? await runner(nginxTestCmd(nginxDir), { cwd: nginxDir })
    : await runner(`${nginxPath} -t`);
  if (!result.success && !isWindows && isSudoPermissionError(result)) {
    return { success: false, output: SUDO_PERMISSION_MSG, warnings: extractWarnings(SUDO_PERMISSION_MSG) };
  }
  const output = combineOutput(result);
  return { success: isNginxTestOk(result), output, warnings: extractWarnings(output) };
}

// ─── US4: Config File Management ──────────────────────────────────────────────

export async function listConfigs() {
  const nginxDir = getNginxDir();
  const confDir = getConfDDir(nginxDir);
  let entries;
  try {
    entries = await fs.readdir(confDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return entries.filter(f => f.endsWith('.conf'));
}

export async function getConfig(filename) {
  validateFilename(filename);
  const nginxDir = getNginxDir();
  const confPath = path.join(getConfDDir(nginxDir), filename);
  const content = await fs.readFile(confPath, 'utf8');
  return { content };
}

/**
 * Saves an nginx config file safely: backup first, write, nginx -t, reload.
 * D.9: a failed test restores the previous bytes exactly; a passed test whose
 * reload fails keeps the tested file and writes the pending marker; a stopped
 * nginx writes the file without reloading. Throws NginxConfigError on a failed
 * test or reload.
 *
 * @param {string} filename
 * @param {string} content
 * @param {{ reload?: boolean, deps?: Object }} [options]
 * @returns {Promise<{ success: boolean, output: string, backupId: string|null, reloaded: boolean }>}
 */
export async function saveConfig(filename, content, { reload: shouldReload = true, deps = {} } = {}) {
  validateFilename(filename);
  const nginxDir = getNginxDir();
  const confPath = path.join(getConfDDir(nginxDir), filename);

  // A failed backup throws here, before anything is written.
  const backup = backupFile(confPath, backupOptions('editor', deps));
  const backupId = backup?.id ?? null;
  const snapshot = snapshotFiles([confPath], { fsApi: deps?.fsApi });

  try {
    await fs.mkdir(path.dirname(confPath), { recursive: true });
    await fs.writeFile(confPath, content, 'utf8');
    await ensureNginxInclude(nginxDir);
  } catch (err) {
    restoreSnapshot(snapshot);
    throw err;
  }

  const tested = await runNginxTest(nginxDir, deps);
  if (!tested.ok) {
    restoreSnapshot(snapshot);
    const output = tested.output || '(no output)';
    throw new NginxConfigError([
      `nginx -t failed: ${output}`,
      `The previous version of ${confPath} was restored.`,
      'Fix the error shown above and save again.',
    ].join('\n'));
  }
  const warnings = tested?.warnings ?? [];

  if (!shouldReload) {
    return {
      success: true, output: tested.output, backupId, reloaded: false,
      applied: false, saved: true, warnings, pendingApply: null,
    };
  }

  const running = await nginxRunningForDeps(deps);
  if (!running) {
    setPendingApply({ reason: 'nginx_stopped', files: [confPath], dataDir: deps?.dataDir });
    return {
      success: true,
      output: tested.output,
      backupId,
      applied: false,
      saved: true,
      reloaded: false,
      nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' },
      warnings,
      message: 'Saved; nginx is not running, it will use this when it starts',
    };
  }

  const reloaded = await runNginxReload(nginxDir, deps);
  if (!reloaded.ok) {
    const reloadOutput = String(reloaded.output ?? '');
    if (reloadFailureMeansNginxStopped(reloadOutput)) {
      setPendingApply({ reason: 'nginx_stopped', files: [confPath], dataDir: deps?.dataDir });
      return {
        success: true,
        output: tested.output,
        backupId,
        applied: false,
        saved: true,
        reloaded: false,
        nginxRunning: false,
        pendingApply: { reason: 'nginx_stopped' },
        warnings,
        message: 'Saved; nginx is not running, it will use this when it starts',
      };
    }
    markPendingReloadFailed({ detail: reloadOutput, files: [confPath], dataDir: deps?.dataDir });
    const err = new NginxConfigError(`Saved, but nginx did not take it — reload failed: ${reloadOutput || '(no output)'}`);
    err.code = 'reload_failed';
    err.saved = true;
    err.restored = false;
    err.applied = false;
    err.reloaded = false;
    err.pendingApply = true;
    err.reloadOutput = reloadOutput;
    throw err;
  }

  try { clearPendingApply({ dataDir: deps?.dataDir }); } catch { /* clearing never fails a reload */ }
  return {
    success: true,
    output: tested.output,
    backupId,
    applied: true,
    saved: true,
    reloaded: true,
    nginxRunning: true,
    pendingApply: null,
    warnings,
  };
}

function markPendingReloadFailed({ detail, files, dataDir }) {
  setPendingApply({ reason: 'reload_failed', detail, files, dataDir });
}

/**
 * Previews a save without writing anything: unified diff plus whether the file
 * exists and its managed/hand-edited status (null for a non-domain file).
 */
export async function previewSave(filename, content, { deps } = {}) {
  validateFilename(filename);
  const config = loadConfig();
  const nginxDir = config.nginxDir;
  const confPath = path.join(getConfDDir(nginxDir), filename);

  let oldText = '';
  let exists = false;
  try {
    oldText = await fs.readFile(confPath, 'utf8');
    exists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const diff = unifiedDiff(oldText, typeof content === 'string' ? content : '', {
    oldName: filename,
    newName: filename,
  });

  let status = null;
  if (exists && filename.endsWith('.conf')) {
    const domainName = filename.slice(0, -'.conf'.length);
    let domain = null;
    try {
      const { findDomain } = await import('./domains-db.js');
      domain = findDomain(domainName) ?? null;
    } catch {
      domain = null;
    }
    if (domain) {
      try {
        const verdict = confStatus(oldText, {
          domain,
          nginxDir,
          sslDir: config.sslDir,
          options: {
            acmeChallengePort: config.acmeChallengePort,
            deployHookPort: deployHookPortFor(domainName, config),
          },
        });
        status = verdict.status;
      } catch {
        status = 'hand-edited';
      }
    }
  }

  return { diff, exists, status };
}

/** Lists backups for a config filename from the shared backup store. */
export function listConfigBackups(filename, { deps = {} } = {}) {
  validateFilename(filename);
  const nginxDir = getNginxDir();
  const confPath = path.join(getConfDDir(nginxDir), filename);
  return listBackups(confPath, { dataDir: deps?.dataDir, fsApi: deps?.fsApi });
}

/**
 * Restores a stored backup: backs up the current file first, writes the
 * backup's exact bytes, tests and reloads. D.9: a failed test restores the
 * previous bytes; a passed test whose reload fails keeps the restored backup
 * file and writes the pending marker.
 */
export async function restoreConfigBackup(filename, id, { reload: shouldReload = true, deps = {} } = {}) {
  validateFilename(filename);
  const nginxDir = getNginxDir();
  const confPath = path.join(getConfDDir(nginxDir), filename);

  const bytes = readBackup(confPath, id, { dataDir: deps?.dataDir, fsApi: deps?.fsApi });

  const backup = backupFile(confPath, backupOptions('restore', deps));
  const backupId = backup?.id ?? null;
  const snapshot = snapshotFiles([confPath], { fsApi: deps?.fsApi });

  try {
    await fs.mkdir(path.dirname(confPath), { recursive: true });
    writeExact(confPath, bytes, { fsApi: deps?.fsApi });
    await ensureNginxInclude(nginxDir);
  } catch (err) {
    restoreSnapshot(snapshot);
    throw err;
  }

  const tested = await runNginxTest(nginxDir, deps);
  if (!tested.ok) {
    restoreSnapshot(snapshot);
    const output = tested.output || '(no output)';
    throw new NginxConfigError([
      `nginx -t failed: ${output}`,
      `nginx rejected the restored configuration for ${confPath}. The previous version was put back.`,
      'Choose a different backup or fix the config file by hand.',
    ].join('\n'));
  }
  const warnings = tested?.warnings ?? [];

  if (!shouldReload) {
    return {
      success: true, output: tested.output, backupId, reloaded: false,
      applied: false, saved: true, warnings, pendingApply: null,
    };
  }

  const running = await nginxRunningForDeps(deps);
  if (!running) {
    setPendingApply({ reason: 'nginx_stopped', files: [confPath], dataDir: deps?.dataDir });
    return {
      success: true,
      output: tested.output,
      backupId,
      applied: false,
      saved: true,
      reloaded: false,
      nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' },
      warnings,
      message: 'Saved; nginx is not running, it will use this when it starts',
    };
  }

  const reloaded = await runNginxReload(nginxDir, deps);
  if (!reloaded.ok) {
    const reloadOutput = String(reloaded.output ?? '');
    if (reloadFailureMeansNginxStopped(reloadOutput)) {
      setPendingApply({ reason: 'nginx_stopped', files: [confPath], dataDir: deps?.dataDir });
      return {
        success: true,
        output: tested.output,
        backupId,
        applied: false,
        saved: true,
        reloaded: false,
        nginxRunning: false,
        pendingApply: { reason: 'nginx_stopped' },
        warnings,
        message: 'Saved; nginx is not running, it will use this when it starts',
      };
    }
    markPendingReloadFailed({ detail: reloadOutput, files: [confPath], dataDir: deps?.dataDir });
    const err = new NginxConfigError(`Saved, but nginx did not take it — reload failed: ${reloadOutput || '(no output)'}`);
    err.code = 'reload_failed';
    err.saved = true;
    err.restored = false;
    err.applied = false;
    err.reloaded = false;
    err.pendingApply = true;
    err.reloadOutput = reloadOutput;
    throw err;
  }

  try { clearPendingApply({ dataDir: deps?.dataDir }); } catch { /* clearing never fails a reload */ }
  return {
    success: true,
    output: tested.output,
    backupId,
    applied: true,
    saved: true,
    reloaded: true,
    nginxRunning: true,
    pendingApply: null,
    warnings,
  };
}

// ─── US5: Logs ────────────────────────────────────────────────────────────────

/**
 * Reads the tail of an nginx log.
 *
 * `which` is additive: the previous signature took only a line count and
 * always read the error log, so every existing caller keeps working. The
 * access log was unreachable before, which is what the UI needed.
 *
 * The line count is clamped internally. File I/O walks backwards from EOF in
 * fixed chunks and stops at a line or byte budget, so this never loads a large
 * log into memory.
 *
 * @param {number} [lines]
 * @param {'error'|'access'} [which]
 * @returns {Promise<{ lines: string[] }>}
 */
export async function getLogs(lines = 100, which = 'error') {
  const requested = clampLogLines(lines);
  const nginxDir = getNginxDir();
  const logPath = nginxLogPath(nginxDir, which === 'access' ? 'access' : 'error');

  let handle;
  try {
    handle = await fs.open(logPath, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return { lines: [] };
    throw err;
  }

  try {
    const stats = await handle.stat();
    if (stats.size === 0) return { lines: [] };
    return { lines: await readBoundedLogTail(handle, stats.size, requested) };
  } finally {
    await handle.close().catch(() => {});
  }
}
