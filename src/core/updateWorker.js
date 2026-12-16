/**
 * core/updateWorker.js
 *
 * The shared detached update worker (Windows only, Part C.2).
 *
 * An update cannot replace the files of the process that started it. The CLI
 * and the dashboard both do the pre-npm prep in the caller (stop the service,
 * capture service state), write an update-status record in phase `handoff`
 * and spawn this module detached. The worker outlives the caller, waits for
 * the caller pid to exit, runs the npm step with a neutral working directory,
 * runs the post-update hand-off, verifies/rolls back exactly as
 * core/updater.js does, and writes progress and the final outcome to
 * update-status.json.
 *
 * A broken worker never blocks an update: if spawning or claiming fails the
 * caller runs the 1.4.10 in-process flow; if the worker fails before npm it
 * runs that flow itself.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { spawnDetached as defaultSpawn } from './shell.js';
import { getDataDir, isWindows, neutralCwd } from './platform.js';
import { loadConfig } from './config.js';
import {
  claimStartingRun,
  readStatus,
  releaseRunClaim,
  writeStatus,
} from './updateStatus.js';
import {
  findNpmCli,
  finishUpdate,
  performUpdate,
  isUpdateVersion,
} from './updater.js';
import { detectPackageFolderHolders } from './updateBlockers.js';
import { readUpdateJournal } from './service/updateTransaction.js';
import { detectInstallSource } from './installSource.js';
import { startDashboard } from './dashboardProcess.js';
import { isPidAlive as defaultIsPidAlive } from './daemon/lock.js';

const WORKER_PATH = fileURLToPath(import.meta.url);

function argValue(argv = [], flag) {
  for (let i = 0; i < argv.length; i += 1) {
    const item = String(argv[i] ?? '');
    if (item === flag) return argv[i + 1] ?? null;
    if (item.startsWith(`${flag}=`)) return item.slice(flag.length + 1);
  }
  return null;
}

function sleepDefault(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Writes the handoff record and spawns the shared detached worker.
 *
 * @param {Object} opts
 * @returns {{ spawned: boolean, pid: number|null, error?: string }}
 */
export function spawnDetachedUpdateWorker({
  runId,
  dataDir = getDataDir(),
  to,
  from,
  mode = 'cli',
  callerPid = process.pid,
  dashboard = null,
  deps = {},
  logPath,
  ...extra
} = {}) {
  const finalLogPath = logPath ?? extra.logPath ?? path.join(dataDir, 'logs', 'update.log');
  const read = deps.readStatus ?? ((dir) => readStatus(dir));
  let existing = null;
  try { existing = read(dataDir); } catch { existing = null; }
  const sameId = Boolean(existing && existing.id === runId);

  const record = {
    id: runId,
    phase: 'handoff',
    workerPid: null,
    mode,
    from: from ?? existing?.from ?? null,
    to: to ?? existing?.to ?? null,
    logPath: finalLogPath,
    callerPid,
    ...(dashboard ? { dashboard } : {}),
    ...(extra.dashboardPort !== undefined && extra.dashboardPort !== null
      ? { dashboardPort: extra.dashboardPort } : {}),
    ...(extra.restartDashboard ? { restartDashboard: true } : {}),
  };
  for (const key of [
    'serviceSteps', 'serverNotRegistered', 'mechanism', 'installedMode',
    'sourceRoot', 'sourceKind', 'runtimeNodeExe', 'transaction',
  ]) {
    if (extra[key] !== undefined) record[key] = extra[key];
  }
  if (!sameId) {
    record.startedAt = Date.now();
    record.logTail = [];
  }

  writeStatus(record, { dataDir, replace: !sameId });
  try { fs.mkdirSync(path.dirname(finalLogPath), { recursive: true }); } catch { /* log is best effort */ }

  let child;
  try {
    const spawnFn = deps.spawn ?? defaultSpawn;
    child = spawnFn(process.execPath, [WORKER_PATH, '--run-id', runId, '--data-dir', dataDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: neutralCwd(),
      env: { ...process.env, EASY_DEVOPS_DATA_DIR: dataDir },
    });
    child?.unref?.();
  } catch (error) {
    return { spawned: false, pid: null, error: error?.message ?? String(error) };
  }
  if (!child) return { spawned: false, pid: null, error: 'spawn returned no process' };
  return { spawned: true, pid: child.pid ?? null };
}

