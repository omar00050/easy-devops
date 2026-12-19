/**
 * core/service/helperControl.js
 *
 * Starting, stopping and suspending the Windows Server operator helper as a
 * process (1.4.13).
 *
 * `schtasks.exe /End` alone does not stop the helper: its node.exe and the
 * PowerShell pipe host are child processes that can outlive the task end, and
 * while the helper runs its node.exe Windows refuses to replace or remove
 * `<dataDir>\runtime\node.exe` (EPERM). So stopping means: end the task, find
 * the helper's node.exe (`_operator-helper`) and pipe host (`pipe-host.ps1` for
 * our pipe), kill them, and verify they are gone.
 *
 * A suspended helper is remembered in `<dataDir>/operator-helper/suspended.json`
 * so an update that hands the rest of its work to another process still starts
 * it again afterwards. Every collaborator is injectable: suites never run a
 * real schtasks, taskkill or PowerShell query.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { isWindows, neutralCwd, windowsPowerShellPath } from '../platform.js';
import { runFile as shellRunFile } from '../shell.js';
import { replaceStateFile, renameWithRetry } from '../atomicState.js';
import { systemTool } from './acl.js';
import {
  HELPER_TASK_NAME,
  HELPER_DIR_NAME,
  HELPER_STATUS_FILE,
} from '../helper/protocol.js';
import { packageVersion } from '../helper/run.js';

const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_MS = 250;
const STATUS_FRESH_MS = 30_000;

function valueOrCall(value, fallback) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer ?? fallback;
  } catch {
    return fallback;
  }
}

function nowOf(deps = {}) {
  return typeof deps.now === 'function' ? deps.now() : Date.now();
}

function sleepOf(deps = {}) {
  if (typeof deps.sleep === 'function') return deps.sleep;
  return (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
}

function outputOf(result) {
  return `${result?.stdout ?? ''}${result?.stderr ? `\n${result.stderr}` : ''}`.trim();
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? '';
}

/** Paths the helper keeps inside the shared data directory. */
export function helperProcessPaths(dataDir) {
  const root = path.resolve(String(dataDir));
  const dir = path.join(root, HELPER_DIR_NAME);
  return {
    dir,
    statusPath: path.join(dir, HELPER_STATUS_FILE),
    suspendedPath: path.join(dir, 'suspended.json'),
    logPath: path.join(root, 'logs', 'operator-helper.log'),
  };
}

