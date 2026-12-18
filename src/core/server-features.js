/**
 * core/server-features.js
 *
 * One command (`ezz server enable-all` / `--undo`, Settings → Service, Hub)
 * that turns on every optional Windows Server feature of Easy DevOps, and
 * reports each feature's state.
 *
 * Features:
 *   - the operator helper (install/start, either feature of 1.4.11);
 *   - "nginx is managed by the service" and "Start nginx with the service";
 *   - nginx owned by the service (the one-click owner fix);
 *   - nginx Startup shortcuts/scripts moved into the backup folder (never
 *     deleted; tasks/services exported and disabled by cleanupNginxStartup).
 *
 * Windows Server in Server mode only. On Linux and Windows Personal every
 * entry point says the features are not needed and changes nothing. Steps in
 * enable-all / undo run independently: a failed step never undoes or blocks
 * the others and never breaks the service. Every collaborator is injectable
 * so suites never run real schtasks, icacls, PowerShell, nginx or PM2.
 */

import fs from 'fs';

import { isWindows, isServerMode, nginxServiceStartCmd } from './platform.js';
import { loadConfig, saveConfig } from './config.js';
import { run as shellRun } from './shell.js';
import {
  detectNginxOwner,
  fixNginxOwner,
  cleanupNginxStartup,
  restoreNginxStartup,
  startupManifestPath,
} from './nginx-owner.js';
import {
  helperStatus,
  installOperatorHelper,
  uninstallOperatorHelper,
} from './service/operatorHelper.js';
import * as windowsService from './service/windowsService.js';

const NOT_NEEDED_TEXT =
  'Windows Server features are not needed on this machine: they only apply to Windows Server in Server mode (Linux and Windows Personal behaviour is unchanged).';

function flag(value, fallback) {
  try {
    return typeof value === 'function' ? value() : (value ?? fallback);
  } catch {
    return fallback;
  }
}

function boolOrCall(value, fallback) {
  if (value === undefined) return fallback;
  try {
    return typeof value === 'function' ? Boolean(value()) : Boolean(value);
  } catch {
    return fallback;
  }
}

function supportedHere(deps = {}) {
  const windows = flag(deps.isWindows, isWindows);
  const server = flag(deps.isServerMode, isServerMode);
  return { windows, server, supported: windows && server };
}

function pendingStartupRestoreCount(dataDir) {
  if (!dataDir) return 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(startupManifestPath(dataDir), 'utf8'));
    return Array.isArray(parsed?.entries) ? parsed.entries.length : 0;
  } catch {
    return 0;
  }
}

function helperFeature(helper) {
  const h = helper && typeof helper === 'object' ? helper : {};
  const installed = h.installed === true;
  const running = h.running === true;
  const state = typeof h.state === 'string' && h.state ? h.state : 'not_installed';
  const versionMismatch = state === 'version_mismatch'
    || (installed && running
      && h.version && h.expectedVersion && h.version !== h.expectedVersion);
  const on = installed && running && !versionMismatch && (state === 'running' || state === '');
  let text;
  if (on) text = `on — running${h.version ? ` (v${h.version})` : ''}`;
  else if (state === 'version_mismatch' || versionMismatch) {
    text = `off — version mismatch (helper v${h.version ?? '?'}, expected v${h.expectedVersion ?? '?'})`;
  } else if (state === 'failed') text = `off — failed${h.lastError ? ` (${h.lastError})` : ''}`;
  else if (installed && !running) text = 'off — installed but stopped';
  else if (state === 'not_installed' || !installed) text = 'off — not installed';
  else text = `off — ${state}`;
  return {
    on,
    state,
    installed,
    running,
    version: h.version ?? null,
    expectedVersion: h.expectedVersion ?? null,
    lastError: h.lastError ?? null,
    text,
    fix: on ? null : (h.fix ?? null),
  };
}

function ownerFeature(owner) {
  const o = owner && typeof owner === 'object' ? owner : {};
  const running = o.running === true;
  const isService = o.isService === true || o.owner === 'service';
  const on = running && isService;
  let text;
  if (!running) text = 'off — nginx is not running';
  else if (isService) text = `on — owned by ${o.ownerName ?? 'NT SERVICE\\EasyDevOps'}`;
  else text = `off — running as ${o.ownerName ?? 'another account'}, not the service`;
  const effectivelyOut = running && !isService;
  return {
    on,
    running,
    owner: o.owner ?? (running ? null : 'none'),
    ownerName: o.ownerName ?? null,
    isService,
    text,
    fix: effectivelyOut
      ? (o.fix ?? 'Run ezz server enable-all --confirm from an Administrator PowerShell to move nginx under the service.')
      : null,
  };
}

