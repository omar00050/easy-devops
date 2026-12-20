/**
 * core/runner.js
 *
 * The one PM2 wrapper. Everything in Easy DevOps that talks to PM2 — the
 * dashboard's Processes page, the Hub agent's process commands and telemetry,
 * and the deploy engine's start/stop of deployed projects — goes through here.
 *
 * PM2 is what runs the PROJECTS Easy DevOps deploys, and any PM2 app the user
 * already has. Easy DevOps' own dashboard is not a PM2 app: it runs as a
 * native background service (core/service/), so nothing here should assume an
 * `ez-dashboard` app exists.
 *
 * Rules this module keeps:
 *   - Every subprocess call goes through core/shell.js.
 *   - Every OS difference comes from core/platform.js.
 *   - PM2 is NEVER installed silently. install() exists, but nothing here
 *     calls it: a caller must ask the user first.
 *   - `run` is injectable on every function so tests can assert the exact
 *     command without executing it.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { run as defaultRun, SHELL_CAPTURE_TAIL_BYTES } from './shell.js';
import {
  quoteExe,
  pm2StartupCmd,
  pm2UnstartupCmd,
  systemdIsEnabledCmd,
  isWindows,
  isServerMode,
  currentAccount,
  getDataDir,
  neutralCwd,
} from './platform.js';
import { dbGet } from './db.js';
import { helperAvailable, helperExecCommand, helperConnectionFailure, getServiceHelper } from './helper/exec.js';
import { getServiceIdentitySync, serviceAccountLabel } from './service/identity.js';

/** PM2 can be slow to answer while the daemon is starting up. */
const PM2_TIMEOUT_MS = 60_000;
/** `npm install -g pm2` pulls a lot of packages. */
const INSTALL_TIMEOUT_MS = 300_000;

/**
 * The PM2 app name the dashboard used before it became a native service.
 *
 * Nothing starts the dashboard under PM2 any more. The names are kept because
 * an old install still has such an app on some machines, and it has to be
 * recognised (and removable) rather than mistaken for one of the user's. Dev
 * mode had its own name so a developer's instance could never be mistaken for
 * — or stop — the real one.
 *
 * @param {boolean} dev
 * @returns {string}
 */
export function appName(dev) {
  return dev ? 'ez-dashboard-dev' : 'ez-dashboard';
}

/** Both legacy names, so callers can recognise anything Easy DevOps created. */
export const EZ_APP_NAMES = Object.freeze(['ez-dashboard', 'ez-dashboard-dev']);

/** @returns {boolean} True when PM2 knows this app name as one of ours. */
export function isEzApp(name) {
  return EZ_APP_NAMES.includes(String(name ?? ''));
}

/**
 * Whether this process may talk to PM2 at all.
 *
 * On a Windows Server install the background service runs as
 * `NT SERVICE\EasyDevOps`. PM2 is a per-user program: the service account's
 * `where.exe` does not find the operator's global npm bin, its `PM2_HOME` is
 * its own profile, and every pm2 command starts a daemon when none answers
 * (PM2's Client.js) — so a status read from the service could create a SECOND,
 * service-owned PM2 daemon. Constructing the PM2 model the owner chose
 * (standard PM2 of the recorded operator) therefore stops here: a service
 * account never spawns pm2 or npm at all.
 *
 * Everywhere else — Linux, Windows Personal, and the operator's own CLI or
 * dashboard on a Server — this returns `{ ok: true }` and the callers behave
 * exactly as before.
 *
 * @param {{ deps?: Object }} [opts] `deps` is injectable for tests:
 *   `isWindows`, `serverMode`, `account`, and `operator`/`readOperator`/`dbGet`.
 * @returns {{ ok: true } | {
 *   ok: false, reason: 'service_account', user: string|null,
 *   message: string, fix: string,
 * }}
 */
export function pm2Access({ deps = {} } = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  const serverMode = valueOrCall(deps.serverMode, isServerMode());
  // Only a Windows Server-mode install has a second identity to protect. Stop
  // before asking for the account on every other platform/mode.
  if (!windows || !serverMode) return { ok: true };

  const account = valueOrCall(deps.account, currentAccount());
  const injectedHelper = typeof deps.helperAvailable === 'function' || deps.helperAvailable !== undefined;
  // Only a service process connects to the helper pipe as the service role;
  // an operator CLI/dashboard must not attempt a service handshake it cannot
  // complete. An injected helperAvailable (tests) is always honoured.
  if (account?.serviceAccount !== true && !injectedHelper) return { ok: true };

  // 1.4.11/1.4.13: when the operator helper is installed, authenticated,
  // version matched and its service channel is fresh, the service reaches the
  // operator's PM2 through it — whatever account the service really runs as.
  let helperOk = false;
  try {
    if (typeof deps.helperAvailable === 'function') helperOk = Boolean(deps.helperAvailable({ deps }));
    else if (deps.helperAvailable !== undefined) helperOk = Boolean(deps.helperAvailable);
    else helperOk = Boolean(helperAvailable({ deps }));
  } catch {
    helperOk = false;
  }
  if (helperOk) return { ok: true, via: 'helper' };
  if (account?.serviceAccount !== true) return { ok: true };

  const identity = getServiceIdentitySync({
    ...(typeof deps.dataDir === 'string' ? { dataDir: deps.dataDir } : {}),
    deps: {
      ...(deps.isWindows !== undefined ? { isWindows: deps.isWindows } : {}),
      ...(deps.serviceIdentity ? { serviceIdentity: deps.serviceIdentity } : {}),
      ...(deps.identityDeps && typeof deps.identityDeps === 'object' ? deps.identityDeps : {}),
    },
  });
  const serviceAccount = serviceAccountLabel(identity);

  const operator = readOperatorRecord(deps);
  const user = typeof operator?.user === 'string' && operator.user.trim() ? operator.user.trim() : null;

  let helperFailure = null;
  try {
    if (typeof deps.helperConnectionFailure === 'function') {
      helperFailure = deps.helperConnectionFailure({ deps });
    } else if (deps.helperConnectionFailure && typeof deps.helperConnectionFailure === 'object') {
      helperFailure = deps.helperConnectionFailure;
    } else {
      helperFailure = helperConnectionFailure({
        dataDir: typeof deps.dataDir === 'string' ? deps.dataDir : null,
        deps,
      });
    }
  } catch {
    helperFailure = null;
  }

  if (helperFailure?.running === true) {
    const reason = typeof helperFailure.reason === 'string' && helperFailure.reason.trim()
      ? helperFailure.reason.trim()
      : 'the service has not authenticated with the helper yet';
    const message = user
      ? `PM2 runs under the user ${user}; the Easy DevOps service (${serviceAccount}) cannot see it: the operator helper is running but the service is not connected: ${reason}.`
      : `PM2 runs under the account that started it; the Easy DevOps service (${serviceAccount}) cannot see it: the operator helper is running but the service is not connected: ${reason}.`;
    const fix = 'Check ezz operator status and the helper log, then reconnect with ezz operator restart from an Administrator PowerShell.';
    return { ok: false, reason: 'service_account', user, message, fix };
  }

  if (helperFailure?.installed === true) {
    const detail = typeof helperFailure.reason === 'string' && helperFailure.reason.trim()
      ? `: ${helperFailure.reason.trim()}`
      : '';
    const message = user
      ? `PM2 runs under the user ${user}; the Easy DevOps service (${serviceAccount}) cannot see it: the operator helper is installed but not running${detail}.`
      : `PM2 runs under the account that started it; the Easy DevOps service (${serviceAccount}) cannot see it: the operator helper is installed but not running${detail}.`;
    const fix = 'Start the operator helper with ezz operator start (or ezz operator restart) from an Administrator PowerShell. Hub process actions and Hub deploys need that PM2, so this server refuses them.';
    return { ok: false, reason: 'service_account', user, message, fix };
  }

  const message = user
    ? `PM2 runs under the user ${user}; the Easy DevOps service (${serviceAccount}) cannot see it.`
    : `PM2 runs under the account that started it; the Easy DevOps service (${serviceAccount}) cannot see it.`;
  const fix = user
    ? `Install the operator helper: ezz operator install from an Administrator PowerShell (optional), or manage the apps on the server as ${user} (the Easy DevOps dashboard there, or pm2 list). Hub process actions and Hub deploys need that PM2, so this server refuses them.`
    : 'Install the operator helper: ezz operator install from an Administrator PowerShell (optional), or manage the apps on the server as the user.';

  return { ok: false, reason: 'service_account', user, message, fix };
}