function recordedHelperPids(status) {
  if (!status || typeof status !== 'object') return [];
  const pids = [];
  for (const value of [status.pid, status.pipeHostPid]) {
    const pid = Number(value);
    if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

function pidAlive(pid, deps = {}) {
  if (typeof deps.isPidAlive === 'function') {
    try { return Boolean(deps.isPidAlive(pid)); } catch { return false; }
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function canQuery(deps = {}) {
  if (typeof deps.findHelperProcesses === 'function' || Array.isArray(deps.findHelperProcesses)) return true;
  if (deps.runFile || deps.identityRunFile) return true;
  if (process.env.EZ_TEST === '1') return false;
  return true;
}

function shellTools(deps = {}) {
  const file = deps.runFile ?? deps.identityRunFile ?? shellRunFile;
  return { runFile: file };
}

function helperProcessScript() {
  return [
    "$rows = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
    "  ($_.Name -match '^node(\\.exe)?$' -and $_.CommandLine -match '_operator-helper') -or",
    "  ($_.Name -match '^powershell(\\.exe)?$' -and $_.CommandLine -match 'pipe-host\\.ps1' -and $_.CommandLine -match 'easy-devops-operator-helper')",
    '} | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine } });',
    '@($rows) | ConvertTo-Json -Compress -Depth 3',
  ].join('\n');
}

function normalizeProcessRows(value) {
  let data = value;
  if (data && typeof data === 'object' && !Array.isArray(data)
    && (typeof data.ok === 'boolean' || 'processes' in data)) {
    if (data.ok === false) return { ok: false, processes: [], error: data.error ?? 'helper process query failed' };
    data = data.processes;
  }
  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return { ok: true, processes: [], error: null };
    try { data = JSON.parse(text); } catch { return { ok: false, processes: [], error: 'unreadable process list' }; }
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (Array.isArray(data.processes)) data = data.processes;
    else if (Array.isArray(data.value)) data = data.value;
    else data = [data];
  }
  if (!Array.isArray(data)) return { ok: true, processes: [], error: null };
  const processes = [];
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const pid = Number(row.ProcessId ?? row.pid ?? row.processId);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const parent = Number(row.ParentProcessId ?? row.parentPid ?? row.ppid);
    processes.push({
      pid,
      parentPid: Number.isFinite(parent) && parent > 0 ? parent : null,
      name: String(row.Name ?? row.name ?? ''),
      commandLine: String(row.CommandLine ?? row.commandLine ?? ''),
    });
  }
  return { ok: true, processes, error: null };
}

/**
 * Lists the helper's node.exe and PowerShell pipe-host processes.
 * @returns {Promise<{ ok: boolean, processes: Array<{pid:number,parentPid:number|null,name:string,commandLine:string}>, error: string|null }>}
 */
export async function findHelperProcesses({ deps = {} } = {}) {
  if (Array.isArray(deps.findHelperProcesses)) {
    return normalizeProcessRows({ ok: true, processes: deps.findHelperProcesses });
  }
  if (typeof deps.findHelperProcesses === 'function') {
    try {
      return normalizeProcessRows(await deps.findHelperProcesses({ deps }));
    } catch (error) {
      return { ok: false, processes: [], error: error?.message ?? String(error) };
    }
  }
  if (!canQuery(deps)) return { ok: true, processes: [], error: null };
  const { runFile } = shellTools(deps);
  try {
    const result = await runFile(windowsPowerShellPath(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', helperProcessScript(),
    ], { cwd: neutralCwd(), timeout: 20_000 });
    if (result?.success === false) {
      return { ok: false, processes: [], error: firstLine(outputOf(result)) || 'the helper process query failed' };
    }
    return normalizeProcessRows(String(result?.stdout ?? ''));
  } catch (error) {
    return { ok: false, processes: [], error: error?.message ?? String(error) };
  }
}

async function queryTaskState({ deps = {} } = {}) {
  if (typeof deps.taskQuery === 'function') {
    try {
      const value = await deps.taskQuery();
      if (value && typeof value === 'object') {
        return { ok: true, installed: value.installed === true, running: value.running === true };
      }
    } catch { /* fall through */ }
  }
  if (Array.isArray(deps.taskQuery) || typeof deps.taskQuery === 'object' && deps.taskQuery !== null) {
    const value = deps.taskQuery;
    return { ok: true, installed: value.installed === true, running: value.running === true };
  }
  if (process.env.EZ_TEST === '1' && !deps.runFile) {
    return { ok: true, skipped: true, installed: false, running: false };
  }
  const { runFile } = shellTools(deps);
  try {
    const result = await runFile(systemTool('schtasks.exe'), ['/Query', '/TN', HELPER_TASK_NAME, '/FO', 'LIST'], { timeout: 15_000 });
    const text = String(result?.stdout ?? '');
    const installed = result?.success === true;
    return {
      ok: true,
      installed,
      running: installed && (/status\s*:\s*running/i.test(text) || /^\s*running\s*$/im.test(text)),
    };
  } catch {
    return { ok: false, installed: false, running: false };
  }
}

async function runSchtasks(args, deps = {}) {
  if (typeof deps.schtasks === 'function') {
    try { return await deps.schtasks(args); } catch (error) {
      return { success: false, stdout: '', stderr: error?.message ?? String(error) };
    }
  }
  if (process.env.EZ_TEST === '1' && !deps.runFile) {
    return { success: false, stdout: '', stderr: 'test mode without an injected runFile' };
  }
  const { runFile } = shellTools(deps);
  try {
    return await runFile(systemTool('schtasks.exe'), args, { timeout: 30_000 });
  } catch (error) {
    return { success: false, stdout: '', stderr: error?.message ?? String(error) };
  }
}

function readStatusFile(dataDir, { deps = {} } = {}) {
  if (typeof deps.readHelperStatus === 'function') {
    try { return deps.readHelperStatus({ dataDir }); } catch { return null; }
  }
  try {
    const raw = fs.readFileSync(helperProcessPaths(dataDir).statusPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function statusIsFresh(status, { deps = {} } = {}) {
  if (!status || typeof status.at !== 'string') return false;
  const parsed = Date.parse(status.at);
  if (!Number.isFinite(parsed)) return false;
  const freshMs = Number.isFinite(deps.freshMs) ? deps.freshMs : STATUS_FRESH_MS;
  return (nowOf(deps) - parsed) <= freshMs;
}

function markStatusStopped(dataDir, { deps = {} } = {}) {
  const paths = helperProcessPaths(dataDir);
  const existing = readStatusFile(dataDir, { deps });
  if (!existing) return;
  const next = {
    ...existing,
    pid: null,
    pipeHostPid: null,
    pipeReady: false,
    serviceConnected: false,
    serviceVersion: null,
    serviceReason: null,
    lastError: null,
    at: new Date(nowOf(deps)).toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(paths.statusPath), { recursive: true });
    replaceStateFile(paths.statusPath, `${JSON.stringify(next, null, 2)}\n`);
  } catch { /* the task state is still the authority */ }
}

async function killPid(pid, deps = {}) {
  if (typeof deps.killProcess === 'function') {
    try { return Boolean(await deps.killProcess(pid)); } catch { return false; }
  }
  if (process.env.EZ_TEST === '1' && !deps.runFile) return false;
  const { runFile } = shellTools(deps);
  try {
    const result = await runFile(systemTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { timeout: 20_000 });
    return result?.success !== false;
  } catch {
    return false;
  }
}

/**
 * Verifies `<dataDir>\runtime\node.exe` can be replaced: opens it for write and
 * renames it to a temporary sibling and back. A running image refuses both on
 * Windows. Missing node.exe is trivially replaceable.
 *
 * @param {{ dataDir: string, deps?: Object }} opts
 * @returns {Promise<{ ok: boolean, path: string, locked?: boolean, code?: string,
 *   error?: string, missing?: boolean }>}
 */
export async function verifyRuntimeNodeReplaceable({ dataDir, deps = {} } = {}) {
  if (typeof deps.verifyRuntimeReplaceable === 'function') {
    try {
      const value = await deps.verifyRuntimeReplaceable({ dataDir, deps });
      if (value && typeof value === 'object') return value;
    } catch (error) {
      return { ok: false, locked: true, code: 'runtime_locked', error: error?.message ?? String(error) };
    }
  }
  const target = deps.runtimeNodePath ?? path.join(path.resolve(String(dataDir)), 'runtime', 'node.exe');
  const fsApi = deps.fsApi ?? fs;
  let stat;
  try {
    stat = (typeof fsApi.statSync === 'function' ? fsApi.statSync : fs.statSync)(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, path: target, missing: true };
    return { ok: false, path: target, locked: true, code: 'runtime_locked', error: error?.code ?? error?.message ?? String(error) };
  }
  if (stat && typeof stat.isFile === 'function' && !stat.isFile()) {
    return { ok: true, path: target };
  }
  const openSync = typeof fsApi.openSync === 'function' ? fsApi.openSync : fs.openSync;
  const closeSync = typeof fsApi.closeSync === 'function' ? fsApi.closeSync : fs.closeSync;
  let handle = null;
  try {
    handle = openSync(target, 'r+');
  } catch (error) {
    return { ok: false, path: target, locked: true, code: 'runtime_locked', error: error?.code ?? error?.message ?? String(error) };
  } finally {
    if (handle !== null && handle !== undefined) {
      try { closeSync(handle); } catch { /* the handle is already releasing */ }
    }
  }
  const probe = `${target}.ez-lock-${process.pid}-${randomUUID()}`;
  try {
    renameWithRetry(target, probe);
  } catch (error) {
    return { ok: false, path: target, locked: true, code: 'runtime_locked', error: error?.code ?? error?.message ?? String(error) };
  }
  try {
    renameWithRetry(probe, target);
  } catch (error) {
    try { renameWithRetry(probe, target); } catch { /* reported below */ }
    return { ok: false, path: target, locked: true, code: 'runtime_locked', error: error?.code ?? error?.message ?? String(error) };
  }
  return { ok: true, path: target };
}

async function stopViaRecordedFallback({ dataDir, log, deps, listError }) {
  const warning = `could not list the operator helper processes: ${listError}; stopped the operator helper with schtasks /End and the PIDs recorded in operator-helper/status.json instead`;
  try { log(`warning: ${warning}.`); } catch { /* logging cannot fail stop */ }
  await runSchtasks(['/End', '/TN', HELPER_TASK_NAME], deps);
  const status = readStatusFile(dataDir, { deps });
  const recorded = recordedHelperPids(status).filter((pid) => pid !== process.pid);
  const killed = [];
  for (const pid of recorded) {
    if (await killPid(pid, deps)) killed.push(pid);
  }
  const timeoutMs = Number.isFinite(deps.helperStopTimeoutMs) ? deps.helperStopTimeoutMs : DEFAULT_STOP_TIMEOUT_MS;
  const pollMs = Number.isFinite(deps.pollMs) ? Math.max(1, deps.pollMs) : DEFAULT_POLL_MS;
  const sleep = sleepOf(deps);
  const started = nowOf(deps);
  let check;
  for (;;) {
    check = await verifyRuntimeNodeReplaceable({ dataDir, deps });
    if (check.ok) break;
    if (nowOf(deps) - started >= timeoutMs) break;
    await sleep(Math.min(pollMs, Math.max(1, timeoutMs - (nowOf(deps) - started))));
  }
  if (!check.ok) {
    const alive = recorded.filter((pid) => pidAlive(pid, deps));
    const knownHolders = alive.length > 0 ? alive : recorded;
    const holderText = knownHolders.length > 0
      ? ` — the operator helper may still be running (pid ${knownHolders.join(', ')}, recorded in operator-helper/status.json)`
      : ' — the holder could not be identified';
    const reason = `runtime\\node.exe is still locked (${check.path ?? 'runtime\\node.exe'})${holderText}. Run ezz operator stop from an Administrator PowerShell (or end that process), then run ezz service repair again.`;
    return {
      ok: false,
      code: 'runtime_locked',
      reason,
      killed,
      remaining: knownHolders.map((pid) => ({ pid, name: 'recorded in status.json' })),
      taskEnded: true,
      warning,
      usedFallback: true,
    };
  }
  markStatusStopped(dataDir, { deps });
  if (killed.length > 0) {
    try { log(`Stopped operator helper process(es) from status.json: ${killed.join(', ')}.`); } catch { /* ignore */ }
  }
  return { ok: true, killed, remaining: [], taskEnded: true, warning, usedFallback: true };
}

/**
 * Ends the helper task, stops its node.exe and PowerShell pipe host, verifies
 * both are gone, and marks status.json stopped. Returns what actually remained.
 *
 * When the process listing fails, it falls back to `schtasks /End` and the
 * PIDs recorded in status.json and verifies runtime\node.exe is replaceable.
 * A listing failure alone is a logged warning; only a still-locked
 * runtime\node.exe fails the step.
 *
 * @param {{ dataDir: string, log?: Function, deps?: Object }} opts
 * @returns {Promise<{ ok: boolean, code?: string, reason?: string, killed: number[],
 *   remaining: Array<Object>, taskEnded: boolean, warning?: string, usedFallback?: boolean }>}
 */
export async function stopHelperProcesses({ dataDir, log = () => {}, deps = {} } = {}) {
  const runningTask = await queryTaskState({ deps });
  if (runningTask.installed && runningTask.running) {
    await runSchtasks(['/End', '/TN', HELPER_TASK_NAME], deps);
  }

  const before = await findHelperProcesses({ deps });
  if (!before.ok) {
    return await stopViaRecordedFallback({ dataDir, log, deps, listError: before.error });
  }

  const killed = [];
  for (const proc of before.processes) {
    if (proc.pid === process.pid) continue;
    const done = await killPid(proc.pid, deps);
    if (done) killed.push(proc.pid);
  }

  const timeoutMs = Number.isFinite(deps.helperStopTimeoutMs) ? deps.helperStopTimeoutMs : DEFAULT_STOP_TIMEOUT_MS;
  const pollMs = Number.isFinite(deps.pollMs) ? Math.max(1, deps.pollMs) : DEFAULT_POLL_MS;
  const sleep = sleepOf(deps);
  const started = nowOf(deps);
  let remaining = before.processes;
  let lastError = null;
  for (;;) {
    const current = await findHelperProcesses({ deps });
    if (!current.ok) {
      lastError = current.error;
      remaining = [];
      break;
    }
    remaining = current.processes;
    if (remaining.length === 0) break;
    if (nowOf(deps) - started >= timeoutMs) break;
    await sleep(Math.min(pollMs, Math.max(1, timeoutMs - (nowOf(deps) - started))));
  }

  if (lastError) {
    const fallback = await stopViaRecordedFallback({ dataDir, log, deps, listError: lastError });
    return { ...fallback, killed: [...new Set([...killed, ...(fallback.killed ?? [])])] };
  }

  if (remaining.length > 0) {
    const pids = remaining.map((proc) => proc.pid).join(', ');
    return {
      ok: false,
      code: 'helper_processes_remaining',
      reason: `the operator helper process${remaining.length === 1 ? '' : 'es'} (pid ${pids}) did not stop. Run ezz operator stop from an Administrator PowerShell, or end them in Task Manager.`,
      killed,
      remaining,
      taskEnded: true,
    };
  }

  markStatusStopped(dataDir, { deps });
  if (killed.length > 0) {
    try { log(`Stopped operator helper process(es): ${killed.join(', ')}.`); } catch { /* logging cannot fail stop */ }
  }
  return { ok: true, killed, remaining: [], taskEnded: true };
}

function readSuspension(dataDir, { deps = {} } = {}) {
  if (typeof deps.readSuspension === 'function') {
    try { return deps.readSuspension({ dataDir }); } catch { return null; }
  }
  try {
    const raw = fs.readFileSync(helperProcessPaths(dataDir).suspendedPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeSuspension(dataDir, value, { deps = {} } = {}) {
  if (typeof deps.writeSuspension === 'function') {
    try { deps.writeSuspension({ dataDir, value }); return true; } catch { return false; }
  }
  const target = helperProcessPaths(dataDir).suspendedPath;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    replaceStateFile(target, `${JSON.stringify(value, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Removes the suspended marker without starting anything. */
export function clearHelperSuspension(dataDir, { deps = {} } = {}) {
  if (typeof deps.clearSuspension === 'function') {
    try { deps.clearSuspension({ dataDir }); return; } catch { /* ignore */ }
  }
  try { fs.rmSync(helperProcessPaths(dataDir).suspendedPath, { force: true }); } catch { /* absent */ }
}

async function helperLooksRunning({ dataDir, deps = {} } = {}) {
  const task = await queryTaskState({ deps });
  if (task.running === true) return true;
  const status = readStatusFile(dataDir, { deps });
  if (status?.pipeReady === true && statusIsFresh(status, { deps })) return true;
  const procs = await findHelperProcesses({ deps });
  if (procs.ok && procs.processes.length > 0) return true;
  if (!procs.ok && status && statusIsFresh(status, { deps })) {
    const pids = recordedHelperPids(status).filter((pid) => pid !== process.pid);
    if (pids.some((pid) => pidAlive(pid, deps))) return true;
  }
  return false;
}

/**
 * Stops the helper before a runtime replacement and remembers that it was
 * running. `remember: false` is for uninstall, which leaves it stopped.
 *
 * @returns {Promise<{ ok: boolean, wasRunning: boolean, code?: string, reason?: string }>}
 */
export async function suspendOperatorHelper({
  dataDir,
  log = () => {},
  remember = true,
  deps = {},
} = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  if (!windows) return { ok: true, wasRunning: false, skipped: true };
  if (!dataDir) return { ok: true, wasRunning: false, skipped: true };

  const prior = remember ? readSuspension(dataDir, { deps }) : null;
  let wasRunning = prior?.wasRunning === true;
  if (!wasRunning) {
    try {
      wasRunning = await helperLooksRunning({ dataDir, deps });
    } catch {
      wasRunning = false;
    }
  }
  if (!wasRunning) {
    if (remember) clearHelperSuspension(dataDir, { deps });
    return { ok: true, wasRunning: false };
  }

  if (remember) {
    writeSuspension(dataDir, {
      wasRunning: true,
      at: new Date(nowOf(deps)).toISOString(),
      pid: process.pid,
    }, { deps });
  }

  const stopped = await stopHelperProcesses({ dataDir, log, deps });
  if (!stopped.ok) {
    return {
      ok: false,
      wasRunning: true,
      code: stopped.code,
      reason: stopped.reason,
      remaining: stopped.remaining,
      ...(stopped.warning ? { warning: stopped.warning } : {}),
    };
  }
  if (remember) {
    try { log('The operator helper was stopped so the runtime copy can be replaced; it will be started again afterwards.'); } catch { /* ignore */ }
  }
  return {
    ok: true,
    wasRunning: true,
    killed: stopped.killed,
    ...(stopped.warning ? { warning: stopped.warning } : {}),
  };
}

function helperLogReason(dataDir, { deps = {} } = {}) {
  let raw = null;
  try {
    if (typeof deps.readHelperLog === 'function') {
      const value = deps.readHelperLog({ dataDir });
      raw = typeof value === 'string' ? value : (typeof value?.text === 'string' ? value.text : null);
    } else {
      raw = fs.readFileSync(helperProcessPaths(dataDir).logPath, 'utf8');
    }
  } catch {
    return null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const lines = raw.replace(/\r\n/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean).slice(-12);
  if (lines.length === 0) return null;
  const interesting = [...lines].reverse().find((line) => /(error|failed|exited|missing|not found|cannot|could not|refused|spawn|ENOENT|pipe_host|key_missing|operator_not_recorded|mismatch)/i.test(line))
    ?? lines[lines.length - 1];
  return interesting
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/^\[operator-helper\]\s*/i, '')
    .trim()
    .slice(0, 240);
}

function helperNotReadyReason({ dataDir, status, expectedVersion, timeoutMs, deps = {} }) {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const parts = [];
  if (status && typeof status === 'object') {
    if (status.version && expectedVersion && status.version !== expectedVersion) {
      parts.push(`version mismatch (helper v${status.version}, expected v${expectedVersion})`);
    }
    if (typeof status.lastError === 'string' && status.lastError) {
      parts.push(`status lastError: ${status.lastError}${status.serviceReason ? ` (${status.serviceReason})` : ''}`);
    } else if (status.pipeReady !== true) {
      parts.push(`status shows pipeReady=${String(status.pipeReady)}${status.version ? `, version v${status.version}` : ''}${status.serviceReason ? `, ${status.serviceReason}` : ''}`);
    }
  }
  const logReason = helperLogReason(dataDir, { deps });
  if (logReason) parts.push(`helper log: ${logReason}`);
  if (parts.length === 0) parts.push('no ready status.json or helper log reason was written');
  return `the operator helper did not become ready again within ${seconds}s: ${parts.join('; ')}`;
}

/**
 * Starts the helper again when a prior suspend recorded it as running.
 * Never throws; a failure is a warning and leaves the marker for a later retry.
 */
export async function resumeOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  try {
    const windows = valueOrCall(deps.isWindows, isWindows);
    if (!windows || !dataDir) return { ok: true, skipped: true };
    const marker = readSuspension(dataDir, { deps });
    if (!marker) return { ok: true, skipped: true };
    if (marker.wasRunning !== true) {
      clearHelperSuspension(dataDir, { deps });
      return { ok: true, skipped: true };
    }

    if (process.env.EZ_TEST === '1' && !deps.runFile && typeof deps.schtasks !== 'function') {
      return { ok: false, code: 'skipped_test', reason: 'test mode without an injected runFile' };
    }

    const run = await runSchtasks(['/Run', '/TN', HELPER_TASK_NAME], deps);
    if (!run?.success) {
      const reason = `could not start the operator helper task: ${firstLine(outputOf(run)) || 'schtasks /Run failed'}`;
      try { log(`warning: ${reason}`); } catch { /* ignore */ }
      return { ok: false, reason };
    }

    const expectedVersion = deps.version ?? packageVersion();
    const timeoutMs = Number.isFinite(deps.helperReadyTimeoutMs) ? deps.helperReadyTimeoutMs : DEFAULT_READY_TIMEOUT_MS;
    const pollMs = Number.isFinite(deps.pollMs) ? Math.max(1, deps.pollMs) : DEFAULT_POLL_MS;
    const sleep = sleepOf(deps);
    const started = nowOf(deps);
    let last = null;
    for (;;) {
      last = readStatusFile(dataDir, { deps });
      if (last && last.version === expectedVersion && last.pipeReady === true && statusIsFresh(last, { deps })) {
        clearHelperSuspension(dataDir, { deps });
        try { log('The operator helper was started again.'); } catch { /* ignore */ }
        return { ok: true, started: true };
      }
      if (nowOf(deps) - started >= timeoutMs) break;
      await sleep(Math.min(pollMs, Math.max(1, timeoutMs - (nowOf(deps) - started))));
    }
    const reason = helperNotReadyReason({ dataDir, status: last, expectedVersion, timeoutMs, deps });
    const fix = /key_missing|operator_not_recorded/.test(String(last?.lastError ?? ''))
      ? 'run ezz operator install from an Administrator PowerShell'
      : (/version|mismatch/i.test(reason))
        ? 'run ezz service repair from an Administrator PowerShell'
        : 'run ezz operator restart from an Administrator PowerShell';
    try { log(`warning: ${reason}${/[.!?]$/.test(reason) ? '' : '.'} Fix: ${fix}.`); } catch { /* ignore */ }
    return { ok: false, reason };
  } catch (error) {
    try { log(`warning: the operator helper could not be started again: ${error?.message ?? error}`); } catch { /* ignore */ }
    return { ok: false, reason: error?.message ?? String(error) };
  }
}

/** True when a suspend marker exists (used by refresh to restart the helper). */
export function isHelperSuspended(dataDir, { deps = {} } = {}) {
  const marker = readSuspension(dataDir, { deps });
  return marker?.wasRunning === true;
}