function startupFeature(owner, dataDir) {
  const entries = Array.isArray(owner?.startupEntries)
    ? owner.startupEntries.filter((entry) => entry && typeof entry === 'object')
    : [];
  const moved = pendingStartupRestoreCount(dataDir);
  const on = entries.length === 0;
  return {
    on,
    count: entries.length,
    moved,
    entries: entries.map((entry) => ({
      kind: entry.kind ?? 'entry',
      name: entry.name ?? (entry.file ? entry.file.split(/[\\/]/).pop() : 'entry'),
      ...(entry.file ? { file: entry.file } : {}),
    })),
    text: on
      ? 'on — no nginx Startup entries found'
      : `off — ${entries.length} nginx Startup ${entries.length === 1 ? 'entry' : 'entries'} found`,
    fix: on ? null : 'Run ezz server enable-all --confirm from an Administrator PowerShell to move them to the backup folder.',
    _entries: entries,
  };
}

function featureLines(status) {
  const f = status.features;
  return [
    `  Operator helper: ${f.operatorHelper.text}`,
    `  nginx is managed by the service: ${f.nginxManagedByService.on ? 'on' : 'off'}`,
    `  Start nginx with the service: ${f.nginxStartWithService.on ? 'on' : 'off'}`,
    `  nginx owner: ${f.nginxOwner.text}`,
    `  nginx Startup entries: ${f.startupEntries.text}`,
    status.allOn
      ? 'All Windows Server features are on.'
      : 'Not all Windows Server features are on — run ezz server enable-all --confirm from an Administrator PowerShell.',
  ];
}

function notNeededStatus() {
  return {
    ok: true,
    supported: false,
    needed: false,
    platform: isWindows ? 'windows' : 'linux',
    serverMode: false,
    features: {},
    allOn: false,
    capabilities: { enableAll: false, undo: false },
    text: NOT_NEEDED_TEXT,
    lines: [NOT_NEEDED_TEXT],
  };
}

/**
 * The current state of every feature, plus its `on` flag.
 *
 * @param {{ dataDir?: string, deps?: Object, config?: Object, helper?: Object,
 *   owner?: Object }} [opts]
 */
export async function serverFeatureStatus({
  dataDir = null,
  deps = {},
  config: configArg,
  helper: helperArg,
  owner: ownerArg,
} = {}) {
  const { supported } = supportedHere(deps);
  if (!supported) return notNeededStatus();

  const dir = dataDir ?? (typeof deps.getDataDir === 'function' ? deps.getDataDir() : null);
  const config = configArg
    ?? (typeof deps.loadConfig === 'function' ? deps.loadConfig() : loadConfig());
  let helper = helperArg;
  if (!helper) {
    try {
      const readHelper = typeof deps.helperStatus === 'function'
        ? deps.helperStatus
        : (opts) => helperStatus(opts);
      helper = await readHelper({ dataDir: dir, deps: deps.helperDeps ?? deps });
    } catch {
      helper = null;
    }
  }
  let owner = ownerArg;
  if (!owner) {
    try {
      const detect = typeof deps.detectOwner === 'function'
        ? deps.detectOwner
        : typeof deps.detectNginxOwner === 'function'
          ? deps.detectNginxOwner
          : null;
      owner = detect
        ? await detect({ deps })
        : await detectNginxOwner({ deps: deps.ownerDeps ?? deps });
    } catch {
      owner = null;
    }
  }

  const operatorHelper = helperFeature(helper);
  const nginxManagedByService = {
    on: config?.nginxManagedByService === true,
    text: config?.nginxManagedByService === true ? 'on' : 'off — only the service controls nginx',
  };
  const nginxStartWithService = {
    on: config?.nginxStartWithService === true,
    effective: config?.nginxManagedByService === true && config?.nginxStartWithService === true,
    text: config?.nginxStartWithService === true
      ? (config?.nginxManagedByService === true ? 'on' : 'on (needs "nginx is managed by the service")')
      : 'off',
  };
  const nginxOwner = ownerFeature(owner);
  const startupEntries = startupFeature(owner, dir);
  const settingsOn = nginxManagedByService.on && nginxStartWithService.on;
  const allOn = operatorHelper.on
    && settingsOn
    && startupEntries.on
    && (!nginxOwner.running || nginxOwner.on);

  const status = {
    ok: true,
    supported: true,
    needed: true,
    platform: flag(deps.isWindows, isWindows) ? 'windows' : 'linux',
    serverMode: true,
    features: {
      operatorHelper,
      nginxManagedByService,
      nginxStartWithService,
      nginxOwner,
      startupEntries: (() => {
        const { _entries, ...rest } = startupEntries;
        return rest;
      })(),
    },
    allOn,
    capabilities: { enableAll: true, undo: true },
    text: '',
    lines: [],
  };
  status.lines = featureLines(status);
  status.text = `Windows Server features:\n${status.lines.join('\n')}`;
  return status;
}

