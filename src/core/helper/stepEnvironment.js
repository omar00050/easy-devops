/**
 * core/helper/stepEnvironment.js
 *
 * Builds the environment a deploy step runs with through the operator helper
 * (1.4.16): the operator's full Windows environment — Machine environment +
 * the operator's user environment from the registry, the operator profile
 * folder, and the standard variables Windows tools (PowerShell, npm, pnpm,
 * robocopy) expect — then the app's own environment merged over it.
 *
 * The helper runs as the operator through an S4U scheduled task. Its inherited
 * environment can be the SYSTEM service profile and is not trusted as the
 * operator's environment. The query is one Windows PowerShell 5.1 command;
 * failure falls back to the helper's own environment with the essentials
 * filled in, never crashing the helper. Values are never logged.
 */

import os from 'node:os';
import path from 'node:path';

import { WINDOWS_SYSTEM_ROOT, windowsPowerShellPath } from '../platform.js';

const COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

function validSid(value) {
  return typeof value === 'string' && /^S-1-[0-9-]+$/.test(value.trim()) ? value.trim() : '';
}

/** One PowerShell query; prints a single JSON object describing the operator environment. */
export function operatorEnvironmentQuery(operatorSid = '') {
  const sid = validSid(operatorSid).replace(/'/g, "''");
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    "$ProgressPreference='SilentlyContinue'",
    `$sid='${sid}'`,
    '$machine=@{}',
    "try { foreach($e in [Environment]::GetEnvironmentVariables('Machine').GetEnumerator()){ $machine[[string]$e.Key]=[string]$e.Value } } catch {}",
    '$user=@{}',
    '$profileDir=$null',
    'if($sid){',
    '  try { $p=(Get-ItemProperty -Path ("HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\" + $sid) -ErrorAction Stop).ProfileImagePath; if($p){ $profileDir=[string]$p } } catch {}',
    '  try { $k=[Microsoft.Win32.Registry]::Users.OpenSubKey(($sid + "\\Environment")); if($k){ foreach($n in $k.GetValueNames()){ $user[[string]$n]=[string]$k.GetValue($n,"",[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }; $k.Close() } } catch {}',
    '}',
    'if($user.Count -eq 0){ try { foreach($e in [Environment]::GetEnvironmentVariables("User").GetEnumerator()){ $user[[string]$e.Key]=[string]$e.Value } } catch {} }',
    'if(-not $profileDir){ try { $profileDir=[Environment]::GetFolderPath("UserProfile") } catch {} }',
    '$name=""; $usid=""',
    'try { $id=[Security.Principal.WindowsIdentity]::GetCurrent(); $name=$id.Name; $usid=$id.User.Value } catch {}',
    '$out=@{ machine=$machine; user=$user; profileDir=$profileDir; identity=$name; identitySid=$usid }',
    '$out | ConvertTo-Json -Compress -Depth 4',
  ].join('\n');
}

function lowerMap(entries) {
  const map = new Map();
  for (const [name, value] of Object.entries(entries ?? {})) {
    if (typeof name !== 'string' || !name || name.includes('=') || name.includes('\0')) continue;
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.includes('\0')) continue;
    const key = name.toLowerCase();
    const previous = map.get(key);
    map.set(key, { name: previous?.name ?? name, value: text });
  }
  return map;
}

function getEntry(map, name) {
  return map.get(String(name).toLowerCase())?.value ?? null;
}

function setEntry(map, name, value) {
  if (value === undefined || value === null) return;
  const text = String(value);
  if (!text && map.has(name.toLowerCase())) return;
  map.set(name.toLowerCase(), { name: map.get(name.toLowerCase())?.name ?? name, value: text });
}

function expandValue(value, map, rounds = 4) {
  let text = String(value ?? '');
  for (let round = 0; round < rounds; round += 1) {
    const next = text.replace(/%([^%]+)%/g, (whole, name) => {
      const found = getEntry(map, name);
      return found === null ? whole : found;
    });
    if (next === text) break;
    text = next;
  }
  return text;
}

