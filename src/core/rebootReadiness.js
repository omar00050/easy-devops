/**
 * core/rebootReadiness.js
 *
 * What will NOT come back after a reboot without anyone signing in (1.4.18).
 *
 * Pure evaluation over injectable facts. Every input can be passed in `deps`;
 * the defaults read real state read-only and never start PM2 (the PM2 app list
 * is only asked for when the daemon is already known to be running). Under
 * EZ_TEST with no injected deps this returns [] so a suite can never touch the
 * real machine by accident.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  isWindows as platformIsWindows,
  isServerMode as platformIsServerMode,
  getDataDir,
} from './platform.js';
import { loadConfig } from './config.js';
import { dbGet } from './db.js';
import { runtimeDir as serviceRuntimeDir } from './service/runtime.js';
import { UNIT_PATH as SYSTEMD_UNIT_PATH, SYSTEMD_DEFAULT_PATH, unitSearchPathDirs } from './service/systemd.js';

const HELPER_DIR = 'operator-helper';
const HELPER_KEY_FILE = 'helper.key';
const HELPER_STATUS_FILE = 'status.json';
const HELPER_SCRIPT_FILE = 'pipe-host.ps1';

const MESSAGES = Object.freeze({
  helperMissing: 'PM2 apps will not come back after a reboot without sign-in: the operator helper is not installed.',
  helperMissingFix: 'Run ezz operator install in an Administrator PowerShell.',
  helperNotConnected: 'PM2 apps will not come back after a reboot without sign-in: the operator helper is not running or the service is not connected.',
  helperNotConnectedFix: 'Run ezz operator restart in an Administrator PowerShell, then check ezz operator status.',
  dumpStaleFix: 'Run pm2 save (as the operator) after starting or changing apps.',
  pm2Elevated: 'The PM2 daemon was started from an elevated (Administrator) window, so the operator helper cannot reach it.',
  pm2ElevatedFix: 'In that elevated window run pm2 save and then pm2 kill; then run pm2 resurrect from a normal (not elevated) window. The helper starts PM2 non-elevated itself after a reboot.',
  pm2RuntimeFix: 'After updating, redeploy them or run pm2 delete <name> and start them again from a normal window, then pm2 save.',
  nginxNotAtBoot: 'nginx will not start after a reboot without sign-in: "Start nginx with the service" is off and no scheduled task or service starts it.',
  nginxNotAtBootFix: 'Turn on Start nginx with the service: ezz server enable-all (Administrator PowerShell) or Settings → Service.',
  nginxStartupFolderOnly: 'nginx starts only from a Startup-folder shortcut, which runs after someone signs in.',
  nginxServiceUnmanaged: 'nginx is started by the service at boot, but the dashboard and CLI cannot control a service-owned nginx unless it is managed by the service.',
  nginxServiceUnmanagedFix: 'Run ezz operator install, then ezz server enable-all (Administrator PowerShell).',
  bootCheckFix: 'Check ezz operator logs and the service log; fix the cause, then run pm2 resurrect / start nginx.',
  pm2NotVisible: 'PM2 apps will not come back after a reboot: pm2 is in a folder the background service cannot see, so the boot restore says "pm2 not installed".',
  pm2NotVisibleFix: 'Run ezz service repair once (it records your PATH in the service), then check ezz service status.',
  wmicMissing: 'PM2 shows 0b memory and writes `spawn wmic ENOENT` to pm2.log every 30 s.',
  wmicMissingFix: 'Update PM2 to 7.1.1 or later (`npm i -g pm2@latest`, then `pm2 update`), which uses pidusage 4.x with a PowerShell fallback, or add Windows\' WMIC feature: `DISM /Online /Add-Capability /CapabilityName:WMIC~~~~`. Easy DevOps never edits PM2\'s files.',
});

const SEVERITY_ORDER = Object.freeze({ danger: 0, warning: 1, info: 2 });

function boolOr(value, fallback = false) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer === undefined || answer === null ? fallback : Boolean(answer);
  } catch {
    return fallback;
  }
}

async function maybeCall(value, args) {
  return typeof value === 'function' ? await value(args) : await value;
}

function safeLoadConfig() {
  try { return loadConfig() ?? {}; } catch { return {}; }
}

function safeDbGet(key) {
  try { return dbGet(key); } catch { return null; }
}

function safeDataDir() {
  try { return getDataDir(); } catch { return null; }
}

function readHelperStatusFile(dataDir) {
  if (!dataDir) return null;
  try {
    const file = path.join(dataDir, HELPER_DIR, HELPER_STATUS_FILE);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function helperFilesExist(dataDir) {
  if (!dataDir) return false;
  const dir = path.join(dataDir, HELPER_DIR);
  for (const name of [HELPER_KEY_FILE, HELPER_SCRIPT_FILE]) {
    try { if (fs.existsSync(path.join(dir, name))) return true; } catch { /* unreadable */ }
  }
  return false;
}

