/**
 * dashboard/updateWorker.js
 *
 * The detached half of "Update" in Settings.
 *
 * The dashboard cannot update itself inside a request: npm replaces the very
 * files the process is running, and the process is stopped mid-way, so the
 * HTTP response could never report what actually happened. The route writes
 * the run's first status record and spawns this worker detached. The worker
 * outlives the dashboard (which it stops), runs the SAME core/updater.js flow
 * as `ezz update`, starts the dashboard again, and leaves the outcome in the
 * status file the new dashboard reads.
 *
 * On Windows (Part C.2) it stops the dashboard, performs the pre-npm prep via
 * core/updater.js prepareUpdate(), then hands the npm step to the shared
 * detached worker (core/updateWorker.js) and exits once that worker claims the
 * record. If the shared worker cannot start/claim it falls back to the 1.4.10
 * in-process performUpdate() flow here.
 *
 * Started only by the update controller — it is not a user-facing command and
 * the CLI has no reason to use it, having its own terminal to report into.
 */

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { getDataDir, isWindows } from '../core/platform.js';
import { isUpdateVersion, performUpdate, prepareUpdate, currentVersion } from '../core/updater.js';
import { loadConfig } from '../core/config.js';
import {
  claimStartingRun,
  readStatus,
  releaseRunClaim,
  writeStatus,
} from '../core/updateStatus.js';
import {
  spawnDetachedUpdateWorker,
  awaitWorkerClaim,
} from '../core/updateWorker.js';
import { startDashboard, stopDashboard, isPidAlive } from '../core/dashboardProcess.js';

const runId = parseRunId(process.argv.slice(2));
const dataDir = getDataDir();
const LOG_PATH = path.join(dataDir, 'logs', 'update.log');

/** Last lines, echoed into the status file for the result card. */
const logTail = [];

function log(line) {
  const text = String(line ?? '');
  try {
    fs.appendFileSync(LOG_PATH, `${text}\n`);
  } catch { /* the status file still carries the tail */ }
  logTail.push(text);
  if (logTail.length > 40) logTail.shift();
  try {
    writeStatus({ logTail: [...logTail] }, { dataDir });
  } catch { /* a lost intermediate write is not fatal */ }
}

