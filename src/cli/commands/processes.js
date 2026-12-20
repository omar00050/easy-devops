/**
 * cli/commands/processes.js
 *
 * `ezz processes list | start <name> | stop <name> | restart <name> | logs <name>`
 *
 * Every PM2 call goes through core/runner.js. On Windows Server run as the
 * service account, runner.pm2Access() refuses before any spawn; that first
 * check runs here too so list/start/stop/restart/logs all show the 1.4.9 text.
 */

import * as runner from '../../core/runner.js';
import { resolveProcessOwner, ownerRefusalFields } from '../../core/pm2Owner.js';
import { loadConfig, saveConfig } from '../../core/config.js';
import { isServerMode } from '../../core/platform.js';
import { getApp } from '../../core/deploy/apps.js';
import { helperStatus as defaultHelperStatus } from '../../core/service/operatorHelper.js';
import { COMMAND_ACTIONS } from '../commandRegistry.js';
import {
  hasFlag, optionValue, makeIo, emit, fail, askConfirm, recordAction, maskSecrets,
} from './shared.js';

function defaults(deps = {}) {
  return {
    pm2Access: runner.pm2Access,
    detect: runner.detect,
    list: runner.list,
    restart: runner.restart,
    stop: runner.stop,
    logs: runner.logs,
    currentUser: runner.currentUser,
    getApp,
    ...deps,
  };
}

function refusalForAccess(access) {
  return {
    reason: access?.reason ?? 'service_account',
    user: access?.user ?? null,
    message: access?.message ?? 'PM2 is not available to this process.',
    fix: access?.fix ?? 'Manage these apps as the user who runs PM2.',
  };
}

function accessBlocked(d, io) {
  let access;
  try { access = d.pm2Access(); } catch (error) { access = { ok: true }; }
  if (access?.ok !== false) return null;
  const refusal = refusalForAccess(access);
  const f = fail(io, refusal.message, refusal, [refusal.fix ? ` ${refusal.fix}` : '']);
  return f.code;
}

function accessOf(d) {
  try { return d.pm2Access(); } catch { return { ok: true }; }
}

/** The owner decision for one PM2 process, on the same core module as the Hub and dashboard. */
function ownerRefusal(d, deps, name, appUser, access) {
  const me = d.currentUser?.();
  return resolveProcessOwner({
    name,
    appUser,
    access,
    deps: {
      ...(deps?.ownerDeps ?? {}),
      ...(d.ownerDeps ?? {}),
      ...(typeof me === 'string' && me ? { currentUser: me } : {}),
    },
  });
}

function safeAppView(app) {
  return {
    name: app.name,
    pmId: app.pmId ?? null,
    pid: app.pid ?? null,
    status: app.status ?? 'unknown',
    cpu: app.cpu ?? null,
    memoryBytes: app.memoryBytes ?? null,
    uptimeMs: app.uptimeMs ?? null,
    restarts: app.restarts ?? 0,
    execMode: app.execMode ?? 'fork',
    user: app.user ?? null,
    managed: Boolean(app.managed),
  };
}

async function listProcesses(d, io) {
  const blocked = accessBlocked(d, io);
  if (blocked !== null) return blocked;
  const pm2 = await d.detect();
  if (!pm2?.installed) {
    const payload = {
      ok: true,
      pm2: { installed: false, version: null, path: null },
      apps: [],
      hint: 'PM2 is not installed. Run `ezz service install` to set up the background service.',
    };
    return emit(io, 0, payload, ['PM2 is not installed. Install it with: npm i -g pm2']);
  }
  const listed = await d.list({ pm2Path: pm2.path ?? 'pm2' });
  if (!listed?.ok) {
    return fail(io, 'Could not read the PM2 process list', { detail: listed?.error ?? null }).code;
  }
  const apps = (listed.apps ?? []).map(safeAppView);
  const payload = {
    ok: true,
    pm2: { installed: true, version: pm2.version ?? null, path: pm2.path ?? null },
    apps,
  };
  if (io.json) return emit(io, 0, payload);
  if (apps.length === 0) {
    io.line('No PM2 processes.');
    return 0;
  }
  for (const app of apps) {
    io.line(`  ${String(app.name).padEnd(28)} ${String(app.status).padEnd(9)} `
      + `${app.pid ? `pid ${app.pid}` : ''}${app.restarts ? `  restarts ${app.restarts}` : ''}${app.managed ? '  managed' : ''}`);
  }
  return 0;
}