function planStepsFrom(status, undo, dataDir) {
  const f = status.features;
  const pendingRestore = pendingStartupRestoreCount(dataDir)
    || (typeof f.startupEntries?.moved === 'number' ? f.startupEntries.moved : 0);
  if (!undo) {
    return [
      {
        id: 'operator-helper',
        title: 'Install and start the operator helper',
        willRun: !f.operatorHelper.on,
        detail: f.operatorHelper.on
          ? `Already on — ${f.operatorHelper.text.replace(/^on — /, '')}.`
          : 'Creates the locked-down pipe host task and key; the helper runs as your account with least privilege.',
      },
      {
        id: 'nginx-settings',
        title: 'Turn on "nginx is managed by the service" and "Start nginx with the service"',
        willRun: !(f.nginxManagedByService.on && f.nginxStartWithService.on),
        detail: f.nginxManagedByService.on && f.nginxStartWithService.on
          ? 'Already on.'
          : 'Lets the background service control nginx and start it at boot.',
      },
      {
        id: 'nginx-owner',
        title: 'Move nginx under the Easy DevOps service — sites down a few seconds',
        willRun: f.nginxOwner.running && !f.nginxOwner.on,
        detail: !f.nginxOwner.running
          ? 'nginx is not running; nothing to take over.'
          : f.nginxOwner.on
            ? 'Already owned by the service.'
            : `Currently running as ${f.nginxOwner.ownerName ?? 'another account'}; nginx will be stopped for a few seconds while it is moved.`,
      },
      {
        id: 'startup-cleanup',
        title: 'Move nginx Startup shortcuts/scripts into the backup folder (never deleted)',
        willRun: f.startupEntries.count > 0,
        detail: f.startupEntries.count === 0
          ? 'No nginx Startup entries found.'
          : `${f.startupEntries.count} nginx Startup ${f.startupEntries.count === 1 ? 'entry' : 'entries'} found; moved to the backup folder or exported and disabled — never deleted.`,
      },
    ];
  }
  return [
    {
      id: 'startup-restore',
      title: 'Restore the moved nginx Startup entries from the backup folder',
      willRun: pendingRestore > 0,
      detail: pendingRestore === 0
        ? 'No moved Startup entries to restore.'
        : `${pendingRestore} ${pendingRestore === 1 ? 'entry' : 'entries'} recorded in the backup folder will be restored.`,
    },
    {
      id: 'nginx-owner-restore',
      title: 'Hand nginx back to your account — sites down a few seconds',
      willRun: f.nginxOwner.running && (f.nginxOwner.isService || f.nginxOwner.owner === 'service'),
      detail: f.nginxOwner.running && (f.nginxOwner.isService || f.nginxOwner.owner === 'service')
        ? 'nginx will be stopped for a few seconds and started directly by your administrator account.'
        : 'nginx is not running under the service; nothing to hand back.',
    },
    {
      id: 'nginx-settings',
      title: 'Turn off "nginx is managed by the service" and "Start nginx with the service"',
      willRun: f.nginxManagedByService.on || f.nginxStartWithService.on,
      detail: f.nginxManagedByService.on || f.nginxStartWithService.on
        ? 'Both settings are turned off; the service stops controlling nginx.'
        : 'Both settings are already off.',
    },
    {
      id: 'operator-helper',
      title: 'Uninstall the operator helper',
      willRun: f.operatorHelper.installed,
      detail: f.operatorHelper.installed
        ? 'Ends and deletes the task and removes the helper key and script; PM2 apps, nginx and certificates are untouched.'
        : 'The operator helper is not installed.',
    },
  ];
}