/**
 * Waits up to timeoutMs for the detached worker to claim the handoff record.
 */
export async function awaitWorkerClaim({
  runId,
  dataDir = getDataDir(),
  timeoutMs = 5000,
  pollMs = 50,
  deps = {},
} = {}) {
  const read = deps.readStatus ?? ((dir) => readStatus(dir));
  const sleep = deps.sleep ?? sleepDefault;
  const now = deps.now ?? (() => Date.now());
  const deadline = now() + timeoutMs;
  for (;;) {
    let run = null;
    try { run = read(dataDir); } catch { run = null; }
    if (run && run.id === runId && run.workerPid && run.phase !== 'handoff') return true;
    if (now() >= deadline) return false;
    const wait = Math.max(1, Math.min(pollMs, deadline - now()));
    await sleep(wait);
  }
}

/**
 * The one-time "last update result" summary for the next `ezz` start.
 * Returns true only when it printed something; the record is marked so it is
 * never printed twice.
 */
export function reportFinishedUpdate({ dataDir = getDataDir(), write = process.stdout.write } = {}) {
  const run = readStatus(dataDir);
  if (!run) return false;
  if (run.mode !== 'cli') return false;
  if (!['done', 'failed'].includes(run.phase)) return false;
  if (!run.finishedAt || run.cliReportedAt) return false;

  const lines = [];
  if (run.phase === 'done') {
    lines.push(`Update: Easy DevOps v${run.from ?? '?'} -> v${run.to ?? '?'} succeeded.`);
  } else {
    lines.push(`Update failed: Easy DevOps v${run.from ?? '?'} -> v${run.to ?? '?'} (${run.step ?? 'update'}).`);
    const reason = String(run.reason ?? '').replace(/\s*\n\s*/g, ' | ').trim();
    if (reason) lines.push(reason.length > 400 ? `${reason.slice(0, 397)}...` : reason);
  }
  lines.push(`Log: ${run.logPath ?? path.join(dataDir, 'logs', 'update.log')}`);
  write(`${lines.join('\n')}\n`);
  try {
    writeStatus({ cliReportedAt: Date.now() }, { dataDir });
  } catch { /* the record may be unwritable; printing once is still better than hiding it */ }
  return true;
}

/**
 * The worker entry.
 *
 * @param {string[]|Object} [argv] process argv after the script, or an options object
 * @param {Object} [deps] injectable fakes for tests
 * @returns {Promise<number>} process exit code
 */