/** True when this call is routed through the operator helper. */
function viaHelper(access) {
  return Boolean(access && access.ok === true && access.via === 'helper');
}

/** Runs one allow-listed command through the helper (injectable in tests). */
async function helperRun(deps, cmd, argv, { env, timeoutMs } = {}) {
  const exec = deps.helperExec ?? helperExecCommand;
  try {
    return await exec({
      cmd,
      argv,
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      deps,
    });
  } catch (error) {
    return {
      success: false,
      stdout: '',
      stderr: error?.message ?? String(error),
      exitCode: null,
      command: `${cmd} ${argv.join(' ')}`,
      truncated: { stdout: 0, stderr: 0 },
    };
  }
}

async function helperInfo(deps = {}) {
  try {
    if (typeof deps.helperInfo === 'function') return await deps.helperInfo({ deps });
    if (deps.helperInfo && typeof deps.helperInfo === 'object') return deps.helperInfo;
    const controller = getServiceHelper({ deps });
    if (typeof controller?.info === 'function') {
      const fresh = await controller.info({ fresh: deps.infoFresh === true });
      if (fresh) return fresh;
    }
    if (typeof controller?.state === 'function') return controller.state()?.info ?? null;
    return null;
  } catch {
    return null;
  }
}

function helperInfoSync(deps = {}) {
  try {
    if (deps.helperInfo && typeof deps.helperInfo === 'object') return deps.helperInfo;
    const controller = getServiceHelper({ deps });
    if (typeof controller?.state === 'function') return controller.state()?.info ?? null;
    return null;
  } catch {
    return null;
  }
}

/**
 * What the Hub needs to say about PM2, in one record.
 *
 * States:
 *   - `available`  — the daemon answers and has at least one app;
 *   - `empty`      — the daemon answers and has no apps;
 *   - `not_running`— PM2 is installed but its daemon is not up (this read never
 *                    starts one: the pid file is checked first);
 *   - `not_installed`;
 *   - `unavailable`— this process may not use PM2 (`service_account`), or the
 *                    list did not answer (`list_failed`).
 *
 * `version` is deliberately null unless a caller has already probed it: asking
 * PM2 for its version is itself a PM2 command, and a status read must never be
 * the thing that starts a daemon.
 *
 * @param {{ deps?: Object }} [opts] `run`, `pm2Path`, `isRunning` plus the
 *   `pm2Access` deps (`isWindows`, `serverMode`, `account`, `operator`).
 * @returns {Promise<{
 *   state: 'available'|'empty'|'not_running'|'not_installed'|'unavailable',
 *   reason: string|null, message: string|null, fix: string|null,
 *   user: string|null, version: string|null,
 * }>}
 */
export async function pm2State({ deps = {} } = {}) {
  const access = pm2Access({ deps });
  const operator = readOperatorRecord(deps);
  const user = typeof operator?.user === 'string' && operator.user.trim() ? operator.user.trim() : null;

  if (!access.ok) {
    return {
      state: 'unavailable',
      reason: access.reason,
      message: access.message,
      fix: access.fix,
      user: access.user,
      version: null,
    };
  }

  const run = deps.run ?? defaultRun;
  const pm2Path = deps.pm2Path ?? 'pm2';
  const isRunning = deps.isRunning ?? isDaemonRunning;

  let running = false;
  if (viaHelper(access)) {
    const info = await helperInfo(deps);
    running = info?.pm2?.daemonRunning === true;
  } else {
    try {
      running = Boolean(isRunning({ deps }));
    } catch {
      running = false;
    }
  }

  if (running) {
    const listed = await list({ run, pm2Path, deps });
    if (!listed.ok) {
      return {
        state: 'unavailable',
        reason: 'list_failed',
        message: `PM2 did not answer: ${listed.error ?? 'unknown error'}`,
        fix: 'Run pm2 list on the server.',
        user,
        version: null,
      };
    }
    return {
      state: listed.apps.length > 0 ? 'available' : 'empty',
      reason: null,
      message: null,
      fix: null,
      user,
      version: null,
    };
  }

  // Installed but not running: ask only whether the binary exists
  // (`probeVersion: false`), so this read cannot start a daemon.
  const detected = await detect({ run, pm2Path, probeVersion: false, deps });
  if (detected.installed) {
    return {
      state: 'not_running',
      reason: 'not_running',
      message: 'PM2 is installed but its daemon is not running.',
      fix: 'Start an app with PM2, or run pm2 resurrect.',
      user,
      version: detected.version ?? null,
    };
  }

  return {
    state: 'not_installed',
    reason: 'not_installed',
    message: 'PM2 is not installed.',
    fix: 'Run npm i -g pm2 on the server.',
    user,
    version: null,
  };
}