async function actOnProcess(action, name, opts, d, io, deps) {
  if (!name) return fail(io, `A process name is required: ezz processes ${action} <name>`).code;
  const blocked = accessBlocked(d, io);
  if (blocked !== null) return blocked;

  if (action === 'stop' || action === 'restart') {
    const confirmed = await askConfirm(
      `${action === 'stop' ? 'Stop' : 'Restart'} PM2 process "${name}"?`,
      { defaultValue: false, yes: hasFlag(opts.flags, 'yes'), deps },
    );
    if (confirmed !== true) {
      return fail(io, confirmed === null ? 'Cancelled.' : 'Cancelled; nothing was changed.').code;
    }
  }

  const pm2 = await d.detect();
  if (!pm2?.installed) return fail(io, 'PM2 is not installed').code;
  const pm2Path = pm2.path ?? 'pm2';
  const listed = await d.list({ pm2Path });
  const app = listed?.ok ? (listed.apps ?? []).find((entry) => entry.name === name) : null;
  if (!app) return fail(io, `PM2 has no process named "${name}"`).code;
  const owner = ownerRefusal(d, deps, name, app.user, accessOf(d));
  if (!owner.ok) {
    return fail(io, owner.message, {
      hint: owner.fix,
      fix: owner.fix,
      ...ownerRefusalFields(owner),
    }, [owner.fix ? ` ${owner.fix}` : '']).code;
  }

  const fn = action === 'stop' ? d.stop : d.restart;
  const result = await fn(name, { pm2Path });
  if (!result?.ok) {
    return fail(io, `pm2 ${action} failed`, { output: result?.output ?? '' }).code;
  }
  recordAction(deps, `processes.${action}`, name);
  const payload = {
    ok: true,
    action,
    name,
    managed: Boolean(app.managed),
    output: result.output ?? '',
  };
  return emit(io, 0, payload, [`PM2 process "${name}" ${action}${action === 'restart' ? 'ed' : 'ped'}.`]);
}

async function processLogs(name, opts, d, io, deps) {
  if (!name) return fail(io, 'A process name is required: ezz processes logs <name>').code;
  const blocked = accessBlocked(d, io);
  if (blocked !== null) return blocked;
  const pm2 = await d.detect();
  if (!pm2?.installed) return fail(io, 'PM2 is not installed').code;
  const pm2Path = pm2.path ?? 'pm2';
  let appInList = null;
  try {
    const listed = await d.list({ pm2Path });
    if (listed?.ok) appInList = (listed.apps ?? []).find((entry) => entry.name === name) ?? null;
  } catch { appInList = null; }
  if (appInList) {
    const owner = ownerRefusal(d, deps, name, appInList.user, accessOf(d));
    if (!owner.ok) {
      return fail(io, owner.message, {
        hint: owner.fix,
        fix: owner.fix,
        ...ownerRefusalFields(owner),
      }, [owner.fix ? ` ${owner.fix}` : '']).code;
    }
  }
  const requested = Number(optionValue(opts.options, 'lines'));
  const lines = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : 200;
  const result = await d.logs(name, { lines, pm2Path });
  if (!result?.ok) {
    return fail(io, 'Could not read the PM2 log', { output: result?.output ?? '' }).code;
  }
  // If the process is a deployed app, mask its secrets in captured output too.
  let app = null;
  try {
    if (String(name).startsWith('ez-')) app = d.getApp(String(name).slice(3));
  } catch { app = null; }
  const mask = (text) => (app
    ? maskSecrets(text, deps, app.env ?? {}, app.auth?.token ?? null)
    : String(text ?? ''));
  const outLines = (result.lines ?? []).map(mask);
  const payload = { ok: true, action: 'logs', name, lines: outLines };
  return emit(io, 0, payload, outLines);
}