export async function runUpdateWorker(argv = process.argv.slice(2), deps = {}) {
  if (argv && !Array.isArray(argv) && typeof argv === 'object') {
    const opts = argv;
    const { argv: nestedArgv, runId: rid, dataDir: dd, deps: innerDeps, ...rest } = opts;
    deps = { ...rest, ...(innerDeps ?? {}), ...(deps ?? {}) };
    argv = [...(nestedArgv ?? [])];
    if (rid !== undefined) argv.push('--run-id', String(rid));
    if (dd !== undefined) argv.push('--data-dir', String(dd));
  }

  const runId = argValue(argv, '--run-id');
  const dataDirArg = argValue(argv, '--data-dir');
  const dataDir = dataDirArg ?? deps.dataDir ?? process.env.EASY_DEVOPS_DATA_DIR ?? getDataDir();
  const logPath = path.join(dataDir, 'logs', 'update.log');
  const logTail = [];
  let statusActive = false;

  const writeRecord = (patch, opts = {}) => {
    if (typeof deps.writeStatus === 'function') return deps.writeStatus(patch, { dataDir, ...opts });
    return writeStatus(patch, { dataDir, ...opts });
  };
  const readRecord = async () => {
    if (typeof deps.readStatus === 'function') return deps.readStatus(dataDir);
    return readStatus(dataDir);
  };

  const log = (line) => {
    const text = String(line ?? '');
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${text}\n`);
    } catch { /* the status tail still carries the line */ }
    logTail.push(text);
    if (logTail.length > 40) logTail.shift();
    if (statusActive) {
      try { writeRecord({ logTail: [...logTail] }); } catch { /* transient */ }
    }
  };

  let record = null;
  let recordError = null;
  try {
    record = deps.record ?? await readRecord();
  } catch (error) {
    recordError = error;
    record = deps.record ?? null;
  }

  const id = (record && record.id) || runId || null;
  if (!id) return 1;

  const claimFn = deps.claimStartingRun ?? ((rid, opts) => claimStartingRun(rid, { dataDir, ...(opts ?? {}) }));
  const claim = claimFn(`shared:${id}`, { dataDir });
  if (!claim) return 1;

  const releaseClaim = () => {
    try {
      const release = deps.releaseRunClaim ?? ((file) => releaseRunClaim(file));
      release(claim);
    } catch { /* already gone */ }
  };

  let heartbeat = null;
  const clearHeartbeat = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  try {
    if (record && runId && record.id !== runId) return 1;
    if (record && !['handoff', 'waiting', 'starting'].includes(record.phase)) return 1;
    if (record && !isUpdateVersion(record.from)) {
      // A bad version is a pre-npm failure: run the 1.4.10 in-process path so
      // its normal version validation produces the failure record.
    }

    if (record) {
      try {
        writeRecord({ phase: 'waiting', workerPid: process.pid });
        statusActive = true;
      } catch (error) {
        recordError = error;
      }
    } else {
      // No readable record at all. Claim the run id visibly if possible so a
      // caller waiting for the claim does not start a duplicate, then fall
      // back to the in-process updater.
      try {
        writeRecord({
          id,
          phase: 'waiting',
          workerPid: process.pid,
          mode: deps.mode ?? 'cli',
          from: deps.from ?? null,
          to: deps.to ?? null,
          logPath,
        }, { replace: true });
        statusActive = true;
      } catch { /* reported through the fallback line below */ }
    }

    const isAlive = deps.isPidAlive ?? defaultIsPidAlive;
    const sleep = deps.sleep ?? sleepDefault;
    const now = deps.now ?? (() => Date.now());

    const fallbackInProcess = async (reason, baseRecord) => {
      const text = reason?.message ?? String(reason ?? 'unknown error');
      log(`Detached update worker fell back to the in-process updater: ${text}`);
      const target = baseRecord?.to ?? deps.version ?? null;
      if (statusActive) {
        try { writeRecord({ phase: 'updating', step: 'install', workerPid: process.pid }); } catch { /* transient */ }
      }
      let result;
      try {
        result = await (deps.performUpdate ?? performUpdate)({
          version: target,
          dataDir,
          log,
          deps: deps.updaterDeps ?? deps,
        });
      } catch (error) {
        result = { ok: false, step: 'exception', reason: error?.message ?? String(error) };
      }
      return finalize(result, baseRecord);
    };

    const finalize = async (result, baseRecord) => {
      const mode = baseRecord?.mode ?? deps.mode ?? 'cli';
      const recordedPort = baseRecord?.dashboardPort ?? baseRecord?.dashboard?.port ?? null;
      const shouldRestart = mode === 'dashboard' || baseRecord?.restartDashboard === true;
      const from = result.from ?? baseRecord?.from ?? null;
      const to = result.to ?? baseRecord?.to ?? null;
      let dashboardRestarted = null;
      let dashboardPort = null;

      if (statusActive) {
        try {
          writeRecord({
            phase: 'restarting',
            step: shouldRestart ? 'dashboard' : 'verify',
            from,
            to,
            reason: result.reason ?? null,
            rolledBack: Boolean(result.rolledBack),
            restored: result.restored ?? null,
            runningVersion: result.runningVersion ?? null,
            versionConfirmed: Boolean(result.versionConfirmed),
            serviceInstalled: Boolean(result.serviceInstalled),
            refreshedCopy: Boolean(result.refreshedCopy),
            blockingProcesses: result.blockingProcesses ?? [],
            next: result.next ?? null,
          });
        } catch { /* transient */ }
      }

      if (shouldRestart) {
        let port = recordedPort;
        if (!port) {
          try { port = (deps.loadConfig ?? loadConfig)().dashboardPort; } catch { port = null; }
        }
        try {
          const start = deps.startDashboard ?? startDashboard;
          const back = await start(port, { env: { EASY_DEVOPS_DATA_DIR: dataDir } });
          dashboardRestarted = Boolean(back?.success);
          dashboardPort = port;
          log(back?.success
            ? `Dashboard restarted on port ${port}`
            : `The dashboard did not come back on port ${port} - start it again from the Dashboard menu`);
        } catch (error) {
          dashboardRestarted = false;
          dashboardPort = port;
          log(`The dashboard did not come back on port ${port}: ${error?.message ?? String(error)}`);
        }
      }

      if (statusActive) {
        try {
          writeRecord({
            phase: result.ok ? 'done' : 'failed',
            step: result.ok ? null : (result.step ?? null),
            reason: result.reason ?? null,
            from,
            to,
            mode,
            logPath,
            blockingProcesses: result.blockingProcesses ?? [],
            next: result.next ?? null,
            ...(shouldRestart ? { dashboardRestarted, dashboardPort } : {}),
            finishedAt: Date.now(),
            logTail: [...logTail],
          });
        } catch { /* nothing else to do */ }
      }
      return result.ok ? 0 : 1;
    };

    if (!record) {
      return await fallbackInProcess(
        recordError ?? new Error('the update record could not be read'),
        null,
      );
    }

    // Wait for the caller to exit before npm replaces the files it runs from.
    const callerPid = Number(record.callerPid);
    if (Number.isInteger(callerPid) && callerPid > 0 && callerPid !== process.pid) {
      const waitMs = Number.isFinite(Number(deps.callerWaitMs)) && Number(deps.callerWaitMs) > 0
        ? Number(deps.callerWaitMs)
        : 60_000;
      const pollMs = Number.isFinite(Number(deps.callerPollMs)) && Number(deps.callerPollMs) > 0
        ? Number(deps.callerPollMs)
        : 200;
      const deadline = now() + waitMs;
      while (isAlive(callerPid) && now() < deadline) {
        const wait = Math.max(1, Math.min(pollMs, deadline - now()));
        await sleep(wait);
      }
      if (isAlive(callerPid)) {
        log(`The caller process ${callerPid} still runs after ${Math.round(waitMs / 1000)}s; continuing the update.`);
      }
    }

    // A newer run or a caller fallback may have replaced the record while we
    // waited. Never run npm for a record that no longer belongs to us.
    let current = null;
    let currentError = null;
    try { current = await readRecord(); } catch (error) { currentError = error; }
    if (!current && !currentError) return 1;
    if (current) {
      if (current.id !== record.id) return 1;
      if (['done', 'failed', 'interrupted'].includes(current.phase)) return 1;
      if (current.workerPid && current.workerPid !== process.pid) return 1;
    }

    let finalPort = null;
    let result;
    try {
      // Pre-npm checks: record fields, config, npm discovery, snapshot.
      if (![record.from, record.to].every(isUpdateVersion)) {
        throw new Error(`invalid update version in the record (${record.from} -> ${record.to})`);
      }

      let config;
      try {
        config = (deps.loadConfig ?? loadConfig)();
      } catch (error) {
        throw new Error(`the configuration could not be read: ${error?.message ?? String(error)}`);
      }
      finalPort = record.dashboardPort ?? record.dashboard?.port ?? config?.dashboardPort ?? null;
      if (finalPort !== null && record.dashboardPort === undefined && record.dashboard?.port === undefined) {
        record.dashboardPort = finalPort;
      }

      if (isWindows && !deps.runFile) {
        const finder = deps.findNpmCli ?? findNpmCli;
        const cli = finder();
        if (!cli) throw new Error('Could not locate npm-cli.js. Install npm alongside Node and retry.');
      }

      let source;
      try {
        source = (deps.detectInstallSource ?? detectInstallSource)();
      } catch (error) {
        throw new Error(`the install source could not be detected: ${error?.message ?? String(error)}`);
      }
      if (record.sourceRoot) source = { ...source, root: record.sourceRoot };
      if (record.sourceKind) source = { ...source, kind: record.sourceKind };

      const packageFolder = record.sourceRoot ?? source.root;
      let holders = [];
      try {
        const detect = deps.detectPackageFolderHolders ?? ((opts) => detectPackageFolderHolders(opts));
        const found = await detect({
          packageFolder,
          deps: deps.blockerDeps ?? { query: deps.query, runFile: deps.blockerRunFile },
        });
        holders = Array.isArray(found) ? found : [];
      } catch { holders = []; }
      for (const holder of holders) {
        log(`Blocking process: ${holder?.name || 'unknown'} (pid ${holder?.pid ?? 'unknown'})`
          + `${Array.isArray(holder?.reasons) && holder.reasons.length ? ` - ${holder.reasons.join(', ')}` : ''}: ${holder?.fix ?? ''}`);
      }

      const explicitServiceSteps = record.serviceSteps === true;
      // A minimal handoff record without the field is treated as a service
      // update only when the caller injected a service (tests / compatibility);
      // our own callers always write the boolean explicitly.
      const serviceSteps = record.serviceSteps === undefined
        ? Boolean(deps.service)
        : record.serviceSteps === true;

      let transaction = { ok: true, root: null };
      if (serviceSteps) {
        if (record.transaction && record.transaction.ok !== false) {
          transaction = record.transaction;
        } else {
          const reader = deps.readUpdateJournal ?? ((opts) => readUpdateJournal(opts));
          const journal = reader({ dataDir });
          if (!journal || journal.unreadable) {
            if (explicitServiceSteps) {
              throw new Error('the update snapshot journal could not be read');
            }
          } else {
            transaction = {
              ok: true,
              root: journal.root ?? null,
              journal: journal.journal ?? null,
              dataDir: journal.dataDir ?? dataDir,
              mode: journal.mode ?? record.installedMode ?? null,
              mechanism: journal.mechanism ?? record.mechanism ?? null,
              files: Array.isArray(journal.files) ? journal.files : [],
              activeRuntime: journal.activeRuntime ?? null,
              runtimeBackup: journal.runtimeBackup ?? null,
              runtimeNodeExe: journal.runtimeNodeExe ?? null,
              runtimeLink: journal.runtimeLink ?? null,
            };
          }
        }
      }

      const service = deps.service ?? (await import('./service/index.js'));
      const installed = {
        mode: record.installedMode ?? transaction.mode ?? null,
        mechanism: record.mechanism ?? transaction.mechanism ?? null,
        service: { installed: serviceSteps },
      };
      const plan = {
        version: record.to,
        dataDir,
        from: record.from,
        source,
        service,
        exec: deps.runFile,
        verifyMs: deps.verifyMs,
        installed,
        mechanism: record.mechanism ?? transaction.mechanism ?? null,
        recorded: { nodeExe: record.runtimeNodeExe ?? null },
        serverNotRegistered: record.serverNotRegistered === true,
        serviceSteps,
        transaction,
        log,
        deps: deps.updaterDeps ?? deps,
        logPath,
      };

      log(`Updating Easy DevOps v${record.from} -> v${record.to}`);
      try {
        writeRecord({ phase: 'updating', step: 'install', workerPid: process.pid });
      } catch (error) {
        throw new Error(`the update status could not be written: ${error?.message ?? String(error)}`);
      }

      heartbeat = setInterval(() => {
        try { writeRecord({}); } catch { /* transient */ }
      }, 5_000);
      heartbeat.unref?.();

      result = await finishUpdate({ plan, dataDir, log, deps: deps.updaterDeps ?? deps });
    } catch (error) {
      clearHeartbeat();
      return await fallbackInProcess(error, record);
    }

    clearHeartbeat();
    return await finalize(result, record);
  } finally {
    clearHeartbeat();
    releaseClaim();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  runUpdateWorker(argv)
    .then((code) => process.exit(code))
    .catch((error) => {
      const dataDirArg = argValue(argv, '--data-dir');
      const dataDir = dataDirArg ?? process.env.EASY_DEVOPS_DATA_DIR ?? getDataDir();
      try {
        writeStatus({
          id: argValue(argv, '--run-id') ?? 'update-worker',
          phase: 'failed',
          step: 'worker',
          reason: error?.message ?? String(error),
          finishedAt: Date.now(),
        }, { dataDir });
      } catch { /* the file may be unwritable; nothing else to do */ }
      process.stderr.write(`update worker failed: ${error?.stack ?? error}\n`);
      process.exit(1);
    });
}