/**
 * Locates the pm2 executable and its version.
 *
 * Resolution is deliberately a plain `pm2 --version`: PM2 is installed
 * globally by npm, so it is on PATH exactly when it is usable, and asking the
 * shell avoids guessing at npm's global prefix layout per platform.
 *
 * `pm2 --version` has a side effect worth knowing about: it STARTS the PM2
 * daemon if it is not already running. Pass `probeVersion: false` to skip it
 * when you only need to know whether PM2 exists — a status read must not
 * spawn a daemon on a machine that does not use PM2.
 *
 * @param {{ run?: Function, probeVersion?: boolean, deps?: Object }} [deps]
 * @returns {Promise<{ installed: boolean, version: string|null, path: string|null, error: string|null }>}
 */
export async function detect({ run = defaultRun, probeVersion = true, deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) {
    return unavailableResult(access, { installed: false, version: null, path: null, error: access.message });
  }

  if (viaHelper(access)) {
    const operator = readOperatorRecord(deps);
    const info = await helperInfo(deps);
    const recordedPath = typeof operator?.pm2Path === 'string' && operator.pm2Path.trim()
      ? operator.pm2Path.trim()
      : null;
    if (!probeVersion) {
      if (info?.pm2) {
        return {
          installed: info.pm2.installed === true,
          version: null,
          path: recordedPath ?? info.pm2.path ?? null,
          error: null,
        };
      }
      const versionResult = await helperRun(deps, 'pm2', ['--version'], { timeoutMs: 30_000 });
      if (!versionResult.success) return { installed: false, version: null, path: null, error: null };
      return { installed: true, version: null, path: recordedPath ?? info?.pm2?.path ?? 'pm2', error: null };
    }

    const ver = await helperRun(deps, 'pm2', ['--version'], { timeoutMs: 30_000 });
    if (!ver.success) {
      if (/not found|not installed/i.test(ver.stderr ?? '')) {
        return { installed: false, version: null, path: null, error: null };
      }
      if (info?.pm2 && info.pm2.installed !== true) {
        return { installed: false, version: null, path: null, error: null };
      }
      return {
        installed: info?.pm2?.installed === true,
        version: null,
        path: recordedPath ?? info?.pm2?.path ?? null,
        error: ver.stderr || 'Could not read the PM2 version',
      };
    }
    const version = (String(ver.stdout ?? '').match(/\d+\.\d+\.\d+/g) ?? []).pop() ?? null;
    return {
      installed: true,
      version,
      path: recordedPath ?? info?.pm2?.path ?? 'pm2',
      error: version ? null : (ver.stderr || 'Could not read the PM2 version'),
    };
  }

  const which = isWindows ? 'where.exe pm2' : 'command -v pm2';
  const located = await run(which, { timeout: 15_000, cwd: neutralCwd() });

  if (!located.success || !located.stdout.trim()) {
    return { installed: false, version: null, path: null, error: null };
  }

  const candidates = located.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const exePath = pickExecutable(candidates);

  if (!probeVersion) {
    return { installed: true, version: null, path: exePath, error: null };
  }

  const ver = await run(`${quoteExe(exePath)} --version`, { timeout: 30_000, cwd: neutralCwd() });
  // PM2 prints the daemonisation notice before the version, so take the last
  // line that looks like a version rather than the whole output.
  const version = (ver.stdout.match(/\d+\.\d+\.\d+/g) ?? []).pop() ?? null;

  return {
    installed: true,
    version,
    path: exePath,
    error: version ? null : (ver.stderr || 'Could not read the PM2 version'),
  };
}

/**
 * Chooses the entry that this OS can actually execute.
 *
 * npm's global bin directory holds BOTH a Unix shell script with no extension
 * and a Windows `.cmd` shim, and `where.exe pm2` lists the extensionless one
 * first. Running that on Windows fails silently-ish — the command returns
 * nothing useful — which showed up as "PM2 installed, version null" and an
 * unparseable process list. Prefer an extension Windows knows how to run.
 *
 * @param {string[]} candidates
 * @returns {string|null}
 */
export function pickExecutable(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (!isWindows) return candidates[0];

  const runnable = ['.cmd', '.bat', '.exe'];
  const match = candidates.find((c) => runnable.includes(c.slice(c.lastIndexOf('.')).toLowerCase()));
  return match ?? candidates[0];
}

/**
 * Installs PM2 globally.
 *
 * The caller MUST have asked the user first — see the module header.
 *
 * @param {{ run?: Function, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function install({ run = defaultRun, deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, output: access.message });

  if (viaHelper(access)) {
    const r = await helperRun(deps, 'npm', ['install', '-g', 'pm2'], { timeoutMs: INSTALL_TIMEOUT_MS });
    return { ok: r.success, output: combine(r) };
  }

  const r = await run('npm install -g pm2', { timeout: INSTALL_TIMEOUT_MS, cwd: neutralCwd() });
  return { ok: r.success, output: combine(r) };
}

/**
 * Lists PM2 apps.
 *
 * `pm2 jlist` prints JSON on stdout, but PM2 also writes its daemonisation
 * notices there, so the JSON array has to be extracted rather than parsed
 * from the whole buffer.
 *
 * The list is read with `output: 'full'`: a machine with enough PM2 apps
 * produces more than the 64 KiB tail, and a tail drops the leading `[{`, so
 * every consumer would see "no list". If even the full cap is exceeded the
 * answer is a clear error naming that cause — never a quietly cut capture.
 *
 * @param {{ run?: Function, pm2Path?: string, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, apps: Array<Object>, error: string|null }>}
 */
export async function list({ run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, apps: [], error: access.message });

  const r = viaHelper(access)
    ? await helperRun(deps, 'pm2', ['jlist'], { timeoutMs: PM2_TIMEOUT_MS })
    : await run(`${quoteExe(pm2Path)} jlist`, { timeout: PM2_TIMEOUT_MS, output: 'full', cwd: neutralCwd() });

  const dropped = (r?.truncated?.stdout ?? 0) + (r?.truncated?.stderr ?? 0);
  if (dropped > 0) {
    return {
      ok: false,
      apps: [],
      error: `PM2 returned more process-list output than Easy DevOps reads in full (${r?.error ?? `${dropped} bytes over the limit`}). Nothing was parsed — run \`pm2 jlist\` in a terminal, or reduce the number of apps PM2 manages, then try again.`,
    };
  }

  const raw = extractJsonArray(r.stdout);
  if (raw === null) {
    return { ok: false, apps: [], error: combine(r) || 'PM2 returned no process list' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, apps: [], error: `Could not parse the PM2 process list: ${err.message}` };
  }

  if (!Array.isArray(parsed)) {
    return { ok: false, apps: [], error: 'PM2 process list was not an array' };
  }

  return { ok: true, apps: parsed.map(normalizeApp), error: null };
}

