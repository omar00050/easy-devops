/**
 * core/nginx-owner.js — who owns nginx, routing through the service, and the
 * one-click owner fixes (1.4.11, Part B; Windows Server only).
 *
 * Linux and Windows Personal never use the service-owned nginx path: every
 * routing function returns null there, so callers keep the exact 1.4.10
 * commands. Detection is read-only; the fix functions change settings and
 * files only after explicit confirmation and always put nginx back the way it
 * was when something fails.
 */

import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, saveConfig } from './config.js';
import { dbGet } from './db.js';
import {
  isWindows,
  isServerMode,
  currentAccount,
  runningUnderServiceManager,
  nginxTestCmd,
  nginxServiceReloadCmd,
  nginxServiceStartCmd,
  nginxServiceStopCmd,
  nginxIsRunningCmd,
  isNginxRunning,
  isNginxTestOk,
  combineOutput,
  neutralCwd,
  getDataDir,
  WINDOWS_PROGRAM_DATA_ROOT,
  windowsPowerShellPath,
} from './platform.js';
import { run as defaultRun, runFile as defaultRunFile } from './shell.js';
import { requestNginxControl, packageVersion } from './helper/client.js';
import { OPERATOR_NGINX_COMMANDS } from './helper/protocol.js';
import {
  getServiceIdentity,
  getServiceIdentitySync,
  serviceAccountLabel,
  accountsEqual,
} from './service/identity.js';

const ACTIONS = Object.freeze(['start', 'stop', 'restart', 'reload', 'test']);

const FIX_HELPER_NOT_INSTALLED = 'Install the operator helper: ezz operator install from an Administrator PowerShell (Settings → Service), then try again.';
const FIX_SERVICE_UNREACHABLE = 'The Easy DevOps service is not connected to the operator helper. Start the service (ezz service start) and the helper (ezz operator start), then try again.';
const FIX_VERSION_MISMATCH = 'Run ezz service repair from an Administrator PowerShell.';
const FIX_NOT_ENABLED = 'Turn on Settings → Service → "nginx is managed by the service".';

function boolOrCall(value) {
  try {
    return typeof value === 'function' ? Boolean(value()) : Boolean(value);
  } catch {
    return false;
  }
}

function valueOr(value, isFn, fallback) {
  try {
    if (typeof value === 'function') {
      const answer = value();
      return typeof isFn === 'function' ? (isFn(answer) ? answer : fallback) : (answer ?? fallback);
    }
    return value !== undefined ? value : fallback;
  } catch {
    return fallback;
  }
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/)[0].trim();
}

function commandOk(result) {
  if (result === undefined || result === null) return false;
  if (result === true) return true;
  if (typeof result === 'boolean') return result;
  if (typeof result.success === 'boolean') return result.success;
  if (typeof result.ok === 'boolean') return result.ok;
  if (typeof result.exitCode === 'number') return result.exitCode === 0;
  return false;
}

function extractOwnerName(owner) {
  if (typeof owner === 'string' && owner.trim()) return owner.trim();
  if (owner && typeof owner === 'object') {
    const value = owner.ownerName ?? owner.name ?? owner.owner ?? owner.user;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return 'another account';
}

const ACCESS_DENIED_RE = /Access is denied|OpenEvent\(.*\) failed/i;
const DESCRIBED_RE = /is owned by .*not the Easy DevOps service/;

/**
 * Recognises nginx's Windows access-denied reload failure and returns the
 * exact cause and fix from Part B.4. Returns null when the output is not an
 * access-denied failure.
 *
 * @param {string} output
 * @param {string|Object|null} [owner]
 * @returns {string|null}
 */
export function describeNginxAccessDenied(output, owner = null, { serviceAccount = null } = {}) {
  const text = String(output ?? '');
  if (!ACCESS_DENIED_RE.test(text)) return null;
  if (DESCRIBED_RE.test(text) && /one-click owner fix/.test(text)) return text;
  const ownerName = extractOwnerName(owner);
  const account = typeof serviceAccount === 'string' && serviceAccount.trim()
    ? serviceAccount.trim()
    : serviceAccountLabel(getServiceIdentitySync({}), 'the Easy DevOps service');
  return `nginx reload failed: Access is denied (OpenEvent). nginx is owned by ${ownerName}, not the Easy DevOps service (${account}), so the service cannot signal it. Fix: turn on "nginx is managed by the service" (Settings → Service) and use the one-click owner fix (ezz nginx owner-fix from an Administrator PowerShell), or reload from the account that started nginx.`;
}

function reportableOwner(owner) {
  if (!owner) return null;
  return owner.ownerName ?? owner.owner ?? owner.name ?? owner.user ?? null;
}

/**
 * Runs the read-only process query and returns the nginx.exe rows. Everything
 * is injectable; under the test guard without an injected query it returns
 * nothing rather than touching the real machine.
 */
async function queryProcesses(deps = {}) {
  if (Array.isArray(deps.queryProcesses)) return deps.queryProcesses;
  if (typeof deps.queryProcesses === 'function') {
    const value = await deps.queryProcesses({ deps });
    return normalizeProcessRows(value);
  }
  const runFile = deps.runFile ?? null;
  const runner = deps.run ?? null;
  if (process.env.EZ_TEST === '1' && !runFile && !runner) return [];
  const powershell = windowsPowerShellPath();
  if (!runFile && !runner) {
    // Production fallback through core/shell.js.
    return normalizeProcessRows(await defaultRunFile(powershell, [
      '-NoProfile',
      '-Command',
      nginxProcessQueryScript(),
    ], { cwd: neutralCwd(), timeout: 20000 }));
  }
  const output = typeof runFile === 'function'
    ? await runFile(powershell, ['-NoProfile', '-Command', nginxProcessQueryScript()], { cwd: neutralCwd(), timeout: 20000 })
    : await runner(`"${powershell}" -NoProfile -Command ${JSON.stringify(nginxProcessQueryScript())}`, { cwd: neutralCwd(), timeout: 20000 });
  return normalizeProcessRows(output);
}

function nginxProcessQueryScript() {
  return [
    "$rows = @(Get-CimInstance Win32_Process -Filter \"Name='nginx.exe'\" | ForEach-Object {",
    '  $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction SilentlyContinue;',
    '  $owner = $null;',
    '  if ($o -and $o.ReturnValue -eq 0 -and $o.User) {',
    '    if ($o.Domain) { $owner = "$($o.Domain)\\$($o.User)" } else { $owner = $o.User }',
    '  }',
    '  [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; CommandLine = $_.CommandLine; Owner = $owner }',
    '});',
    '@($rows) | ConvertTo-Json -Compress -Depth 4',
  ].join('\n');
}

function normalizeProcessRows(value) {
  let data = value;
  if (data && typeof data === 'object' && !Array.isArray(data)
    && (typeof data.success === 'boolean' || 'stdout' in data || 'stderr' in data)) {
    if (data.success === false && !String(data.stdout ?? '').trim()) return [];
    data = String(data.stdout ?? data.output ?? '').trim();
  }
  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return [];
    try { data = JSON.parse(text); } catch { return []; }
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (Array.isArray(data.processes)) data = data.processes;
    else if (Array.isArray(data.value)) data = data.value;
    else data = [data];
  }
  if (!Array.isArray(data)) return [];
  return data.filter((row) => row && typeof row === 'object');
}

function classifyProcessOwner(raw, identity = null) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return { owner: 'user', ownerName: 'another account' };
  const serviceAccount = identity?.account ?? null;
  if (serviceAccount && accountsEqual(name, serviceAccount)) {
    return { owner: 'service', ownerName: name };
  }
  const lower = name.toLowerCase();
  if (lower === 'nt authority\\system' || lower === 'system' || lower === 'localsystem') {
    return { owner: 'system', ownerName: name };
  }
  return { owner: 'user', ownerName: name };
}

function identityDepsOf(deps = {}) {
  const picked = {};
  for (const key of [
    'isWindows', 'serviceIdentity', 'identityDeps', 'programData', 'xmlPath', 'fs',
    'queryServiceAccount', 'currentToken', 'account', 'serviceProcess',
    'underServiceManager', 'resolveSid',
  ]) {
    if (deps && Object.prototype.hasOwnProperty.call(deps, key)) picked[key] = deps[key];
  }
  if (picked.identityDeps && typeof picked.identityDeps === 'object') {
    return { ...picked.identityDeps, ...picked };
  }
  return picked;
}