/**
 * `ezz processes boot-restore on|off|status`: the "Restore PM2 apps after a
 * server reboot" setting (`pm2RestoreAfterReboot`, default on). The same
 * config key the dashboard's Settings page writes; the daemon reads it on
 * its first start after a boot.
 */
async function bootRestoreSetting(value, opts, io) {
  const readConfig = opts.deps?.loadConfig ?? loadConfig;
  const writeConfig = opts.deps?.saveConfig ?? saveConfig;
  const server = opts.deps?.isServerMode ?? isServerMode;
  let note = '';
  if (typeof server === 'function' ? server() : server) {
    let helper = null;
    try {
      const readHelper = opts.deps?.helperStatus ?? defaultHelperStatus;
      helper = await readHelper({
        ...(typeof opts.deps?.dataDir === 'string' ? { dataDir: opts.deps.dataDir } : {}),
        ...(opts.deps?.helperStatusDeps ? { deps: opts.deps.helperStatusDeps } : {}),
      });
    } catch {
      helper = null;
    }
    if (helper?.supported === true && helper.installed === true && helper.running === true) {
      note = ' (on Windows Server PM2 runs through the operator helper; it is installed and running)';
    } else if (helper?.supported === true && helper.installed === true) {
      note = ' (on Windows Server PM2 runs through the operator helper; it is installed but not running — start it with ezz operator start)';
    } else if (helper?.supported === true && helper.installed === false) {
      note = ' (on Windows Server PM2 runs through the operator helper: ezz operator install)';
    } else {
      note = ' (on Windows Server PM2 runs through the operator helper)';
    }
  }
  const config = readConfig() ?? {};
  if (value === undefined || value === 'status') {
    const enabled = config.pm2RestoreAfterReboot !== false;
    return emit(io, 0, { ok: true, setting: 'pm2RestoreAfterReboot', enabled }, [
      `Restore PM2 apps after a server reboot: ${enabled ? 'on' : 'off'}${note}`,
      'Only the first daemon start after the server boots restores; later restarts never do.',
    ]);
  }
  if (value !== 'on' && value !== 'off') {
    return fail(io, `Unknown value: ${value}`, {}, ['Use: ezz processes boot-restore on|off|status']).code;
  }
  const enabled = value === 'on';
  writeConfig({ ...config, pm2RestoreAfterReboot: enabled });
  recordAction(opts.deps ?? {}, 'processes.boot-restore', enabled ? 'on' : 'off');
  return emit(io, 0, { ok: true, setting: 'pm2RestoreAfterReboot', enabled }, [
    `Restore PM2 apps after a server reboot: ${enabled ? 'on' : 'off'}${note}`,
  ]);
}

export async function processesCommand(action, args = [], opts = {}) {
  const deps = opts.deps ?? {};
  const d = defaults(deps);
  const io = makeIo(opts);
  const flags = opts.flags ?? new Set();
  const name = args[0];

  if (action === 'boot-restore') {
    try { return await bootRestoreSetting(args[0], opts, io); } catch (error) {
      return fail(io, error?.message ?? String(error)).code;
    }
  }
  if (!COMMAND_ACTIONS.processes.includes(action)) {
    return fail(io, `Unknown processes action: ${action}`, {}, [
      'Available: list, start <name>, stop <name>, restart <name>, logs <name>, boot-restore on|off|status',
    ]).code;
  }

  try {
    if (action === 'list') return await listProcesses(d, io);
    if (action === 'logs') return await processLogs(name, { ...opts, flags, deps }, d, io, deps);
    return await actOnProcess(action, name, { ...opts, flags, deps }, d, io, deps);
  } catch (error) {
    return fail(io, error?.message ?? String(error)).code;
  }
}