/**
 * One app's PM2 status, keyed by name — or null when PM2 does not know it.
 *
 * This is the read the deploy engine uses while it watches a new release for a
 * boot crash: the restart count from `jlist` is what tells "it answered once"
 * apart from "it is crash-looping". It NEVER starts the PM2 daemon. A status
 * read on a machine that does not use PM2 must not create one, so the pid file
 * is checked first and the answer is `daemonRunning: false` instead of a
 * subprocess. `isRunning` is injectable so tests can prove that.
 *
 * @param {string} name PM2 app name
 * @param {{ run?: Function, pm2Path?: string, isRunning?: Function, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, app: Object|null, daemonRunning: boolean, error: string|null }>}
 */
export async function status(name, { run = defaultRun, pm2Path = 'pm2', isRunning = isDaemonRunning, deps = {} } = {}) {
  const all = await statusAll(name, { run, pm2Path, isRunning, deps });
  if (!all.ok) {
    return {
      ok: false,
      app: null,
      daemonRunning: all.daemonRunning,
      error: all.error,
      ...(all.unavailable ? unavailableFields(all) : {}),
    };
  }
  return {
    ok: true,
    app: all.apps[0] ?? null,
    apps: all.apps,
    daemonRunning: true,
    error: null,
  };
}

/**
 * Every PM2 entry with one name — a cluster app has one per worker.
 *
 * The same daemon rule as status(): this must never be what starts PM2. A
 * deploy's boot-crash check uses it so one crashing worker among several is
 * not hidden behind the first entry PM2 happens to list.
 *
 * @param {string} name PM2 app name
 * @param {{ run?: Function, pm2Path?: string, isRunning?: Function, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, apps: Array<Object>, daemonRunning: boolean, error: string|null }>}
 */
export async function statusAll(name, { run = defaultRun, pm2Path = 'pm2', isRunning = isDaemonRunning, deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) {
    return unavailableResult(access, { ok: false, apps: [], daemonRunning: false, error: access.message });
  }

  if (viaHelper(access)) {
    const info = await helperInfo(deps);
    if (info?.pm2?.daemonRunning !== true) {
      return { ok: false, apps: [], daemonRunning: false, error: 'PM2 is not running.' };
    }
    const listed = await list({ run, pm2Path, deps });
    if (!listed.ok) {
      return { ok: false, apps: [], daemonRunning: true, error: listed.error };
    }
    return {
      ok: true,
      apps: listed.apps.filter((a) => a.name === name),
      daemonRunning: true,
      error: null,
    };
  }

  if (!isRunning({ deps })) {
    return { ok: false, apps: [], daemonRunning: false, error: 'PM2 is not running.' };
  }

  const listed = await list({ run, pm2Path, deps });
  if (!listed.ok) {
    return { ok: false, apps: [], daemonRunning: true, error: listed.error };
  }

  return {
    ok: true,
    apps: listed.apps.filter((a) => a.name === name),
    daemonRunning: true,
    error: null,
  };
}

/**
 * Reduces a `pm2 jlist` entry to the fields the UI needs.
 *
 * Shapes the numbers here rather than in each consumer: PM2 reports memory in
 * bytes and uptime as an epoch milliseconds *start* time, which is easy to
 * misread as a duration.
 *
 * @param {Object} app One entry from `pm2 jlist`
 */
export function normalizeApp(app) {
  const env = app?.pm2_env ?? {};
  const startedAt = typeof env.pm_uptime === 'number' ? env.pm_uptime : null;

  return {
    name: app?.name ?? '(unnamed)',
    pmId: typeof app?.pm_id === 'number' ? app.pm_id : null,
    pid: typeof app?.pid === 'number' && app.pid > 0 ? app.pid : null,
    status: env.status ?? 'unknown',
    cpu: typeof app?.monit?.cpu === 'number' ? app.monit.cpu : null,
    memoryBytes: typeof app?.monit?.memory === 'number' ? app.monit.memory : null,
    startedAt,
    uptimeMs: startedAt && env.status === 'online' ? Math.max(0, Date.now() - startedAt) : null,
    restarts: typeof env.restart_time === 'number' ? env.restart_time : 0,
    unstableRestarts: typeof env.unstable_restarts === 'number' ? env.unstable_restarts : 0,
    /** PM2 reports "cluster_mode" or "fork_mode"; anything else is fork. */
    execMode: String(env.exec_mode ?? '').toLowerCase().includes('cluster') ? 'cluster' : 'fork',
    execPath: env.pm_exec_path ?? null,
    interpreter: env.exec_interpreter ?? null,
    cwd: env.pm_cwd ?? null,
    user: env.username ?? null,
    /** True for the apps Easy DevOps created, which the UI may act on freely. */
    managed: isEzApp(app?.name),
    /** The data directory this app was started with, when it carries one. */
    dataDir: env.env?.EASY_DEVOPS_DATA_DIR ?? env.EASY_DEVOPS_DATA_DIR ?? null,
  };
}