async function resolveNginxIdentity(deps = {}) {
  if (deps.serviceIdentity && typeof deps.serviceIdentity === 'object') return deps.serviceIdentity;
  const windows = deps.isWindows ?? isWindows;
  const server = deps.isServerMode !== undefined ? boolOrCall(deps.isServerMode) : isServerMode();
  // Windows Personal has no Easy DevOps service to ask about: do not spawn a
  // service query there (unchanged Personal behaviour).
  if (!windows || !server) {
    return getServiceIdentitySync({ deps: { isWindows: windows } });
  }
  try {
    return await getServiceIdentity({ dataDir: deps.dataDir, deps: identityDepsOf(deps) });
  } catch {
    return getServiceIdentitySync({ deps: { isWindows: windows } });
  }
}

async function readDirSafe(fsApi, dir) {
  try {
    if (typeof fsApi.readdirSync === 'function') return fsApi.readdirSync(dir);
    if (typeof fsApi.readdir === 'function') return await fsApi.readdir(dir);
    if (fsApi.promises && typeof fsApi.promises.readdir === 'function') return await fsApi.promises.readdir(dir);
  } catch { /* unreadable folder: not an error for detection */ }
  return [];
}

async function readFileSafe(fsApi, file) {
  try {
    if (typeof fsApi.readFileSync === 'function') return fsApi.readFileSync(file);
    if (typeof fsApi.readFile === 'function') return await fsApi.readFile(file);
    if (fsApi.promises && typeof fsApi.promises.readFile === 'function') return await fsApi.promises.readFile(file);
  } catch { /* unreadable or vanished file: skip */ }
  return null;
}

function joinWin(base, ...parts) {
  const text = String(base ?? '');
  if (text.includes('\\') || /^[A-Za-z]:/.test(text)) return path.win32.join(text, ...parts);
  return path.join(text, ...parts);
}

function userFromStartupPath(file) {
  const match = /[\\/]Users[\\/]([^\\/]+)[\\/]/i.exec(String(file ?? ''));
  return match ? match[1] : null;
}

function containsNginxInBytes(bytes, name) {
  if (/nginx/i.test(name)) return true;
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '');
  if (/nginx/i.test(buffer.toString('latin1'))) return true;
  try {
    if (/nginx/i.test(buffer.toString('utf16le'))) return true;
  } catch { /* not utf16 text */ }
  return false;
}

async function scanStartupFolders(deps = {}) {
  const entries = [];
  const fsApi = deps.fs ?? fs;
  if (Array.isArray(deps.startupFolders)) {
    for (const item of deps.startupFolders) {
      const dir = typeof item === 'string' ? item : item?.dir;
      const explicitUser = typeof item === 'object' && item ? item.user : undefined;
      if (!dir) continue;
      await scanStartupFolder({ dir, user: explicitUser, fsApi, entries });
    }
    return entries;
  }
  if (process.env.EZ_TEST === '1' && !deps.fs && !deps.startupFolders) return entries;

  const programData = deps.programData ?? process.env.ProgramData ?? WINDOWS_PROGRAM_DATA_ROOT;
  const programStartup = path.win32.join(
    String(programData),
    'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup',
  );
  await scanStartupFolder({ dir: programStartup, user: null, fsApi, entries });

  const usersRoot = deps.usersRoot ?? 'C:\\Users';
  const users = await readDirSafe(fsApi, usersRoot);
  for (const user of users) {
    if (!user || String(user).startsWith('.')) continue;
    const dir = path.win32.join(
      String(usersRoot),
      String(user),
      'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup',
    );
    await scanStartupFolder({ dir, user: String(user), fsApi, entries });
  }
  return entries;
}

async function scanStartupFolder({ dir, user, fsApi, entries }) {
  const names = await readDirSafe(fsApi, dir);
  for (const rawName of names) {
    const name = String(rawName);
    const lower = name.toLowerCase();
    const ext = path.extname(lower);
    if (ext !== '.lnk' && ext !== '.bat' && ext !== '.cmd' && ext !== '.ps1' && ext !== '.vbs') continue;
    const file = joinWin(dir, name);
    const raw = await readFileSafe(fsApi, file);
    if (raw === null || raw === undefined) continue;
    const bucket = user ?? userFromStartupPath(file);
    if (ext === '.lnk') {
      if (!containsNginxInBytes(raw, name)) continue;
      entries.push({
        kind: 'shortcut',
        name,
        file,
        ...(bucket ? { user: bucket } : {}),
      });
    } else {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      if (!/nginx/i.test(text)) continue;
      entries.push({
        kind: 'script',
        name,
        file,
        ...(bucket ? { user: bucket } : {}),
      });
    }
  }
}

function nginxStartupQueryScript() {
  return [
    '$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {',
    '  (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join " ") -match "nginx"',
    '} | ForEach-Object {',
    '  [pscustomobject]@{ kind = "task"; name = $_.TaskName; path = $_.TaskPath; detail = (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)".Trim() }) -join "; ") }',
    '});',
    '$services = @(Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object {',
    '  $_.Name -match "nginx" -or $_.PathName -match "nginx"',
    '} | ForEach-Object {',
    '  [pscustomobject]@{ kind = "service"; name = $_.Name; detail = $_.PathName }',
    '});',
    '[pscustomobject]@{ tasks = $tasks; services = $services } | ConvertTo-Json -Depth 5 -Compress',
  ].join('\n');
}

function normalizeStartupQueryResult(value) {
  let data = value;
  if (data && typeof data === 'object' && !Array.isArray(data)
    && (typeof data.success === 'boolean' || 'stdout' in data || 'stderr' in data)) {
    if (data.success === false && !String(data.stdout ?? '').trim()) return [];
    data = String(data.stdout ?? data.output ?? '').trim();
  }
  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return [];
    try { data = JSON.parse(text); } catch { return []; }
  }
  if (Array.isArray(data)) data = { entries: data };
  if (!data || typeof data !== 'object') return [];

  const rows = [];
  const pushTask = (row) => {
    if (!row || typeof row !== 'object') return;
    const name = row.name ?? row.Name ?? row.TaskName ?? row.taskName ?? row.path ?? row.TaskPath;
    if (!name) return;
    let detail = row.detail ?? row.Detail ?? row.action ?? row.Action;
    if (!detail && Array.isArray(row.actions ?? row.Actions)) {
      detail = (row.actions ?? row.Actions)
        .map((action) => action && typeof action === 'object'
          ? `${action.Execute ?? action.execute ?? ''} ${action.Arguments ?? action.arguments ?? ''}`.trim()
          : String(action ?? '').trim())
        .filter(Boolean)
        .join('; ');
    }
    if (!detail) detail = row.Execute ?? row.execute ?? '';
    rows.push({
      kind: 'task',
      name: String(name),
      detail: String(detail ?? ''),
      ...(row.path || row.TaskPath ? { path: row.path ?? row.TaskPath } : {}),
    });
  };
  const pushService = (row) => {
    if (!row || typeof row !== 'object') return;
    const name = row.name ?? row.Name ?? row.ServiceName ?? row.serviceName;
    if (!name) return;
    const detail = row.detail ?? row.Detail ?? row.PathName ?? row.pathName ?? row.path ?? '';
    rows.push({ kind: 'service', name: String(name), detail: String(detail ?? '') });
  };
  for (const row of Array.isArray(data.tasks) ? data.tasks : []) pushTask(row);
  for (const row of Array.isArray(data.services) ? data.services : []) pushService(row);
  for (const row of Array.isArray(data.entries ?? data.rows) ? (data.entries ?? data.rows) : []) {
    if (!row || typeof row !== 'object') continue;
    const kind = String(row.kind ?? '').toLowerCase();
    if (kind === 'service') pushService(row);
    else if (kind === 'task') pushTask(row);
    else if (row.Actions || row.actions || row.TaskName || row.TaskPath || row.execute || row.Execute) pushTask(row);
    else if (row.PathName || row.pathName || row.ServiceName || row.serviceName) pushService(row);
    else if (row.name || row.Name) {
      if (/service/i.test(String(row.name ?? row.Name))) pushService(row);
      else pushTask(row);
    }
  }
  return rows;
}

