/**
 * core/service/operatorHelper.js
 *
 * The Windows Server operator helper's install/status/refresh side (Part A,
 * 1.4.11): the key file and its verified ACL, the copied pipe host script,
 * the scheduled task XML, and the CLI operations behind `ezz operator ...`.
 *
 * Nothing here spawns or changes anything unless it is called explicitly:
 * install/start/stop/restart/uninstall are user commands; refresh is only a
 * no-op unless the service-state record says the helper was installed, and it
 * never installs the helper by itself. Every collaborator (runFile, clock,
 * sleep, elevation, operator) is injectable so the suite never runs a real
 * schtasks, icacls, PowerShell, PM2 or service.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runFile as shellRunFile } from '../shell.js';
import { isWindows, isServerMode, neutralCwd } from '../platform.js';
import { renameWithRetry } from '../atomicState.js';
import { dbGet, dbSet } from '../db.js';
import { parseIcaclsListing, systemTool } from './acl.js';
import { operatorHelperPaths, packageVersion } from '../helper/run.js';
import { HELPER_TASK_NAME } from '../helper/protocol.js';
import { runtimeNodePath, runtimeDir } from './runtime.js';
import { SERVICE_ACCOUNT } from './winsw.js';
import * as windowsService from './windowsService.js';
import { resolveOperator, isAccountSid } from './operator.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPE_HOST_SOURCE = path.resolve(HERE, '..', 'helper', 'pipe-host.ps1');

const STATE_KEY = 'service-state';
const WAIT_TIMEOUT_MS = 15_000;
const WAIT_POLL_MS = 250;
const STATUS_FRESH_MS = 30_000;

export const helperPaths = operatorHelperPaths;

export function helperKeyPath(dataDir) {
  return operatorHelperPaths(dataDir).keyPath;
}

export function helperStatusPath(dataDir) {
  return operatorHelperPaths(dataDir).statusPath;
}

/** This package's version, the version the helper must report. */
function currentVersion(deps = {}) {
  try {
    return deps.version ?? packageVersion();
  } catch {
    return '0.0.0';
  }
}

function valueOrCall(value, fallback) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer ?? fallback;
  } catch {
    return fallback;
  }
}

async function callMaybe(value, fallback, args) {
  const fn = value ?? fallback;
  try {
    return typeof fn === 'function' ? await fn(args ?? {}) : await fn;
  } catch {
    return null;
  }
}