function pipeExists() {
  try { return fs.existsSync('\\\\.\\pipe\\rpc.sock'); } catch { return false; }
}

function normalizeNames(value) {
  const out = [];
  const seen = new Set();
  const items = Array.isArray(value) ? value : [];
  for (const item of items) {
    const name = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? item.name : null);
    if (typeof name !== 'string' || !name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function normalizeApps(value) {
  const items = Array.isArray(value) ? value : [];
  return items
    .filter((app) => app && typeof app === 'object')
    .map((app) => ({
      ...app,
      name: typeof app.name === 'string' ? app.name : String(app.name ?? ''),
      status: typeof app.status === 'string' ? app.status : '',
      interpreter: app.interpreter
        ?? app.exec_interpreter
        ?? app.pm2_env?.exec_interpreter
        ?? app.pm2_env?.execInterpreter
        ?? null,
    }));
}

function readDumpFromHome(home) {
  if (!home) return { names: [], exists: false };
  const file = path.join(String(home), 'dump.pm2');
  let exists = false;
  try { exists = fs.existsSync(file); } catch { exists = false; }
  if (!exists) return { names: [], exists: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { names: normalizeNames(parsed), exists: true };
  } catch {
    return { names: [], exists: true };
  }
}

async function pm2HomeFor({ d, helperStatus }) {
  if (typeof d.pm2Home === 'string' && d.pm2Home.trim()) return d.pm2Home.trim();
  if (typeof helperStatus?.pm2?.home === 'string' && helperStatus.pm2.home.trim()) {
    return helperStatus.pm2.home.trim();
  }
  try {
    const runner = await import('./runner.js');
    const home = runner.pm2HomeDir();
    return typeof home === 'string' && home ? home : null;
  } catch {
    return null;
  }
}

function runnerDepsFor(d, { isWindows, serverMode, dataDir }) {
  const out = {
    ...(d.runnerDeps && typeof d.runnerDeps === 'object' ? d.runnerDeps : {}),
    isWindows,
    serverMode,
  };
  if (dataDir) out.dataDir = dataDir;
  if (d.account !== undefined) out.account = d.account;
  if (d.operator !== undefined) out.operator = d.operator;
  return out;
}

async function defaultPm2List({ d, isWindows, serverMode, dataDir, pm2DaemonPipeExists }) {
  try {
    if (isWindows && pm2DaemonPipeExists !== true) return [];
    const runner = await import('./runner.js');
    const deps = runnerDepsFor(d, { isWindows, serverMode, dataDir });
    if (!isWindows && !runner.isDaemonRunning({ deps })) return [];
    const pm2Path = typeof d.pm2Path === 'string' && d.pm2Path ? d.pm2Path : 'pm2';
    const listed = await runner.list({ pm2Path, deps });
    return listed?.ok ? normalizeApps(listed.apps) : [];
  } catch {
    return [];
  }
}

async function defaultPm2Installed({
  d, isWindows, serverMode, dataDir, pm2List, dumpNames, pm2DaemonPipeExists, helperStatus,
}) {
  if (pm2List.length > 0 || dumpNames.length > 0 || pm2DaemonPipeExists === true) return true;
  if (helperStatus?.pm2 && typeof helperStatus.pm2 === 'object'
    && (helperStatus.pm2.home || helperStatus.pm2.node || helperStatus.pm2.nodeSource)) {
    return true;
  }
  try {
    const runner = await import('./runner.js');
    const deps = runnerDepsFor(d, { isWindows, serverMode, dataDir });
    const access = runner.pm2Access({ deps });
    if (!access?.ok) return false;
    // A helper-routed process must not run `pm2 --version` just to learn this:
    // helperStatus.pm2 above is the evidence that is safe to read.
    if (access.via === 'helper') return false;
    const detected = await runner.detect({ probeVersion: false, deps });
    return detected?.installed === true;
  } catch {
    return false;
  }
}

function defaultRuntimeDir(dataDir) {
  try {
    const dir = dataDir ?? safeDataDir();
    if (!dir) return '';
    return serviceRuntimeDir(dir) || '';
  } catch {
    return '';
  }
}

function defaultNginxInstalled({ isWindows, config }) {
  if (!isWindows) return false;
  const dir = typeof config?.nginxDir === 'string' ? config.nginxDir.trim() : '';
  if (!dir) return false;
  try { return fs.existsSync(path.join(dir, 'nginx.exe')); } catch { return false; }
}

function wmicFileExists() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  try { return fs.existsSync(path.join(root, 'System32', 'wbem', 'WMIC.exe')); } catch { return false; }
}

/**
 * Linux: can the installed systemd service find the pm2 this user runs? The
 * unit's own PATH (1.4.20) or systemd's default must hold pm2's folder.
 * null when there is no unit or no pm2 on this PATH (nothing to compare).
 */
function defaultServicePm2Visible({ unitPath = SYSTEMD_UNIT_PATH, envPath = process.env.PATH, fsApi = fs } = {}) {
  let unit;
  try { unit = fsApi.readFileSync(unitPath, 'utf8'); } catch { return null; }
  const pm2Dir = String(envPath ?? '').split(':')
    .find((dir) => dir.startsWith('/') && fsApi.existsSync(path.posix.join(dir, 'pm2')));
  if (!pm2Dir) return null;
  return [...unitSearchPathDirs(unit), ...SYSTEMD_DEFAULT_PATH].includes(pm2Dir.replace(/\/+$/, ''));
}

function defaultDomainsCount() {
  const raw = safeDbGet('domains');
  return Array.isArray(raw) ? raw.length : 0;
}

/**
 * Resolves every input once. Exported so service.status() can cache the
 * expensive facts with core/probeCache.js and merge them over cheap state.
 */
export async function collectRebootInputs({ deps = {} } = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const testing = process.env.EZ_TEST === '1';
  const dataDir = typeof d.dataDir === 'string' && d.dataDir ? d.dataDir : safeDataDir();
  const isWindows = d.isWindows !== undefined ? boolOr(d.isWindows, false) : platformIsWindows;
  const serverMode = d.serverMode !== undefined ? boolOr(d.serverMode, false) : platformIsServerMode();
  const config = d.config && typeof d.config === 'object' ? d.config : safeLoadConfig();
  const serviceState = d.serviceState && typeof d.serviceState === 'object'
    ? d.serviceState
    : (safeDbGet('service-state') ?? {});

  let helperStatus;
  if (d.helperStatus !== undefined) {
    const value = await maybeCall(d.helperStatus, { deps: d });
    helperStatus = value && typeof value === 'object' ? value : null;
  } else if (testing && !d.dataDir) {
    helperStatus = null;
  } else {
    helperStatus = readHelperStatusFile(dataDir);
  }

  const helperInstalled = d.helperInstalled !== undefined
    ? boolOr(d.helperInstalled, false)
    : (serviceState?.operatorHelper && typeof serviceState.operatorHelper.installed === 'boolean'
      ? serviceState.operatorHelper.installed
      : (helperStatus
        ? (typeof helperStatus.installed === 'boolean' ? helperStatus.installed : true)
        : (!testing && dataDir ? helperFilesExist(dataDir) : false)));

  const helperRunning = d.helperRunning !== undefined
    ? boolOr(d.helperRunning, false)
    : (helperStatus && typeof helperStatus.running === 'boolean'
      ? helperStatus.running
      : (helperStatus && typeof helperStatus.pipeReady === 'boolean'
        ? helperStatus.pipeReady
        : (serviceState?.operatorHelper?.running === true)));

  const serviceConnected = d.serviceConnected !== undefined
    ? boolOr(d.serviceConnected, false)
    : (helperStatus && typeof helperStatus.serviceConnected === 'boolean'
      ? helperStatus.serviceConnected
      : (serviceState?.operatorHelper?.serviceConnected === true));

  const bootChecks = d.bootChecks !== undefined
    ? await maybeCall(d.bootChecks, { deps: d })
    : (safeDbGet('boot-checks') ?? null);

  const pm2DaemonPipeExists = d.pm2DaemonPipeExists !== undefined
    ? boolOr(d.pm2DaemonPipeExists, false)
    : (!testing && isWindows ? pipeExists() : false);

  const pm2List = d.pm2List !== undefined
    ? normalizeApps(await maybeCall(d.pm2List, { deps: d }))
    : (testing ? [] : await defaultPm2List({ d, isWindows, serverMode, dataDir, pm2DaemonPipeExists }));

  let dumpNames;
  let dumpExists;
  if (d.dumpNames !== undefined || d.dumpExists !== undefined) {
    dumpNames = d.dumpNames !== undefined
      ? normalizeNames(await maybeCall(d.dumpNames, { deps: d }))
      : [];
    dumpExists = d.dumpExists !== undefined
      ? boolOr(d.dumpExists, false)
      : (d.dumpNames !== undefined ? dumpNames.length > 0 : false);
  } else if (testing) {
    dumpNames = [];
    dumpExists = false;
  } else {
    const home = await pm2HomeFor({ d, helperStatus });
    const dump = readDumpFromHome(home);
    dumpNames = dump.names;
    dumpExists = dump.exists;
  }

  const runtimeDir = d.runtimeDir !== undefined
    ? (typeof d.runtimeDir === 'string' ? d.runtimeDir : '')
    : (testing ? '' : defaultRuntimeDir(dataDir));

  let rawNginx = null;
  if (d.nginx !== undefined) {
    rawNginx = await maybeCall(d.nginx, { deps: d });
  } else if (!testing && isWindows) {
    try {
      const mod = await import('./nginx-owner.js');
      rawNginx = await mod.detectNginxOwner({
        deps: {
          ...(d.nginxOwnerDeps && typeof d.nginxOwnerDeps === 'object' ? d.nginxOwnerDeps : {}),
          isWindows,
          isServerMode: () => serverMode,
          ...(d.programData !== undefined ? { programData: d.programData } : {}),
          ...(d.startupEntries !== undefined ? { startupEntries: d.startupEntries } : {}),
        },
      });
    } catch {
      rawNginx = null;
    }
  }
  const nginxObj = rawNginx && typeof rawNginx === 'object' ? rawNginx : {};
  const nginxInstalledDefault = testing ? false : defaultNginxInstalled({ isWindows, config });
  const nginx = {
    installed: typeof nginxObj.installed === 'boolean' ? nginxObj.installed : nginxInstalledDefault,
    running: nginxObj.running === true,
    owner: nginxObj.owner ?? null,
    startupEntries: Array.isArray(nginxObj.startupEntries) ? nginxObj.startupEntries : [],
  };

  const domainsCount = d.domainsCount !== undefined
    ? (Number.isFinite(Number(d.domainsCount)) ? Math.max(0, Math.trunc(Number(d.domainsCount))) : 0)
    : (testing ? 0 : defaultDomainsCount());

  const wmicExists = d.wmicExists !== undefined
    ? boolOr(d.wmicExists, false)
    : (testing ? true : (isWindows ? wmicFileExists() : false));

  const servicePm2Visible = d.servicePm2Visible !== undefined
    ? (d.servicePm2Visible === null ? null : boolOr(d.servicePm2Visible, true))
    : (testing || isWindows ? null : defaultServicePm2Visible());

  const pm2Installed = d.pm2Installed !== undefined
    ? boolOr(d.pm2Installed, false)
    : (testing
      ? Boolean(pm2List.length || dumpNames.length || pm2DaemonPipeExists)
      : await defaultPm2Installed({
        d, isWindows, serverMode, dataDir, pm2List, dumpNames, pm2DaemonPipeExists, helperStatus,
      }));

  return {
    dataDir,
    isWindows,
    serverMode,
    config,
    serviceState,
    helperStatus,
    helperInstalled,
    helperRunning,
    serviceConnected,
    bootChecks,
    pm2List,
    pm2DaemonPipeExists,
    dumpNames,
    dumpExists,
    runtimeDir,
    nginx,
    domainsCount,
    wmicExists,
    pm2Installed,
    servicePm2Visible,
  };
}

function underRuntime(interpreter, runtimeDir) {
  if (typeof interpreter !== 'string' || !interpreter.trim()) return false;
  if (typeof runtimeDir !== 'string' || !runtimeDir.trim()) return false;
  const norm = (value) => String(value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const base = norm(runtimeDir);
  const file = norm(interpreter);
  if (!base || !file) return false;
  return file === base || file.startsWith(`${base}/`);
}

function pm2BootCheckMessage(record) {
  if (typeof record?.message === 'string' && record.message.trim()) return record.message.trim();
  const online = Number.isFinite(Number(record?.online)) ? Number(record.online) : 0;
  const expected = Number.isFinite(Number(record?.expected))
    ? Number(record.expected)
    : (Number.isFinite(Number(record?.total)) ? Number(record.total) : 0);
  const missing = Array.isArray(record?.missing)
    ? record.missing.map((name) => String(name ?? '').trim()).filter(Boolean)
    : [];
  const reason = typeof record?.reason === 'string' && record.reason.trim()
    ? record.reason.trim()
    : (typeof record?.error === 'string' && record.error.trim() ? record.error.trim() : 'unknown reason');
  let message = `PM2 apps did not come back after reboot: ${online} of ${expected} online`;
  if (missing.length > 0) message += ` (missing: ${missing.join(', ')})`;
  return `${message} — ${reason}`;
}

function nginxBootCheckMessage(record) {
  if (typeof record?.message === 'string' && record.message.trim()) return record.message.trim();
  const error = typeof record?.error === 'string' && record.error.trim()
    ? record.error.trim()
    : (typeof record?.reason === 'string' && record.reason.trim() ? record.reason.trim() : 'unknown error');
  return `nginx did not start at boot: ${error}`;
}

/** Pure evaluation over resolved inputs. */
export function evaluateRebootWarnings(inputs = {}) {
  const warnings = [];
  const push = (code, severity, message, fix) => {
    warnings.push({ code, severity, message, fix });
  };

  const windows = inputs.isWindows === true;
  const server = windows && inputs.serverMode === true;
  const pm2List = Array.isArray(inputs.pm2List) ? inputs.pm2List : [];
  const dumpNames = Array.isArray(inputs.dumpNames) ? inputs.dumpNames.map(String) : [];
  const config = inputs.config && typeof inputs.config === 'object' ? inputs.config : {};
  const nginx = inputs.nginx && typeof inputs.nginx === 'object' ? inputs.nginx : {};
  const helperStatus = inputs.helperStatus && typeof inputs.helperStatus === 'object'
    ? inputs.helperStatus
    : null;

  // Windows Server helper readiness.
  if (server) {
    const pm2AppsExist = dumpNames.length > 0 || inputs.pm2DaemonPipeExists === true;
    if (pm2AppsExist && inputs.helperInstalled !== true) {
      push('helper_missing', 'danger', MESSAGES.helperMissing, MESSAGES.helperMissingFix);
    }
    if (inputs.helperInstalled === true
      && (inputs.helperRunning !== true || inputs.serviceConnected !== true)) {
      push('helper_not_connected', 'danger', MESSAGES.helperNotConnected, MESSAGES.helperNotConnectedFix);
    }
    if (helperStatus?.pm2?.elevated === true) {
      push('pm2_elevated', 'danger', MESSAGES.pm2Elevated, MESSAGES.pm2ElevatedFix);
    }
  }

  // Online PM2 apps missing from dump.pm2 (Linux, Personal and Server).
  const dumpSet = new Set(dumpNames);
  const onlineNames = normalizeNames(
    pm2List.filter((app) => app && app.status === 'online' && app.name),
  );
  const staleNames = onlineNames.filter((name) => !dumpSet.has(name));
  if (staleNames.length > 0) {
    push(
      'dump_stale',
      'warning',
      `${staleNames.length} running PM2 apps are not in dump.pm2 and will not come back after a reboot: ${staleNames.join(', ')}.`,
      MESSAGES.dumpStaleFix,
    );
  }

  // Server-only PM2 runtime / elevated warnings.
  if (server) {
    const runtimeDir = typeof inputs.runtimeDir === 'string' ? inputs.runtimeDir : '';
    const runtimeApps = pm2List.filter((app) => app && underRuntime(app.interpreter, runtimeDir));
    const nodeSource = helperStatus?.pm2?.nodeSource;
    if (nodeSource === 'runtime' || runtimeApps.length > 0) {
      let names = normalizeNames(runtimeApps);
      if (names.length === 0 && nodeSource === 'runtime') names = normalizeNames(pm2List);
      const label = names.length > 0 ? names.join(', ') : 'PM2 daemon';
      push(
        'pm2_runtime_node',
        'warning',
        `PM2 apps run on the Easy DevOps service runtime (${label}); ezz service repair and updates cannot replace it while they run.`,
        MESSAGES.pm2RuntimeFix,
      );
    }
  }

  // nginx at boot (Windows Server only).
  if (server) {
    const startWithService = config.nginxStartWithService === true;
    const managed = config.nginxManagedByService === true;
    const entries = Array.isArray(nginx.startupEntries) ? nginx.startupEntries : [];
    const hasBootEntry = entries.some((entry) =>
      entry && (entry.kind === 'task' || entry.kind === 'service'));
    if (!startWithService && inputs.domainsCount > 0 && nginx.installed === true && !hasBootEntry) {
      const onlyStartupFolders = entries.length > 0 && entries.every((entry) =>
        entry && (entry.kind === 'shortcut' || entry.kind === 'script'));
      if (onlyStartupFolders) {
        push('nginx_startup_folder_only', 'warning', MESSAGES.nginxStartupFolderOnly, MESSAGES.nginxNotAtBootFix);
      } else {
        push('nginx_not_at_boot', 'danger', MESSAGES.nginxNotAtBoot, MESSAGES.nginxNotAtBootFix);
      }
    }
    if (startWithService && !managed) {
      push('nginx_service_unmanaged', 'warning', MESSAGES.nginxServiceUnmanaged, MESSAGES.nginxServiceUnmanagedFix);
    }
  }

  // Last boot verification failed (all platforms).
  const bootChecks = inputs.bootChecks && typeof inputs.bootChecks === 'object' ? inputs.bootChecks : null;
  if (bootChecks?.pm2 && bootChecks.pm2.ok === false) {
    push('boot_check_failed', 'danger', pm2BootCheckMessage(bootChecks.pm2), MESSAGES.bootCheckFix);
  }
  if (bootChecks?.nginx && bootChecks.nginx.ok === false) {
    push('boot_check_failed', 'danger', nginxBootCheckMessage(bootChecks.nginx), MESSAGES.bootCheckFix);
  }

  // Linux: saved PM2 apps, but the service cannot find pm2 (1.4.20).
  if (!windows && inputs.servicePm2Visible === false && (pm2List.length > 0 || dumpNames.length > 0)) {
    push('pm2_not_visible_to_service', 'danger', MESSAGES.pm2NotVisible, MESSAGES.pm2NotVisibleFix);
  }

  // WMIC is absent on Windows with PM2 installed (any Windows mode).
  if (windows && inputs.pm2Installed === true && inputs.wmicExists === false) {
    push('wmic_missing', 'info', MESSAGES.wmicMissing, MESSAGES.wmicMissingFix);
  }

  return warnings
    .map((warning, index) => ({ warning, index }))
    .sort((a, b) => {
      const delta = (SEVERITY_ORDER[a.warning.severity] ?? 9) - (SEVERITY_ORDER[b.warning.severity] ?? 9);
      return delta !== 0 ? delta : a.index - b.index;
    })
    .map((entry) => entry.warning);
}

/**
 * Computes what will not come back after a reboot without sign-in.
 *
 * Never throws. Every input is injectable through `deps`; under EZ_TEST with
 * no injected deps it returns [].
 *
 * @param {{ deps?: Object }} [opts]
 * @returns {Promise<Array<{ code: string, severity: 'danger'|'warning'|'info', message: string, fix: string }>>}
 */
export async function rebootWarnings({ deps = {} } = {}) {
  try {
    const d = deps && typeof deps === 'object' ? deps : {};
    if (process.env.EZ_TEST === '1' && Object.keys(d).length === 0) return [];
    const inputs = await collectRebootInputs({ deps: d });
    return evaluateRebootWarnings(inputs);
  } catch {
    return [];
  }
}

export default rebootWarnings;