/**
 * The summary shown before confirmation (CLI, dashboard, Hub).
 */
export function buildServerFeaturePlan(status, { undo = false, dataDir = null } = {}) {
  if (!status?.supported) {
    return {
      action: undo ? 'undo' : 'enableAll',
      supported: false,
      steps: [],
      lines: [NOT_NEEDED_TEXT],
      summary: NOT_NEEDED_TEXT,
      willRun: 0,
    };
  }
  const steps = planStepsFrom(status, undo, dataDir);
  const heading = undo
    ? 'Undo all Windows Server features (restore the 1.4.11 state):'
    : 'Enable all Windows Server features:';
  const lines = [heading];
  for (const step of steps) {
    lines.push(`  [${step.willRun ? 'run' : 'skip'}] ${step.title}`);
    if (step.detail) lines.push(`         ${step.detail}`);
  }
  const willRun = steps.filter((step) => step.willRun).length;
  if (willRun === 0) {
    lines.push(undo
      ? 'Nothing to undo — every feature is already off.'
      : 'Everything is already on.');
  } else {
    lines.push('Steps run independently; a failed step never undoes or blocks the others.');
  }
  return {
    action: undo ? 'undo' : 'enableAll',
    supported: true,
    steps,
    lines,
    summary: lines.join('\n'),
    willRun,
  };
}

async function defaultIsElevated(deps) {
  const probe = deps.isElevated ?? windowsService.isElevated;
  try {
    if (typeof probe === 'function') return (await probe({})) === true;
    return probe === true;
  } catch {
    return false;
  }
}

function step(id, title) {
  return { id, title, status: 'skipped', message: '', fix: null };
}

function markOk(entry, message) {
  entry.status = 'ok';
  entry.message = message;
  entry.fix = null;
  return entry;
}

function markSkipped(entry, message) {
  entry.status = 'skipped';
  entry.message = message;
  entry.fix = null;
  return entry;
}

function markFailed(entry, message, fix) {
  entry.status = 'failed';
  entry.message = message;
  entry.fix = fix ?? 'Inspect the error, fix the cause, and run the step again from an Administrator PowerShell.';
  return entry;
}

async function readOwnerNow(deps) {
  if (typeof deps.detectOwner === 'function') return await deps.detectOwner({ deps });
  if (typeof deps.detectNginxOwner === 'function') return await deps.detectNginxOwner({ deps });
  return detectNginxOwner({ deps: deps.ownerDeps ?? deps });
}

async function handBackNginxToOperator({ config, deps, log }) {
  const runner = typeof deps.run === 'function' ? deps.run : shellRun;
  const nginxDir = config?.nginxDir ?? deps.nginxDir ?? null;
  const sleep = typeof deps.sleep === 'function'
    ? deps.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (wantRunning, attempts = 20) => {
    for (let i = 0; i < attempts; i += 1) {
      let owner = null;
      try { owner = await readOwnerNow(deps); } catch { owner = null; }
      const running = owner?.running === true;
      if (running === wantRunning) return owner ?? { running };
      await sleep(250);
    }
    try { return await readOwnerNow(deps); } catch { return null; }
  };

  try {
    await runner('taskkill /f /IM nginx.exe', nginxDir ? { cwd: nginxDir } : {});
  } catch { /* the wait below decides whether it stopped */ }
  const stoppedOwner = await waitFor(false, 20);
  if (stoppedOwner?.running === true) {
    return {
      ok: false,
      error: 'nginx is still running after taskkill /f /IM nginx.exe.',
      fix: 'Stop nginx from an Administrator PowerShell (taskkill /f /IM nginx.exe), then run ezz server enable-all --undo --confirm again.',
    };
  }

  try {
    await runner(nginxServiceStartCmd(nginxDir), nginxDir ? { cwd: nginxDir } : {});
  } catch (error) {
    log(`warning: could not start nginx directly: ${error?.message ?? error}`);
  }
  let after = await waitFor(true, 30);
  if (after?.running === true && after?.isService !== true && after?.owner !== 'service') {
    return { ok: true, message: 'nginx was handed back to your account and is running.' };
  }

  // Fallback: while the settings are still on, restart the service so nginx
  // comes back up (even if still service-owned) rather than staying stopped.
  let restarted = false;
  try {
    const svc = deps.windowsService ?? windowsService;
    if (svc && typeof svc.restart === 'function') {
      const result = await svc.restart({});
      restarted = result === undefined || result === null || result?.ok !== false;
    }
  } catch { restarted = false; }
  if (restarted) {
    after = await waitFor(true, 60);
    if (after?.running === true && after?.isService !== true && after?.owner !== 'service') {
      return { ok: true, message: 'nginx was handed back to your account and is running.' };
    }
  }
  if (after?.running === true) {
    return {
      ok: false,
      error: 'nginx is running again but is still owned by the Easy DevOps service.',
      fix: 'Stop nginx from an Administrator PowerShell, start it directly (nginx.exe -c conf\\nginx.conf), then run ezz server enable-all --undo --confirm again.',
    };
  }
  return {
    ok: false,
    error: 'nginx did not start after it was stopped.',
    fix: 'Start nginx from an Administrator PowerShell (ezz nginx start), then run ezz server enable-all --undo --confirm again.',
  };
}

