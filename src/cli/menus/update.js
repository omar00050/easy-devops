/**
 * cli/menus/update.js
 *
 * `ezz update`, and the same operation from the interactive menu.
 *
 * The sequence lives in core/updater.js: establish how this copy was installed
 * (npm or a git clone), stop the background service, replace the package,
 * refresh the Windows Server runtime copy, start, verify against the daemon's
 * own heartbeat, and roll back if the new version does not come up.
 *
 * This file owns only what is genuinely CLI: the questions, the output, and the
 * detached dashboard (cli/menus/dashboard.js), plus the `update-pre-dashboard`
 * key that lets a crash mid-update still bring the dashboard back on the next
 * launch.
 *
 * Nothing in this file runs from the Hub, and `whyCliOnly()` in
 * core/updater.js is what explains that to the user rather than a comment.
 * The dashboard has its own entry point for the same flow —
 * dashboard/updateWorker.js — which is why this file owns only the CLI side.
 */

import chalk from 'chalk';
import inquirer from 'inquirer';
import ora from 'ora';
import fs from 'node:fs';
import path from 'node:path';
import { dbGet, dbSet } from '../../core/db.js';
import { loadConfig } from '../../core/config.js';
import { getDashboardStatus, startDashboard, stopDashboard } from '../../core/dashboardProcess.js';
import { page, pause } from '../ui/page.js';
import { getDataDir, isWindows, isServerMode } from '../../core/platform.js';
import { serviceXmlPath } from '../../core/service/windowsService.js';
import { requireElevation } from '../elevation.js';


// ─── Recover interrupted update ───────────────────────────────────────────────
// If a previous update crashed after stopping the dashboard but before restarting
// it, the key 'update-pre-dashboard' is still set. Offer to restart it.

async function recoverIfNeeded() {
  const saved = dbGet('update-pre-dashboard');

  // A service-managed dashboard needs no recovery prompt: PM2 brought it back
  // on its own, or `ezz service restart` will.
  if (saved?.service) {
    dbSet('update-pre-dashboard', null);
    return;
  }

  if (!saved?.wasRunning) return;

  console.log(chalk.yellow('\n  A previous update left the dashboard stopped.'));
  const { restart } = await inquirer.prompt([{
    type:    'confirm',
    name:    'restart',
    message: 'Restart the dashboard now?',
    default: true,
  }]);

  if (restart) {
    const port = saved.port || loadConfig().dashboardPort;
    const sp   = ora(`Starting dashboard on port ${port}...`).start();
    const res  = await startDashboard(port);
    res.success
      ? sp.succeed(`Dashboard restarted on port ${port}`)
      : sp.fail('Could not restart dashboard — use the Dashboard menu');
  }

  dbSet('update-pre-dashboard', null);
}

// ─── Detached dashboard ───────────────────────────────────────────────────────

/**
 * Persists the dashboard state, stops it, runs `fn`, and starts it again.
 *
 * The state is written *before* the stop, so a crash in between leaves the
 * `update-pre-dashboard` key behind and `recoverIfNeeded()` finishes the job on
 * the next launch. Both entry points go through here — `ezz update`, and the
 * menu, which now simply calls it — so neither can stop the dashboard and
 * forget to bring it back.
 */
async function withDashboardStopped(fn) {
  const status = await getDashboardStatus();
  dbSet('update-pre-dashboard', {
    wasRunning: status.running,
    pid: status.pid,
    port: status.port,
    service: false,
  });

  if (status.running) {
    const sp = ora('Stopping the dashboard...').start();
    await stopDashboard(status.pid);
    sp.succeed('Dashboard stopped');
  }

  try {
    return await fn();
  } finally {
    // Cleared before the restart: if the restart itself crashes, the next
    // launch must not start a second dashboard on the same port.
    const saved = dbGet('update-pre-dashboard');
    dbSet('update-pre-dashboard', null);

    if (saved?.wasRunning) {
      const port = saved.port || loadConfig().dashboardPort;
      const sp = ora(`Starting the dashboard on port ${port}...`).start();
      const back = await startDashboard(port);
      back.success
        ? sp.succeed(`Dashboard running on port ${port}`)
        : sp.fail('Could not start the dashboard - use the Dashboard menu');
    }
  }
}

// ─── Post-update check ────────────────────────────────────────────────────────