async function queryStartupTaskRows(deps = {}) {
  if (Array.isArray(deps.queryStartupTasks)) return normalizeStartupQueryResult(deps.queryStartupTasks);
  if (typeof deps.queryStartupTasks === 'function') {
    return normalizeStartupQueryResult(await deps.queryStartupTasks({ deps }));
  }
  const runFile = deps.runFile ?? null;
  const runner = deps.run ?? null;
  if (process.env.EZ_TEST === '1' && !runFile && !runner) return [];
  const powershell = windowsPowerShellPath();
  if (!runFile && !runner) {
    return normalizeStartupQueryResult(await defaultRunFile(powershell, [
      '-NoProfile',
      '-Command',
      nginxStartupQueryScript(),
    ], { cwd: neutralCwd(), timeout: 20000 }));
  }
  const output = typeof runFile === 'function'
    ? await runFile(powershell, ['-NoProfile', '-Command', nginxStartupQueryScript()], { cwd: neutralCwd(), timeout: 20000 })
    : await runner(`"${powershell}" -NoProfile -Command ${JSON.stringify(nginxStartupQueryScript())}`, { cwd: neutralCwd(), timeout: 20000 });
  return normalizeStartupQueryResult(output);
}

function ownerFixText(owner, ownerName) {
  if (owner === 'service' || !ownerName) return null;
  return `nginx is running as ${ownerName}, not the Easy DevOps service. A renewal reload can fail with Access denied. Fix: turn on "nginx is managed by the service" and run the one-click owner fix (ezz nginx owner-fix, Administrator PowerShell).`;
}

/**
 * Read-only detection of the running nginx owner and every Startup entry,
 * scheduled task and service that points at nginx.
 *
 * @param {{ deps?: Object }} [options]
 * @returns {Promise<{ supported: boolean, running: boolean, pids: number[],
 *   owner: 'service'|'system'|'user'|'none', ownerName: string|null,
 *   isService: boolean, startupEntries: Array<Object>, fix: string|null }>}
 */