/**
 * Starts a script as a named PM2 app.
 *
 * Arguments for the script go after `--`, which is how PM2 separates its own
 * options from the child's. The script path is passed explicitly rather than
 * relying on the `ezz` shim being on PATH: on Windows that shim is a .cmd,
 * which PM2 cannot run as a Node script.
 *
 * @param {Object} opts
 * @param {string} opts.script     Absolute path to the script
 * @param {string} opts.name       PM2 app name
 * @param {string[]} [opts.args]   Arguments passed to the script
 * @param {string} [opts.cwd]      Kept for API compatibility; it no longer sets
 *                                 the PM2 spawn cwd (1.4.11 C.1: always neutral;
 *                                 the app cwd belongs in the PM2 config).
 * @param {Function} [opts.run]
 * @param {string} [opts.pm2Path]
 * @param {Object} [opts.deps]
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function start({ script, name, args = [], cwd, run = defaultRun, pm2Path = 'pm2', deps = {} }) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, output: access.message });

  if (viaHelper(access)) {
    const argv = ['start', script, '--name', name];
    if (args.length > 0) argv.push('--', ...args);
    const r = await helperRun(deps, 'pm2', argv, { timeoutMs: PM2_TIMEOUT_MS });
    return { ok: r.success, output: combine(r) };
  }

  const parts = [`${quoteExe(pm2Path)} start "${script}"`, `--name "${name}"`];
  if (args.length > 0) parts.push('--', ...args);

  void cwd;
  const r = await run(parts.join(' '), { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  return { ok: r.success, output: combine(r) };
}

/**
 * Starts the app(s) described by a PM2 config file.
 *
 * This is how a deployed project is started (core/deploy/engine.js): a config
 * file carries the working directory, the arguments and the environment, none
 * of which survive being squeezed onto a command line on both platforms. PM2
 * recognises the file as a config by its `.json` extension.
 *
 * @param {string} file Absolute path to the config file
 * @param {{ run?: Function, pm2Path?: string, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function startConfig(file, { run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, output: access.message });

  if (viaHelper(access)) {
    const r = await helperRun(deps, 'pm2', ['start', file], { timeoutMs: PM2_TIMEOUT_MS });
    return { ok: r.success, output: combine(r) };
  }

  const r = await run(`${quoteExe(pm2Path)} start "${file}"`, { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  return { ok: r.success, output: combine(r) };
}

/** @returns {Promise<{ ok: boolean, output: string }>} */
export async function stop(name, { run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  return simple('stop', name, run, pm2Path, deps);
}

/** @returns {Promise<{ ok: boolean, output: string }>} */
export async function restart(name, { run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  return simple('restart', name, run, pm2Path, deps);
}

/**
 * Graceful reload (zero-downtime for apps in cluster mode).
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function reload(name, { run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  return simple('reload', name, run, pm2Path, deps);
}

/**
 * Zero-downtime reload of the app(s) in a config file.
 *
 * `--update-env` matters for a deployment: the new release's environment and
 * working directory come from the file, and PM2 otherwise keeps the ones the
 * process was first started with. Only valid for an app already running in
 * cluster mode; a fork app cannot overlap its old and new process.
 *
 * @param {string} file Absolute path to the PM2 config file
 * @param {{ run?: Function, pm2Path?: string, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function reloadConfig(file, { run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, output: access.message });

  if (viaHelper(access)) {
    const r = await helperRun(deps, 'pm2', ['reload', file, '--update-env'], { timeoutMs: PM2_TIMEOUT_MS });
    return { ok: r.success, output: combine(r) };
  }

  const r = await run(`${quoteExe(pm2Path)} reload "${file}" --update-env`, { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  return { ok: r.success, output: combine(r) };
}

/** Removes the app from PM2 entirely. @returns {Promise<{ ok: boolean, output: string }>} */
export async function del(name, { run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  return simple('delete', name, run, pm2Path, deps);
}

/**
 * Reads recent log lines for an app.
 *
 * `--nostream` is what makes this return instead of tailing forever.
 *
 * @param {string} name
 * @param {{ lines?: number, run?: Function, pm2Path?: string, deps?: Object }} [opts]
 * @returns {Promise<{ ok: boolean, lines: string[], output: string }>}
 */
export async function logs(name, { lines = 200, run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, lines: [], output: access.message });

  const n = Math.max(1, Math.min(5000, Number(lines) || 200));
  const r = viaHelper(access)
    ? await helperRun(deps, 'pm2', ['logs', name, '--lines', String(n), '--nostream'], { timeoutMs: PM2_TIMEOUT_MS })
    : await run(`${quoteExe(pm2Path)} logs "${name}" --lines ${n} --nostream`, {
      timeout: PM2_TIMEOUT_MS,
      cwd: neutralCwd(),
    });
  const text = combine(r);
  return { ok: r.success, lines: text ? text.split(/\r?\n/) : [], output: text };
}

/**
 * Saves the current process list, so `pm2 resurrect` can restore it.
 * This is what makes DEPLOYED APPS come back after a reboot; the dashboard
 * itself is a native service and does not depend on it.
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function save({ run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, output: access.message });

  if (viaHelper(access)) {
    const r = await helperRun(deps, 'pm2', ['save'], { timeoutMs: PM2_TIMEOUT_MS });
    return { ok: r.success, output: combine(r) };
  }

  const r = await run(`${quoteExe(pm2Path)} save`, { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  return { ok: r.success, output: combine(r) };
}

/**
 * Restores the saved PM2 process list (`pm2 resurrect`).
 *
 * Used by bootRestore() at daemon start, and safe to call through the same
 * access guard as every other runner function: a Windows Server service
 * account still refuses before spawning anything.
 *
 * @param {{ run?: Function, pm2Path?: string, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function resurrect({ run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, output: access.message });

  if (viaHelper(access)) {
    const r = await helperRun(deps, 'pm2', ['resurrect'], { timeoutMs: PM2_TIMEOUT_MS });
    return { ok: Boolean(r?.success), output: combine(r) };
  }

  const r = await run(`${quoteExe(pm2Path)} resurrect`, { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  return { ok: Boolean(r?.success), output: combine(r) };
}

// ─── Boot restore: only on the first daemon start after an OS boot ──────────
//
// A daemon restart (an update, `ezz service restart`, a crash) must never
// revive apps the operator stopped on purpose (`pm2 kill`, `pm2 stop`). So
// the restore runs only when this is the FIRST daemon start since the server
// booted, recorded in a marker in the data directory:
//
//   <dataDir>/pm2-boot-marker.json   { bootId, bootTime, at }
//
// The boot is identified by the kernel's boot id where the OS has one (Linux:
// /proc/sys/kernel/random/boot_id, exact and immune to clock changes), and
// otherwise by the boot time (now - uptime) within BOOT_TIME_TOLERANCE_MS.
// The marker is written on the first start of each boot WHATEVER happens next
// (setting off, nothing to restore), so a later restart in the same boot is
// never mistaken for the first one. Without any marker (the first start of a
// version that has this, i.e. right after an update) it counts as "just
// booted" only when the OS has been up for less than FRESH_BOOT_MS.

export const BOOT_MARKER_FILE = 'pm2-boot-marker.json';
export const BOOT_TIME_TOLERANCE_MS = 5 * 60 * 1000;
export const FRESH_BOOT_MS = 15 * 60 * 1000;
const LINUX_BOOT_ID = '/proc/sys/kernel/random/boot_id';

function readBootId(fsApi) {
  try {
    const id = String(fsApi.readFileSync(LINUX_BOOT_ID, 'utf8')).trim();
    return /^[0-9a-f-]{16,64}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Decides whether this daemon start is the first one since the OS booted, and
 * records this boot. Never throws.
 *
 * @param {{ now?: number, uptimeMs?: number, bootId?: string|null,
 *   markerFile?: string, fsApi?: typeof fs }} [opts]
 * @returns {{ firstStart: boolean, reason: string }}
 */
export function bootStartGate({
  now = Date.now(),
  uptimeMs = os.uptime() * 1000,
  bootId,
  markerFile,
  fsApi = fs,
} = {}) {
  const id = bootId === undefined ? readBootId(fsApi) : bootId;
  const bootTime = now - uptimeMs;
  let file;
  try {
    file = markerFile ?? path.join(getDataDir(), BOOT_MARKER_FILE);
  } catch {
    return { firstStart: false, reason: 'the boot marker location is unavailable' };
  }

  let previous = null;
  try { previous = JSON.parse(fsApi.readFileSync(file, 'utf8')); } catch { previous = null; }
  if (!previous || typeof previous !== 'object') previous = null;

  const sameBoot = previous !== null && (
    (id && previous.bootId)
      ? previous.bootId === id
      : (Number.isFinite(previous.bootTime) && Math.abs(previous.bootTime - bootTime) <= BOOT_TIME_TOLERANCE_MS)
  );
  if (sameBoot) return { firstStart: false, reason: 'not the first daemon start since the server booted' };

  // Record this boot before anything else happens. If it cannot be recorded,
  // every later restart would look like a first start, so do not restore.
  try {
    fsApi.writeFileSync(file, JSON.stringify({ bootId: id ?? null, bootTime, at: now }));
  } catch (error) {
    const code = error?.code ?? error?.message ?? 'error';
    return { firstStart: false, reason: 'could not record this boot (' + code + ')' };
  }

  if (previous === null && uptimeMs > FRESH_BOOT_MS) {
    return { firstStart: false, reason: 'first start of this version, not just after a reboot' };
  }
  return { firstStart: true, reason: 'first daemon start since the server booted' };
}

/** "Restore PM2 apps after a server reboot" (config `pm2RestoreAfterReboot`, default on). */
export function bootRestoreEnabled(readConfig = () => dbGet('config')) {
  try { return readConfig()?.pm2RestoreAfterReboot !== false; } catch { return true; }
}

/**
 * Restores PM2 apps once at daemon start, on Linux and Windows Personal only.
 *
 * The order is deliberate and matches the operator contract:
 *   1. Windows Server service account: refused by pm2Access(), NO subprocess;
 *   1b. not the first daemon start since the OS booted (bootStartGate), or the
 *       setting "Restore PM2 apps after a server reboot" is off: skipped;
 *   2. under EZ_TEST without an injected runner: skipped (never touch a real PM2);
 *   3. PM2 not installed: skipped;
 *   4. PM2's daemon already running: skipped (the pid file only — never start one);
 *   5. no or empty `<PM2_HOME>/dump.pm2`: skipped;
 *   6. Linux with `systemctl is-enabled pm2-<user>` = enabled: skipped, because
 *      PM2's own systemd unit already restores at boot;
 *   7. otherwise run `pm2 resurrect` once and report what happened.
 *
 * Never throws.
 *
 * @param {{ deps?: Object }} [opts] Injectable `run`, `pm2Path`, `pm2HomeDir`,
 *   `isRunning`, `user`, plus the pm2Access deps (`isWindows`, `serverMode`,
 *   `account`, `operator`).
 * @returns {Promise<{ action: 'resurrected'|'skipped', reason: string }>}
 */
export async function bootRestore({ deps = {} } = {}) {
  const skipped = (reason) => ({ action: 'skipped', reason });
  try {
    const access = pm2Access({ deps });
    if (!access.ok) return skipped('service_account');

    // Only the first daemon start after an OS boot (the gate records the boot
    // even when the setting is off), never a later restart.
    const gate = (deps.bootStartGate ?? bootStartGate)(deps.bootGate ?? {});
    if (!gate.firstStart) return skipped(gate.reason);
    const enabled = deps.bootRestoreEnabled !== undefined
      ? valueOrCall(deps.bootRestoreEnabled, true)
      : bootRestoreEnabled();
    if (!enabled) return skipped('turned off in Settings (Restore PM2 apps after a server reboot)');

    // Under EZ_TEST a suite must inject `run`; otherwise this would probe and
    // possibly start the real PM2 on the machine running the tests. The
    // helper path is already faked by its injected channel, so it is exempt.
    if (process.env.EZ_TEST === '1' && typeof deps.run !== 'function' && !viaHelper(access)) {
      return skipped('test mode');
    }

    const run = deps.run ?? defaultRun;
    const pm2Path = deps.pm2Path ?? 'pm2';
    const windows = valueOrCall(deps.isWindows, isWindows);

    if (viaHelper(access)) {
      const info = await helperInfo(deps);
      if (!info?.pm2 || info.pm2.installed !== true) return skipped('pm2 not installed');
      if (info.pm2.daemonRunning === true) return skipped('already running');
      if (info.pm2.dumpExists !== true) return skipped('no dump');
      const operator = readOperatorRecord(deps);
      const helperPm2Path = typeof operator?.pm2Path === 'string' && operator.pm2Path.trim()
        ? operator.pm2Path.trim()
        : (info.pm2.path ?? pm2Path);
      const helperResult = await resurrect({ run, pm2Path: helperPm2Path, deps });
      if (helperResult.ok && !isMissingDumpOutput(helperResult.output)) {
        return { action: 'resurrected', reason: 'pm2 resurrect succeeded' };
      }
      if (isMissingDumpOutput(helperResult.output)) {
        return skipped('resurrect failed: no dump.pm2 found');
      }
      const helperDetail = String(helperResult.output || 'pm2 resurrect failed')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .pop() ?? 'pm2 resurrect failed';
      return skipped(`resurrect failed: ${helperDetail}`);
    }

    const detected = await detect({ run, pm2Path, probeVersion: false, deps });
    if (!detected.installed) return skipped('pm2 not installed');

    const isRunning = deps.isRunning ?? isDaemonRunning;
    let running = false;
    try {
      running = Boolean(isRunning({ deps }));
    } catch {
      running = false;
    }
    if (running) return skipped('already running');

    const home = deps.pm2HomeDir !== undefined
      ? valueOrCall(deps.pm2HomeDir, null)
      : pm2HomeDir();
    let dump = '';
    if (home) {
      try {
        dump = fs.readFileSync(path.join(String(home), 'dump.pm2'), 'utf8');
      } catch {
        dump = '';
      }
    }
    if (!dump.trim()) return skipped('no dump');

    if (!windows) {
      const account = valueOrCall(deps.account, currentAccount());
      const user = valueOrCall(deps.user, account?.user) || currentUser();
      let enabled = false;
      try {
        const result = await run(systemdIsEnabledCmd(user), { timeout: 10_000 });
        enabled = Boolean(result?.success) && String(result?.stdout ?? '').trim() === 'enabled';
      } catch {
        enabled = false;
      }
      if (enabled) return skipped('pm2-startup handles boot');
    }

    const result = await resurrect({ run, pm2Path: detected.path ?? pm2Path, deps });
    if (isMissingDumpOutput(result.output)) return skipped('resurrect failed: no dump.pm2 found');
    if (result.ok) return { action: 'resurrected', reason: 'pm2 resurrect succeeded' };

    const detail = String(result.output || 'pm2 resurrect failed')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? 'pm2 resurrect failed';
    return skipped(`resurrect failed: ${detail}`);
  } catch (error) {
    return skipped(`error: ${error?.message ?? String(error)}`);
  }
}

/** `pm2 resurrect` exits 0 with this output when there is no dump to restore. */
const MISSING_DUMP_OUTPUT_RE = /No processes saved|DUMP file doesn't exist/i;
function isMissingDumpOutput(output) {
  return MISSING_DUMP_OUTPUT_RE.test(String(output ?? ''));
}

function bootDumpNames(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return []; }
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.apps) ? parsed.apps : []);
  const names = [];
  for (const entry of entries) {
    const name = entry?.name ?? entry?.pm2_env?.name ?? null;
    if (typeof name === 'string' && name && !names.includes(name)) names.push(name);
  }
  return names;
}