/**
 * Says so when a daemon this command did not start is still on the old code.
 *
 * Replacing the files does not replace a running process: a daemon started
 * from another terminal keeps the code it loaded until it is restarted. Telling
 * the user is the whole fix — killing a process another terminal owns is not
 * this command's call, and that pid may be an interactive session.
 *
 * @param {string} targetVersion The version the files on disk now carry
 */
async function warnStaleDaemon(targetVersion) {
  const updater = await import('../../core/updater.js');
  const { inspect } = await import('../../core/daemon/lock.js');

  const state = inspect();
  if (!state.running || !state.lock) return;

  const running = state.lock.version;
  if (running && updater.compareVersions(running, targetVersion) === 0) return;

  console.log();
  console.log('  ' + chalk.yellow(
    `A daemon this command did not start is still running${running ? ` v${running}` : ''} (pid ${state.lock.pid}).`
  ));
  console.log('  ' + chalk.gray('The files on disk are now the new version, but a running process keeps the code it loaded.'));
  console.log('  ' + chalk.gray('Restart it from the terminal that started it (stop it there, then run `ezz daemon`).'));
}

// ─── `ezz update` ─────────────────────────────────────────────────────────────

/**
 * Whether a Windows Server service may be registered even though the
 * Server-mode marker is missing.
 *
 * The marker is what selects `%ProgramData%` for the data directory, and 1.4.7
 * could leave the service registered without it (the CLI then read
 * `%APPDATA%`). The WinSW XML under ProgramData is written only by a
 * Server-mode install, so its presence is the file-based proof. A file check,
 * not `sc.exe`: nothing is spawned before the decision, and the updater asks
 * the service manager itself once elevation is settled.
 */
function serverServiceLooksRegistered() {
  if (!isWindows) return false;
  try {
    return fs.existsSync(serviceXmlPath());
  } catch {
    return false;
  }
}

/**
 * Non-interactive update.
 *
 * Shares `core/updater.js` with the menu above, so there is one implementation
 * of "stop, replace, refresh the copy, start, verify, roll back" and the two
 * entry points cannot drift. What stays here is the part that is genuinely
 * CLI-only: a detached dashboard, which cli/menus/dashboard.js owns.
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.yes] Skip the confirmation
 * @param {boolean} [opts.heading] Print the "Update Easy DevOps" heading
 * @returns {Promise<number>} Process exit code
 */
export async function updateCommand({ yes = false, heading = true, deps = {} } = {}) {
  const code = await runUpdate({ yes, heading, deps });

  // A long operation's outcome is read, not scrolled past. No-op without a
  // TTY, so `ezz update` in a script is unaffected. A dismissed confirmation
  // (code 2) ran nothing and has nothing to read.
  if (code !== 2) await pause();

  return code;
}