function looksLikeSystemProfile(value) {
  const text = String(value ?? '').replace(/\//g, '\\').toLowerCase();
  return text.includes('\\windows\\system32\\config\\systemprofile')
    || text.includes('\\windows\\serviceprofiles\\');
}

function splitAccount(name) {
  const text = String(name ?? '').trim();
  if (!text) return { domain: '', user: '' };
  const idx = text.indexOf('\\');
  if (idx === -1) return { domain: '', user: text.split('@')[0] };
  return { domain: text.slice(0, idx), user: text.slice(idx + 1) };
}

function appendPath(current, extra) {
  const parts = String(current ?? '').split(';').map((part) => part.trim()).filter(Boolean);
  const seen = new Set(parts.map((part) => part.toLowerCase()));
  for (const part of String(extra ?? '').split(';').map((p) => p.trim()).filter(Boolean)) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(part);
  }
  return parts.join(';');
}

/**
 * Ensures the standard Windows variables exist even when Windows omitted them
 * (1.4.12's elevated-environment lesson, applied to the helper's S4U task).
 * Exported for unit tests.
 */
export function ensureWindowsEssentials(env, { processEnv = process.env, profileDir = null, identity = null } = {}) {
  const map = lowerMap(env);
  const machineRoot = getEntry(map, 'SystemRoot') || getEntry(map, 'windir')
    || processEnv.SystemRoot || processEnv.WINDIR || WINDOWS_SYSTEM_ROOT;
  const systemRoot = machineRoot.replace(/[\\/]+$/, '') || 'C:\\Windows';
  setEntry(map, 'SystemRoot', systemRoot);
  setEntry(map, 'windir', systemRoot);
  setEntry(map, 'SystemDrive', getEntry(map, 'SystemDrive') || processEnv.SystemDrive || `${systemRoot.slice(0, 2)}`);

  const identityParts = splitAccount(identity);
  const processParts = splitAccount(processEnv.USERNAME ? `${processEnv.USERDOMAIN ?? ''}\\${processEnv.USERNAME}` : '');
  const domain = getEntry(map, 'USERDOMAIN') || identityParts.domain || processParts.domain
    || getEntry(map, 'COMPUTERNAME') || processEnv.COMPUTERNAME || os.hostname();
  const user = getEntry(map, 'USERNAME') || identityParts.user || processParts.user || processEnv.USERNAME || '';
  setEntry(map, 'USERDOMAIN', domain);
  setEntry(map, 'USERNAME', user);
  if (!getEntry(map, 'COMPUTERNAME')) setEntry(map, 'COMPUTERNAME', processEnv.COMPUTERNAME || os.hostname());

  let resolvedProfile = profileDir || getEntry(map, 'USERPROFILE');
  if (!resolvedProfile || (looksLikeSystemProfile(resolvedProfile) && identityParts.user)) {
    if (user) resolvedProfile = path.win32.join('C:\\Users', user);
    else resolvedProfile = os.homedir();
  }
  resolvedProfile = String(resolvedProfile || '').trim();
  if (resolvedProfile) {
    setEntry(map, 'USERPROFILE', resolvedProfile);
    setEntry(map, 'HOMEDRIVE', resolvedProfile.slice(0, 2));
    setEntry(map, 'HOMEPATH', resolvedProfile.slice(2) || '\\');
    const appData = getEntry(map, 'APPDATA');
    if (!appData || (looksLikeSystemProfile(appData) && !looksLikeSystemProfile(resolvedProfile))) {
      setEntry(map, 'APPDATA', path.win32.join(resolvedProfile, 'AppData', 'Roaming'));
    }
    const localAppData = getEntry(map, 'LOCALAPPDATA');
    if (!localAppData || (looksLikeSystemProfile(localAppData) && !looksLikeSystemProfile(resolvedProfile))) {
      setEntry(map, 'LOCALAPPDATA', path.win32.join(resolvedProfile, 'AppData', 'Local'));
    }
  }
  const localAppData = getEntry(map, 'LOCALAPPDATA');
  const profileIsUser = Boolean(resolvedProfile) && !looksLikeSystemProfile(resolvedProfile);
  const systemTemp = path.win32.join(systemRoot, 'Temp').toLowerCase();
  for (const name of ['TEMP', 'TMP']) {
    const current = getEntry(map, name);
    const pointsAtSystem = current
      && (looksLikeSystemProfile(current) || current.trim().toLowerCase() === systemTemp);
    if (!current || (profileIsUser && pointsAtSystem)) {
      setEntry(map, name, localAppData ? path.win32.join(localAppData, 'Temp') : path.win32.join(systemRoot, 'Temp'));
    }
  }
  setEntry(map, 'ComSpec', getEntry(map, 'ComSpec') || path.win32.join(systemRoot, 'System32', 'cmd.exe'));
  setEntry(map, 'PATHEXT', getEntry(map, 'PATHEXT') || DEFAULT_PATHEXT);

  const systemPath = [
    path.win32.join(systemRoot, 'System32'),
    systemRoot,
    path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
  ].join(';');
  let currentPath = getEntry(map, 'PATH') || getEntry(map, 'Path') || '';
  if (!currentPath.trim()) currentPath = processEnv.PATH || processEnv.Path || systemPath;
  currentPath = appendPath(currentPath, systemPath);
  setEntry(map, 'PATH', currentPath);

  const result = {};
  for (const [, entry] of map) result[entry.name] = entry.value;
  return result;
}