function parseRunId(argv) {
  const index = argv.indexOf('--run-id');
  return index >= 0 ? argv[index + 1] ?? null : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runPendingUpdate({ dataDir: dirOverride, runId: idOverride, apply = applyUpdate, deps = {} } = {}) {
  const workDataDir = dirOverride ?? dataDir;
  const run = readStatus(workDataDir);
  if (!run) {
    process.stderr.write('update worker: no status record to run\n');
    return 1;
  }
  if (idOverride && run.id !== idOverride) {
    process.stderr.write('update worker: this run has been superseded\n');
    return 1;
  }
  if (run.phase !== 'starting') {
    // A second worker for the same record would run npm a second time.
    process.stderr.write(`update worker: run is already ${run.phase}\n`);
    return 1;
  }

  if (![run.from, run.to, currentVersion()].every(isUpdateVersion)) {
    writeStatus({
      phase: 'failed', step: 'version', reason: 'Invalid update version. Check for updates again.',
      finishedAt: Date.now(),
    }, { dataDir: workDataDir });
    return 1;
  }

  const claim = claimStartingRun(run.id, { dataDir: workDataDir });
  if (!claim) {
    process.stderr.write('update worker: another worker owns this run\n');
    return 1;
  }

  try {
    // Recheck after the atomic claim. A stale first read must not let a worker
    // act on a record that was replaced while it was waiting.
    const current = readStatus(workDataDir);
    if (!current || current.id !== run.id || current.phase !== 'starting') {
      process.stderr.write('update worker: this run has been superseded\n');
      return 1;
    }
    return await apply(current, { ...deps, dataDir: workDataDir });
  } finally {
    releaseRunClaim(claim);
  }
}

async function finishAndRestart(run, result, port, deps = {}) {
  writeStatus(
    {
      phase: 'restarting',
      step: 'dashboard',
      from: result.from ?? run.from,
      to: result.to ?? run.to,
      reason: result.reason ?? null,
      rolledBack: Boolean(result.rolledBack),
      restored: result.restored ?? null,
      runningVersion: result.runningVersion ?? null,
      versionConfirmed: Boolean(result.versionConfirmed),
      serviceInstalled: Boolean(result.serviceInstalled),
      refreshedCopy: Boolean(result.refreshedCopy),
    },
    { dataDir }
  );

  // Back on the same port, on whatever code is on disk now — which is the new
  // version when the update worked and the old one when it rolled back.
  let back;
  try {
    const start = deps.startDashboard ?? startDashboard;
    back = await start(port, { env: { EASY_DEVOPS_DATA_DIR: dataDir } });
  } catch (error) {
    back = { success: false, reason: error?.message ?? String(error) };
  }
  log(back.success
    ? `Dashboard restarted on port ${port}`
    : `The dashboard did not come back on port ${port} - start it again from the Dashboard menu`);

  writeStatus(
    {
      phase: result.ok ? 'done' : 'failed',
      step: result.ok ? null : result.step ?? null,
      dashboardRestarted: back.success,
      dashboardPort: port,
      finishedAt: Date.now(),
      logTail: [...logTail],
    },
    { dataDir }
  );

  return result.ok ? 0 : 1;
}

export async function applyUpdate(run, deps = {}) {
  // Claim the record with this pid before touching anything: from here on the
  // route's double-start guard sees a live worker.
  writeStatus({ phase: 'stopping', workerPid: process.pid, step: 'dashboard' }, { dataDir });
  log(`Updating Easy DevOps v${run.from} -> v${run.to}`);

  const heartbeat = setInterval(() => {
    try {
      writeStatus({}, { dataDir });
    } catch { /* transient */ }
  }, 5_000);
  heartbeat.unref?.();

  // The HTTP response that said "started" has to reach the browser before the
  // server dies; stopping immediately would cut it off.
  await sleep(deps.startupDelayMs ?? 1_500);

  const dash = run.dashboard ?? {};
  if (dash.pid) {
    await stopDashboard(dash.pid);
    log('Dashboard stopped');
    // On POSIX the stop signal is asynchronous: the old process must be gone
    // (and its port released) before the new one binds, or it fails to start.
    const deadline = Date.now() + 5_000;
    while (isPidAlive(dash.pid) && Date.now() < deadline) await sleep(200);
  }

  const port = dash.port || (deps.loadConfig ?? loadConfig)().dashboardPort;
  clearInterval(heartbeat);

  if (isWindows) {
    const prepared = await (deps.prepareUpdate ?? prepareUpdate)({
      version: run.to,
      dataDir,
      log,
      deps: deps.updaterDeps ?? deps,
    });
    if (!prepared.ok) {
      return finishAndRestart(run, prepared.failure ?? { ok: false, step: 'prepare' }, port, deps);
    }
    const plan = prepared.plan;

    const handoff = spawnDetachedUpdateWorker({
      runId: run.id,
      dataDir,
      from: plan.from,
      to: run.to,
      mode: 'dashboard',
      callerPid: process.pid,
      dashboard: { pid: dash.pid ?? process.pid, port },
      dashboardPort: port,
      deps: deps.workerDeps ?? deps,
      serviceSteps: plan.serviceSteps,
      serverNotRegistered: plan.serverNotRegistered,
      mechanism: plan.mechanism,
      installedMode: plan.installed?.mode ?? null,
      sourceRoot: plan.source?.root,
      sourceKind: plan.source?.kind,
      runtimeNodeExe: plan.transaction?.runtimeNodeExe ?? plan.recorded?.nodeExe ?? null,
      transaction: plan.transaction,
    });

    const claimed = Boolean(handoff?.spawned) && await awaitWorkerClaim({
      runId: run.id,
      dataDir,
      timeoutMs: deps.claimTimeoutMs ?? 5000,
      pollMs: deps.claimPollMs ?? 50,
      deps: deps.workerDeps ?? deps,
    });
    if (claimed) {
      log('The update continues in the shared detached worker.');
      return 0;
    }

    // The shared worker could not start or did not claim in time: block a late
    // claim and run the 1.4.10 in-process flow in this process.
    let lateClaim = null;
    try { lateClaim = claimStartingRun(`shared:${run.id}`, { dataDir }); } catch { lateClaim = null; }
    if (!lateClaim) {
      const latest = readStatus(dataDir);
      if (latest && latest.id === run.id && latest.workerPid
          && latest.workerPid !== process.pid
          && !['done', 'failed', 'interrupted'].includes(latest.phase)) {
        log('Another worker claimed the update; leaving it to finish.');
        return 0;
      }
    }

    let result;
    try {
      writeStatus({ phase: 'updating', step: 'install', workerPid: process.pid }, { dataDir });
      result = await (deps.performUpdate ?? performUpdate)({
        version: run.to,
        dataDir,
        log,
        deps: deps.updaterDeps ?? deps,
      });
    } catch (error) {
      result = { ok: false, step: 'exception', reason: error?.message ?? String(error) };
    } finally {
      if (lateClaim) {
        try { releaseRunClaim(lateClaim); } catch { /* already gone */ }
      }
    }
    return finishAndRestart(run, result, port, deps);
  }

  let result;
  try {
    writeStatus({ phase: 'updating', step: 'install' }, { dataDir });
    result = await (deps.performUpdate ?? performUpdate)({
      version: run.to,
      dataDir,
      log,
      deps: deps.updaterDeps ?? deps,
    });
  } catch (error) {
    result = { ok: false, step: 'exception', reason: error?.message ?? String(error) };
  }

  return finishAndRestart(run, result, port, deps);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runPendingUpdate({ dataDir, runId })
    .then((code) => process.exit(code))
    .catch((error) => {
      try {
        writeStatus(
          {
            phase: 'failed',
            step: 'worker',
            reason: error?.message ?? String(error),
            finishedAt: Date.now(),
            logTail: [...logTail],
          },
          { dataDir }
        );
      } catch { /* the file may be unwritable; nothing else to do */ }
      process.stderr.write(`update worker failed: ${error?.stack ?? error}\n`);
      process.exit(1);
    });
}