/**
 * Runs enable-all or undo. Each step is independent.
 *
 * @param {{ dataDir?: string, undo?: boolean, confirm?: boolean, log?: Function,
 *   deps?: Object }} [opts]
 * @returns {Promise<Object>}
 */
export async function enableAllServerFeatures({
  dataDir = null,
  undo = false,
  confirm = false,
  log = () => {},
  deps = {},
} = {}) {
  const action = undo ? 'undo' : 'enableAll';
  const { supported } = supportedHere(deps);
  if (!supported) {
    return {
      ...notNeededStatus(),
      action,
      steps: [],
      status: notNeededStatus(),
    };
  }
  const dir = dataDir ?? (typeof deps.getDataDir === 'function' ? deps.getDataDir() : null);
  const statusBefore = await serverFeatureStatus({ dataDir: dir, deps });
  const plan = buildServerFeaturePlan(statusBefore, { undo, dataDir: dir });
  if (confirm !== true) {
    return {
      ok: false,
      supported: true,
      code: 'needs_confirmation',
      action,
      message: undo
        ? 'Undo all Windows Server features? Review the summary and confirm.'
        : 'Enable all Windows Server features? Review the summary and confirm.',
      fix: `Run ezz server enable-all${undo ? ' --undo' : ''} --confirm from an Administrator PowerShell.`,
      summary: plan.summary,
      steps: plan.steps,
      willRun: plan.willRun,
      status: statusBefore,
    };
  }
  const elevated = await defaultIsElevated(deps);
  if (!elevated) {
    const command = `ezz server enable-all${undo ? ' --undo' : ''} --confirm`;
    return {
      ok: false,
      supported: true,
      code: 'elevation_required',
      needsElevation: true,
      action,
      command,
      shell: 'Administrator PowerShell',
      error: 'Enabling or undoing Windows Server features needs an Administrator PowerShell.',
      fix: `Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ${command}`,
      summary: plan.summary,
      steps: plan.steps,
      willRun: plan.willRun,
      status: statusBefore,
    };
  }

  const stepDeps = {
    ...deps,
    elevated: true,
    isElevated: async () => true,
  };
  const results = [];
  const config = (typeof deps.loadConfig === 'function' ? deps.loadConfig() : loadConfig()) ?? {};

  if (!undo) {
    // 1. Operator helper.
    const helperStep = step('operator-helper', 'Install and start the operator helper');
    try {
      if (statusBefore.features.operatorHelper.on) {
        markSkipped(helperStep, `Already installed and running${statusBefore.features.operatorHelper.version ? ` (v${statusBefore.features.operatorHelper.version})` : ''}.`);
      } else {
        const install = typeof deps.installOperatorHelper === 'function'
          ? deps.installOperatorHelper
          : installOperatorHelper;
        const result = await install({ dataDir: dir, log, deps: stepDeps });
        if (result?.ok === true) {
          markOk(helperStep, `Installed and running${result.version ? ` (v${result.version})` : ''}.`);
        } else {
          markFailed(helperStep, result?.reason ?? result?.error ?? result?.message ?? 'The operator helper install failed.', result?.fix);
        }
      }
    } catch (error) {
      markFailed(helperStep, error?.message ?? String(error));
    }
    results.push(helperStep);

    // 2. nginx settings.
    const settingsStep = step('nginx-settings', 'Turn on "nginx is managed by the service" and "Start nginx with the service"');
    try {
      const current = (typeof deps.loadConfig === 'function' ? deps.loadConfig() : loadConfig()) ?? {};
      if (current.nginxManagedByService === true && current.nginxStartWithService === true) {
        markSkipped(settingsStep, 'Both settings are already on.');
      } else {
        const save = typeof deps.saveConfig === 'function' ? deps.saveConfig : saveConfig;
        await save({ ...current, nginxManagedByService: true, nginxStartWithService: true });
        markOk(settingsStep, 'Both settings are on.');
      }
    } catch (error) {
      markFailed(settingsStep, error?.message ?? String(error), 'Check that the data directory is writable, then run ezz server enable-all --confirm again.');
    }
    results.push(settingsStep);

    // 3. nginx owner fix.
    const ownerStep = step('nginx-owner', 'Move nginx under the Easy DevOps service (sites down a few seconds)');
    try {
      const owner = await readOwnerNow(deps);
      if (owner?.running !== true) {
        markSkipped(ownerStep, 'nginx is not running; no owner change needed.');
      } else if (owner.owner === 'service' || owner.isService === true) {
        markSkipped(ownerStep, `nginx is already owned by ${owner.ownerName ?? 'the Easy DevOps service'}.`);
      } else {
        const fix = typeof deps.fixNginxOwner === 'function' ? deps.fixNginxOwner : fixNginxOwner;
        const result = await fix({
          confirm: true,
          deps: {
            ...stepDeps,
            windowsService: deps.windowsService ?? windowsService,
            isServiceProcess: false,
          },
        });
        if (result?.ok === true) {
          markOk(ownerStep, `nginx is now owned by the service (${result.owner?.ownerName ?? 'NT SERVICE\\EasyDevOps'}).`);
        } else {
          markFailed(ownerStep, result?.error ?? result?.message ?? result?.reason ?? 'The nginx owner fix failed.', result?.fix);
        }
      }
    } catch (error) {
      markFailed(ownerStep, error?.message ?? String(error));
    }
    results.push(ownerStep);

    // 4. Startup cleanup.
    const cleanupStep = step('startup-cleanup', 'Move nginx Startup shortcuts/scripts into the backup folder (never deleted)');
    try {
      const owner = await readOwnerNow(deps);
      const entries = Array.isArray(owner?.startupEntries) ? owner.startupEntries : [];
      if (entries.length === 0) {
        markSkipped(cleanupStep, 'No nginx Startup entries found.');
      } else {
        const cleanup = typeof deps.cleanupNginxStartup === 'function' ? deps.cleanupNginxStartup : cleanupNginxStartup;
        const result = await cleanup({ confirm: true, entries, deps: { ...stepDeps, dataDir: dir } });
        if (result?.ok === true) {
          const movedCount = Array.isArray(result.moved) ? result.moved.length : entries.length;
          markOk(cleanupStep, `Moved or disabled ${movedCount} ${movedCount === 1 ? 'entry' : 'entries'} to the backup folder — nothing deleted.`);
        } else {
          markFailed(cleanupStep, result?.error ?? result?.message ?? 'The nginx Startup cleanup failed.', result?.fix);
        }
      }
    } catch (error) {
      markFailed(cleanupStep, error?.message ?? String(error));
    }
    results.push(cleanupStep);
  } else {
    // Undo: restore Startup entries, hand nginx back, turn settings off, uninstall helper.
    const restoreStep = step('startup-restore', 'Restore the moved nginx Startup entries from the backup folder');
    try {
      const result = typeof deps.restoreNginxStartup === 'function'
        ? await deps.restoreNginxStartup({ confirm: true, dataDir: dir, deps: stepDeps })
        : await restoreNginxStartup({ confirm: true, dataDir: dir, deps: stepDeps });
      if (result?.ok === true) {
        if (result.skipped === true || (result.restored?.length ?? 0) === 0) {
          markSkipped(restoreStep, result.message ?? 'No moved Startup entries to restore.');
        } else {
          markOk(restoreStep, `Restored ${result.restored.length} ${result.restored.length === 1 ? 'entry' : 'entries'} from the backup folder.`);
        }
      } else {
        markFailed(restoreStep, result?.error ?? result?.message ?? 'Restoring the Startup entries failed.', result?.fix);
      }
    } catch (error) {
      markFailed(restoreStep, error?.message ?? String(error));
    }
    results.push(restoreStep);

    const ownerStep = step('nginx-owner-restore', 'Hand nginx back to your account (sites down a few seconds)');
    try {
      const owner = await readOwnerNow(deps);
      const serviceOwned = owner?.running === true && (owner.owner === 'service' || owner.isService === true);
      if (!serviceOwned) {
        markSkipped(ownerStep, 'nginx is not running under the service; nothing to hand back.');
      } else {
        const handed = await handBackNginxToOperator({ config, deps: stepDeps, log });
        if (handed.ok) markOk(ownerStep, handed.message);
        else markFailed(ownerStep, handed.error, handed.fix);
      }
    } catch (error) {
      markFailed(ownerStep, error?.message ?? String(error));
    }
    results.push(ownerStep);

    const settingsStep = step('nginx-settings', 'Turn off "nginx is managed by the service" and "Start nginx with the service"');
    try {
      const current = (typeof deps.loadConfig === 'function' ? deps.loadConfig() : loadConfig()) ?? {};
      if (current.nginxManagedByService !== true && current.nginxStartWithService !== true) {
        markSkipped(settingsStep, 'Both settings are already off.');
      } else {
        const save = typeof deps.saveConfig === 'function' ? deps.saveConfig : saveConfig;
        await save({ ...current, nginxManagedByService: false, nginxStartWithService: false });
        markOk(settingsStep, 'Both settings are off.');
      }
    } catch (error) {
      markFailed(settingsStep, error?.message ?? String(error), 'Check that the data directory is writable, then run ezz server enable-all --undo --confirm again.');
    }
    results.push(settingsStep);

    const helperStep = step('operator-helper', 'Uninstall the operator helper');
    try {
      const helperNow = await serverFeatureStatus({ dataDir: dir, deps });
      const installed = helperNow.features.operatorHelper.installed;
      if (!installed) {
        markSkipped(helperStep, 'The operator helper is not installed.');
      } else {
        const uninstall = typeof deps.uninstallOperatorHelper === 'function'
          ? deps.uninstallOperatorHelper
          : uninstallOperatorHelper;
        const result = await uninstall({ dataDir: dir, log, deps: stepDeps });
        if (result?.ok === true) markOk(helperStep, 'The operator helper was uninstalled.');
        else markFailed(helperStep, result?.reason ?? result?.error ?? result?.message ?? 'Uninstalling the operator helper failed.', result?.fix);
      }
    } catch (error) {
      markFailed(helperStep, error?.message ?? String(error));
    }
    results.push(helperStep);
  }

  const failed = results.filter((entry) => entry.status === 'failed').length;
  let statusAfter = statusBefore;
  try {
    statusAfter = await serverFeatureStatus({ dataDir: dir, deps });
  } catch { /* keep the prior status */ }

  return {
    ok: failed === 0,
    supported: true,
    needed: true,
    action,
    steps: results,
    summary: plan.summary,
    failed,
    status: statusAfter,
    ...(failed > 0 ? {
      error: `${failed} of ${results.length} steps failed; the others ran independently and the service was not broken.`,
      fix: 'Fix each failed step using its fix above, then run ezz server status to check.',
    } : {}),
  };
}

/** Resolves a plan quickly for API/CLI display without executing anything. */
export async function serverFeaturesSnapshot({ dataDir = null, deps = {} } = {}) {
  const status = await serverFeatureStatus({ dataDir, deps });
  const dir = dataDir ?? (typeof deps.getDataDir === 'function' ? deps.getDataDir() : null);
  return {
    ...status,
    plans: {
      enableAll: buildServerFeaturePlan(status, { undo: false, dataDir: dir }),
      undo: buildServerFeaturePlan(status, { undo: true, dataDir: dir }),
    },
  };
}
