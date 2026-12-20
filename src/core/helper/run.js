/**
 * core/helper/run.js
 *
 * The operator helper process (`ezz _operator-helper`, Part A, 1.4.11).
 *
 * It owns the Windows PowerShell 5.1 child that hosts the named pipe, makes
 * the HMAC handshake on the service channel, validates and executes the fixed
 * pm2/npm/git allow-list (no shell), relays operator nginx control requests to
 * the authenticated service, writes the atomic status heartbeat, and restores
 * PM2 once after a server reboot.
 *
 * Every collaborator (clock, spawnHost, exec, boot gate, home) is injectable
 * through `createOperatorHelper({ deps })` so tests never touch real PM2,
 * real scheduled tasks or the real helper pipe.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HELPER_PIPE_NAME,
  HELPER_PROTOCOL_VERSION,
  HELPER_DIR_NAME,
  HELPER_KEY_FILE,
  HELPER_STATUS_FILE,
  OPERATOR_NGINX_COMMANDS,
  MAX_STEP_ENV_VALUE,
  generateNonce,
  clientProof,
  helperProof,
  proofsMatch,
  validateHelperCommand,
  isAllowedExecEnvName,
  isStepEnvName,
} from './protocol.js';
import { replaceStateFile, renameWithRetry, copyFileWithRetry } from '../atomicState.js';
import { getServiceIdentity } from '../service/identity.js';
import { windowsPowerShellPath, windowsCmdPath } from '../platform.js';
import { collectOperatorEnvironment, mergeStepEnvironment, operatorPm2Environment } from './stepEnvironment.js';
import { stepCommandScript, resolveReleaseScriptPath } from './stepScript.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HIDDEN_CONSOLE_RUNNER = path.join(__dirname, 'hidden-console.ps1');

const HEARTBEAT_MS = 10_000;
const RESTART_BASE_MS = 2_000;
const RESTART_MAX_MS = 30_000;
const IDENTITY_CHECK_MS = 60_000;
const MAX_LOG_BYTES = 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
// Matches the deploy engine's STEP_TIMEOUT_MS (20 min): the helper used to
// clamp a 20-minute step to 15 minutes and killed long builds early.
const MAX_EXEC_TIMEOUT_MS = 20 * 60_000;
// Largest tail kept from each of a step's stdout/stderr and returned in the
// exec result. Larger output is kept to its newest bytes rather than killing
// the step or overflowing one helper reply line.
const MAX_STEP_OUTPUT_BYTES = 4 * 1024 * 1024;
// The pipe host relays each service request as one JSON line over stdio;
// 32 MiB matches the client's reply line limit.
const PIPE_HOST_MAX_LINE_BYTES = 32 * 1024 * 1024;
const MUTATING_PM2 = new Set(['start', 'stop', 'restart', 'reload', 'delete']);
const PM2_RPC_PIPE = '\\\\.\\pipe\\rpc.sock';
const PM2_ELEVATED_MESSAGE = 'The PM2 daemon was started from an elevated (Administrator) window, so the operator helper cannot reach it.';
const PM2_ELEVATED_FIX = 'In that elevated window run pm2 save and then pm2 kill; then run pm2 resurrect from a normal (not elevated) window. The helper starts PM2 non-elevated itself after a reboot.';
const BOOT_RESURRECT_TIMEOUT_MS = 120_000;
const BOOT_RETRY_DELAY_MS = 30_000;
const MAX_BOOT_MISSING_NAMES = 50;
const DUMP_BACKUPS_KEPT = 5;
const DUMP_BACKUP_RE = /^dump\.pm2\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.bak$/;
const PIPE_HOST_VERSION_PREFIX = '# EASY_DEVOPS_PIPE_HOST_VERSION:';
const SERVICE_PROCESS_QUERY = [
  "$svc = Get-CimInstance -ClassName Win32_Service -Filter \"Name='EasyDevOps'\" -ErrorAction Stop",
  '$spid = [int]$svc.ProcessId',
  '$dpids = @()',
  "if ($spid -gt 0) { $dpids = @(Get-CimInstance -ClassName Win32_Process -Filter ('ParentProcessId=' + $spid) -ErrorAction SilentlyContinue | Where-Object { $_.Name -ieq 'node.exe' } | ForEach-Object { [int]$_.ProcessId }) }",
  "Write-Output ('SERVICE_PID=' + $spid)",
  "Write-Output ('DAEMON_PIDS=' + (($dpids | Sort-Object -Unique) -join ','))",
].join('; ');

export function readPipeHostVersion(scriptFile) {
  try {
    const first = fs.readFileSync(scriptFile, 'utf8').split(/\r?\n/, 1)[0].trim();
    if (!first.startsWith(PIPE_HOST_VERSION_PREFIX)) return null;
    const value = first.slice(PIPE_HOST_VERSION_PREFIX.length).trim();
    return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function normalizeDaemonPids(value) {
  const raw = Array.isArray(value)
    ? value
    : (Array.isArray(value?.daemonPids) ? value.daemonPids : (Array.isArray(value?.pids) ? value.pids : []));
  const pids = [];
  for (const item of raw) {
    const n = Number(item);
    if (Number.isInteger(n) && n > 0 && !pids.includes(n)) pids.push(n);
  }
  return pids.sort((a, b) => a - b);
}

function samePidList(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function serviceSidListFor(identity) {
  const sids = [];
  const push = (sid) => {
    if (typeof sid !== 'string' || !/^S-1-\d+(?:-\d+)+$/.test(sid.trim())) return;
    const value = sid.trim();
    if (!sids.includes(value)) sids.push(value);
  };
  if (identity && typeof identity === 'object') {
    push(identity.sid);
    push(identity.configuredSid);
    push(identity.virtualAccountSid);
    for (const sid of Array.isArray(identity.serviceSids) ? identity.serviceSids : []) push(sid);
  }
  return sids;
}

/** This package's version, read relative to this file. */
export function packageVersion() {
  try {
    const root = path.resolve(__dirname, '..', '..', '..');
    return String(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
  } catch {
    return '0.0.0';
  }
}

/** Paths the helper uses under the shared data directory. */
export function operatorHelperPaths(dataDir) {
  const root = path.resolve(String(dataDir));
  const dir = path.join(root, HELPER_DIR_NAME);
  return {
    dir,
    keyPath: path.join(dir, HELPER_KEY_FILE),
    statusPath: path.join(dir, HELPER_STATUS_FILE),
    scriptPath: path.join(dir, 'pipe-host.ps1'),
    logPath: path.join(root, 'logs', 'operator-helper.log'),
  };
}

function valueOrCall(value, fallback) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer ?? fallback;
  } catch {
    return fallback;
  }
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? '';
}

function writeAtomicFile(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceStateFile(file, body);
}

function filterExecEnv(env, { step = false } = {}) {
  if (!env || typeof env !== 'object') return null;
  const result = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (value.length > MAX_STEP_ENV_VALUE || value.includes('\0')) continue;
    if (!isAllowedExecEnvName(name) && !(step && isStepEnvName(name))) continue;
    result[name] = value;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function normalizeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_EXEC_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_EXEC_TIMEOUT_MS);
}

function pickRunnable(candidates) {
  const runnable = ['.cmd', '.bat', '.exe'];
  const match = candidates.find((c) => runnable.includes(c.slice(c.lastIndexOf('.')).toLowerCase()));
  return match ?? candidates[0] ?? null;
}

function appendLogFile(paths, line, nowMs) {
  try {
    fs.mkdirSync(path.dirname(paths.logPath), { recursive: true });
    try {
      const stat = fs.statSync(paths.logPath);
      if (stat.size > MAX_LOG_BYTES) {
        const rotated = `${paths.logPath}.1`;
        try { fs.rmSync(rotated, { force: true }); } catch { /* replacing an old rotation */ }
        try {
          renameWithRetry(paths.logPath, rotated);
        } catch {
          try { fs.truncateSync(paths.logPath, 0); } catch { /* bounded best effort */ }
        }
      }
    } catch { /* no log file yet */ }
    const stamp = new Date(nowMs).toISOString();
    fs.appendFileSync(paths.logPath, `[${stamp}] ${String(line).replace(/[\r\n]+/g, ' ')}\n`, 'utf8');
  } catch {
    // Logging must never crash the helper.
  }
}

/**
 * Creates an operator helper instance (the process entry and tests share it).
 */