/**
 * Merges the PowerShell query answer into a flat Windows environment.
 * Exported for unit tests.
 */
export function environmentFromQuery(answer, { processEnv = process.env } = {}) {
  const machineEntries = answer?.machine && typeof answer.machine === 'object' ? answer.machine : {};
  const userEntries = answer?.user && typeof answer.user === 'object' ? answer.user : {};
  const merged = {};
  const set = (name, value) => {
    if (typeof name !== 'string' || !name) return;
    if (value === undefined || value === null) return;
    const text = String(value);
    if (text.includes('\0')) return;
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === name.toLowerCase() && key !== name) delete merged[key];
    }
    merged[name] = text;
  };
  for (const [name, value] of Object.entries(machineEntries)) set(name, value);

  let machinePath = '';
  for (const [name, value] of Object.entries(merged)) {
    if (name.toLowerCase() === 'path') { machinePath = value; break; }
  }
  for (const [name, value] of Object.entries(userEntries)) {
    if (name.toLowerCase() === 'path') continue;
    set(name, value);
  }
  let userPath = '';
  for (const [name, value] of Object.entries(userEntries)) {
    if (name.toLowerCase() === 'path') { userPath = String(value ?? ''); break; }
  }
  if (userPath) set('PATH', machinePath ? `${machinePath};${userPath}` : userPath);
  else if (machinePath) set('PATH', machinePath);
  for (const key of Object.keys(merged)) {
    if (key.toLowerCase() === 'path' && key !== 'PATH') {
      merged.PATH = merged[key];
      delete merged[key];
    }
  }

  const profileDir = typeof answer?.profileDir === 'string' && answer.profileDir.trim()
    ? answer.profileDir.trim()
    : null;
  const identity = typeof answer?.identity === 'string' ? answer.identity : null;
  const map = lowerMap(merged);
  if (profileDir) {
    const currentProfile = getEntry(map, 'USERPROFILE');
    if (!currentProfile || looksLikeSystemProfile(currentProfile)) setEntry(map, 'USERPROFILE', profileDir);
    const appData = getEntry(map, 'APPDATA');
    if (!appData || looksLikeSystemProfile(appData)) setEntry(map, 'APPDATA', path.win32.join(profileDir, 'AppData', 'Roaming'));
    const local = getEntry(map, 'LOCALAPPDATA');
    if (!local || looksLikeSystemProfile(local)) setEntry(map, 'LOCALAPPDATA', path.win32.join(profileDir, 'AppData', 'Local'));
  }
  const idParts = splitAccount(identity);
  if (idParts.user) {
    if (!getEntry(map, 'USERNAME')) setEntry(map, 'USERNAME', idParts.user);
    if (!getEntry(map, 'USERDOMAIN') && idParts.domain) setEntry(map, 'USERDOMAIN', idParts.domain);
  }
  for (const key of [...map.keys()]) {
    const entry = map.get(key);
    map.set(key, { name: entry.name, value: expandValue(entry.value, map) });
  }
  const expanded = {};
  for (const [, entry] of map) expanded[entry.name] = entry.value;
  return ensureWindowsEssentials(expanded, { processEnv, profileDir, identity });
}