function outputOf(result) {
  return `${result?.stdout ?? ''}${result?.stderr ? `${result?.stdout ? '\n' : ''}${result.stderr}` : ''}`.trim();
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? '';
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function safeKeyPath(value) {
  const text = String(value ?? '');
  if (!text || /["\x00-\x1f]/.test(text)) {
    throw new Error(`refusing an unusual helper path: ${JSON.stringify(value)}`);
  }
  return text;
}

// ─── Task XML and launch targets ─────────────────────────────────────────────

/**
 * The pinned runtime copy the helper task runs: `<ProgramData>/runtime/node.exe`
 * and `<ProgramData>/runtime/app/src/cli/index.js`. Both must exist.
 *
 * @param {{ dataDir?: string, deps?: Object }} [opts]
 * @returns {{ ok: true, nodeExe: string, entryScript: string, workingDir: string }
 *          | { ok: false, reason: string }}
 */
export function helperLaunchTargets({ dataDir, deps = {} } = {}) {
  try {
    const nodeExe = deps.nodeExe
      ?? (typeof deps.runtimeNodePath === 'function' ? deps.runtimeNodePath(dataDir) : runtimeNodePath(dataDir));
    const baseDir = typeof deps.runtimeDir === 'function'
      ? deps.runtimeDir(dataDir)
      : (deps.runtimeDir ?? runtimeDir(dataDir));
    const entryScript = deps.entryScript ?? path.join(baseDir, 'app', 'src', 'cli', 'index.js');
    const workingDir = deps.workingDir ?? neutralCwd();
    const exists = typeof deps.existsSync === 'function'
      ? deps.existsSync
      : (file) => fs.existsSync(file);

    if (!nodeExe || !exists(nodeExe)) {
      return {
        ok: false,
        reason: `the pinned runtime node.exe is missing at ${nodeExe || '(unknown)'}. Run ezz service repair from an Administrator PowerShell, then run ezz operator install again.`,
      };
    }
    if (!entryScript || !exists(entryScript)) {
      return {
        ok: false,
        reason: `the runtime copy's entry point is missing at ${entryScript || '(unknown)'}. Run ezz service repair from an Administrator PowerShell, then run ezz operator install again.`,
      };
    }
    return { ok: true, nodeExe, entryScript, workingDir };
  } catch (error) {
    return { ok: false, reason: `could not resolve the runtime copy: ${error?.message ?? error}` };
  }
}

/**
 * The Task Scheduler XML for the operator helper: S4U, least privilege, one
 * boot trigger, on-demand start, no execution time limit, restart on failure.
 * Every value is XML-escaped.
 *
 * @param {{ nodeExe: string, entryScript: string, operatorUserId: string,
 *   workingDir?: string }} opts
 * @returns {string}
 */
export function buildHelperTaskXml({ nodeExe, entryScript, operatorUserId, workingDir = neutralCwd() }) {
  const user = operatorUserId ?? '';
  const cwd = workingDir ?? neutralCwd();
  const args = `"${entryScript}" _operator-helper`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>Easy DevOps operator helper: runs allow-listed PM2, npm and git commands for the background service.</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <BootTrigger>',
    '      <Enabled>true</Enabled>',
    '    </BootTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xmlEscape(user)}</UserId>`,
    '      <LogonType>S4U</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>3</Count>',
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(nodeExe)}</Command>`,
    `      <Arguments>${xmlEscape(args)}</Arguments>`,
    `      <WorkingDirectory>${xmlEscape(cwd)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

// ─── Key file, ACL and script copy ───────────────────────────────────────────

function normalizeTrustee(value) {
  return String(value ?? '').trim().replace(/^\*/, '').toUpperCase();
}

function trusteeMatches(aceTrustee, candidates) {
  const key = normalizeTrustee(aceTrustee);
  return candidates.map(normalizeTrustee).includes(key);
}

function hasAllowAce(aces, candidates, levels) {
  return aces.some((ace) => {
    if ((ace.permissions ?? []).some((permission) => /^deny$/i.test(permission))) return false;
    if (!trusteeMatches(ace.trustee, candidates)) return false;
    if (!levels) return true;
    return (ace.permissions ?? []).some((permission) => levels.test(String(permission ?? '').trim()));
  });
}

/**
 * Creates the helper key when missing (never rotates an existing one), applies
 * the restrictive ACL, reads it back and fails closed if any trustee is
 * missing or any other allow trustee is present. On a fresh failure the key it
 * created is deleted again and `restored` is true.
 *
 * @param {{ dataDir: string, operatorSid: string, operatorName?: string|null, deps?: Object }} opts
 * @returns {Promise<{ ok: boolean, reason?: string, restored?: boolean, created?: boolean,
 *   keyPath?: string, serviceTrustee?: string }>}
 */
export async function ensureHelperKey({ dataDir, operatorSid, operatorName = null, deps = {} } = {}) {
  if (!isAccountSid(operatorSid)) {
    return { ok: false, reason: 'no valid operator account SID is recorded, so the helper key cannot be locked to the operator', restored: false };
  }
  const runFile = deps.runFile ?? shellRunFile;
  if (process.env.EZ_TEST === '1' && !deps.runFile) {
    return { ok: false, reason: 'the helper key ACL cannot be verified in test mode without an injected runFile', restored: false };
  }

  const paths = operatorHelperPaths(dataDir);
  let keyPath;
  try {
    keyPath = safeKeyPath(paths.keyPath);
  } catch (error) {
    return { ok: false, reason: error.message, restored: false };
  }

  let created = false;
  let keyWritten = false;
  try {
    if (!fs.existsSync(keyPath)) {
      fs.mkdirSync(paths.dir, { recursive: true });
      const keyHex = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(keyPath, keyHex, { mode: 0o600, flag: 'wx' });
      keyWritten = true;
      created = true;
    }
  } catch (error) {
    return { ok: false, reason: `could not create the helper key at ${keyPath}: ${error?.message ?? error}`, restored: false };
  }

  const serviceTrustee = typeof deps.serviceAccountSid === 'string' && deps.serviceAccountSid.trim()
    ? `*${deps.serviceAccountSid.trim()}`
    : (typeof deps.serviceAccount === 'string' && deps.serviceAccount.trim()
      ? deps.serviceAccount.trim()
      : SERVICE_ACCOUNT);
  const grants = [
    '*S-1-5-18:F',
    '*S-1-5-32-544:F',
    `${serviceTrustee}:R`,
    `*${operatorSid}:R`,
  ];

  const cleanup = () => {
    if (!created) return false;
    try { fs.rmSync(keyPath, { force: true }); } catch { /* fail closed below either way */ }
    return true;
  };

  const icacls = systemTool('icacls.exe');
  let grantResult;
  try {
    grantResult = await runFile(icacls, [keyPath, '/inheritance:r', '/grant:r', ...grants, '/L', '/Q'], { timeout: 30_000 });
  } catch (error) {
    const restored = cleanup();
    return { ok: false, reason: `could not set the helper key permissions: ${error?.message ?? error}`, restored };
  }
  if (!grantResult?.success) {
    const restored = cleanup();
    return {
      ok: false,
      reason: `could not set the helper key permissions: ${firstLine(outputOf(grantResult)) || 'icacls failed'}`,
      restored,
    };
  }

  let readResult;
  try {
    readResult = await runFile(icacls, [keyPath, '/L', '/Q'], { timeout: 30_000 });
  } catch (error) {
    const restored = cleanup();
    return { ok: false, reason: `could not read back the helper key permissions: ${error?.message ?? error}`, restored };
  }
  if (!readResult?.success) {
    const restored = cleanup();
    return {
      ok: false,
      reason: `could not read back the helper key permissions: ${firstLine(outputOf(readResult)) || 'icacls failed'}`,
      restored,
    };
  }

  const entries = parseIcaclsListing(readResult.stdout ?? '');
  const entry = entries.find((candidate) => candidate.aces?.length > 0) ?? entries[0] ?? null;
  const aces = entry?.aces ?? [];
  const systemNames = ['NT AUTHORITY\\SYSTEM', 'SYSTEM', 'S-1-5-18', '*S-1-5-18'];
  const adminNames = ['BUILTIN\\Administrators', 'Administrators', 'S-1-5-32-544', '*S-1-5-32-544'];
  const serviceNames = [serviceTrustee, SERVICE_ACCOUNT, ...(deps.serviceAccountSid ? [`*${deps.serviceAccountSid}`, deps.serviceAccountSid] : [])];
  const operatorNames = [`*${operatorSid}`, operatorSid, ...(operatorName ? [operatorName] : [])];
  const allAllowed = [...systemNames, ...adminNames, ...serviceNames, ...operatorNames];

  let problem = null;
  if (!entry || aces.length === 0) {
    problem = `the helper key permissions could not be read back from ${keyPath}`;
  } else if (!hasAllowAce(aces, systemNames, /^(?:F|GA)$/i)) {
    problem = 'the helper key does not give SYSTEM full control';
  } else if (!hasAllowAce(aces, adminNames, /^(?:F|GA)$/i)) {
    problem = 'the helper key does not give Administrators full control';
  } else if (!hasAllowAce(aces, serviceNames, /^(?:R|RX|M|F|GA)$/i)) {
    problem = `the helper key does not give ${SERVICE_ACCOUNT} read access`;
  } else if (!hasAllowAce(aces, operatorNames, /^(?:R|RX|M|F|GA)$/i)) {
    problem = `the helper key does not give the operator (${operatorSid}) read access`;
  }
  if (!problem) {
    for (const ace of aces) {
      if ((ace.permissions ?? []).some((permission) => /^deny$/i.test(permission))) continue;
      if (!trusteeMatches(ace.trustee, allAllowed)) {
        problem = `the helper key gives ${ace.trustee} access, which is not allowed`;
        break;
      }
    }
  }

  if (problem) {
    const restored = cleanup();
    return { ok: false, reason: problem, restored };
  }
  return { ok: true, created, keyPath, serviceTrustee, keyWritten };
}

/**
 * Copies the packaged PowerShell pipe host to `<dataDir>/operator-helper/pipe-host.ps1`
 * atomically.
 *
 * @param {{ dataDir: string, deps?: Object }} opts
 * @returns {{ ok: boolean, path?: string, reason?: string }}
 */
export function copyHelperScript({ dataDir, deps = {} } = {}) {
  const paths = operatorHelperPaths(dataDir);
  const source = deps.pipeHostSource ?? PIPE_HOST_SOURCE;
  const target = paths.scriptPath;
  let temp = null;
  try {
    const body = fs.readFileSync(source);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    temp = path.join(path.dirname(target), `.pipe-host-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
    renameWithRetry(temp, target);
    temp = null;
    return { ok: true, path: target };
  } catch (error) {
    if (temp) {
      try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    }
    return { ok: false, reason: `could not copy the operator helper script to ${target}: ${error?.message ?? error}` };
  }
}

// ─── Status ──────────────────────────────────────────────────────────────────

function readHelperStateFile(dataDir) {
  try {
    const raw = fs.readFileSync(operatorHelperPaths(dataDir).statusPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function recordedHelper(deps = {}) {
  try {
    if (deps.record !== undefined) return deps.record;
    const state = typeof deps.dbGet === 'function' ? deps.dbGet(STATE_KEY) : dbGet(STATE_KEY);
    return state?.operatorHelper ?? null;
  } catch {
    return null;
  }
}

function readTaskStatus({ runFile, deps = {} } = {}) {
  try {
    if (process.env.EZ_TEST === '1' && !deps.runFile) return { installed: false, running: false, skipped: true };
    if (typeof deps.taskQuery === 'function') {
      const result = deps.taskQuery();
      if (!result?.success) return { installed: false, running: false };
      return {
        installed: true,
        running: /status\s*:\s*running/i.test(String(result.stdout ?? '')) || /^\s*running\s*$/im.test(String(result.stdout ?? '')),
      };
    }
    return null;
  } catch {
    return { installed: false, running: false };
  }
}

async function queryTask({ runFile, deps = {} } = {}) {
  const shortcut = readTaskStatus({ runFile, deps });
  if (shortcut) return shortcut;
  try {
    const result = await runFile(
      systemTool('schtasks.exe'),
      ['/Query', '/TN', HELPER_TASK_NAME, '/FO', 'LIST'],
      { timeout: 15_000 },
    );
    const text = String(result?.stdout ?? '');
    return {
      installed: result?.success === true,
      running: result?.success === true
        && (/status\s*:\s*running/i.test(text) || /^\s*running\s*$/im.test(text)),
    };
  } catch {
    return { installed: false, running: false };
  }
}

function helperText({ state, version, expectedVersion, lastError, fix }) {
  if (state === 'not_installed') {
    return 'Operator helper: not installed (optional) — install with ezz operator install from an Administrator PowerShell (Settings → Service also offers it).';
  }
  if (state === 'running') return `Operator helper: running (v${version ?? expectedVersion})`;
  if (state === 'stopped') return 'Operator helper: stopped — start it with ezz operator start (Administrator PowerShell).';
  if (state === 'failed') return `Operator helper: failed — ${lastError}. Fix: ${fix}`;
  if (state === 'version_mismatch') {
    return `Operator helper: failed — version mismatch (helper v${version}, service v${expectedVersion}). Fix: run ezz service repair from an Administrator PowerShell.`;
  }
  return '';
}

function failureFix(lastError) {
  const code = String(lastError ?? '');
  if (/key_missing|operator_not_recorded/i.test(code)) {
    return 'run ezz operator install from an Administrator PowerShell.';
  }
  if (/version_mismatch/i.test(code)) {
    return 'run ezz service repair from an Administrator PowerShell.';
  }
  return 'run ezz operator restart from an Administrator PowerShell.';
}

/**
 * What `ezz operator status`, `ezz service status` and the dashboard show.
 * Never throws and never spawns on Linux or Windows Personal mode.
 *
 * @param {{ dataDir?: string, deps?: Object }} [opts]
 * @returns {Promise<Object>}
 */
export async function helperStatus({ dataDir, deps = {} } = {}) {
  const expectedVersion = currentVersion(deps);
  const base = {
    supported: false,
    installed: false,
    installedByRecord: false,
    running: false,
    state: 'unsupported',
    version: null,
    expectedVersion,
    serviceConnected: false,
    lastError: null,
    fix: null,
    text: '',
  };
  try {
    const windows = valueOrCall(deps.isWindows, isWindows);
    const server = valueOrCall(deps.isServerMode, isServerMode);
    if (!windows || !server) return base;

    const dir = dataDir ?? valueOrCall(deps.getDataDir, null)
      ?? (await import('../platform.js')).getDataDir();
    const record = recordedHelper(deps);
    const installedByRecord = record?.installed === true;
    const runFile = deps.runFile ?? shellRunFile;
    const task = await queryTask({ runFile, deps });
    const installed = task.installed === true;
    const status = readHelperStateFile(dir);
    const version = typeof status?.version === 'string' && status.version ? status.version : null;
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    const freshMs = Number.isFinite(deps.freshMs) ? deps.freshMs : STATUS_FRESH_MS;
    let atMs = null;
    if (status?.at) {
      const parsed = Date.parse(status.at);
      if (Number.isFinite(parsed)) atMs = parsed;
    }
    const fresh = atMs !== null && (now - atMs) <= freshMs;
    const lastError = typeof status?.lastError === 'string' && status.lastError
      ? status.lastError
      : (typeof status?.lastError === 'string' ? status.lastError : null);
    const serviceConnected = status?.serviceConnected === true;
    const running = task.running === true || (fresh && status?.pipeReady === true);

    let state;
    if (!installed) state = 'not_installed';
    else if (version !== null && version !== expectedVersion) state = 'version_mismatch';
    else if (lastError && !fresh) state = 'failed';
    else if (fresh && status?.pipeReady === true) state = 'running';
    else state = 'stopped';

    let fix = null;
    if (state === 'not_installed') fix = 'run ezz operator install from an Administrator PowerShell.';
    else if (state === 'stopped') fix = 'run ezz operator start from an Administrator PowerShell.';
    else if (state === 'failed') fix = failureFix(lastError);
    else if (state === 'version_mismatch') fix = 'run ezz service repair from an Administrator PowerShell.';

    const text = helperText({ state, version, expectedVersion, lastError, fix });
    return {
      supported: true,
      installed,
      installedByRecord,
      running,
      state,
      version,
      expectedVersion,
      serviceConnected,
      lastError: lastError || null,
      fix,
      text,
    };
  } catch (error) {
    return { ...base, lastError: error?.message ?? String(error) };
  }
}

/** A stable shape for `service.status().operatorHelper`. */
export function operatorHelperServiceState(status) {
  const s = status && typeof status === 'object' ? status : {};
  return {
    supported: s.supported === true,
    installed: s.installed === true,
    installedByRecord: s.installedByRecord === true,
    running: s.running === true,
    state: typeof s.state === 'string' ? s.state : 'unsupported',
    version: s.version ?? null,
    expectedVersion: s.expectedVersion ?? currentVersion(),
    serviceConnected: s.serviceConnected === true,
    lastError: s.lastError ?? null,
    fix: s.fix ?? null,
    text: typeof s.text === 'string' ? s.text : '',
  };
}

/**
 * Merges `service-state.operatorHelper` without touching any other key in the
 * service-state record.
 */
export function recordOperatorHelper(record) {
  const existing = dbGet(STATE_KEY) ?? {};
  const previous = existing.operatorHelper && typeof existing.operatorHelper === 'object'
    ? existing.operatorHelper
    : {};
  const next = { ...previous, ...(record ?? {}) };
  dbSet(STATE_KEY, { ...existing, operatorHelper: next });
  return next;
}

// ─── Elevation and waiting ───────────────────────────────────────────────────

async function elevationFailure(action, deps = {}) {
  const probe = deps.isElevated ?? windowsService.isElevated;
  let elevated = null;
  try {
    elevated = await callMaybe(probe, windowsService.isElevated, {});
  } catch {
    elevated = false;
  }
  if (elevated === true) return null;
  return {
    ok: false,
    code: 'elevation_required',
    needsElevation: true,
    command: `ezz operator ${action}`,
    shell: 'Administrator PowerShell',
    fix: `Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ezz operator ${action}`,
  };
}

async function waitForReady({ dataDir, expectedVersion, timeoutMs = WAIT_TIMEOUT_MS, pollMs = WAIT_POLL_MS, deps = {} }) {
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const sleep = typeof deps.sleep === 'function'
    ? deps.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const started = now();
  const statusPath = operatorHelperPaths(dataDir).statusPath;
  let last = null;
  for (;;) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      last = parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      last = null;
    }
    if (last && last.version === expectedVersion && last.pipeReady === true) {
      return { ready: true, status: last };
    }
    const elapsed = now() - started;
    if (elapsed >= timeoutMs) {
      const seconds = Math.max(1, Math.round(timeoutMs / 1000));
      const reason = last?.lastError
        ? `the operator helper did not become ready: ${last.lastError}`
        : `the operator helper did not write a ready status within ${seconds}s`;
      return { ready: false, status: last, reason };
    }
    const remaining = timeoutMs - elapsed;
    await sleep(Math.max(1, Math.min(pollMs, remaining)));
  }
}

// ─── Install / start / stop / restart / uninstall ───────────────────────────

/**
 * Installs the operator helper (Windows Server only, elevated). Creates the
 * key and its verified ACL, copies the pipe host script, registers the
 * scheduled task from the XML, starts it and waits for its first heartbeat.
 * Never called by service install, repair, recover or update.
 */
export async function installOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  const server = valueOrCall(deps.isServerMode, isServerMode);
  if (!windows || !server) {
    return {
      ok: false,
      code: 'unsupported',
      reason: 'The operator helper is only available on Windows Server in Server mode. Nothing was changed.',
      fix: 'Use PM2 from your own account (ezz processes) on this machine.',
    };
  }

  const denied = await elevationFailure('install', deps);
  if (denied) return denied;

  const runFile = deps.runFile ?? shellRunFile;
  let operator = deps.operator;
  if (!operator) {
    try {
      operator = await (deps.resolveOperator ?? resolveOperator)({});
    } catch (error) {
      operator = null;
    }
  }
  if (!operator || !isAccountSid(operator.sid)) {
    return {
      ok: false,
      code: 'operator_not_recorded',
      reason: 'No operator account with a SID is recorded yet, so the helper task cannot be created.',
      fix: 'Run ezz service repair from an Administrator PowerShell while signed in as the operator account, then run ezz operator install again.',
    };
  }

  const targets = helperLaunchTargets({ dataDir, deps });
  if (!targets.ok) {
    return {
      ok: false,
      code: 'runtime_missing',
      reason: targets.reason,
      fix: 'Run ezz service repair from an Administrator PowerShell to refresh the runtime copy, then run ezz operator install again.',
    };
  }

  const key = await ensureHelperKey({
    dataDir,
    operatorSid: operator.sid,
    operatorName: operator.name ?? null,
    deps,
  });
  if (!key.ok) {
    return {
      ok: false,
      code: 'key_acl_failed',
      reason: `${key.reason}. Nothing was registered.`,
      restored: key.restored === true,
      fix: 'Check that icacls works and the data directory is writable, then run ezz operator install from an Administrator PowerShell again.',
    };
  }

  const copied = copyHelperScript({ dataDir, deps });
  if (!copied.ok) {
    return {
      ok: false,
      code: 'script_copy_failed',
      reason: copied.reason,
      fix: 'Check that the data directory is writable, then run ezz operator install from an Administrator PowerShell again.',
    };
  }

  const paths = operatorHelperPaths(dataDir);
  const xml = buildHelperTaskXml({
    nodeExe: targets.nodeExe,
    entryScript: targets.entryScript,
    operatorUserId: operator.name || operator.sid,
    workingDir: targets.workingDir,
  });
  const tempXml = path.join(paths.dir, `.operator-helper-${process.pid}-${crypto.randomBytes(4).toString('hex')}.xml`);
  const schtasks = systemTool('schtasks.exe');
  const version = currentVersion(deps);
  let created;
  try {
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(tempXml, xml, { mode: 0o600, flag: 'wx' });
    created = await runFile(
      schtasks,
      ['/Create', '/TN', HELPER_TASK_NAME, '/XML', tempXml, '/F'],
      { timeout: 30_000 },
    );
  } catch (error) {
    return {
      ok: false,
      code: 'task_create_failed',
      reason: `could not register the operator helper task: ${error?.message ?? error}`,
      fix: 'Check Task Scheduler, then run ezz operator install from an Administrator PowerShell again.',
    };
  } finally {
    try { fs.rmSync(tempXml, { force: true }); } catch { /* temp file */ }
  }
  if (!created?.success) {
    return {
      ok: false,
      code: 'task_create_failed',
      reason: `could not register the operator helper task: ${firstLine(outputOf(created)) || 'schtasks /Create failed'}`,
      fix: 'Check Task Scheduler, then run ezz operator install from an Administrator PowerShell again.',
    };
  }

  recordOperatorHelper({
    installed: true,
    installedAt: new Date().toISOString(),
    version,
    user: operator.name ?? null,
    sid: operator.sid,
    launchHash: crypto.createHash('sha256').update(xml).digest('hex'),
  });

  let started = null;
  try {
    started = await runFile(schtasks, ['/Run', '/TN', HELPER_TASK_NAME], { timeout: 30_000 });
  } catch (error) {
    started = { success: false, stderr: error?.message ?? String(error) };
  }
  const ready = started?.success
    ? await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps })
    : { ready: false, reason: `could not start the helper task: ${firstLine(outputOf(started)) || 'schtasks /Run failed'}` };
  if (!ready.ready) {
    log(`warning: ${ready.reason}`);
    return {
      ok: false,
      installed: true,
      code: 'helper_not_running',
      reason: ready.reason,
      fix: 'Check ezz operator logs; start it with ezz operator start (Administrator PowerShell).',
    };
  }

  const status = await helperStatus({ dataDir, deps });
  return { ok: true, installed: true, status, version };
}

async function requireTaskAction(action, dataDir, deps = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  const server = valueOrCall(deps.isServerMode, isServerMode);
  if (!windows || !server) {
    return {
      error: {
        ok: false,
        code: 'unsupported',
        reason: 'The operator helper is only available on Windows Server in Server mode.',
        fix: 'Nothing was changed.',
      },
    };
  }
  const denied = await elevationFailure(action, deps);
  if (denied) return { error: denied };
  return { runFile: deps.runFile ?? shellRunFile };
}

async function schtasks(runFile, args, deps = {}) {
  try {
    return await runFile(systemTool('schtasks.exe'), args, { timeout: 30_000 });
  } catch (error) {
    return { success: false, stdout: '', stderr: error?.message ?? String(error) };
  }
}

export async function startOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('start', dataDir, deps);
  if (check.error) return check.error;
  const run = await schtasks(check.runFile, ['/Run', '/TN', HELPER_TASK_NAME], deps);
  if (!run.success) {
    return {
      ok: false,
      code: 'task_start_failed',
      reason: `could not start the operator helper task: ${firstLine(outputOf(run)) || 'schtasks /Run failed'}`,
      fix: 'Install it first with ezz operator install from an Administrator PowerShell, then try again.',
    };
  }
  const version = currentVersion(deps);
  const ready = await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps });
  if (!ready.ready) {
    log(`warning: ${ready.reason}`);
    return {
      ok: false,
      code: 'helper_not_running',
      reason: ready.reason,
      fix: 'Check ezz operator logs; run ezz operator restart from an Administrator PowerShell.',
    };
  }
  return { ok: true, status: await helperStatus({ dataDir, deps }) };
}

export async function stopOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('stop', dataDir, deps);
  if (check.error) return check.error;
  const result = await schtasks(check.runFile, ['/End', '/TN', HELPER_TASK_NAME], deps);
  if (!result.success) {
    return {
      ok: false,
      code: 'task_stop_failed',
      reason: `could not stop the operator helper task: ${firstLine(outputOf(result)) || 'schtasks /End failed'}`,
      fix: 'Check Task Scheduler, then run ezz operator stop from an Administrator PowerShell again.',
    };
  }
  return { ok: true, status: await helperStatus({ dataDir, deps }) };
}

export async function restartOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('restart', dataDir, deps);
  if (check.error) return check.error;
  // Ending a task that is not running can fail harmlessly; the Run below is
  // what decides whether the task exists and starts.
  await schtasks(check.runFile, ['/End', '/TN', HELPER_TASK_NAME], deps);
  const run = await schtasks(check.runFile, ['/Run', '/TN', HELPER_TASK_NAME], deps);
  if (!run.success) {
    return {
      ok: false,
      code: 'task_start_failed',
      reason: `could not restart the operator helper task: ${firstLine(outputOf(run)) || 'schtasks /Run failed'}`,
      fix: 'Install it first with ezz operator install from an Administrator PowerShell, then try again.',
    };
  }
  const version = currentVersion(deps);
  const ready = await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps });
  if (!ready.ready) {
    log(`warning: ${ready.reason}`);
    return {
      ok: false,
      code: 'helper_not_running',
      reason: ready.reason,
      fix: 'Check ezz operator logs; run ezz operator restart from an Administrator PowerShell.',
    };
  }
  return { ok: true, status: await helperStatus({ dataDir, deps }) };
}

/**
 * Removes the helper: ends and deletes the scheduled task, removes the helper
 * directory's key, script and status, and records `installed:false`. Never
 * touches PM2 apps, nginx or certificates.
 */
export async function uninstallOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('uninstall', dataDir, deps);
  if (check.error) return check.error;
  await schtasks(check.runFile, ['/End', '/TN', HELPER_TASK_NAME], deps);
  const deleted = await schtasks(check.runFile, ['/Delete', '/TN', HELPER_TASK_NAME, '/F'], deps);
  const deleteText = outputOf(deleted);
  if (!deleted?.success && !/(?:cannot find|does not exist|not found|error:\s*the system cannot find)/i.test(deleteText)) {
    return {
      ok: false,
      code: 'task_delete_failed',
      reason: `could not delete the operator helper task: ${firstLine(deleteText) || 'schtasks /Delete failed'}`,
      fix: 'Check Task Scheduler, then run ezz operator uninstall from an Administrator PowerShell again.',
    };
  }

  const paths = operatorHelperPaths(dataDir);
  const removed = [];
  for (const file of [paths.keyPath, paths.scriptPath, paths.statusPath]) {
    try {
      if (fs.existsSync(file)) {
        fs.rmSync(file, { force: true });
        removed.push(file);
      }
    } catch { /* report below through the remaining files */ }
  }
  try { fs.rmdirSync(paths.dir); } catch { /* not empty or gone */ }
  recordOperatorHelper({ installed: false, uninstalledAt: new Date().toISOString() });
  return {
    ok: true,
    removed,
    status: await helperStatus({ dataDir, deps }),
  };
}

/** The last `lines` lines of the helper log, or an empty tail when absent. */
export function readOperatorHelperLog({ dataDir, lines = 50, deps = {} } = {}) {
  const file = operatorHelperPaths(dataDir).logPath;
  const limit = Math.max(1, Math.min(5000, Number(lines) || 50));
  try {
    const text = fs.readFileSync(file, 'utf8');
    const all = text.replace(/\r\n/g, '\n').split('\n');
    if (all.length > 0 && all[all.length - 1] === '') all.pop();
    const tail = all.slice(-limit);
    return { ok: true, path: file, lines: tail, text: tail.join('\n') };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, path: file, lines: [], text: '' };
    return { ok: false, path: file, lines: [], text: '', error: error?.message ?? String(error) };
  }
}

// ─── Refresh (repair / recover / post-update) ────────────────────────────────

/**
 * Keeps an already-installed helper current after a service repair, recover or
 * package update. Opt-in: does nothing at all when the service-state record
 * does not say the helper was installed. Never installs a missing helper; a
 * deleted task is reported as a warning only. Never throws and callers never
 * fail because of it.
 */
export async function refreshOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  try {
    const windows = valueOrCall(deps.isWindows, isWindows);
    const server = valueOrCall(deps.isServerMode, isServerMode);
    if (!windows || !server) return { ok: true, skipped: true };

    const record = recordedHelper(deps);
    if (record?.installed !== true) return { ok: true, skipped: true };

    const version = currentVersion(deps);
    const runFile = deps.runFile ?? shellRunFile;
    if (process.env.EZ_TEST === '1' && !deps.runFile) {
      return { ok: false, skipped: true, reason: 'test mode without an injected runFile' };
    }

    const task = await queryTask({ runFile, deps });
    if (!task.installed) {
      const reason = 'The operator helper task was not found in Task Scheduler, so it was not reinstalled automatically. Run ezz operator install from an Administrator PowerShell to restore it.';
      try { recordOperatorHelper({ installed: true, lastRefreshError: reason, lastRefreshAt: new Date().toISOString() }); } catch { /* record is advisory */ }
      log(`warning: ${reason}`);
      return { ok: false, skipped: true, reason };
    }

    let operator = deps.operator;
    if (!operator) {
      try {
        const state = typeof deps.dbGet === 'function' ? deps.dbGet(STATE_KEY) : dbGet(STATE_KEY);
        const recorded = state?.operator ?? null;
        if (recorded?.sid) {
          operator = { sid: recorded.sid, name: recorded.name ?? recorded.user ?? null };
        }
      } catch { operator = null; }
    }
    if (!operator) {
      try { operator = await (deps.resolveOperator ?? resolveOperator)({}); } catch { operator = null; }
    }
    if (!operator || !isAccountSid(operator.sid)) {
      const reason = 'No operator account with a SID is recorded, so the helper task could not be refreshed. Run ezz service repair from an Administrator PowerShell, then ezz operator install if needed.';
      log(`warning: ${reason}`);
      return { ok: false, reason };
    }

    const targets = helperLaunchTargets({ dataDir, deps });
    if (!targets.ok) {
      log(`warning: ${targets.reason}`);
      return { ok: false, reason: targets.reason };
    }

    const copied = copyHelperScript({ dataDir, deps });
    if (!copied.ok) {
      log(`warning: ${copied.reason}`);
      return { ok: false, reason: copied.reason };
    }

    const xml = buildHelperTaskXml({
      nodeExe: targets.nodeExe,
      entryScript: targets.entryScript,
      operatorUserId: operator.name || operator.sid,
      workingDir: targets.workingDir,
    });
    const xmlHash = crypto.createHash('sha256').update(xml).digest('hex');
    const paths = operatorHelperPaths(dataDir);
    const tempXml = path.join(paths.dir, `.operator-helper-${process.pid}-${crypto.randomBytes(4).toString('hex')}.xml`);
    const schtasksTool = systemTool('schtasks.exe');
    let created;
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      fs.writeFileSync(tempXml, xml, { mode: 0o600, flag: 'wx' });
      created = await runFile(
        schtasksTool,
        ['/Create', '/TN', HELPER_TASK_NAME, '/XML', tempXml, '/F'],
        { timeout: 30_000 },
      );
    } catch (error) {
      const reason = `could not update the operator helper task: ${error?.message ?? error}`;
      log(`warning: ${reason}`);
      return { ok: false, reason };
    } finally {
      try { fs.rmSync(tempXml, { force: true }); } catch { /* temp file */ }
    }
    if (!created?.success) {
      const reason = `could not update the operator helper task: ${firstLine(outputOf(created)) || 'schtasks /Create failed'}`;
      log(`warning: ${reason}`);
      return { ok: false, reason };
    }

    const launchChanged = record.launchHash !== xmlHash;
    const versionChanged = record.version !== version;
    const needRestart = launchChanged || versionChanged;
    if (needRestart) {
      await schtasks(runFile, ['/End', '/TN', HELPER_TASK_NAME], deps);
      const run = await schtasks(runFile, ['/Run', '/TN', HELPER_TASK_NAME], deps);
      if (!run.success) {
        const reason = `could not restart the operator helper task: ${firstLine(outputOf(run)) || 'schtasks /Run failed'}`;
        try { recordOperatorHelper({ lastRefreshError: reason, lastRefreshAt: new Date().toISOString() }); } catch { /* advisory */ }
        log(`warning: ${reason}`);
        return { ok: false, reason };
      }
      const ready = await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps });
      if (!ready.ready) {
        try { recordOperatorHelper({ lastRefreshError: ready.reason, lastRefreshAt: new Date().toISOString() }); } catch { /* advisory */ }
        log(`warning: ${ready.reason}`);
        return { ok: false, code: 'helper_not_running', reason: ready.reason };
      }
    }

    try {
      recordOperatorHelper({
        installed: true,
        version,
        user: operator.name ?? record.user ?? null,
        sid: operator.sid,
        launchHash: xmlHash,
        refreshedAt: new Date().toISOString(),
        lastRefreshError: null,
      });
    } catch { /* record is advisory */ }
    return { ok: true, refreshed: true, version, status: await helperStatus({ dataDir, deps }) };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}