function bootRetryWait(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * Checks, after a daemon `pm2 resurrect`, that the apps in dump.pm2 are online
 * (1.4.18, Linux and Windows Personal). One retry after the delay, then a
 * final record for `boot-checks`. Never throws.
 *
 * @param {{ deps?: Object }} [opts] Injectable `pm2HomeDir`, `readDump`, `list`,
 *   `resurrect`, `run`, `pm2Path`, `retryDelayMs`, `now`.
 */
export async function verifyBootRestore({ deps = {} } = {}) {
  const nowValue = typeof deps.now === 'function' ? deps.now() : (deps.now ?? Date.now());
  const at = new Date(Number.isFinite(Number(nowValue)) ? Number(nowValue) : Date.now()).toISOString();
  const record = (fields) => ({
    at,
    final: true,
    action: 'failed',
    ok: false,
    reason: '',
    expected: 0,
    online: 0,
    missing: [],
    attempts: 0,
    source: 'daemon',
    ...fields,
  });
  try {
    if (
      process.env.EZ_TEST === '1'
      && typeof deps.run !== 'function'
      && typeof deps.list !== 'function'
      && typeof deps.resurrect !== 'function'
    ) {
      return record({ reason: 'test mode' });
    }

    const home = deps.pm2HomeDir !== undefined ? valueOrCall(deps.pm2HomeDir, null) : pm2HomeDir();
    let expectedNames = [];
    try {
      let raw;
      if (typeof deps.readDump === 'function') raw = await deps.readDump(home);
      else if (home) raw = fs.readFileSync(path.join(String(home), 'dump.pm2'), 'utf8');
      expectedNames = bootDumpNames(raw);
    } catch {
      expectedNames = [];
    }

    const run = deps.run ?? defaultRun;
    const pm2Path = deps.pm2Path ?? 'pm2';
    const readOnline = async () => {
      try {
        const result = typeof deps.list === 'function'
          ? await deps.list({ deps })
          : await list({ run, pm2Path, deps });
        if (!result?.ok) return [];
        const names = [];
        for (const app of result.apps ?? []) {
          if (app?.status === 'online' && typeof app?.name === 'string' && app.name && !names.includes(app.name)) {
            names.push(app.name);
          }
        }
        return names;
      } catch {
        return [];
      }
    };

    let onlineNames = await readOnline();
    let attempts = 1;
    if (onlineNames.length === 0 || onlineNames.length < expectedNames.length) {
      const delay = Number.isFinite(deps.retryDelayMs) ? Number(deps.retryDelayMs) : 30_000;
      await bootRetryWait(delay);
      try {
        if (typeof deps.resurrect === 'function') await deps.resurrect({ deps });
        else await resurrect({ run, pm2Path, deps });
      } catch { /* the list below decides */ }
      onlineNames = await readOnline();
      attempts = 2;
    }

    const expected = expectedNames.length;
    const online = onlineNames.length;
    const missingAll = expectedNames.filter((name) => !onlineNames.includes(name));
    const ok = online > 0 && online >= expected;
    const reason = ok
      ? 'all expected apps are online'
      : (online === 0
        ? 'no apps came online'
        : `${expected - online} of ${expected} apps did not come back online`);
    return record({
      action: ok ? 'resurrected' : 'failed',
      ok,
      reason,
      expected,
      online,
      missing: missingAll.slice(0, 50),
      attempts,
    });
  } catch (error) {
    return record({ reason: error?.message ?? String(error) });
  }
}

/**
 * Asks PM2 for its init-system startup hook.
 *
 * Linux and macOS only. PM2 has no Windows support here and exits non-zero,
 * which is why the old Windows setup used its own mechanisms — see
 * core/service/legacy.js.
 *
 * PM2 does not install the hook itself when it needs root: it prints a command
 * for the user to run under sudo. That command is returned verbatim rather
 * than executed, so Easy DevOps never needs broad sudoers rules.
 *
 * @param {{ run?: Function, pm2Path?: string, deps?: Object }} [deps]
 * @returns {Promise<{ ok: boolean, sudoCommand: string|null, output: string }>}
 */
export async function startup({ run = defaultRun, pm2Path = 'pm2', deps = {}, args = [] } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) {
    return unavailableResult(access, { ok: false, sudoCommand: null, output: access.message });
  }

  if (viaHelper(access)) {
    const argv = ['startup', ...(Array.isArray(args) ? args.map(String) : [])];
    const r = await helperRun(deps, 'pm2', argv, { timeoutMs: PM2_TIMEOUT_MS });
    const output = combine(r);
    return { ok: r.success, sudoCommand: parseSudoCommand(output), output };
  }

  // Extra arguments are appended for the root Linux install, where
  // `pm2 startup systemd -u root --hp /root` names the target explicitly.
  // With no args the command is unchanged.
  const extra = Array.isArray(args) && args.length > 0
    ? ` ${args.map((arg) => {
      const text = String(arg);
      return /^[A-Za-z0-9_./:@=-]+$/.test(text) ? text : JSON.stringify(text);
    }).join(' ')}`
    : '';
  const r = await run(`${pm2StartupCmd(pm2Path)}${extra}`, { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  const output = combine(r);
  return { ok: r.success, sudoCommand: parseSudoCommand(output), output };
}

/**
 * Removes PM2's init-system hook (Linux/macOS).
 * Like startup(), this may only print a sudo command for the user to run.
 * @returns {Promise<{ ok: boolean, sudoCommand: string|null, output: string }>}
 */
export async function unstartup({ run = defaultRun, pm2Path = 'pm2', deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) {
    return unavailableResult(access, { ok: false, sudoCommand: null, output: access.message });
  }

  if (viaHelper(access)) {
    const r = await helperRun(deps, 'pm2', ['unstartup'], { timeoutMs: PM2_TIMEOUT_MS });
    const output = combine(r);
    return { ok: r.success, sudoCommand: parseSudoCommand(output), output };
  }

  const r = await run(pm2UnstartupCmd(pm2Path), { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  const output = combine(r);
  return { ok: r.success, sudoCommand: parseSudoCommand(output), output };
}

/**
 * Pulls the `sudo env PATH=… pm2 startup …` line out of PM2's output.
 *
 * PM2 prints guidance around it, so the line is matched rather than the whole
 * output being handed to the user as if it were a command.
 *
 * @param {string} output
 * @returns {string|null}
 */
export function parseSudoCommand(output) {
  if (!output) return null;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^sudo\s/.test(trimmed) && /pm2/.test(trimmed)) return trimmed;
  }
  return null;
}

/**
 * The OS user this process is running as.
 *
 * PM2 keeps a separate daemon and process list per user (under PM2_HOME), so
 * a service installed by another account is invisible here — and stopping or
 * restarting it would not work. Callers compare this against an app's owner
 * to warn rather than silently doing nothing.
 *
 * @returns {string}
 */
export function currentUser() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME || process.env.USER || 'unknown';
  }
}