export function createOperatorHelper({ deps = {} } = {}) {
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const version = deps.version ?? packageVersion();
  const fsApi = deps.fsApi ?? fs;

  let dataDir = deps.dataDir ?? null;
  let paths = dataDir ? operatorHelperPaths(dataDir) : null;
  let key = deps.key ?? null;
  let operator = deps.operator ?? null;
  let serviceAccount = deps.serviceAccount ?? null;
  let scriptPath = deps.scriptPath ?? null;
  let serviceIdentity = deps.serviceIdentity ?? null;

  const status = {
    pid: process.pid,
    pipeHostPid: null,
    version,
    startedAt: null,
    at: null,
    pipeReady: false,
    serviceConnected: false,
    serviceVersion: null,
    serviceReason: null,
    serviceAccount: serviceIdentity?.account ?? null,
    serviceSid: serviceIdentity?.sid ?? null,
    serviceDaemonPids: [],
    lastError: null,
    pm2: {
      home: null,
      node: null,
      nodeSource: null,
      breakaway: null,
      elevated: false,
      at: null,
    },
    bootRestore: null,
  };

  const connections = new Map();
  const pendingOperator = new Map(); // String(reqId) -> { reqId, operatorConnId, serviceConnId }
  let serviceConnId = null;
  let host = null;
  let hostStartedAt = 0;
  let hostGeneration = 0;
  let hostDaemonPids = [];
  let refreshInFlight = null;
  let stopping = false;
  let restartDelayMs = RESTART_BASE_MS;
  let restartTimer = null;
  let heartbeatTimer = null;
  let identityTimer = null;
  let heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS;
  let bootRestoreDone = false;
  let bootRestorePromise = null;
  let stoppedResolve = null;
  let stepBaseEnvCache = null;
  let stepBaseEnvPromise = null;
  let stepEnvWarned = false;
  let pm2ContextCache = null;
  let pm2ContextPromise = null;
  let pm2ContextLogged = false;
  let pm2RuntimeWarned = false;
  let breakawayDeniedLogged = false;
  const resetPm2Context = () => {
    pm2ContextCache = null;
    pm2ContextPromise = null;
  };
  const stoppedPromise = new Promise((resolve) => { stoppedResolve = resolve; });

  const log = (line) => {
    const stamp = now();
    if (paths) appendLogFile(paths, line, stamp);
  };

  const writeStatus = () => {
    status.at = new Date(now()).toISOString();
    if (!paths) return;
    const body = `${JSON.stringify({ ...status }, null, 2)}\n`;
    try {
      writeAtomicFile(paths.statusPath, body);
    } catch (err) {
      appendLogFile(paths, `[operator-helper] could not write status.json: ${err?.message ?? err}`, now());
    }
  };

  const loadServiceAccount = async () => {
    if (serviceAccount) return serviceAccount;
    const mod = await import('../service/winsw.js');
    serviceAccount = mod.SERVICE_ACCOUNT;
    return serviceAccount;
  };

  const resolveIdentity = async ({ fresh = false } = {}) => {
    const injected = deps.serviceIdentity;
    if (injected && typeof injected === 'object' && (injected.account || injected.sid || injected.supported === false)) {
      serviceIdentity = injected;
      return injected;
    }
    try {
      const identity = await getServiceIdentity({
        dataDir,
        fresh,
        deps: deps.identityDeps ?? {},
      });
      if (identity && typeof identity === 'object' && identity.supported !== false) {
        let resolved = identity;
        if (!resolved.sid || resolved.source === 'fallback' || resolved.source === 'configured') {
          // The elevated install/repair recorded the live identity; use it
          // when a non-elevated query could not read the service.
          try {
            const recorded = (await import('../db.js')).dbGet('service-state')?.operatorHelper ?? null;
            if (recorded && typeof recorded.serviceSid === 'string' && /^S-1-\d+(?:-\d+)+$/.test(recorded.serviceSid)) {
              const sids = Array.isArray(resolved.serviceSids) ? [...resolved.serviceSids] : [];
              if (!sids.includes(recorded.serviceSid)) sids.push(recorded.serviceSid);
              resolved = {
                ...resolved,
                account: resolved.source === 'configured' && resolved.account
                  ? resolved.account
                  : (recorded.serviceAccount ?? resolved.account),
                sid: resolved.sid ?? recorded.serviceSid,
                source: resolved.source === 'configured' ? 'configured' : 'recorded',
                serviceSids: sids,
              };
            }
          } catch { /* the query answer stays */ }
        }
        serviceIdentity = resolved;
        return resolved;
      }
    } catch { /* fall back to the configured account */ }
    const fallback = {
      supported: true,
      ok: true,
      account: deps.serviceAccount ?? await loadServiceAccount(),
      sid: null,
      source: 'fallback',
      configuredAccount: await loadServiceAccount(),
      configuredSid: null,
      virtualAccountSid: null,
      serviceSids: [],
    };
    serviceIdentity = fallback;
    return fallback;
  };

  const normalizeProcessInfo = (value) => {
    if (!value || typeof value !== 'object') {
      return { ok: false, servicePid: 0, daemonPids: [], error: 'no service process answer' };
    }
    return {
      ok: value.ok !== false,
      servicePid: Number.isInteger(Number(value.servicePid)) && Number(value.servicePid) > 0
        ? Number(value.servicePid)
        : 0,
      daemonPids: normalizeDaemonPids(value),
      ...(typeof value.error === 'string' && value.error ? { error: value.error } : {}),
    };
  };

  const resolveServiceProcesses = async () => {
    if (typeof deps.serviceProcesses === 'function') {
      try {
        return normalizeProcessInfo(await deps.serviceProcesses({}));
      } catch (error) {
        return { ok: false, servicePid: 0, daemonPids: [], error: error?.message ?? String(error) };
      }
    }
    if (deps.serviceProcesses && typeof deps.serviceProcesses === 'object') {
      return normalizeProcessInfo(deps.serviceProcesses);
    }
    if (process.env.EZ_TEST === '1' && !deps.runFile && !deps.powershellRun) {
      return { ok: false, servicePid: 0, daemonPids: [], error: 'test mode without an injected runFile' };
    }
    let result;
    try {
      const powershell = deps.powershellPath ?? windowsPowerShellPath();
      const runFile = deps.powershellRun ?? deps.runFile ?? (await import('../shell.js')).runFile;
      const platform = await import('../platform.js');
      const cwd = deps.cwd ?? platform.neutralCwd();
      result = await runFile(
        powershell,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SERVICE_PROCESS_QUERY],
        { cwd, timeout: 15_000 },
      );
    } catch (error) {
      return { ok: false, servicePid: 0, daemonPids: [], error: error?.message ?? String(error) };
    }
    if (!result || result.success === false) {
      return {
        ok: false,
        servicePid: 0,
        daemonPids: [],
        error: firstLine(result?.stderr) || firstLine(result?.stdout) || 'the service process query failed',
      };
    }
    const text = String(result.stdout ?? '');
    const serviceMatch = /^\s*SERVICE_PID=(\d+)\s*$/mi.exec(text);
    const daemonMatch = /^\s*DAEMON_PIDS=([0-9,\s]*)\s*$/mi.exec(text);
    const servicePid = serviceMatch ? Number(serviceMatch[1]) : 0;
    const daemonPids = normalizeDaemonPids(daemonMatch ? daemonMatch[1].split(',') : []);
    return {
      ok: true,
      servicePid: Number.isInteger(servicePid) && servicePid > 0 ? servicePid : 0,
      daemonPids,
    };
  };

  const applyIdentity = (identity) => {
    if (!identity || typeof identity !== 'object') return;
    status.serviceAccount = identity.account ?? status.serviceAccount;
    status.serviceSid = identity.sid ?? status.serviceSid;
  };

  const collectStepBaseEnv = async () => {
    if (deps.stepBaseEnv && typeof deps.stepBaseEnv === 'object') return { ...deps.stepBaseEnv };
    if (stepBaseEnvCache) return stepBaseEnvCache;
    if (!stepBaseEnvPromise) {
      stepBaseEnvPromise = (async () => {
        let result;
        try {
          if (typeof deps.collectStepEnvironment === 'function') {
            const answer = await deps.collectStepEnvironment({
              operatorSid: operator?.sid ?? null,
              operatorName: operator?.name ?? null,
            });
            result = answer && typeof answer === 'object'
              ? { ok: answer.ok !== false, env: answer.env ?? null, error: answer.error ?? null }
              : { ok: false, env: null, error: 'the injected environment collector returned nothing' };
          } else {
            const runFile = deps.envRun
              ?? deps.runFile
              ?? (async (...args) => (await import('../shell.js')).runFile(...args));
            result = await collectOperatorEnvironment({
              runFile,
              powershellPath: deps.powershellPath ?? windowsPowerShellPath(),
              operatorSid: operator?.sid ?? null,
              cwd: deps.cwd,
            });
          }
        } catch (error) {
          result = { ok: false, env: null, error: error?.message ?? String(error) };
        }
        if (result && result.ok === false && !stepEnvWarned) {
          stepEnvWarned = true;
          log(`[operator-helper] could not read the operator environment (${result.error ?? 'unknown error'}); using the helper environment with the essentials filled in.`);
        }
        if (result?.env && typeof result.env === 'object') {
          stepBaseEnvCache = result.env;
          return result.env;
        }
        return { ...process.env };
      })().finally(() => { stepBaseEnvPromise = null; });
    }
    return stepBaseEnvPromise;
  };

  const runHiddenConsole = async ({
    file, args, cwd, env, timeoutMs, breakaway = false, killTree = true,
  }) => {
    const ps = deps.powershellPath ?? windowsPowerShellPath();
    const payloadObject = { file, args: args ?? [], cwd, env };
    if (breakaway) payloadObject.breakaway = true;
    const payload = JSON.stringify(payloadObject);
    // Stream the output into a bounded tail so a noisy build (Turbopack and
    // Next print a lot) never hits the full-capture kill and never produces a
    // helper reply line larger than the channel accepts.
    const tail = () => {
      let text = '';
      return {
        push(chunk) {
          text += String(chunk ?? '');
          if (text.length > MAX_STEP_OUTPUT_BYTES * 2) {
            text = text.slice(text.length - MAX_STEP_OUTPUT_BYTES);
          }
        },
        value() {
          return text.length > MAX_STEP_OUTPUT_BYTES ? text.slice(text.length - MAX_STEP_OUTPUT_BYTES) : text;
        },
      };
    };
    const outTail = tail();
    const errTail = tail();
    let result;
    try {
      result = await execFunction(ps, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HIDDEN_CONSOLE_RUNNER,
      ], {
        cwd,
        timeout: timeoutMs,
        input: payload,
        killTree,
        output: 'stream',
        onData: (text, stream) => {
          (stream === 'stderr' ? errTail : outTail).push(text);
        },
      });
    } catch (error) {
      return {
        ok: false,
        code: 'command_failed',
        stdout: '',
        stderr: error?.message ?? String(error),
        exitCode: null,
        ...(breakaway ? { breakaway: 'ok' } : {}),
      };
    }
    const ok = result?.success === true;
    const streamedStdout = outTail.value();
    const streamedStderr = errTail.value();
    const stdout = streamedStdout || (typeof result?.stdout === 'string' ? result.stdout : '');
    let stderrRaw = streamedStderr || (typeof result?.stderr === 'string' ? result.stderr : '');
    let breakawayState = null;
    if (breakaway) {
      if (/^EZ_BREAKAWAY=denied\r?$/m.test(stderrRaw)) {
        breakawayState = 'denied';
        stderrRaw = stderrRaw
          .split(/\r?\n/)
          .filter((line) => line.trim() !== 'EZ_BREAKAWAY=denied')
          .join('\n');
      } else {
        breakawayState = 'ok';
      }
    }
    const exitCode = Number.isInteger(result?.exitCode) ? result.exitCode : (ok ? 0 : null);
    const stderr = ok
      ? stderrRaw
      : (stderrRaw || result?.error || (exitCode !== null ? `command exited with code ${exitCode}` : 'command failed'));
    return {
      ok,
      code: ok ? 'ok' : 'command_failed',
      stdout,
      stderr,
      exitCode,
      ...(breakaway ? { breakaway: breakawayState } : {}),
    };
  };

  const resolveStepInvocation = async (cmd, argv, { stepDir, ctx, env }) => {
    if (typeof stepDir !== 'string' || !stepDir || !path.isAbsolute(stepDir)) {
      return { ok: false, error: 'The release folder for this step is missing or not absolute.' };
    }
    if (cmd === 'npm') {
      const stepCtx = { ...ctx, pathEnv: env?.PATH ?? env?.Path ?? ctx.pathEnv };
      const resolved = await resolveCommandInvocation('npm', argv, stepCtx);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      return { ok: true, file: resolved.file, args: resolved.args, cwd: stepDir, hiddenConsole: true };
    }
    if (cmd === 'powershell' || cmd === 'cmd') {
      const location = stepCommandScript(cmd, argv);
      if (!location) return { ok: false, error: `The ${cmd} step command is missing its script.` };
      const resolved = resolveReleaseScriptPath(stepDir, location.script, location.extensions, { fsApi });
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const nextArgv = [...argv];
      nextArgv[location.index] = resolved.path;
      const file = cmd === 'powershell'
        ? (deps.powershellPath ?? windowsPowerShellPath())
        : (deps.cmdPath ?? windowsCmdPath());
      return { ok: true, file, args: nextArgv, cwd: stepDir, hiddenConsole: true };
    }
    if (cmd === 'git') {
      return { ok: true, file: deps.gitPath ?? 'git', args: [...argv], cwd: stepDir, hiddenConsole: false };
    }
    return { ok: false, error: `The "${cmd}" command cannot run as a deploy step through the operator helper.` };
  };

  // ── command execution ─────────────────────────────────────────────────────

  const defaultExec = async (file, args, options) => {
    if (process.env.EZ_TEST === '1' && typeof deps.exec !== 'function' && typeof deps.runFile !== 'function') {
      throw new Error('The operator helper tests must inject deps.exec before running a command.');
    }
    const { runFile } = await import('../shell.js');
    return runFile(file, args, options);
  };
  const execFunction = (...args) => {
    const fn = deps.exec ?? deps.runFile ?? defaultExec;
    return fn(...args);
  };

  const getExecContext = async () => {
    const platform = await import('../platform.js');
    const cwd = deps.cwd ?? platform.neutralCwd();
    return {
      run: execFunction,
      cwd,
      execPath: deps.execPath ?? process.execPath,
      fsApi,
      npmCliPath: deps.npmCliPath,
      pathEnv: deps.pathEnv ?? process.env.PATH ?? '',
      gitPath: deps.gitPath,
    };
  };

  const locatePm2 = async ({ run, cwd }) => {
    let result;
    try {
      result = await run('where.exe', ['pm2'], { cwd, timeout: 15_000 });
    } catch (err) {
      return { installed: false, path: null, kind: null, error: err?.message ?? String(err) };
    }
    if (!result || result.success === false || !String(result.stdout ?? '').trim()) {
      return { installed: false, path: null, kind: null };
    }
    const candidates = String(result.stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const chosen = pickRunnable(candidates);
    if (!chosen) return { installed: false, path: null, kind: null };
    return { installed: true, path: chosen, kind: chosen.toLowerCase().endsWith('.exe') ? 'exe' : 'script' };
  };

  const findNpmCli = (ctx) => {
    if (ctx.npmCliPath) {
      try { if (fsApi.existsSync(ctx.npmCliPath)) return ctx.npmCliPath; } catch { /* ignore */ }
    }
    const dirs = [path.dirname(ctx.execPath), ...String(ctx.pathEnv ?? '').split(path.delimiter)];
    const seen = new Set();
    for (const raw of dirs) {
      if (!raw) continue;
      const dir = raw.replace(/^"|"$/g, '');
      if (!path.isAbsolute(dir)) continue;
      const key = dir.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const cli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      try { if (fsApi.existsSync(cli)) return cli; } catch { /* try next */ }
    }
    return null;
  };

  const resolveCommandInvocation = async (cmd, argv, ctx) => {
    if (cmd === 'git') return { ok: true, file: ctx.gitPath ?? 'git', args: [...argv] };
    if (cmd === 'npm') {
      const cli = findNpmCli(ctx);
      if (!cli) {
        return {
          ok: false,
          error: 'Could not locate npm-cli.js next to Node or on PATH. Install Node with npm, then try again.',
        };
      }
      return { ok: true, file: ctx.execPath, args: [cli, ...argv] };
    }
    if (cmd === 'pm2') {
      const located = await locatePm2({ run: ctx.run, cwd: ctx.cwd });
      if (!located.installed) {
        return { ok: false, error: 'PM2 was not found on PATH. Install it with npm install -g pm2, then try again.' };
      }
      if (located.kind === 'exe') return { ok: true, file: located.path, args: [...argv] };
      const dir = path.dirname(located.path);
      const pm2Js = path.join(dir, 'node_modules', 'pm2', 'bin', 'pm2');
      return { ok: true, file: ctx.execPath, args: [pm2Js, ...argv] };
    }
    return { ok: false, error: `Unsupported helper command "${cmd}".` };
  };

  const pm2DaemonPipeExists = () => {
    if (deps.pm2PipeExists !== undefined) {
      try {
        return typeof deps.pm2PipeExists === 'function'
          ? Boolean(deps.pm2PipeExists())
          : Boolean(deps.pm2PipeExists);
      } catch {
        return false;
      }
    }
    if (process.platform !== 'win32') return false;
    try { return Boolean(fsApi.existsSync(PM2_RPC_PIPE)); } catch { return false; }
  };

  const fileExists = (file) => {
    try { return Boolean(fsApi.existsSync(file)); } catch { return false; }
  };

  const envPathValue = (env) => {
    for (const [name, value] of Object.entries(env ?? {})) {
      if (name.toLowerCase() === 'path' && typeof value === 'string') return value;
    }
    return '';
  };

  const pm2Context = async () => {
    if (deps.pm2Context && typeof deps.pm2Context === 'object') return deps.pm2Context;
    if (pm2ContextCache) return pm2ContextCache;
    if (!pm2ContextPromise) {
      pm2ContextPromise = (async () => {
        const baseEnv = await collectStepBaseEnv();
        const { env, pm2Home } = operatorPm2Environment(baseEnv);
        const ctx = await getExecContext();
        const located = await locatePm2({ run: ctx.run, cwd: ctx.cwd });
        const runtimeDir = path.dirname(deps.execPath ?? process.execPath).toLowerCase();
        let node = null;
        let nodeSource = null;
        if (located.installed && located.path) {
          const beside = path.join(path.dirname(located.path), 'node.exe');
          if (fileExists(beside)) {
            node = beside;
            nodeSource = 'pm2-dir';
          }
        }
        if (!node) {
          for (const raw of String(envPathValue(env)).split(';')) {
            const dir = raw.trim().replace(/^"|"$/g, '');
            if (!dir || !path.isAbsolute(dir)) continue;
            if (dir.toLowerCase() === runtimeDir) continue;
            const candidate = path.join(dir, 'node.exe');
            if (fileExists(candidate)) {
              node = candidate;
              nodeSource = 'path';
              break;
            }
          }
        }
        if (!node) {
          node = deps.execPath ?? process.execPath;
          nodeSource = 'runtime';
          if (!pm2RuntimeWarned) {
            pm2RuntimeWarned = true;
            log("[operator-helper] pm2: no Node found on the operator's PATH; PM2 runs on the service runtime copy (the runtime folder stays in use while PM2 runs)");
          }
        }
        if (!pm2ContextLogged) {
          pm2ContextLogged = true;
          log(`[operator-helper] pm2: PM2_HOME=${pm2Home}, node=${node} (${nodeSource})`);
        }
        status.pm2.home = pm2Home;
        status.pm2.node = node;
        status.pm2.nodeSource = nodeSource;
        status.pm2.at = new Date(now()).toISOString();
        writeStatus();
        return { env, pm2Home, node, nodeSource };
      })().then((value) => {
        pm2ContextCache = value;
        return value;
      }).finally(() => { pm2ContextPromise = null; });
    }
    return pm2ContextPromise;
  };

  const runInvocation = async (cmd, argv, { timeoutMs, env, cwd, invocation, replaceEnv = false }) => {
    const run = execFunction;
    const target = invocation ?? await resolveCommandInvocation(cmd, argv, {
      run,
      cwd,
      execPath: deps.execPath ?? process.execPath,
      fsApi,
      npmCliPath: deps.npmCliPath,
      pathEnv: deps.pathEnv ?? process.env.PATH ?? '',
      gitPath: deps.gitPath,
    });
    if (!target.ok) {
      return { ok: false, code: 'command_failed', stdout: '', stderr: target.error, exitCode: null };
    }
    let result;
    try {
      result = await run(target.file, target.args, {
        cwd,
        timeout: timeoutMs,
        ...(env ? { env } : {}),
        ...(replaceEnv ? { replaceEnv: true } : {}),
        output: 'full',
      });
    } catch (err) {
      return { ok: false, code: 'command_failed', stdout: '', stderr: err?.message ?? String(err), exitCode: null };
    }
    const ok = result?.success === true;
    const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
    const stderrText = typeof result?.stderr === 'string' ? result.stderr : '';
    const exitCode = Number.isInteger(result?.exitCode) ? result.exitCode : (ok ? 0 : null);
    const stderr = ok
      ? stderrText
      : (stderrText || result?.error || (exitCode !== null ? `command exited with code ${exitCode}` : 'command failed'));
    return { ok, code: ok ? 'ok' : 'command_failed', stdout, stderr, exitCode };
  };

  /** Copies dump.pm2 to dump.pm2.<timestamp>.bak and keeps the newest DUMP_BACKUPS_KEPT. */
  const backupDump = (pm2Home) => {
    if (!pm2Home) return { ok: false, error: 'the PM2 home is unknown' };
    const dump = path.join(pm2Home, 'dump.pm2');
    let stat;
    try {
      stat = fsApi.statSync(dump);
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, file: null };
      return { ok: false, error: error?.code ?? error?.message ?? String(error) };
    }
    if (!stat.isFile() || stat.size === 0) return { ok: true, file: null };
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const file = path.join(pm2Home, `dump.pm2.${stamp}.bak`);
    try {
      // The shared helper retries Windows sharing violations (PM2 may be writing it).
      (typeof deps.copyFile === 'function' ? deps.copyFile : copyFileWithRetry)(dump, file);
    } catch (error) {
      return { ok: false, error: error?.code ?? error?.message ?? String(error) };
    }
    try {
      // Only our own timestamped copies; PM2's own dump.pm2.bak is never touched.
      const ours = fsApi.readdirSync(pm2Home)
        .filter((name) => DUMP_BACKUP_RE.test(name))
        .sort();
      for (const name of ours.slice(0, Math.max(0, ours.length - DUMP_BACKUPS_KEPT))) {
        try { fsApi.rmSync(path.join(pm2Home, name), { force: true }); } catch { /* next time */ }
      }
    } catch { /* pruning is best effort */ }
    return { ok: true, file };
  };

  const runPm2Command = async (argv, { timeoutMs = DEFAULT_EXEC_TIMEOUT_MS, env = null, autoSave = true } = {}) => {
    const ctx = await getExecContext();
    const pm2Ctx = await pm2Context();
    const located = await locatePm2({ run: ctx.run, cwd: ctx.cwd });
    if (!located.installed) {
      return {
        ok: false,
        code: 'command_failed',
        stdout: '',
        stderr: 'PM2 was not found on PATH. Install it with npm install -g pm2, then try again.',
        exitCode: null,
      };
    }
    if (argv[0] === 'save') {
      // Never overwrite the only copy of the saved list: keep the last
      // DUMP_BACKUPS_KEPT copies, and refuse to save when the copy fails.
      const backup = backupDump(pm2Ctx.pm2Home);
      if (!backup.ok) {
        log(`[operator-helper] pm2 save refused: could not back up ${path.join(pm2Ctx.pm2Home, 'dump.pm2')} (${backup.error})`);
        return {
          ok: false,
          code: 'command_failed',
          stdout: '',
          stderr: `pm2 save was not run: dump.pm2 could not be backed up first (${backup.error}). The saved list is unchanged.`,
          exitCode: null,
        };
      }
    }
    let invocation;
    if (located.kind === 'exe') {
      invocation = { file: located.path, args: [...argv] };
    } else {
      const dir = path.dirname(located.path);
      const pm2Js = path.join(dir, 'node_modules', 'pm2', 'bin', 'pm2');
      invocation = { file: pm2Ctx.node, args: [pm2Js, ...argv] };
    }
    const pm2Env = mergeStepEnvironment(pm2Ctx.env, filterExecEnv(env) ?? {});
    let result;
    if (!pm2DaemonPipeExists()) {
      result = await runHiddenConsole({
        file: invocation.file,
        args: invocation.args,
        cwd: ctx.cwd,
        env: pm2Env,
        timeoutMs,
        breakaway: true,
        killTree: false,
      });
      const breakaway = result.breakaway ?? 'ok';
      delete result.breakaway;
      status.pm2.breakaway = breakaway === 'denied' ? 'denied' : 'ok';
      if (breakaway === 'denied' && !breakawayDeniedLogged) {
        breakawayDeniedLogged = true;
        log("[operator-helper] pm2: Windows did not let PM2 leave the helper task's job; ending the helper task may stop PM2");
      }
    } else {
      result = await runInvocation('pm2', argv, {
        timeoutMs,
        env: pm2Env,
        replaceEnv: true,
        cwd: ctx.cwd,
        invocation: { ok: true, file: invocation.file, args: invocation.args },
      });
    }
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (argv[0] === 'resurrect' && /No processes saved|DUMP file doesn't exist/i.test(output)) {
      result = {
        ...result,
        ok: false,
        code: 'command_failed',
        stderr: `pm2 resurrect found no dump.pm2 in ${pm2Ctx.pm2Home}`,
      };
    }
    if (/connect EPERM/i.test(output) && /rpc\.sock/i.test(output)) {
      result = {
        ...result,
        ok: false,
        code: 'pm2_elevated',
        stderr: `${PM2_ELEVATED_MESSAGE} ${PM2_ELEVATED_FIX}`,
      };
      status.pm2.elevated = true;
    } else if (result.ok) {
      status.pm2.elevated = false;
    }
    status.pm2.at = new Date(now()).toISOString();
    writeStatus();
    if (result.ok && autoSave && MUTATING_PM2.has(argv[0]) && status.bootRestore?.ok === false) {
      // The boot restore of this boot did not bring every app back: the PM2
      // list is incomplete, and saving it would drop the missing apps from
      // dump.pm2 for every later reboot. The operator saves once all are back.
      log(`[operator-helper] pm2 save after pm2 ${argv[0]} skipped: the boot restore was incomplete (${status.bootRestore.online ?? 0} of ${status.bootRestore.expected ?? 0} apps online), so dump.pm2 is kept as it is. Run pm2 save yourself once every app is back.`);
    } else if (result.ok && autoSave && MUTATING_PM2.has(argv[0])) {
      const save = await runPm2Command(['save'], {
        timeoutMs: Math.min(timeoutMs, DEFAULT_EXEC_TIMEOUT_MS),
        env,
        autoSave: false,
      });
      if (!save.ok) {
        log(`[operator-helper] pm2 save after pm2 ${argv[0]} failed: ${firstLine(save.stderr) || save.code}`);
      }
    }
    return result;
  };

  const executeCommand = async (cmd, argv, { timeoutMs = DEFAULT_EXEC_TIMEOUT_MS, env = null, autoSave = true, stepDir = null } = {}) => {
    const ctx = await getExecContext();
    if (stepDir) {
      const baseEnv = await collectStepBaseEnv();
      const stepEnv = filterExecEnv(env, { step: true });
      const fullEnv = mergeStepEnvironment(baseEnv, stepEnv ?? {});
      const invocation = await resolveStepInvocation(cmd, argv, { stepDir, ctx, env: fullEnv });
      if (!invocation.ok) {
        return { ok: false, code: 'command_not_allowed', stdout: '', stderr: invocation.error, exitCode: null };
      }
      let result;
      if (invocation.hiddenConsole) {
        result = await runHiddenConsole({
          file: invocation.file,
          args: invocation.args,
          cwd: invocation.cwd,
          env: fullEnv,
          timeoutMs,
        });
      } else {
        result = await runInvocation(cmd, argv, {
          timeoutMs,
          env: fullEnv,
          replaceEnv: true,
          cwd: invocation.cwd,
          invocation: { ok: true, file: invocation.file, args: invocation.args },
        });
      }
      return result;
    }
    if (cmd === 'pm2') {
      return runPm2Command(argv, { timeoutMs, env, autoSave });
    }
    const result = await runInvocation(cmd, argv, {
      timeoutMs,
      env,
      cwd: ctx.cwd,
      invocation: cmd === 'git' ? { ok: true, file: ctx.gitPath ?? 'git', args: [...argv] } : null,
    });
    return result;
  };

  const readDumpApps = (dumpPath) => {
    try {
      const raw = String(fsApi.readFileSync(dumpPath, 'utf8')).replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const names = [];
      const seen = new Set();
      for (const item of parsed) {
        const name = typeof item === 'string'
          ? item
          : (item && typeof item.name === 'string' ? item.name : '');
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
      return names;
    } catch {
      return [];
    }
  };

  const collectInfo = async () => {
    const ctx = await getExecContext();
    const pm2Ctx = await pm2Context();
    const home = deps.home ?? (() => {
      try { return os.homedir(); } catch { return os.tmpdir(); }
    })();
    const user = deps.user
      ?? operator?.user
      ?? operator?.name
      ?? (() => {
        try { return os.userInfo().username; } catch { return `${os.hostname()}\\operator`; }
      })();
    let pm2HomeDir;
    if (deps.pm2HomeDir) pm2HomeDir = deps.pm2HomeDir;
    else if (deps.home) pm2HomeDir = path.join(deps.home, '.pm2');
    else pm2HomeDir = pm2Ctx.pm2Home;

    const located = await locatePm2({ run: ctx.run, cwd: ctx.cwd });
    const dumpPath = path.join(pm2HomeDir, 'dump.pm2');
    let dumpExists = false;
    try {
      const stat = fsApi.statSync(dumpPath);
      dumpExists = stat.isFile() && stat.size > 0;
    } catch { dumpExists = false; }
    const dumpApps = dumpExists ? readDumpApps(dumpPath) : [];

    let pidRunning = false;
    try {
      const pidText = fsApi.readFileSync(path.join(pm2HomeDir, 'pm2.pid'), 'utf8').trim();
      const pid = Number(pidText);
      pidRunning = Number.isInteger(pid) && pid > 0;
    } catch { pidRunning = false; }
    const daemonRunning = pm2DaemonPipeExists() || pidRunning;

    return {
      pm2: {
        installed: located.installed,
        daemonRunning,
        path: located.path,
        dumpExists,
        pm2Home: pm2HomeDir,
        node: pm2Ctx.node,
        nodeSource: pm2Ctx.nodeSource,
        dumpApps,
      },
      operator: { user, home },
    };
  };

  // ── host framing ──────────────────────────────────────────────────────────

  const sendToConn = (connId, msg) => {
    if (!host) return false;
    try {
      return host.write(`${JSON.stringify({ conn: connId, line: JSON.stringify(msg) })}\n`);
    } catch {
      return false;
    }
  };

  const closePipeConnection = (connId) => {
    if (!host) return;
    try { host.write(`${JSON.stringify({ conn: connId, close: true })}\n`); } catch { /* gone */ }
  };

  const operatorUnreachable = (reqId) => ({
    type: 'operator-response',
    reqId,
    ok: false,
    code: 'service_unreachable',
    output: 'The Easy DevOps service is not connected to the operator helper.',
    message: 'The Easy DevOps service is not connected to the operator helper.',
    fix: 'Start the Easy DevOps service, then try again. If the helper is not installed: ezz operator install (Administrator PowerShell).',
  });

  const failPendingOperators = () => {
    const entries = [...pendingOperator.values()];
    pendingOperator.clear();
    for (const entry of entries) {
      const owner = connections.get(entry.operatorConnId);
      if (owner && owner.role === 'operator') {
        sendToConn(owner.id, operatorUnreachable(entry.reqId));
      }
    }
  };

  const dropConnection = (connId, { notifyPipe = false } = {}) => {
    const conn = connections.get(connId);
    if (!conn) return;
    connections.delete(connId);
    for (const [keyId, entry] of [...pendingOperator.entries()]) {
      if (entry.operatorConnId === connId) pendingOperator.delete(keyId);
    }
    if (serviceConnId === connId) {
      serviceConnId = null;
      status.serviceConnected = false;
      status.serviceVersion = null;
      status.serviceReason = 'the Easy DevOps service connection closed';
      log('[operator-helper] the Easy DevOps service disconnected.');
      failPendingOperators();
      if (!stopping) {
        refreshIdentity().catch((err) => {
          log(`[operator-helper] service identity refresh after disconnect failed: ${err?.message ?? err}`);
        });
      }
    }
    if (notifyPipe) closePipeConnection(connId);
  };

  const onConnected = async (connId, role, meta = {}) => {
    if (!Number.isInteger(connId)) return;
    if (role !== 'service' && role !== 'operator') {
      log(`[operator-helper] refused a pipe connection with unknown role "${String(role)}".`);
      closePipeConnection(connId);
      return;
    }
    const nonceH = generateNonce();
    const conn = {
      id: connId,
      role,
      nonceH,
      authenticated: false,
      closed: false,
      name: typeof meta.name === 'string' && meta.name ? meta.name : null,
      sid: typeof meta.sid === 'string' && meta.sid ? meta.sid : null,
      pid: Number.isInteger(meta.pid) && meta.pid > 0 ? meta.pid : null,
      via: typeof meta.via === 'string' && meta.via ? meta.via : null,
    };
    connections.set(connId, conn);
    // Hello goes to both roles: the operator client checks the helper version
    // too, while the service uses its nonce for the HMAC challenge.
    sendToConn(connId, {
      type: 'hello',
      version,
      proto: HELPER_PROTOCOL_VERSION,
      nonceH,
    });
    status.pipeReady = true;
    writeStatus();
  };

  const onClosed = (connId) => {
    const conn = connections.get(connId);
    if (conn && conn.role === 'service' && !conn.authenticated && !conn.handshakeFailed) {
      status.serviceReason = 'a service connection closed before authentication';
      log(`[operator-helper] service handshake failed: connection ${connId} closed before authentication.`);
    }
    dropConnection(connId);
    writeStatus();
  };

  const handleServiceMessage = async (conn, msg) => {
    if (msg.type === 'auth') {
      const clientVersion = typeof msg.version === 'string' && msg.version ? msg.version : version;
      if (clientVersion !== version) {
        status.lastError = 'version_mismatch';
        status.serviceReason = `service version mismatch (service v${clientVersion}, helper v${version})`;
        conn.handshakeFailed = true;
        log(`[operator-helper] service handshake failed: version mismatch: the Easy DevOps service is v${clientVersion} but this helper is v${version}; run ezz service repair from an Administrator PowerShell (it refreshes the operator helper).`);
        dropConnection(conn.id, { notifyPipe: true });
        writeStatus();
        return;
      }
      if (typeof msg.nonceS !== 'string' || !/^[a-f0-9]{32}$/i.test(msg.nonceS) || typeof msg.proof !== 'string') {
        status.lastError = 'auth_failed';
        status.serviceReason = 'service handshake failed: malformed auth message';
        conn.handshakeFailed = true;
        log('[operator-helper] service handshake failed: rejected a service connection: malformed auth message.');
        dropConnection(conn.id, { notifyPipe: true });
        writeStatus();
        return;
      }
      const expected = clientProof(key, conn.nonceH, msg.nonceS, version);
      if (!proofsMatch(msg.proof, expected)) {
        status.lastError = 'auth_failed';
        status.serviceReason = 'service handshake failed: the auth proof did not match the helper key';
        conn.handshakeFailed = true;
        log('[operator-helper] service handshake failed: rejected a service connection: the auth proof did not match the helper key. Run ezz operator install from an Administrator PowerShell to refresh the helper key.');
        dropConnection(conn.id, { notifyPipe: true });
        writeStatus();
        return;
      }
      conn.authenticated = true;
      if (serviceConnId !== null && serviceConnId !== conn.id) {
        const oldId = serviceConnId;
        failPendingOperators();
        connections.delete(oldId);
        closePipeConnection(oldId);
      }
      serviceConnId = conn.id;
      status.serviceConnected = true;
      status.serviceVersion = clientVersion;
      status.serviceReason = null;
      status.lastError = null;
      sendToConn(conn.id, {
        type: 'auth-ok',
        proof: helperProof(key, msg.nonceS, conn.nonceH, version),
      });
      const seen = [conn.name ?? 'unknown', conn.sid ?? 'no SID'];
      if (conn.pid) seen.push(`pid ${conn.pid}`);
      if (conn.via) seen.push(`via ${conn.via}`);
      log(`[operator-helper] the Easy DevOps service authenticated (${seen.join(', ')}).`);
      writeStatus();
      return;
    }
    if (!conn.authenticated) {
      log(`[operator-helper] service handshake failed: ignored "${String(msg.type)}" before authentication on connection ${conn.id}.`);
      return;
    }
    if (msg.type === 'exec') {
      const id = msg.id;
      const validation = validateHelperCommand({ cmd: msg.cmd, argv: msg.argv });
      if (!validation.ok) {
        log(`[operator-helper] refused invalid command from the service: ${validation.error}`);
        sendToConn(conn.id, {
          id,
          type: 'result',
          ok: false,
          code: 'command_not_allowed',
          stdout: '',
          stderr: validation.error,
        });
        return;
      }
      const timeoutMs = normalizeTimeout(msg.timeoutMs);
      const stepDir = typeof msg.stepDir === 'string' && msg.stepDir.trim() ? msg.stepDir.trim() : null;
      const env = filterExecEnv(msg.env, { step: Boolean(stepDir) });
      const result = await executeCommand(validation.cmd, validation.argv, { timeoutMs, env, autoSave: true, stepDir });
      sendToConn(conn.id, {
        id,
        type: 'result',
        ok: result.ok,
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
      });
      return;
    }
    if (msg.type === 'info') {
      const info = await collectInfo();
      sendToConn(conn.id, {
        id: msg.id,
        type: 'info',
        version,
        protocol: HELPER_PROTOCOL_VERSION,
        pm2: info.pm2,
        operator: info.operator,
      });
      return;
    }
    if (msg.type === 'operator-response') {
      const entry = pendingOperator.get(String(msg.reqId));
      if (!entry) {
        log(`[operator-helper] ignored an operator response for unknown reqId "${String(msg.reqId)}".`);
        return;
      }
      pendingOperator.delete(String(msg.reqId));
      const owner = connections.get(entry.operatorConnId);
      if (!owner || owner.role !== 'operator') return;
      const output = typeof msg.output === 'string' ? msg.output : '';
      sendToConn(owner.id, {
        type: 'operator-response',
        reqId: entry.reqId,
        ok: msg.ok === true,
        output,
        ...(msg.code !== undefined ? { code: msg.code } : {}),
        ...(typeof msg.message === 'string' ? { message: msg.message } : {}),
        ...(typeof msg.fix === 'string' ? { fix: msg.fix } : {}),
      });
      return;
    }
    log(`[operator-helper] ignored unknown service message type "${String(msg.type)}".`);
  };

  const handleOperatorMessage = (conn, msg) => {
    if (msg.type !== 'operator-request') {
      sendToConn(conn.id, {
        type: 'operator-response',
        reqId: msg.reqId ?? null,
        ok: false,
        code: 'command_not_allowed',
        output: 'The operator helper only accepts operator-request messages.',
        message: 'The operator helper only accepts operator-request messages.',
        fix: 'Run the nginx action through ezz or the Easy DevOps dashboard.',
      });
      return;
    }
    const reqId = msg.reqId;
    const reqIdText = typeof reqId === 'number' ? String(reqId) : (typeof reqId === 'string' ? reqId : '');
    if (!reqIdText || reqIdText.length > 128) {
      sendToConn(conn.id, {
        type: 'operator-response',
        reqId: reqId ?? null,
        ok: false,
        code: 'command_not_allowed',
        output: 'The operator request needs a reqId.',
        message: 'The operator request needs a reqId.',
        fix: 'Update Easy DevOps and try the nginx action again.',
      });
      return;
    }
    if (!OPERATOR_NGINX_COMMANDS.includes(msg.cmd)) {
      sendToConn(conn.id, {
        type: 'operator-response',
        reqId,
        ok: false,
        code: 'command_not_allowed',
        output: 'The operator helper only runs nginx-start, nginx-stop, nginx-restart, nginx-reload and nginx-test.',
        message: 'The operator helper only runs the five nginx control commands.',
        fix: 'Use nginx start, stop, restart, reload or test.',
      });
      return;
    }
    const serviceConn = serviceConnId !== null ? connections.get(serviceConnId) : null;
    if (!serviceConn || !serviceConn.authenticated) {
      sendToConn(conn.id, operatorUnreachable(reqId));
      return;
    }
    pendingOperator.set(reqIdText, {
      reqId,
      operatorConnId: conn.id,
      serviceConnId: serviceConn.id,
    });
    sendToConn(serviceConn.id, {
      type: 'operator-request',
      reqId,
      cmd: msg.cmd,
    });
  };

  const handleClientMessage = async (conn, msg) => {
    if (conn.role === 'service') {
      if (!conn.authenticated && msg.type !== 'auth') {
        log(`[operator-helper] ignored "${String(msg.type)}" before authentication on connection ${conn.id}.`);
        return;
      }
      await handleServiceMessage(conn, msg);
      return;
    }
    if (conn.role === 'operator') {
      handleOperatorMessage(conn, msg);
    }
  };

  const handleHostLine = async (line) => {
    let outer;
    try {
      outer = typeof line === 'string' ? JSON.parse(line) : line;
    } catch {
      log(`[operator-helper] unexpected output from the pipe host: ${String(line).slice(0, 200)}`);
      return;
    }
    if (!outer || typeof outer !== 'object') return;
    const connId = outer.conn;
    if (outer.event === 'connected') {
      await onConnected(connId, outer.role, outer);
      return;
    }
    if (outer.event === 'closed') {
      if (Number.isInteger(connId)) onClosed(connId);
      return;
    }
    if (typeof outer.line === 'string' && Number.isInteger(connId)) {
      const conn = connections.get(connId);
      if (!conn) return;
      let msg;
      try {
        msg = JSON.parse(outer.line);
      } catch {
        log(`[operator-helper] ignored a malformed JSON line from connection ${connId}.`);
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      await handleClientMessage(conn, msg);
    }
  };

  // ── host start / restart / stop ───────────────────────────────────────────

  const defaultSpawnHost = async ({ powershell, args, cwd, onLine, onExit }) => {
    if (process.env.EZ_TEST === '1' && !deps.spawnHost) {
      throw new Error('The operator helper tests must inject deps.spawnHost.');
    }
    const { spawnDuplex } = await import('../shell.js');
    const handle = spawnDuplex(powershell, args, {
      cwd,
      onLine,
      onExit,
      maxLineBytes: PIPE_HOST_MAX_LINE_BYTES,
    });
    return {
      write: (text) => handle.write(text),
      kill: () => handle.kill(),
      pid: handle.pid,
      exited: handle.exited,
    };
  };

  const scheduleRestart = () => {
    if (stopping || restartTimer) return;
    const delay = restartDelayMs;
    restartDelayMs = Math.min(RESTART_MAX_MS, restartDelayMs * 2);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (stopping) return;
      startHost().catch((err) => {
        log(`[operator-helper] could not restart the pipe host: ${err?.message ?? err}`);
      });
    }, delay);
  };

  const handleHostExit = (exitedHandle, info = {}) => {
    if (stopping) return;
    if (exitedHandle && host && exitedHandle !== host) return;
    host = null;
    hostGeneration += 1;
    status.pipeHostPid = null;
    status.pipeReady = false;
    status.serviceConnected = false;
    status.serviceVersion = null;
    serviceConnId = null;
    connections.clear();
    pendingOperator.clear();
    const elapsed = now() - hostStartedAt;
    if (elapsed >= 10_000) restartDelayMs = RESTART_BASE_MS;
    status.lastError = 'pipe_host_exited';
    const detail = info.error
      ?? (info.signal ? `signal ${info.signal}` : `exit code ${info.code ?? 'unknown'}`);
    log(`[operator-helper] the PowerShell pipe host exited (${detail}); restarting it in ${Math.round(restartDelayMs / 1000)}s.`);
    writeStatus();
    scheduleRestart();
  };

  const startHost = async () => {
    const platform = await import('../platform.js');
    const cwd = deps.cwd ?? platform.neutralCwd();
    const powershell = deps.powershellPath ?? windowsPowerShellPath();
    const targetScript = scriptPath ?? paths?.scriptPath ?? null;
    const scriptVersion = targetScript ? readPipeHostVersion(targetScript) : null;
    if (scriptVersion !== version) {
      const detail = scriptVersion === null
        ? `the script at ${targetScript ?? '(unknown)'} has no pipe host version stamp`
        : `the script at ${targetScript} has script version ${scriptVersion} but this helper is v${version}`;
      status.pipeReady = false;
      status.serviceConnected = false;
      status.serviceVersion = null;
      status.lastError = 'pipe_host_version_mismatch';
      status.serviceReason = `${scriptVersion === null ? 'the pipe host script has no version stamp' : `the pipe host script is v${scriptVersion} but this helper is v${version}`}; run ezz service repair from an Administrator PowerShell (it refreshes the operator helper)`;
      log(`[operator-helper] refusing to start the PowerShell pipe host: ${detail}; run ezz service repair from an Administrator PowerShell (it refreshes the operator helper).`);
      writeStatus();
      return false;
    }
    const identity = await resolveIdentity({ fresh: true });
    applyIdentity(identity);
    const account = deps.serviceAccount ?? identity.account ?? await loadServiceAccount();
    const serviceSids = serviceSidListFor(identity);
    const processes = await resolveServiceProcesses();
    if (processes.ok) {
      hostDaemonPids = processes.daemonPids.slice();
      status.serviceDaemonPids = processes.daemonPids.slice();
    } else {
      hostDaemonPids = [];
    }
    const pipeName = deps.pipeName ?? HELPER_PIPE_NAME;
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', targetScript,
      '-PipeName', pipeName,
      '-KeyFile', paths.keyPath,
      '-OperatorSid', operator.sid,
      ...(serviceSids.length > 0 ? ['-ServiceSids', serviceSids.join(';')] : []),
      ...(hostDaemonPids.length > 0 ? ['-ServiceDaemonPids', hostDaemonPids.join(';')] : []),
      '-ServiceAccount', account,
      '-Version', version,
    ];
    const generation = ++hostGeneration;
    const spawnHost = deps.spawnHost ?? defaultSpawnHost;
    let spawnedHandle = null;
    let handle;
    try {
      handle = await spawnHost({
        powershell,
        args,
        cwd,
        scriptPath: targetScript,
        onLine: (line, stream) => {
          if (stream === 'stderr') {
            log(`[operator-helper] pipe host: ${String(line).slice(0, 4000)}`);
            return;
          }
          handleHostLine(line).catch((err) => {
            log(`[operator-helper] error handling pipe host output: ${err?.message ?? err}`);
          });
        },
        onExit: (info) => {
          if (generation !== hostGeneration) return;
          handleHostExit(spawnedHandle, info);
        },
      });
    } catch (err) {
      if (stopping) return false;
      status.pipeReady = false;
      status.lastError = 'pipe_host_spawn_failed';
      log(`[operator-helper] could not start the PowerShell pipe host: ${err?.message ?? err}; check Windows PowerShell 5.1 and run ezz operator restart.`);
      writeStatus();
      scheduleRestart();
      return false;
    }
    if (stopping) {
      try { handle?.kill?.(); } catch { /* already stopping */ }
      return false;
    }
    spawnedHandle = handle;
    host = handle;
    hostStartedAt = now();
    status.pipeHostPid = Number.isInteger(handle?.pid) && handle.pid > 0 ? handle.pid : null;
    status.pipeReady = true;
    writeStatus();
    return true;
  };

  const restartHost = async () => {
    const old = host;
    host = null;
    hostGeneration += 1;
    status.pipeHostPid = null;
    status.pipeReady = false;
    status.serviceConnected = false;
    status.serviceVersion = null;
    serviceConnId = null;
    connections.clear();
    pendingOperator.clear();
    if (old && typeof old.kill === 'function') {
      try { old.kill(); } catch { /* already gone */ }
    }
    writeStatus();
    await startHost();
  };

  const refreshRuntimeState = async () => {
    if (stopping) return { changed: false, identityChanged: false, pidsChanged: false };
    stepBaseEnvCache = null;
    resetPm2Context();
    const before = serviceIdentity;
    let detected = null;
    try {
      detected = await resolveIdentity({ fresh: true });
    } catch {
      detected = null;
    }
    let identityChanged = false;
    if (detected && typeof detected === 'object') {
      const sidChanged = (detected.sid ?? null) !== (before?.sid ?? null);
      const accountChanged = String(detected.account ?? '').toLowerCase() !== String(before?.account ?? '').toLowerCase();
      identityChanged = sidChanged || accountChanged;
      if (!identityChanged) applyIdentity(detected);
    }
    let processes = null;
    try {
      processes = await resolveServiceProcesses();
    } catch {
      processes = null;
    }
    let pidsChanged = false;
    if (processes?.ok) {
      status.serviceDaemonPids = processes.daemonPids.slice();
      pidsChanged = !samePidList(hostDaemonPids, processes.daemonPids);
    }
    if (!identityChanged && !pidsChanged) {
      return {
        changed: false,
        identity: detected ?? serviceIdentity,
        identityChanged: false,
        pidsChanged: false,
      };
    }
    if (identityChanged) {
      applyIdentity(detected);
      log(`[operator-helper] the Easy DevOps service account is now ${detected.account ?? 'unknown'}${detected.sid ? ` (${detected.sid})` : ''}; restarting the pipe host to accept it.`);
    }
    if (pidsChanged) {
      const list = processes.daemonPids.length > 0 ? processes.daemonPids.join(', ') : '(none resolved)';
      log(`[operator-helper] the Easy DevOps service daemon process id(s) are now ${list}; restarting the pipe host to accept them.`);
    }
    writeStatus();
    await restartHost();
    return {
      changed: true,
      identity: detected ?? serviceIdentity,
      identityChanged,
      pidsChanged,
    };
  };

  /** Re-reads the live service identity and daemon PIDs; restarts the pipe host when either changed. */
  const refreshIdentity = async () => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = refreshRuntimeState().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  };

  // ── startup and boot restore ──────────────────────────────────────────────

  const parseJlistOnlineNames = (text) => {
    const raw = String(text ?? '');
    const start = raw.indexOf('[');
    if (start === -1) return null;
    let parsed;
    try { parsed = JSON.parse(raw.slice(start)); } catch { return null; }
    if (!Array.isArray(parsed)) return null;
    const names = [];
    const seen = new Set();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      if (item.pm2_env?.status !== 'online') continue;
      if (typeof item.name !== 'string' || !item.name) continue;
      if (seen.has(item.name)) continue;
      seen.add(item.name);
      names.push(item.name);
    }
    return names;
  };

  const runBootRestoreOnce = async () => {
    if (bootRestoreDone) return { action: 'skipped', reason: 'already checked' };
    bootRestoreDone = true;
    const makeRecord = (extra) => ({
      at: new Date(now()).toISOString(),
      final: true,
      action: 'skipped',
      ok: true,
      reason: null,
      gate: { firstStart: false, reason: null },
      daemonWasRunning: false,
      dumpPath: null,
      expected: 0,
      online: 0,
      missing: [],
      attempts: 0,
      pm2Home: null,
      ...extra,
    });
    try {
      const runner = await import('../runner.js');
      const platform = await import('../platform.js');
      const helperDir = paths?.dir ?? operatorHelperPaths(dataDir ?? deps.dataDir).dir;
      const markerFile = deps.markerFile ?? path.join(helperDir, 'pm2-boot-marker.json');
      try {
        if (typeof fsApi.mkdirSync === 'function') fsApi.mkdirSync(helperDir, { recursive: true });
      } catch { /* gate reports it */ }
      const gateFn = deps.bootStartGate ?? runner.bootStartGate;
      let gate;
      try {
        gate = await gateFn(deps.bootGate ?? {
          markerFile,
          fsApi,
          ...(deps.now ? { now: now() } : {}),
          ...(deps.uptimeMs !== undefined ? { uptimeMs: deps.uptimeMs } : {}),
          ...(deps.bootId !== undefined ? { bootId: deps.bootId } : {}),
        });
      } catch (err) {
        gate = { firstStart: false, reason: `error: ${err?.message ?? err}` };
      }
      if (!gate || typeof gate !== 'object') gate = { firstStart: false, reason: 'no gate answer' };
      const enabled = deps.bootRestoreEnabled !== undefined
        ? valueOrCall(deps.bootRestoreEnabled, true)
        : runner.bootRestoreEnabled(deps.readConfig);
      const serverMode = deps.isServerMode !== undefined
        ? valueOrCall(deps.isServerMode, false)
        : platform.isServerMode();
      let info = null;
      let infoError = null;
      const hasInjectedPm2Env = Boolean(
        deps.stepBaseEnv
        || deps.pm2Context
        || deps.pm2HomeDir
        || deps.home
        || typeof deps.collectStepEnvironment === 'function',
      );
      if (serverMode || hasInjectedPm2Env) {
        try {
          info = await collectInfo();
        } catch (err) {
          infoError = err?.message ?? String(err);
        }
      }
      const pm2Home = info?.pm2?.pm2Home
        ?? deps.pm2HomeDir
        ?? deps.pm2Context?.pm2Home
        ?? (deps.home ? path.join(deps.home, '.pm2') : null);
      const dumpPath = pm2Home ? path.join(pm2Home, 'dump.pm2') : null;
      const expectedNames = Array.isArray(info?.pm2?.dumpApps) ? info.pm2.dumpApps : [];
      const expectedCount = expectedNames.length;
      const daemonWasRunning = info?.pm2?.daemonRunning === true;
      log(`[operator-helper] boot restore: first start since boot=${gate.firstStart === true ? 'yes' : 'no'} (${gate.reason ?? 'unknown'}), PM2 daemon running=${daemonWasRunning ? 'yes' : 'no'}, dump=${dumpPath ?? '(unknown)'} (${expectedCount} apps), setting=${enabled ? 'on' : 'off'}, PM2_HOME=${pm2Home ?? '(unknown)'}`);
      const base = {
        gate: { firstStart: gate.firstStart === true, reason: gate.reason ?? null },
        daemonWasRunning,
        dumpPath,
        expected: expectedCount,
        pm2Home,
      };
      const skip = (reason, ok = reason !== 'pm2_elevated') => {
        log(`[operator-helper] boot restore: skipped because ${reason}`);
        const record = makeRecord({ ...base, action: 'skipped', ok, reason });
        status.bootRestore = record;
        writeStatus();
        return { ...record };
      };
      if (!serverMode) return skip('not a Windows Server install');
      if (process.env.EZ_TEST === '1' && typeof deps.exec !== 'function' && typeof deps.runFile !== 'function') {
        return skip('test mode');
      }
      if (!enabled) return skip('turned off in Settings (Restore PM2 apps after a server reboot)');
      if (!gate.firstStart) return skip(gate.reason ?? 'not the first start of this boot');
      if (infoError || !info) return skip(`could not inspect PM2: ${infoError ?? 'unknown error'}`);
      if (!info.pm2.installed) return skip('PM2 is not installed');
      if (info.pm2.daemonRunning) return skip('the PM2 daemon is already running');
      if (!info.pm2.dumpExists) return skip('no saved PM2 dump (dump.pm2 is missing or empty)');

      let attempts = 0;
      const resurrectOnce = async () => {
        attempts += 1;
        return executeCommand('pm2', ['resurrect'], { timeoutMs: BOOT_RESURRECT_TIMEOUT_MS, autoSave: false });
      };
      const jlistOnce = async () => {
        const res = await executeCommand('pm2', ['jlist'], { timeoutMs: DEFAULT_EXEC_TIMEOUT_MS, autoSave: false });
        if (!res.ok) return { ok: false, names: [], error: firstLine(res.stderr) || res.code };
        const names = parseJlistOnlineNames(res.stdout);
        if (names === null) return { ok: false, names: [], error: 'pm2 jlist returned no JSON array' };
        return { ok: true, names, error: null };
      };
      const summarize = (names) => {
        const onlineSet = new Set(names);
        const missing = expectedNames.filter((name) => !onlineSet.has(name));
        return { online: names.length, missing };
      };
      const logOnline = (n, m, missing, suffix = '') => {
        log(`[operator-helper] boot restore: ${n} of ${m} apps online${suffix}`);
        if (missing.length > 0) {
          log(`[operator-helper] boot restore: not online: ${missing.slice(0, MAX_BOOT_MISSING_NAMES).join(', ')}${suffix}`);
        }
      };

      const resurrected = await resurrectOnce();
      if (!resurrected.ok) {
        const reason = `pm2 resurrect failed: ${firstLine(resurrected.stderr) || resurrected.code}`;
        log(`[operator-helper] boot restore: failed: ${reason}`);
        const record = makeRecord({
          ...base,
          action: 'failed',
          ok: false,
          reason,
          missing: expectedNames.slice(0, MAX_BOOT_MISSING_NAMES),
          attempts,
        });
        status.bootRestore = record;
        writeStatus();
        return { ...record };
      }
      let listing = await jlistOnce();
      let summary = summarize(listing.names);
      logOnline(summary.online, expectedCount, summary.missing);
      if (!listing.ok || summary.online === 0 || summary.online < expectedCount) {
        const delayMs = deps.bootRetryDelayMs !== undefined ? Number(deps.bootRetryDelayMs) : BOOT_RETRY_DELAY_MS;
        if (Number.isFinite(delayMs) && delayMs > 0) {
          await new Promise((resolve) => { setTimeout(resolve, delayMs); });
        }
        const retried = await resurrectOnce();
        if (!retried.ok) {
          const reason = `pm2 resurrect failed after retry: ${firstLine(retried.stderr) || retried.code}`;
          log(`[operator-helper] boot restore: failed: ${reason}`);
          const record = makeRecord({
            ...base,
            action: 'failed',
            ok: false,
            reason,
            online: summary.online,
            missing: summary.missing.slice(0, MAX_BOOT_MISSING_NAMES),
            attempts,
          });
          status.bootRestore = record;
          writeStatus();
          return { ...record };
        }
        listing = await jlistOnce();
        summary = summarize(listing.names);
        logOnline(summary.online, expectedCount, summary.missing, ' (after retry)');
      }
      const ok = listing.ok && summary.online > 0 && summary.online >= expectedCount;
      let reason;
      if (ok) {
        reason = summary.online === expectedCount
          ? 'pm2 resurrect succeeded'
          : `pm2 resurrect succeeded (${summary.online} of ${expectedCount} apps online)`;
      } else if (!listing.ok) {
        reason = `pm2 jlist unreadable: ${listing.error ?? 'no output'}`;
      } else if (summary.online === 0) {
        reason = 'pm2 resurrect left 0 apps online';
      } else {
        reason = `${summary.online} of ${expectedCount} apps online after retry`;
      }
      if (!ok) log(`[operator-helper] boot restore: failed: ${reason}`);
      const record = makeRecord({
        ...base,
        action: ok ? 'resurrected' : 'failed',
        ok,
        reason,
        online: summary.online,
        missing: summary.missing.slice(0, MAX_BOOT_MISSING_NAMES),
        attempts,
      });
      status.bootRestore = record;
      writeStatus();
      return { ...record };
    } catch (err) {
      // An unexpected error means nobody knows whether the apps came back:
      // report it as a failure so status, the Hub and a notification say so.
      const reason = `error: ${err?.message ?? err}`;
      log(`[operator-helper] boot restore: failed: ${reason}`);
      const record = makeRecord({ action: 'failed', ok: false, reason });
      status.bootRestore = record;
      writeStatus();
      return { ...record };
    }
  };

  const start = async () => {
    if (!dataDir) {
      const platform = await import('../platform.js');
      dataDir = deps.dataDir ?? platform.getDataDir();
      paths = operatorHelperPaths(dataDir);
    }
    if (status.startedAt === null) status.startedAt = new Date(now()).toISOString();

    if (!key) {
      try { key = fsApi.readFileSync(paths.keyPath, 'utf8').trim(); } catch { key = null; }
    }
    if (!key) {
      status.lastError = 'key_missing';
      log(`[operator-helper] the helper key ${paths.keyPath} is missing or unreadable; run ezz operator install from an Administrator PowerShell to create it, then start the helper again.`);
      writeStatus();
      return { ok: false, code: 'key_missing' };
    }

    if (!operator) {
      try {
        const { dbGet } = await import('../db.js');
        operator = dbGet('service-state')?.operator ?? null;
      } catch {
        operator = null;
      }
    }
    if (!operator || !operator.sid) {
      status.lastError = 'operator_not_recorded';
      log('[operator-helper] no operator account is recorded; run ezz service repair from an Administrator PowerShell while signed in as the operator, then restart the helper.');
      writeStatus();
      return { ok: false, code: 'operator_not_recorded' };
    }

    scriptPath = deps.scriptPath ?? paths.scriptPath;
    status.pipeReady = false;
    status.serviceConnected = false;
    status.serviceVersion = null;
    status.serviceReason = null;
    status.serviceDaemonPids = [];
    hostDaemonPids = [];
    status.lastError = null;
    writeStatus();

    await startHost();
    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => { writeStatus(); }, heartbeatMs);
    }
    const identityCheckMs = deps.identityCheckMs ?? IDENTITY_CHECK_MS;
    if (identityCheckMs > 0) {
      identityTimer = setInterval(() => {
        refreshIdentity().catch((err) => {
          log(`[operator-helper] identity refresh failed: ${err?.message ?? err}`);
        });
      }, identityCheckMs);
      if (typeof identityTimer.unref === 'function') identityTimer.unref();
    }
    bootRestorePromise = runBootRestoreOnce().catch((err) => {
      log(`[operator-helper] boot restore error: ${err?.message ?? err}`);
    });
    return { ok: true };
  };

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    stepBaseEnvCache = null;
    resetPm2Context();
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (identityTimer) { clearInterval(identityTimer); identityTimer = null; }
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    const target = host;
    host = null;
    if (target && typeof target.kill === 'function') {
      try { target.kill(); } catch { /* already gone */ }
    }
    connections.clear();
    pendingOperator.clear();
    serviceConnId = null;
    status.pipeHostPid = null;
    status.pipeReady = false;
    status.serviceConnected = false;
    status.serviceVersion = null;
    status.serviceReason = null;
    status.lastError = null;
    writeStatus();
    if (stoppedResolve) stoppedResolve();
  };

  return {
    get version() { return version; },
    get paths() { return paths; },
    get dataDir() { return dataDir; },
    get status() { return { ...status }; },
    get bootRestorePromise() { return bootRestorePromise; },
    getStatus() { return { ...status }; },
    start,
    stop,
    waitForStop() { return stoppedPromise; },
    handleHostLine,
    writeHeartbeat() { writeStatus(); },
    runBootRestoreOnce,
    refreshIdentity,
  };
}

/**
 * The hidden `_operator-helper` CLI entry point. Runs until SIGTERM/SIGINT.
 * @returns {Promise<number>} exit code
 */
export async function operatorHelperMain({ deps = {} } = {}) {
  const helper = createOperatorHelper({ deps });
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    try { await helper.stop(); } catch { /* stop writes what it can */ }
  };
  const onSigterm = () => { shutdown('SIGTERM'); };
  const onSigint = () => { shutdown('SIGINT'); };
  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);
  let started;
  try {
    started = await helper.start();
  } catch (err) {
    process.stderr.write(`[operator-helper] could not start: ${err?.stack ?? err}\n`);
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
    return 1;
  }
  if (!started || !started.ok) {
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
    return 1;
  }
  await helper.waitForStop();
  process.removeListener('SIGTERM', onSigterm);
  process.removeListener('SIGINT', onSigint);
  return 0;
}

// Export a few small internals for the channel suite.
export { filterExecEnv, normalizeTimeout };