/** Fallback when the query cannot run: the helper's own env plus the essentials. */
export function fallbackWindowsEnvironment({ processEnv = process.env } = {}) {
  return ensureWindowsEssentials(
    { ...processEnv },
    { processEnv, profileDir: processEnv.USERPROFILE ?? null, identity: null },
  );
}

function parseQueryOutput(stdout) {
  const lines = String(stdout ?? '').replace(/\r\n/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* keep looking for the JSON line */ }
  }
  return null;
}

/**
 * Collects the operator's full Windows environment. Never throws.
 *
 * @returns {Promise<{ ok: boolean, env: Object, source: 'query'|'fallback', error: string|null }>}
 */
export async function collectOperatorEnvironment({
  runFile = null,
  powershellPath = null,
  operatorSid = null,
  processEnv = process.env,
  timeoutMs = COMMAND_TIMEOUT_MS,
  cwd = null,
} = {}) {
  if (process.platform !== 'win32' || typeof runFile !== 'function') {
    return { ok: false, env: fallbackWindowsEnvironment({ processEnv }), source: 'fallback', error: 'no Windows environment query available' };
  }
  try {
    const ps = powershellPath ?? windowsPowerShellPath({ env: processEnv });
    const result = await runFile(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-Command', operatorEnvironmentQuery(operatorSid ?? ''),
    ], {
      timeout: timeoutMs,
      cwd: cwd ?? processEnv.USERPROFILE ?? os.homedir(),
      env: { ...processEnv, GIT_TERMINAL_PROMPT: '0' },
    });
    if (!result || result.success !== true) {
      return {
        ok: false,
        env: fallbackWindowsEnvironment({ processEnv }),
        source: 'fallback',
        error: `the environment query exited with code ${result?.exitCode ?? 'unknown'}`,
      };
    }
    const parsed = parseQueryOutput(result.stdout);
    if (!parsed) {
      return { ok: false, env: fallbackWindowsEnvironment({ processEnv }), source: 'fallback', error: 'the environment query returned no answer' };
    }
    return { ok: true, env: environmentFromQuery(parsed, { processEnv }), source: 'query', error: null };
  } catch (error) {
    return {
      ok: false,
      env: fallbackWindowsEnvironment({ processEnv }),
      source: 'fallback',
      error: error?.message ?? String(error),
    };
  }
}

/**
 * The operator's environment with PM2_HOME set explicitly (1.4.18).
 *
 * PM2 resolves its home from PM2_HOME, else HOME/HOMEDRIVE+HOMEPATH (never
 * USERPROFILE), so the S4U helper must pass it explicitly. An existing
 * non-empty PM2_HOME from the operator environment wins; otherwise it is the
 * operator profile's `.pm2` folder. Pure: returns a copy with one PM2_HOME
 * key (case-insensitive) and never mutates baseEnv.
 */
export function operatorPm2Environment(baseEnv = {}) {
  const map = lowerMap(baseEnv);
  const existing = getEntry(map, 'PM2_HOME');
  let pm2Home = existing !== null ? String(existing).trim() : '';
  if (!pm2Home) {
    const profile = getEntry(map, 'USERPROFILE') || '';
    pm2Home = path.win32.join(profile, '.pm2');
  }
  setEntry(map, 'PM2_HOME', pm2Home);
  const env = {};
  for (const [, entry] of map) env[entry.name] = entry.value;
  return { env, pm2Home };
}

/** Merges step env values over the operator environment (case-insensitive names like Windows). */
export function mergeStepEnvironment(baseEnv, stepEnv) {
  const result = {};
  const map = lowerMap(baseEnv);
  for (const [name, value] of Object.entries(stepEnv ?? {})) {
    if (typeof name !== 'string' || !name) continue;
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.includes('\0')) continue;
    const existingKey = name.toLowerCase();
    const displayName = map.get(existingKey)?.name ?? name;
    map.set(existingKey, { name: displayName, value: text });
  }
  for (const [, entry] of map) result[entry.name] = entry.value;
  return result;
}