/** The PM2_HOME in effect, which decides which process list we see. */
export function pm2Home() {
  return process.env.PM2_HOME || null;
}

/** The directory PM2 actually uses, whether or not PM2_HOME is set. */
export function pm2HomeDir() {
  return process.env.PM2_HOME?.trim() || path.join(os.homedir(), '.pm2');
}

/**
 * True when the PM2 daemon for this PM2_HOME is already running.
 *
 * This matters more than it looks: EVERY pm2 command — `pm2 --version`
 * included — starts the daemon if it is not running. A status read must never
 * do that, or simply opening the dashboard (or the hub agent reporting every
 * minute) would spawn a PM2 daemon on a machine that does not use PM2.
 *
 * Checked by pid file rather than by asking PM2, for the same reason.
 *
 * Under the Windows service account this returns false WITHOUT reading the
 * service profile's pid file: that file belongs to a different PM2_HOME which
 * the operator's PM2 does not use, and reading it would only mislead.
 *
 * @param {{ deps?: Object }} [opts]
 * @returns {boolean}
 */
export function isDaemonRunning({ deps = {} } = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return false;
  if (viaHelper(access)) {
    const info = helperInfoSync(deps);
    return info?.pm2?.daemonRunning === true;
  }

  try {
    const pidFile = path.join(pm2HomeDir(), 'pm2.pid');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    // A stale pid file outlives a crashed daemon, so confirm the process.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ─── internals ────────────────────────────────────────────────────────────────

/** A value, or the result of calling it when it is a function. */
function valueOrCall(value, fallback) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * The operator recorded by the Windows Server install, from the
 * `service-state` database key. A missing record is unknown, never false.
 * `deps` may carry the record itself or a reader, which is what tests use.
 */
function readOperatorRecord(deps = {}) {
  try {
    if (deps.operator !== undefined) return deps.operator;
    if (typeof deps.readOperator === 'function') return deps.readOperator();
    const state = typeof deps.dbGet === 'function' ? deps.dbGet('service-state') : dbGet('service-state');
    return state?.operator ?? null;
  } catch {
    // An unreadable database is "no recorded operator", not a crash.
    return null;
  }
}

/** The fields every refused call carries, so a UI can explain itself. */
function unavailableFields(access) {
  return {
    unavailable: true,
    reason: access.reason,
    message: access.message,
    fix: access.fix,
    user: access.user,
  };
}

/** A refused call: the caller's usual failure shape plus the reason. */
function unavailableResult(access, shape) {
  return { ...shape, ...unavailableFields(access) };
}

async function simple(verb, name, run, pm2Path, deps = {}) {
  const access = pm2Access({ deps });
  if (!access.ok) return unavailableResult(access, { ok: false, output: access.message });

  if (viaHelper(access)) {
    const r = await helperRun(deps, 'pm2', [verb, name], { timeoutMs: PM2_TIMEOUT_MS });
    return { ok: r.success, output: combine(r) };
  }

  const r = await run(`${quoteExe(pm2Path)} ${verb} "${name}"`, { timeout: PM2_TIMEOUT_MS, cwd: neutralCwd() });
  return { ok: r.success, output: combine(r) };
}

/**
 * The text shown to the user for one command: stdout then stderr.
 *
 * These call sites (install, start, reload, del, logs, save, startup) keep the
 * default `tail` capture, because they show output rather than parse it. When
 * the tail dropped bytes the text says so, so a user never reads a cut
 * transcript as the whole one.
 */
function combine(r) {
  const text = [r?.stdout, r?.stderr].filter(Boolean).join('\n').trim();
  const dropped = (r?.truncated?.stdout ?? 0) + (r?.truncated?.stderr ?? 0);
  if (dropped <= 0) return text;

  const notice = `(showing the last ${Math.round(SHELL_CAPTURE_TAIL_BYTES / 1024)} KiB)`;
  return text ? `${notice}\n${text}` : notice;
}

/**
 * Extracts the JSON array from a noisy stdout buffer.
 *
 * Brace counting rather than a regex, because app names and cwd values contain
 * brackets. Every candidate `[` is tried in turn and kept only if it actually
 * parses: PM2 prefixes its own log lines with "[PM2]", so the FIRST `[` in the
 * buffer is routinely the start of a notice rather than the process list, and
 * taking it blindly returned the string "[PM2]".
 *
 * @param {string} text
 * @returns {string|null} The JSON array source, or null when there is none
 */
export function extractJsonArray(text) {
  const s = String(text ?? '');

  for (let start = s.indexOf('['); start !== -1; start = s.indexOf('[', start + 1)) {
    const candidate = balancedSlice(s, start);
    if (candidate === null) continue;

    try {
      if (Array.isArray(JSON.parse(candidate))) return candidate;
    } catch { /* this '[' began something else — keep looking */ }
  }

  return null;
}

/**
 * Returns the substring from `start` to its matching close bracket, honouring
 * strings and escapes, or null when it never balances.
 *
 * @param {string} s
 * @param {number} start Index of the opening '['
 * @returns {string|null}
 */
function balancedSlice(s, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < s.length; i++) {
    const ch = s[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') { inString = true; continue; }

    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
      if (depth < 0) return null;
    }
  }

  return null;
}