export async function detectNginxOwner({ deps = {} } = {}) {
  const windows = deps.isWindows ?? isWindows;
  const empty = {
    supported: false,
    running: false,
    pids: [],
    owner: 'none',
    ownerName: null,
    isService: false,
    startupEntries: [],
    fix: null,
  };
  if (!windows) return empty;

  const identity = await resolveNginxIdentity(deps);

  let processes = [];
  try {
    processes = await queryProcesses(deps);
  } catch { processes = []; }

  const pids = [];
  const classified = [];
  for (const row of processes) {
    const pid = Number(row.ProcessId ?? row.pid ?? row.processId);
    if (Number.isFinite(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
    const rawOwner = row.Owner ?? row.owner ?? row.ownerName ?? row.User ?? row.user ?? null;
    classified.push(classifyProcessOwner(rawOwner, identity));
  }

  let owner = 'none';
  let ownerName = null;
  if (classified.length > 0) {
    const pick = classified.find((entry) => entry.owner === 'user')
      ?? classified.find((entry) => entry.owner === 'system')
      ?? classified.find((entry) => entry.owner === 'service');
    owner = pick.owner;
    ownerName = pick.ownerName;
  }
  const running = classified.length > 0;
  const isService = owner === 'service';

  let startupEntries = [];
  try {
    startupEntries.push(...await scanStartupFolders(deps));
  } catch { /* detection is best effort */ }
  try {
    startupEntries.push(...await queryStartupTaskRows(deps));
  } catch { /* detection is best effort */ }
  if (Array.isArray(deps.startupEntries)) {
    for (const entry of deps.startupEntries) {
      if (entry && typeof entry === 'object') startupEntries.push(entry);
    }
  }

  const fix = running && owner !== 'service' ? ownerFixText(owner, ownerName) : null;
  return {
    supported: true,
    running,
    pids,
    owner,
    ownerName,
    isService,
    startupEntries,
    fix,
  };
}

/**
 * One-line status text (plus one line per startup entry) for status output.
 * @param {Object} owner Result of detectNginxOwner()
 * @returns {string}
 */
export function nginxOwnerStatusText(owner) {
  const lines = [];
  if (!owner || owner.running === false || owner.owner === 'none' || (!owner.running && !owner.owner)) {
    lines.push('Nginx owner: not running');
  } else if (owner.owner === 'service' || owner.isService === true) {
    const account = owner.ownerName
      || serviceAccountLabel(getServiceIdentitySync({}), 'the service account');
    lines.push(`Nginx owner: ${account}`);
  } else {
    const fix = owner.fix ? ` — ${owner.fix}` : '';
    lines.push(`Nginx owner: ${owner.ownerName ?? 'another account'} (not the service${fix})`);
  }
  if (Array.isArray(owner?.startupEntries)) {
    for (const entry of owner.startupEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const name = entry.name ?? (entry.file ? path.basename(String(entry.file)) : '') ?? '';
      lines.push(`Nginx startup entry: ${entry.kind ?? 'entry'} ${name}`.trimEnd());
    }
  }
  return lines.join('\n');
}

/**
 * True when nginx settings are active: Windows Server + the setting on.
 * Accepts injected platform flags for tests.
 */
export function serviceManagedNginx(config = loadConfig(), deps = {}) {
  const windows = deps?.isWindows ?? isWindows;
  if (!windows) return false;
  const server = deps && Object.prototype.hasOwnProperty.call(deps, 'isServerMode')
    ? (typeof deps.isServerMode === 'function' ? boolOrCall(deps.isServerMode) : Boolean(deps.isServerMode))
    : isServerMode();
  if (!server) return false;
  return config?.nginxManagedByService === true;
}

/**
 * True when the service setting starts nginx at daemon start.
 * 1.4.18: effective on its own in Windows Server mode; no longer requires
 * "nginx is managed by the service".
 */
export function startNginxWithService(config = loadConfig(), deps = {}) {
  const windows = deps?.isWindows ?? isWindows;
  if (!windows) return false;
  const server = deps && Object.prototype.hasOwnProperty.call(deps, 'isServerMode')
    ? (typeof deps.isServerMode === 'function' ? boolOrCall(deps.isServerMode) : Boolean(deps.isServerMode))
    : isServerMode();
  if (!server) return false;
  return config?.nginxStartWithService === true;
}

/** The one-time 1.4.18 notice when "Start nginx with the service" is turned on. */
export const NGINX_BOOT_START_NOTICE =
  'nginx: "Start nginx with the service" was turned on by 1.4.18 so nginx starts at boot without a sign-in (turn it off in Settings -> Service if you start nginx another way).';

function bootDecisionNow(deps) {
  try {
    if (typeof deps?.now === 'function') {
      const value = deps.now();
      if (typeof value === 'string' && value) return value;
      if (Number.isFinite(Number(value))) return new Date(Number(value)).toISOString();
    }
    if (deps?.now !== undefined) {
      if (typeof deps.now === 'string' && deps.now) return deps.now;
      if (Number.isFinite(Number(deps.now))) return new Date(Number(deps.now)).toISOString();
    }
  } catch { /* fall through */ }
  return new Date().toISOString();
}

async function bootOwnerName(deps = {}) {
  try {
    if (deps.nginxOwner && typeof deps.nginxOwner === 'object') {
      const value = deps.nginxOwner.ownerName ?? deps.nginxOwner.owner ?? deps.nginxOwner.name;
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    if (deps.owner && typeof deps.owner === 'object') {
      const value = deps.owner.ownerName ?? deps.owner.owner ?? deps.owner.name;
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    let owner = null;
    if (typeof deps.detectNginxOwner === 'function') owner = await deps.detectNginxOwner({ deps });
    else if (typeof deps.detectOwner === 'function') owner = await deps.detectOwner({ deps });
    else {
      const hasInjection = typeof deps.queryProcesses === 'function'
        || Array.isArray(deps.queryProcesses)
        || typeof deps.queryStartupTasks === 'function'
        || Array.isArray(deps.startupEntries)
        || typeof deps.runFile === 'function';
      if (process.env.EZ_TEST === '1' && !hasInjection) return null;
      owner = await detectNginxOwner({ deps: detectionDepsOf(deps) });
    }
    const name = owner?.ownerName ?? owner?.owner ?? null;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The one-time 1.4.18 decision for Windows Server: record whether "Start nginx
 * with the service" should be turned on for this install. Never throws.
 *
 * @param {{ config?: Object, deps?: Object }} [opts]
 * @returns {Promise<{ action: 'none'|'enabled'|'kept', managed?: boolean,
 *   reason?: string, notice?: string|null }>}
 */
export async function decideNginxBootStart({ config, deps = {} } = {}) {
  try {
    const cfg = config ?? (typeof deps.loadConfig === 'function' ? deps.loadConfig() : loadConfig()) ?? {};
    if (cfg.nginxBootStartDecision) return { action: 'none' };

    const at = bootDecisionNow(deps);
    let version = deps.version;
    if (!version) {
      try { version = packageVersion(); } catch { version = '0.0.0'; }
    }
    const save = typeof deps.save === 'function'
      ? deps.save
      : typeof deps.saveConfig === 'function'
        ? deps.saveConfig
        : typeof deps.writeConfig === 'function'
          ? deps.writeConfig
          : saveConfig;
    const managedOff = cfg.nginxManagedByService === true;
    const nginxDir = cfg.nginxDir ?? deps.nginxDir ?? null;
    const nginxDirText = String(nginxDir ?? '');

    const keep = async (action, reason) => {
      const decision = { at, version, action: 'kept', managed: managedOff, reason };
      await save({ ...cfg, nginxBootStartDecision: decision });
      return { action: 'kept', managed: managedOff, reason, notice: null };
    };

    if (cfg.nginxStartWithService === true) {
      return await keep('kept', 'already on');
    }

    const exists = typeof deps.exists === 'function'
      ? deps.exists
      : typeof deps.existsSync === 'function'
        ? deps.existsSync
        : (file) => { try { return fs.existsSync(file); } catch { return false; } };
    let installed = false;
    if (nginxDir) {
      try { installed = Boolean(await exists(joinWin(nginxDirText, 'nginx.exe'))) === true; } catch { installed = false; }
    }
    if (!installed) {
      // Not recorded: decided again at the next service start, so an nginx
      // installed after Easy DevOps still gets the default.
      return { action: 'none', reason: `nginx.exe not found in ${nginxDirText}` };
    }

    const detect = typeof deps.detect === 'function'
      ? () => deps.detect({ deps })
      : typeof deps.detectNginxOwner === 'function'
        ? () => deps.detectNginxOwner({ deps })
        : typeof deps.detectOwner === 'function'
          ? () => deps.detectOwner({ deps })
          : () => detectNginxOwner({ deps });
    let owner = null;
    try { owner = (await detect()) ?? {}; } catch (error) {
      // Unknown start methods: decide again at the next start rather than
      // risk a second nginx start beside a task or service.
      return { action: 'none', reason: `could not check how nginx is started: ${error?.message ?? error}` };
    }
    const entries = Array.isArray(owner?.startupEntries)
      ? owner.startupEntries.filter((entry) => entry && typeof entry === 'object')
      : [];
    const blocker = entries.find((entry) => entry.kind === 'task')
      ?? entries.find((entry) => entry.kind === 'service');
    if (blocker) {
      const name = blocker.name ?? blocker.path ?? 'unknown';
      const reason = blocker.kind === 'task'
        ? `nginx is started by scheduled task ${name}`
        : `nginx is started by Windows service ${name}`;
      return await keep('kept', reason);
    }

    const readState = typeof deps.readServiceState === 'function'
      ? deps.readServiceState
      : () => {
        if (deps.serviceState !== undefined) return deps.serviceState;
        try { return (deps.dbGet ?? dbGet)('service-state'); } catch { return null; }
      };
    let state = null;
    try { state = await readState(); } catch { state = null; }
    const managed = state?.operatorHelper?.installed === true;
    const reason = 'nginx.exe found and no scheduled task or service starts nginx';
    const decision = { at, version, action: 'enabled', managed, reason };
    const next = {
      ...cfg,
      nginxStartWithService: true,
      ...(managed ? { nginxManagedByService: true } : {}),
      nginxBootStartDecision: decision,
    };
    await save(next);
    return { action: 'enabled', managed, reason, notice: NGINX_BOOT_START_NOTICE };
  } catch (error) {
    return { action: 'none', reason: error?.message ?? String(error) };
  }
}

/**
 * Starts nginx at daemon start in Windows Server mode (1.4.18): one log line
 * for every outcome. Never throws.
 *
 * @param {{ config?: Object, deps?: Object }} [opts]
 * @returns {Promise<{ line: string, ok: boolean, action: string, error?: string }>}
 */
export async function startNginxAtBoot({ config, deps = {} } = {}) {
  const notStarted = (reason, action) => ({
    line: `nginx: not started at boot because ${reason}`,
    ok: false,
    action,
  });
  const failed = (error) => ({
    line: `nginx: failed to start at boot: ${error}`,
    ok: false,
    action: 'failed',
    error,
  });
  try {
    const cfg = config ?? (typeof deps.loadConfig === 'function' ? deps.loadConfig() : loadConfig()) ?? {};
    if (!startNginxWithService(cfg, deps)) {
      return notStarted('"Start nginx with the service" is off (Settings -> Service)', 'setting-off');
    }
    const nginxDir = cfg.nginxDir ?? deps.nginxDir ?? null;
    const nginxDirText = String(nginxDir ?? '');

    const canProbe = deps.nginxRunning !== undefined
      || typeof deps.run === 'function'
      || process.env.EZ_TEST !== '1';
    const probeRunning = async () => {
      if (!canProbe) return false;
      try { return Boolean(await probeNginxRunning(deps, nginxDir)); } catch { return false; }
    };

    if (await probeRunning()) {
      const ownerName = await bootOwnerName(deps);
      return notStarted(`already running (owner ${ownerName ?? 'unknown'})`, 'already-running');
    }

    const exists = typeof deps.exists === 'function'
      ? deps.exists
      : typeof deps.existsSync === 'function'
        ? deps.existsSync
        : (file) => { try { return fs.existsSync(file); } catch { return false; } };
    let hasExe = false;
    if (nginxDir) {
      try { hasExe = Boolean(await exists(joinWin(nginxDirText, 'nginx.exe'))) === true; } catch { hasExe = false; }
    }
    if (!hasExe) return notStarted(`nginx.exe not found in ${nginxDirText}`, 'exe-missing');

    let domains = null;
    if (Array.isArray(deps.domains)) domains = deps.domains;
    else if (Array.isArray(deps.listDomains)) domains = deps.listDomains;
    else {
      try {
        if (typeof deps.getDomains === 'function') domains = await deps.getDomains();
        else {
          const mod = await import('./domains-db.js');
          domains = mod.getDomains();
        }
      } catch { domains = []; }
    }
    if (!Array.isArray(domains) || domains.length === 0) return notStarted('no domain needs it', 'no-domains');

    if (process.env.EZ_TEST === '1' && typeof deps.run !== 'function') {
      return notStarted('test mode', 'test-mode');
    }

    const runner = typeof deps.run === 'function' ? deps.run : defaultRun;
    const sleep = typeof deps.sleep === 'function'
      ? deps.sleep
      : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    let startOutput = '';
    try {
      const started = await runner(nginxServiceStartCmd(nginxDirText), { cwd: nginxDir, timeout: 15000 });
      startOutput = firstLine(
        started?.stderr || started?.stdout || combineOutput(started ?? {}) || '',
      );
    } catch (error) {
      return failed(firstLine(error?.message ?? String(error)) || 'nginx exited right after starting');
    }

    const waitMs = Number.isFinite(deps.verifyTimeoutMs) ? Number(deps.verifyTimeoutMs) : 5000;
    const intervalMs = Number.isFinite(deps.verifyIntervalMs) && deps.verifyIntervalMs > 0
      ? Number(deps.verifyIntervalMs)
      : 250;
    let running = await probeRunning();
    let waited = 0;
    while (!running && waited < waitMs) {
      const chunk = Math.min(intervalMs, waitMs - waited);
      await sleep(chunk);
      waited += chunk;
      running = await probeRunning();
    }
    if (!running) {
      return failed(startOutput || 'nginx exited right after starting');
    }
    return { line: 'nginx: started at boot', ok: true, action: 'started' };
  } catch (error) {
    return failed(firstLine(error?.message ?? String(error)) || 'unknown error');
  }
}

/** True when this process is the service account / service process. */
export function isServiceProcess(deps = {}) {
  if (typeof deps?.isServiceProcess === 'boolean') return deps.isServiceProcess;
  if (typeof deps?.isServiceProcess === 'function') return boolOrCall(deps.isServiceProcess);
  if (deps?.account && typeof deps.account === 'object' && deps.account.serviceAccount === true) return true;
  if (deps?.underServiceManager === true) return true;
  if (typeof deps?.account === 'function') {
    try { if (deps.account()?.serviceAccount === true) return true; } catch { /* ignore */ }
  }
  try {
    if (currentAccount().serviceAccount === true) return true;
    if (deps?.account && typeof deps.account === 'object') {
      return runningUnderServiceManager({ account: deps.account }) === true;
    }
    return runningUnderServiceManager() === true;
  } catch {
    return false;
  }
}

function helperFixForCode(code, fallbackFix) {
  if (code === 'helper_not_installed') return FIX_HELPER_NOT_INSTALLED;
  if (code === 'service_unreachable') return FIX_SERVICE_UNREACHABLE;
  if (code === 'version_mismatch') return FIX_VERSION_MISMATCH;
  if (code === 'not_enabled') return fallbackFix || FIX_NOT_ENABLED;
  if (typeof fallbackFix === 'string' && fallbackFix.trim()) return fallbackFix;
  return 'Check the operator helper (ezz operator status), then try again.';
}

/**
 * Operator-side request through the operator helper pipe. The service executes
 * the nginx command under its own account.
 */
export async function requestNginxControlFromHelper(action, deps = {}) {
  let result;
  try {
    result = await (deps.requestNginxControlRaw ?? requestNginxControl)(action, {
      version: deps.version ?? packageVersion(),
      ...(deps.pipePath ? { pipePath: deps.pipePath } : {}),
      ...(Number.isFinite(deps.timeoutMs) ? { timeoutMs: deps.timeoutMs } : {}),
      ...(deps.requestDeps ? { deps: deps.requestDeps } : {}),
    });
  } catch (error) {
    result = { ok: false, code: 'service_unreachable', message: error?.message ?? String(error), output: '' };
  }
  if (!result || typeof result !== 'object') {
    return {
      ok: false,
      code: 'service_unreachable',
      output: '',
      message: 'The Easy DevOps service did not answer through the operator helper.',
      fix: FIX_SERVICE_UNREACHABLE,
    };
  }
  if (result.ok === true) {
    return {
      ok: true,
      output: typeof result.output === 'string' ? result.output : '',
      ...(result.code !== undefined ? { code: result.code } : {}),
    };
  }
  const code = result.code ?? 'command_failed';
  const message = typeof result.message === 'string' && result.message
    ? result.message
    : (typeof result.output === 'string' && result.output
      ? result.output
      : `The nginx ${String(action)} request failed.`);
  const fix = helperFixForCode(code, result.fix);
  return {
    ok: false,
    code,
    output: typeof result.output === 'string' ? result.output : '',
    message,
    fix,
  };
}

/**
 * Routes nginx control through the service when Windows Server has
 * nginxManagedByService on and this is not the service process. Returns null
 * when the caller must keep the direct 1.4.10 command.
 *
 * @param {'start'|'stop'|'restart'|'reload'|'test'} action
 * @param {{ deps?: Object }} [options]
 */
export async function runNginxControl(action, { deps = {} } = {}) {
  if (!ACTIONS.includes(action)) {
    return {
      ok: false,
      code: 'command_not_allowed',
      output: `Unknown nginx action "${String(action)}". Use one of: start, stop, restart, reload, test.`,
      message: `Unknown nginx action "${String(action)}".`,
      fix: 'Use one of: start, stop, restart, reload, test.',
      via: 'service',
    };
  }
  const windows = deps?.isWindows ?? isWindows;
  if (!windows) return null;
  const config = deps?.config ?? (typeof deps?.loadConfig === 'function' ? deps.loadConfig() : loadConfig());
  if (!serviceManagedNginx(config, deps)) return null;
  if (isServiceProcess(deps)) return null;

  const requester = typeof deps?.requestNginxControl === 'function'
    ? deps.requestNginxControl
    : ((act) => requestNginxControlFromHelper(act, deps));
  let result;
  try {
    result = await requester(action);
  } catch (error) {
    result = {
      ok: false,
      code: 'service_unreachable',
      message: error?.message ?? String(error),
      output: '',
    };
  }
  if (!result || typeof result !== 'object') {
    result = {
      ok: false,
      code: 'service_unreachable',
      message: 'The Easy DevOps service did not answer the nginx request.',
      output: '',
    };
  }
  if (result.ok === true) {
    return {
      ok: true,
      output: typeof result.output === 'string' ? result.output : '',
      via: 'service',
      ...(result.code !== undefined ? { code: result.code } : {}),
    };
  }
  const code = result.code ?? 'command_failed';
  const message = typeof result.message === 'string' && result.message
    ? result.message
    : (typeof result.output === 'string' && result.output
      ? result.output
      : `The nginx ${action} request failed.`);
  let fix = typeof result.fix === 'string' && result.fix.trim()
    ? result.fix
    : helperFixForCode(code, '');
  if (!fix) fix = helperFixForCode(code, '');
  if (code === 'helper_not_installed') fix = FIX_HELPER_NOT_INSTALLED;
  else if (code === 'service_unreachable') fix = FIX_SERVICE_UNREACHABLE;
  else if (code === 'version_mismatch') fix = FIX_VERSION_MISMATCH;
  const output = [message, fix].filter(Boolean).join(' ').trim();
  return {
    ok: false,
    output,
    via: 'service',
    code,
    message,
    fix,
  };
}

async function resolveOwnerForDiagnosis(deps = {}, owner = null) {
  if (owner !== null && owner !== undefined) return owner;
  if (deps?.owner !== undefined && deps.owner !== null) return deps.owner;
  if (deps?.nginxOwner !== undefined && deps.nginxOwner !== null) return deps.nginxOwner;
  if (typeof deps?.detectNginxOwner === 'function') {
    try { return await deps.detectNginxOwner({ deps }); } catch { return null; }
  }
  const hasInjection = typeof deps?.queryProcesses === 'function'
    || Array.isArray(deps?.queryProcesses)
    || typeof deps?.runFile === 'function'
    || typeof deps?.run === 'function';
  if (process.env.EZ_TEST === '1' && !hasInjection) return null;
  try { return await detectNginxOwner({ deps }); } catch { return null; }
}

/**
 * Resolves the best owner information available for an access-denied
 * diagnosis. Injectable; under the test guard without injected query hooks it
 * never spawns PowerShell against the real machine.
 */
export async function resolveNginxOwnerForDiagnosis({ deps = {}, owner = null } = {}) {
  if (owner !== null && owner !== undefined) return owner;
  if (deps?.owner !== undefined && deps.owner !== null) return deps.owner;
  if (deps?.nginxOwner !== undefined && deps.nginxOwner !== null) return deps.nginxOwner;
  if (typeof deps?.detectNginxOwner === 'function') {
    try { return await deps.detectNginxOwner({ deps }); } catch { return null; }
  }
  const picked = detectionDepsOf(deps);
  const hasInjection = typeof picked.queryProcesses === 'function'
    || Array.isArray(picked.queryProcesses)
    || typeof picked.runFile === 'function';
  if (process.env.EZ_TEST === '1' && !hasInjection) return null;
  try { return await detectNginxOwner({ deps: picked }); } catch { return null; }
}

/** Exported for the other core writers that need the same cause + fix. */
export async function describeNginxAccessDeniedFor(output, { deps = {}, owner = null } = {}) {
  const text = String(output ?? '');
  if (!ACCESS_DENIED_RE.test(text)) return null;
  if (DESCRIBED_RE.test(text) && /one-click owner fix/.test(text)) return text;
  let resolved = owner;
  if (resolved === null || resolved === undefined) resolved = await resolveOwnerForDiagnosis(deps, owner);
  const identity = await resolveNginxIdentity(deps);
  return describeNginxAccessDenied(text, resolved, {
    serviceAccount: identity?.account ?? null,
  });
}

function detectionDepsOf(deps = {}) {
  const picked = {};
  for (const key of [
    'isWindows', 'queryProcesses', 'queryStartupTasks', 'startupFolders',
    'startupEntries', 'fs', 'programData', 'usersRoot', 'runFile',
    'serviceIdentity', 'identityDeps',
  ]) {
    if (deps && Object.prototype.hasOwnProperty.call(deps, key)) picked[key] = deps[key];
  }
  return picked;
}

async function resolveServiceNginxOwnerForDiagnosis(deps) {
  if (deps?.owner !== undefined) return deps.owner;
  if (deps?.nginxOwner !== undefined) return deps.nginxOwner;
  if (typeof deps?.detectNginxOwner === 'function') {
    try { return await deps.detectNginxOwner({ deps }); } catch { return null; }
  }
  const picked = detectionDepsOf(deps);
  const hasInjection = typeof picked.queryProcesses === 'function'
    || Array.isArray(picked.queryProcesses)
    || typeof picked.runFile === 'function';
  if (process.env.EZ_TEST === '1' && !hasInjection) return null;
  try { return await detectNginxOwner({ deps: picked }); } catch { return null; }
}

/**
 * The service-side handler for the helper's operator-request messages.
 * Runs the fixed nginx command directly as the service account.
 *
 * @param {{ command?: string, cmd?: string, deps?: Object }} [options]
 * @returns {Promise<{ ok: boolean, output: string, code?: string }>}
 */
export async function handleServiceNginxRequest({
  command,
  cmd,
  deps = {},
} = {}) {
  const name = command ?? cmd;
  if (!OPERATOR_NGINX_COMMANDS.includes(name)) {
    const output = 'The operator helper only runs nginx-start, nginx-stop, nginx-restart, nginx-reload and nginx-test.';
    return { ok: false, code: 'command_not_allowed', output, message: output, fix: 'Use one of: nginx-start, nginx-stop, nginx-restart, nginx-reload, nginx-test.' };
  }
  const config = typeof deps?.loadConfig === 'function'
    ? deps.loadConfig()
    : (deps?.config ? deps.config : loadConfig());
  if (!serviceManagedNginx(config, deps)) {
    const output = 'nginx is not managed by the service (turn on Settings → Service → "nginx is managed by the service").';
    return { ok: false, code: 'not_enabled', output, message: output, fix: FIX_NOT_ENABLED };
  }
  const nginxDir = config?.nginxDir ?? deps?.nginxDir ?? null;
  if (!nginxDir) {
    const output = 'nginxDir is not configured; set it in Settings and try again.';
    return { ok: false, code: 'config_incomplete', output, message: output, fix: 'Set nginxDir in Settings, then try again.' };
  }
  const runner = typeof deps?.run === 'function' ? deps.run : defaultRun;
  const runDir = async (line) => runner(line, { cwd: nginxDir, timeout: 30000 });
  let result;
  let raw = '';
  let ok = false;
  try {
    if (name === 'nginx-test') {
      result = await runDir(nginxTestCmd(nginxDir));
      raw = combineOutput(result);
      ok = isNginxTestOk(result);
    } else if (name === 'nginx-reload') {
      result = await runDir(nginxServiceReloadCmd(nginxDir));
      raw = combineOutput(result);
      ok = isNginxTestOk(result) || result?.success === true;
    } else if (name === 'nginx-start') {
      result = await runDir(nginxServiceStartCmd(nginxDir));
      raw = combineOutput(result);
      ok = commandOk(result);
    } else if (name === 'nginx-stop') {
      result = await runDir(nginxServiceStopCmd(nginxDir));
      raw = combineOutput(result);
      ok = commandOk(result);
    } else if (name === 'nginx-restart') {
      const stopped = await runDir(nginxServiceStopCmd(nginxDir));
      const started = await runDir(nginxServiceStartCmd(nginxDir));
      raw = [combineOutput(stopped), combineOutput(started)].filter(Boolean).join('\n').trim();
      result = started;
      ok = commandOk(started);
    }
  } catch (error) {
    const message = error?.message ?? String(error);
    return { ok: false, code: 'command_failed', output: message };
  }

  if (ok) return { ok: true, output: raw, code: 'ok' };
  let output = raw || (result?.stdout ?? result?.stderr ?? '') || '';

  if (ACCESS_DENIED_RE.test(output) || ACCESS_DENIED_RE.test(String(result?.stderr ?? ''))) {
    const owner = await resolveServiceNginxOwnerForDiagnosis(deps);
    const rawOutput = output || String(result?.stderr ?? '');
    const described = await describeNginxAccessDeniedFor(rawOutput, { deps, owner })
      ?? describeNginxAccessDenied(rawOutput, owner);
    if (described) output = described;
  }
  return { ok: false, code: 'command_failed', output };
}

async function checkElevated(deps = {}) {
  const probe = deps?.elevated ?? deps?.isElevated ?? deps?.windowsIsElevated;
  if (typeof probe === 'boolean') return probe;
  if (typeof probe === 'function') {
    try { return Boolean(await probe()); } catch { return false; }
  }
  if (process.env.EZ_TEST === '1') return false;
  try {
    const mod = await import('./service/windowsService.js');
    return (await mod.isElevated({ run: deps?.run ?? defaultRun })) === true;
  } catch {
    return false;
  }
}

async function probeNginxRunning(deps = {}, nginxDir = null) {
  const source = deps?.nginxRunning;
  if (typeof source === 'function') {
    try {
      const value = await source(deps);
      return value === undefined || value === null ? true : Boolean(value);
    } catch {
      return true;
    }
  }
  if (source !== undefined && source !== null) return Boolean(source);
  if (typeof deps?.run === 'function') {
    try {
      const result = await deps.run(nginxIsRunningCmd(), nginxDir ? { cwd: nginxDir } : {});
      return Boolean(isNginxRunning(result));
    } catch {
      return true;
    }
  }
  if (process.env.EZ_TEST === '1') return true;
  try {
    const result = await defaultRun(nginxIsRunningCmd(), nginxDir ? { cwd: nginxDir } : {});
    return Boolean(isNginxRunning(result));
  } catch {
    return true;
  }
}

async function waitForRunningState({ deps, nginxDir, wantRunning, timeoutMs, intervalMs, sleep }) {
  const now = () => (typeof deps?.now === 'function' ? Number(deps.now()) : Date.now());
  const deadline = now() + timeoutMs;
  for (;;) {
    const running = await probeNginxRunning(deps, nginxDir);
    if (running === wantRunning) return true;
    if (now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

/**
 * One-click owner fix (Part B): stop the foreign nginx, enable the service
 * settings, start nginx as the service and verify. Any failure restores the
 * previous settings and brings nginx back the old way whenever possible.
 */
export async function fixNginxOwner({ confirm = false, deps = {} } = {}) {
  if (confirm !== true) {
    return {
      ok: false,
      code: 'needs_confirmation',
      message: 'nginx will be stopped for a few seconds while it is moved under the Easy DevOps service.',
      fix: 'Retry with confirm: true (CLI: ezz nginx owner-fix --confirm).',
    };
  }
  const load = typeof deps.loadConfig === 'function'
    ? deps.loadConfig
    : (deps.config ? () => ({ ...deps.config }) : loadConfig);
  const save = typeof deps.saveConfig === 'function'
    ? deps.saveConfig
    : typeof deps.writeConfig === 'function'
      ? deps.writeConfig
      : (next) => {
        if (deps.config) {
          Object.assign(deps.config, next);
          return next;
        }
        return saveConfig(next);
      };
  const initialConfig = load() ?? {};
  const detect = typeof deps.detectOwner === 'function'
    ? () => deps.detectOwner(deps)
    : typeof deps.detectNginxOwner === 'function'
      ? () => deps.detectNginxOwner(deps)
      : () => detectNginxOwner({ deps });
  let owner = {};
  try { owner = await detect() ?? {}; } catch { owner = {}; }

  if (owner.owner === 'service') {
    save({ ...initialConfig, nginxManagedByService: true });
    return { ok: true, enabled: true, already: true, owner };
  }

  const elevated = await checkElevated(deps);
  if (!elevated) {
    return {
      ok: false,
      code: 'elevation_required',
      needsElevation: true,
      command: 'ezz nginx owner-fix --confirm',
      shell: 'Administrator PowerShell',
      error: 'Changing the nginx owner needs an Administrator PowerShell.',
      fix: 'Run "ezz nginx owner-fix --confirm" from an Administrator PowerShell.',
    };
  }

  const runner = typeof deps.run === 'function' ? deps.run : defaultRun;
  const sleep = typeof deps.sleep === 'function'
    ? deps.sleep
    : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const nginxDir = initialConfig.nginxDir ?? deps.nginxDir ?? null;

  if (owner.running !== false) {
    try {
      await runner('taskkill /f /IM nginx.exe', nginxDir ? { cwd: nginxDir } : {});
    } catch { /* the running poll below decides */ }
    const gone = await waitForRunningState({
      deps,
      nginxDir,
      wantRunning: false,
      timeoutMs: 5000,
      intervalMs: 250,
      sleep,
    });
    if (!gone) {
      return {
        ok: false,
        restored: true,
        error: 'nginx is still running after taskkill /f /IM nginx.exe.',
        fix: 'Stop nginx from an Administrator PowerShell (taskkill /f /IM nginx.exe), then run ezz nginx owner-fix --confirm again.',
      };
    }
  }

  const previousSettings = {
    nginxManagedByService: initialConfig.nginxManagedByService === true,
    nginxStartWithService: initialConfig.nginxStartWithService === true,
  };
  const enabledConfig = { ...initialConfig, nginxManagedByService: true, nginxStartWithService: true };
  try {
    await save(enabledConfig);
  } catch (error) {
    const restoredRunning = await probeNginxRunning(deps, nginxDir);
    return {
      ok: false,
      restored: restoredRunning,
      error: `Could not save the nginx service settings: ${error?.message ?? String(error)}`,
      fix: 'Check the data directory and run ezz nginx owner-fix --confirm again.',
    };
  }

  let started;
  try {
    started = await runNginxControl('start', {
      deps: {
        ...deps,
        isWindows: deps.isWindows ?? true,
        isServerMode: deps.isServerMode ?? true,
        isServiceProcess: false,
        config: enabledConfig,
        loadConfig: () => enabledConfig,
      },
    });
  } catch (error) {
    started = { ok: false, code: 'service_unreachable', message: error?.message ?? String(error), output: '' };
  }
  if (!started) {
    started = {
      ok: false,
      code: 'service_unreachable',
      message: 'The Easy DevOps service is not connected to the operator helper.',
      output: '',
    };
  }

  let running = started.ok === true && await probeNginxRunning(deps, nginxDir);
  if (started.ok === true && running) {
    let after = {};
    try { after = await detect() ?? {}; } catch { after = {}; }
    if (after.owner === 'service') {
      return { ok: true, enabled: true, owner: after };
    }
  } else {
    let restartedService = false;
    if (deps.windowsService && typeof deps.windowsService.restart === 'function') {
      try {
        const restarted = await deps.windowsService.restart({});
        restartedService = restarted === undefined || restarted === null || restarted?.ok !== false;
      } catch { restartedService = true; }
    }
    if (restartedService) {
      running = await waitForRunningState({
        deps,
        nginxDir,
        wantRunning: true,
        timeoutMs: 20000,
        intervalMs: 500,
        sleep,
      });
      if (running) {
        let after = {};
        try { after = await detect() ?? {}; } catch { after = {}; }
        if (after.owner === 'service') {
          return { ok: true, enabled: true, owner: after };
        }
      }
    }
  }

  // Failure: put nginx back running the old way and restore the previous settings.
  let restoredRunning = false;
  try {
    await runner(nginxServiceStartCmd(nginxDir), nginxDir ? { cwd: nginxDir, timeout: 15000 } : { timeout: 15000 });
    restoredRunning = await waitForRunningState({
      deps,
      nginxDir,
      wantRunning: true,
      timeoutMs: 5000,
      intervalMs: 250,
      sleep,
    });
  } catch {
    restoredRunning = false;
  }
  try {
    await save({ ...enabledConfig, ...previousSettings });
  } catch { /* settings restore is best effort in the failure report */ }

  const reason = started.ok
    ? 'nginx is running but is not owned by the Easy DevOps service.'
    : firstLine(started.message || started.output || 'the Easy DevOps service could not be reached');
  return {
    ok: false,
    restored: restoredRunning,
    error: `Could not move nginx under the Easy DevOps service: ${reason}`,
    fix: 'Start the Easy DevOps service and the operator helper (ezz service start; ezz operator start), then run ezz nginx owner-fix --confirm again. If nginx did not come back, start it from an Administrator PowerShell.',
  };
}

function scStartTypeFromQc(text) {
  const raw = String(text ?? '');
  const match = /START_TYPE\s*:\s*\d+\s+([A-Z_]+)/i.exec(raw);
  const value = (match?.[1] ?? '').toUpperCase();
  if (value.includes('AUTO')) return 'auto';
  if (value.includes('DISABLED')) return 'disabled';
  if (value.includes('DEMAND')) return 'demand';
  return 'demand';
}

function safeFileStem(name) {
  const stem = String(name ?? 'entry').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return stem || 'entry';
}

/**
 * `schtasks.exe /Create /XML` reads the task file as UTF-16 LE with a BOM, so
 * an exported task XML must be saved that way for a later restore to register.
 */
function taskXmlBytes(raw) {
  let text = String(raw ?? '').replace(/^\uFEFF/, '').trimStart();
  const declaration = '<?xml version="1.0" encoding="UTF-16"?>';
  if (/^<\?xml[^>]*\?>/.test(text)) {
    text = text.replace(/^<\?xml[^>]*\?>/, declaration);
  } else {
    text = `${declaration}\n${text}`;
  }
  return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]);
}

/** Where cleanupNginxStartup records what it moved/disabled, for restore. */
export function startupManifestPath(dataDir) {
  return path.join(dataDir, 'nginx-backups', 'startup', 'restore-manifest.json');
}

function manifestKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.kind === 'shortcut' || entry.kind === 'script') {
    return `${entry.kind}:${String(entry.originalPath ?? '').toLowerCase()}`;
  }
  return `${entry.kind}:${String(entry.name ?? '').toLowerCase()}`;
}

function readStartupManifest(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(startupManifestPath(dataDir), 'utf8'));
    return Array.isArray(parsed?.entries) ? parsed.entries.filter((e) => e && typeof e === 'object') : [];
  } catch {
    return [];
  }
}

function writeStartupManifest(dataDir, entries) {
  const target = startupManifestPath(dataDir);
  if (entries.length === 0) {
    try { fs.rmSync(target, { force: true }); } catch { /* nothing to keep */ }
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify({ version: 1, at: new Date().toISOString(), entries }, null, 2)}\n`, 'utf8');
}

/**
 * Moves detected Startup shortcuts/scripts to the backup folder (never
 * deletes) and disables scheduled tasks / services after exporting their XML
 * or service config. Anything that fails is put back. A successful move or
 * disable is recorded in `<dataDir>/nginx-backups/startup/restore-manifest.json`
 * so `restoreNginxStartup` can put the 1.4.11 state back.
 */
export async function cleanupNginxStartup({ confirm = false, entries = null, deps = {} } = {}) {
  const list = Array.isArray(entries)
    ? entries
    : (await detectNginxOwner({ deps })).startupEntries ?? [];

  if (confirm !== true) {
    return {
      ok: false,
      code: 'needs_confirmation',
      message: 'Startup entries that start nginx will be moved to a backup folder or disabled. Nothing is deleted.',
      fix: 'Retry with confirm: true (CLI: ezz nginx startup-cleanup --confirm).',
      entries: list,
    };
  }
  const elevated = await checkElevated(deps);
  if (!elevated) {
    return {
      ok: false,
      code: 'elevation_required',
      needsElevation: true,
      command: 'ezz nginx startup-cleanup --confirm',
      shell: 'Administrator PowerShell',
      error: 'Cleaning up Startup entries, tasks and services needs an Administrator PowerShell.',
      fix: 'Run "ezz nginx startup-cleanup --confirm" from an Administrator PowerShell.',
      entries: list,
    };
  }

  const dataDir = deps.dataDir ?? getDataDir();
  const nowValue = typeof deps.now === 'function' ? deps.now() : (deps.now ?? Date.now());
  const date = new Date(nowValue).toISOString().slice(0, 10);
  const backupDir = path.join(dataDir, 'nginx-backups', 'startup', date);
  const runFile = typeof deps.runFile === 'function' ? deps.runFile : defaultRunFile;
  const fsApi = deps.fsApi ?? deps.fs ?? fs;
  const restoreSteps = [];
  const moved = [];
  const warnings = [];
  const addedKeys = [];
  const manifestPath = startupManifestPath(dataDir);
  let manifest = readStartupManifest(dataDir);

  const recordManifest = (entry) => {
    const key = manifestKey(entry);
    manifest = manifest.filter((existing) => manifestKey(existing) !== key);
    manifest.push(entry);
    addedKeys.push(key);
    writeStartupManifest(dataDir, manifest);
  };

  const failure = async (error, fix) => {
    let restored = true;
    for (const step of restoreSteps.slice().reverse()) {
      try {
        const result = await step();
        if (result === false || (result && typeof result === 'object' && result.ok === false)) restored = false;
      } catch {
        restored = false;
      }
    }
    if (restored) {
      const added = new Set(addedKeys);
      manifest = manifest.filter((entry) => !added.has(manifestKey(entry)));
      try { writeStartupManifest(dataDir, manifest); } catch { /* keeps the earlier record rather than losing it */ }
    }
    return {
      ok: false,
      restored,
      error: error?.message ?? String(error),
      fix: fix ?? 'Fix the reported problem and try again.',
      moved,
      ...(warnings.length ? { warnings } : {}),
    };
  };

  try {
    fsApi.mkdirSync(backupDir, { recursive: true });
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.kind === 'shortcut' || entry.kind === 'script') {
        const file = entry.file;
        if (!file) continue;
        const bytes = fsApi.readFileSync(file);
        const base = path.basename(file);
        let target = path.join(backupDir, base);
        if (fsApi.existsSync?.(target)) {
          target = path.join(backupDir, `${Date.now()}-${base}`);
        }
        fsApi.writeFileSync(target, bytes, { flag: 'wx' });
        const verified = fsApi.readFileSync(target);
        if (Buffer.compare(Buffer.from(verified), Buffer.from(bytes)) !== 0) {
          throw new Error(`The backup copy of ${file} did not verify; the original was left in place.`);
        }
        fsApi.unlinkSync(file);
        moved.push(file);
        restoreSteps.push(() => {
          fsApi.mkdirSync(path.dirname(file), { recursive: true });
          fsApi.writeFileSync(file, bytes);
          return true;
        });
        recordManifest({
          kind: entry.kind,
          name: base,
          originalPath: file,
          backupPath: target,
        });
      } else if (entry.kind === 'task') {
        const name = entry.name ?? entry.path;
        if (!name) continue;
        const target = path.join(backupDir, `${safeFileStem(name)}.xml`);
        const query = await runFile('schtasks.exe', ['/Query', '/TN', String(name), '/XML']);
        if (!commandOk(query)) {
          throw new Error(`Could not export the task ${name}: ${combineOutput(query) || 'schtasks /Query failed'}`);
        }
        const xml = String(query.stdout ?? query.output ?? '');
        fsApi.writeFileSync(target, taskXmlBytes(xml));
        restoreSteps.push(async () => {
          const result = await runFile('schtasks.exe', ['/Create', '/TN', String(name), '/XML', target, '/F']);
          return commandOk(result);
        });
        const change = await runFile('schtasks.exe', ['/Change', '/TN', String(name), '/DISABLE']);
        if (!commandOk(change)) {
          throw new Error(`Could not disable the task ${name}: ${combineOutput(change) || 'schtasks /Change failed'}`);
        }
        moved.push(String(name));
        recordManifest({ kind: 'task', name: String(name), backupPath: target });
      } else if (entry.kind === 'service') {
        const name = entry.name;
        if (!name) continue;
        const qcFile = path.join(backupDir, `${safeFileStem(name)}.sc.txt`);
        const query = await runFile('sc.exe', ['qc', String(name)]);
        if (!commandOk(query)) {
          throw new Error(`Could not export the service ${name}: ${combineOutput(query) || 'sc.exe qc failed'}`);
        }
        const qcText = String(query.stdout ?? query.output ?? combineOutput(query) ?? '');
        fsApi.writeFileSync(qcFile, qcText, 'utf8');
        const originalStart = scStartTypeFromQc(qcText);
        restoreSteps.push(async () => {
          const result = await runFile('sc.exe', ['config', String(name), 'start=', originalStart]);
          return commandOk(result);
        });
        const change = await runFile('sc.exe', ['config', String(name), 'start=', 'disabled']);
        if (!commandOk(change)) {
          throw new Error(`Could not disable the service ${name}: ${combineOutput(change) || 'sc.exe config failed'}`);
        }
        moved.push(String(name));
        recordManifest({ kind: 'service', name: String(name), backupPath: qcFile, originalStart });
      }
    }
  } catch (error) {
    return failure(error);
  }

  return {
    ok: true,
    moved,
    manifestPath,
    backupDir,
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * Restores the Startup entries recorded by cleanupNginxStartup (files back to
 * their Startup folders byte-verified; tasks re-created from the exported XML;
 * services back to their previous start type). Never overwrites a file the
 * user recreated with different content; failed entries remain in the manifest.
 */
export async function restoreNginxStartup({ confirm = false, dataDir: dataDirArg = null, deps = {} } = {}) {
  const dataDir = dataDirArg ?? deps.dataDir ?? getDataDir();
  const manifestPath = startupManifestPath(dataDir);

  if (confirm !== true) {
    const pending = readStartupManifest(dataDir).length;
    return {
      ok: false,
      code: 'needs_confirmation',
      message: 'The Startup entries moved by cleanup will be restored from the backup folder. Nothing is deleted.',
      fix: 'Retry with confirm: true (CLI: ezz server enable-all --undo --confirm).',
      pending,
    };
  }
  const elevated = await checkElevated(deps);
  if (!elevated) {
    return {
      ok: false,
      code: 'elevation_required',
      needsElevation: true,
      command: 'ezz server enable-all --undo --confirm',
      shell: 'Administrator PowerShell',
      error: 'Restoring Startup entries, tasks and services needs an Administrator PowerShell.',
      fix: 'Run "ezz server enable-all --undo --confirm" from an Administrator PowerShell.',
    };
  }

  const entries = readStartupManifest(dataDir);
  if (entries.length === 0) {
    return {
      ok: true,
      restored: [],
      failed: [],
      remaining: 0,
      skipped: true,
      manifestPath,
      message: 'No moved nginx Startup entries to restore.',
    };
  }

  const runFile = typeof deps.runFile === 'function' ? deps.runFile : defaultRunFile;
  const restored = [];
  const failed = [];
  const remaining = [];

  for (const entry of entries) {
    const label = entry.name ?? entry.originalPath ?? '(entry)';
    try {
      if (entry.kind === 'shortcut' || entry.kind === 'script') {
        if (!entry.originalPath || !entry.backupPath) {
          throw new Error(`The manifest entry for ${label} is incomplete.`);
        }
        if (!fs.existsSync(entry.backupPath)) {
          throw new Error(`The backup copy ${entry.backupPath} is missing.`);
        }
        const bytes = fs.readFileSync(entry.backupPath);
        if (fs.existsSync(entry.originalPath)) {
          const existing = fs.readFileSync(entry.originalPath);
          if (Buffer.compare(Buffer.from(existing), Buffer.from(bytes)) === 0) {
            restored.push(entry.originalPath);
            continue;
          }
          throw new Error(`${entry.originalPath} already exists with different content; it was not overwritten.`);
        }
        fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
        fs.writeFileSync(entry.originalPath, bytes, { flag: 'wx' });
        const written = fs.readFileSync(entry.originalPath);
        if (Buffer.compare(Buffer.from(written), Buffer.from(bytes)) !== 0) {
          throw new Error(`Restoring ${entry.originalPath} did not verify.`);
        }
        restored.push(entry.originalPath);
      } else if (entry.kind === 'task') {
        if (!entry.name || !entry.backupPath) {
          throw new Error(`The manifest entry for ${label} is incomplete.`);
        }
        if (!fs.existsSync(entry.backupPath)) {
          throw new Error(`The exported task XML ${entry.backupPath} is missing.`);
        }
        const result = await runFile('schtasks.exe', ['/Create', '/TN', String(entry.name), '/XML', entry.backupPath, '/F']);
        if (!commandOk(result)) {
          throw new Error(`Could not restore the task ${entry.name}: ${combineOutput(result) || 'schtasks /Create failed'}`);
        }
        restored.push(String(entry.name));
      } else if (entry.kind === 'service') {
        if (!entry.name || !entry.originalStart) {
          throw new Error(`The manifest entry for ${label} is incomplete.`);
        }
        const result = await runFile('sc.exe', ['config', String(entry.name), 'start=', entry.originalStart]);
        if (!commandOk(result)) {
          throw new Error(`Could not restore the service ${entry.name}: ${combineOutput(result) || 'sc.exe config failed'}`);
        }
        restored.push(String(entry.name));
      } else {
        throw new Error(`Unknown Startup entry kind: ${entry.kind}`);
      }
    } catch (error) {
      failed.push({ entry, error: error?.message ?? String(error) });
      remaining.push(entry);
    }
  }

  try { writeStartupManifest(dataDir, remaining); } catch { /* entries keep the earlier record */ }

  return {
    ok: failed.length === 0,
    restored,
    failed,
    remaining: remaining.length,
    manifestPath,
    ...(failed.length > 0 ? {
      error: `${failed.length} Startup ${failed.length === 1 ? 'entry was' : 'entries were'} not restored: ${failed[0].error}`,
      fix: 'Check the reported entry and the backup folder, fix the cause, then run ezz server enable-all --undo --confirm again.',
    } : {}),
  };
}