async function runUpdate({ yes = false, heading = true, deps = {} } = {}) {
  const updater = await import('../../core/updater.js');

  if (heading) {
    console.log();
    console.log('  ' + chalk.bold('Update Easy DevOps'));
    console.log('  ' + chalk.gray('-'.repeat(58)));
    console.log();
  }

  const spinner = ora('Checking the registry...').start();
  const check = deps.checkForUpdate
    ? await deps.checkForUpdate()
    : await updater.checkForUpdate({ deps: deps.checkDeps ?? {} });
  spinner.stop();

  console.log(`  Installed : ${chalk.cyan('v' + check.current)}`);

  if (!check.reachable) {
    console.log('  ' + chalk.yellow('Could not reach the npm registry.'));
    console.log('  ' + chalk.gray('Check your internet connection and try again.'));
    console.log();
    return 1;
  }

  if (![check.current, check.latest].every(updater.isUpdateVersion)) {
    console.log('  ' + chalk.red('Invalid update version. Check the installed package and registry version.'));
    return 1;
  }

  console.log(`  Latest    : ${chalk.green('v' + check.latest)}`);
  console.log();

  // The install source is checked before anything is offered: on a clone the
  // answer is `git pull`, and asking "update to v1.3.0?" first would be
  // offering something that cannot happen.
  const { detectInstallSource, describeUnmanaged } = await import('../../core/installSource.js');
  const source = (deps.detectInstallSource ?? detectInstallSource)();

  if (!source.npmUpdatable) {
    for (const line of describeUnmanaged(source, 'update')) console.log('  ' + chalk.gray(line));
    if (check.updateAvailable) {
      console.log('  ' + chalk.gray(`The registry has v${check.latest}; this clone is at v${check.current}.`));
      console.log();
    }
    return 1;
  }

  if (!check.updateAvailable) {
    console.log('  ' + chalk.green('Already up to date.'));
    console.log();
    return 0;
  }

  for (const line of updater.whyCliOnly()) console.log('  ' + chalk.gray(line));
  console.log();

  // Server mode replaces the service's administrator-only runtime copy. Asked
  // before the confirmation and before the dashboard is stopped, so a normal
  // terminal changes nothing; the elevated window asks the question itself.
  // A missing marker does not mean "no service": a 1.4.7 install could leave
  // the service registered in ProgramData without it, and that runtime copy
  // needs the same elevation.
  if (isWindows && ((deps.isServerMode ?? isServerMode)()
      || (deps.serverServiceLooksRegistered ?? serverServiceLooksRegistered)())) {
    const gate = await (deps.requireElevation ?? requireElevation)({ args: ['update', ...(yes ? ['--yes'] : [])], what: 'Updating Easy DevOps' });
    if (!gate.proceed) return gate.code;
  }

  if (!yes) {
    let confirm = false;
    try {
      ({ confirm } = await inquirer.prompt([{
        type: 'confirm',
        name: 'confirm',
        message: `Update to v${check.latest}? The background service will be restarted.`,
        default: true,
      }]));
    } catch (err) {
      if (err.name === 'ExitPromptError') return 2;
      throw err;
    }
    if (!confirm) {
      console.log('  ' + chalk.gray('Nothing was changed.'));
      return 0;
    }
  }

  const logLine = (line) => console.log('  ' + chalk.gray(line));
  const printResult = async (result) => {
    console.log();

    if (result.ok) {
      console.log('  ' + chalk.green(`Updated v${result.from} -> v${result.to}.`));
      if (result.notInstalledLine) {
        // A Windows Server with no registered service: nothing was stopped,
        // prepared or verified, so the summary must not claim otherwise. The
        // command that installs the service is the whole next step.
        console.log('  ' + chalk.yellow(result.notInstalledLine));
      } else if (result.serviceInstalled) {
        console.log('  ' + chalk.gray(
          result.versionConfirmed
            ? `The service is running v${result.runningVersion} (reported by the daemon itself).`
            : `The service restarted, reporting v${result.runningVersion ?? 'an unknown version'}.`,
        ));
        if (result.refreshedCopy) {
          console.log('  ' + chalk.gray('The ProgramData runtime copy was refreshed, so the service runs the new code.'));
        }
      }
      await warnStaleDaemon(result.to);
      console.log();
      return 0;
    }

    console.log('  ' + chalk.red(`The update failed (${result.step}).`));
    console.log();
    for (const line of String(result.reason ?? '').split('\n')) console.log('  ' + line);
    console.log();

    if (result.untouched) {
      console.log('  ' + chalk.green('Nothing was changed.'));
    } else if (result.rolledBack) {
      console.log('  ' + chalk.green(`Rolled back to v${result.from}.`)
        + (result.restored ? chalk.gray(' The service is running again.') : ''));
      if (!result.restored) {
        console.log('  ' + chalk.yellow('The service did not come back: ') + chalk.white('ezz service start'));
      }
    } else if (result.restarted) {
      console.log('  ' + chalk.gray('The service was started again on the version it had.'));
    }

    console.log();
    return 1;
  };

  const dataDir = deps.dataDir ?? getDataDir();
  const printBackground = () => {
    console.log();
    console.log('  ' + chalk.green(`Update continues in the background (v${check.current} -> v${check.latest}).`));
    console.log('  ' + chalk.gray(
      `Progress: ${path.join(dataDir, 'logs', 'update.log')}; the next ezz shows the result.`,
    ));
    console.log();
  };

  if ((isWindows || deps.forceDetached) && !deps.inProcess) {
    let dashState = null;
    if (!deps.skipDashboard) {
      try {
        const status = await (deps.getDashboardStatus ?? getDashboardStatus)();
        if (status?.running && status.pid) {
          await (deps.stopDashboard ?? stopDashboard)(status.pid);
          dashState = { pid: status.pid, port: status.port || loadConfig().dashboardPort };
        }
      } catch { dashState = null; }
    }
    const restartDashboardIfNeeded = async () => {
      if (!dashState) return null;
      try {
        const port = dashState.port || loadConfig().dashboardPort;
        const sp = ora(`Starting the dashboard on port ${port}...`).start();
        const back = await (deps.startDashboard ?? startDashboard)(port);
        if (back?.success) sp.succeed(`Dashboard running on port ${port}`);
        else sp.fail('Could not start the dashboard - use the Dashboard menu');
        return back;
      } catch { return { success: false }; }
    };

    // Windows: the caller performs the pre-npm prep, writes the handoff
    // record, spawns the shared detached worker and exits once it claims.
    const prepared = await (deps.prepareUpdate ?? updater.prepareUpdate)({
      version: check.latest,
      dataDir,
      log: logLine,
      deps: deps.updaterDeps ?? deps,
    });
    if (!prepared?.ok) {
      await restartDashboardIfNeeded();
      return await printResult(prepared.failure);
    }

    const worker = await import('../../core/updateWorker.js');
    const status = await import('../../core/updateStatus.js');
    const runId = deps.runId
      ?? `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const plan = prepared.plan;
    const spawned = worker.spawnDetachedUpdateWorker({
      runId,
      dataDir,
      from: plan.from,
      to: check.latest,
      mode: 'cli',
      callerPid: process.pid,
      dashboard: dashState ? { pid: dashState.pid, port: dashState.port } : null,
      dashboardPort: dashState?.port,
      restartDashboard: Boolean(dashState),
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
    let claimed = false;
    if (spawned?.spawned) {
      claimed = await worker.awaitWorkerClaim({
        runId,
        dataDir,
        timeoutMs: deps.claimTimeoutMs ?? 5000,
        pollMs: deps.claimPollMs ?? 50,
        deps: deps.workerDeps ?? deps,
      });
    }
    if (claimed) {
      printBackground();
      return 0;
    }

    // Fallback: block a late worker claim, clear the handoff record, and run
    // the 1.4.10 in-process flow in this process.
    let lateClaim = null;
    try { lateClaim = status.claimStartingRun(`shared:${runId}`, { dataDir }); } catch { lateClaim = null; }
    if (!lateClaim) {
      let latest = null;
      try { latest = status.readStatus(dataDir); } catch { latest = null; }
      if (latest?.id === runId && latest.workerPid && latest.workerPid !== process.pid
          && !['done', 'failed', 'interrupted'].includes(latest.phase)) {
        printBackground();
        return 0;
      }
    }
    try {
      const current = status.readStatus(dataDir);
      if (current?.id === runId && current.phase === 'handoff') {
        status.clearStatus(runId, { dataDir });
      }
    } catch { /* the in-process update still runs */ }

    let result;
    try {
      result = await (deps.performUpdate ?? updater.performUpdate)({
        version: check.latest,
        dataDir,
        log: logLine,
        deps: deps.updaterDeps ?? deps,
      });
    } finally {
      if (lateClaim) {
        try { status.releaseRunClaim(lateClaim); } catch { /* already gone */ }
      }
    }
    await restartDashboardIfNeeded();
    return await printResult(result);
  }

  // A detached dashboard runs the jobs while no service does, and it is
  // running the code npm is about to replace. Stopped and started again around
  // the update, with the recovery key that covers a crash in between.
  console.log();
  const result = await withDashboardStopped(() =>
    (deps.performUpdate ?? updater.performUpdate)({
      version: check.latest,
      log: logLine,
      deps: deps.updaterDeps ?? deps,
    })
  );
  return await printResult(result);
}

// ─── Menu ─────────────────────────────────────────────────────────────────────

/**
 * The menu's "Check for Updates".
 *
 * Deliberately a front for `updateCommand` and not a second implementation:
 * the old version here kept calling helpers that no longer existed and threw a
 * ReferenceError the moment the item was chosen. One flow, one place to fix.
 */
export default async function updateMenu(opts = {}) {
  // A crashed previous update is finished before another one is offered.
  await recoverIfNeeded();

  page(['Update']);

  try {
    // The page header is the heading; the command's own title would repeat it.
    await updateCommand({ heading: false, deps: opts.deps ?? {} });
  } catch (err) {
    if (err.name === 'ExitPromptError') return;
    throw err;
  }
}
