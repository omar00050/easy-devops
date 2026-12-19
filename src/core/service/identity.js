/**
 * core/service/identity.js
 *
 * One answer to "which account does the Easy DevOps service really run as?".
 *
 * 1.4.12 assumed the virtual account `NT SERVICE\EasyDevOps` (what the WinSW
 * XML asks for). On a real Windows Server the service was registered as
 * LocalSystem instead, so the daemon ran as `NT AUTHORITY\SYSTEM` while the
 * pipe host, the PM2 refusal messages and the nginx owner check all looked for
 * the virtual account. Everything that used to hard-code that name now asks
 * this module instead.
 *
 * Sources, in order:
 *   - inside the service process: its own Windows token;
 *   - outside: `Win32_Service EasyDevOps.StartName` (with its SID), then
 *     `sc.exe qc EasyDevOps` as a fallback;
 *   - finally the WinSW XML `<serviceaccount><username>` (or the default).
 *
 * `getServiceIdentity()` is async and reads live. `getServiceIdentitySync()` is
 * the cached answer for synchronous callers (runner.pm2Access); the daemon and
 * service.status() prime it. Under EZ_TEST with no injected query this module
 * never spawns anything and returns the configured account.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  isWindows,
  currentAccount,
  programDataDir,
  neutralCwd,
  windowsCurrentUserCmd,
  windowsPowerShellPath,
} from '../platform.js';
import { run as shellRun, runFile as shellRunFile } from '../shell.js';
import { SERVICE_ID, SERVICE_ACCOUNT } from './winsw.js';
import { systemTool } from './acl.js';

export const IDENTITY_CACHE_MS = 15_000;
const VIRTUAL_SID_CACHE_MS = 300_000;
const SID_SHAPE = /^S-1-\d+(?:-\d+)+$/;

const KNOWN_ACCOUNTS = new Map([
  ['localsystem', 'S-1-5-18'],
  ['system', 'S-1-5-18'],
  ['nt authority\\system', 'S-1-5-18'],
  ['localservice', 'S-1-5-19'],
  ['nt authority\\localservice', 'S-1-5-19'],
  ['nt authority\\local service', 'S-1-5-19'],
  ['networkservice', 'S-1-5-20'],
  ['nt authority\\networkservice', 'S-1-5-20'],
  ['nt authority\\network service', 'S-1-5-20'],
]);

const CANONICAL_SYSTEM = 'NT AUTHORITY\\SYSTEM';
const CANONICAL_LOCAL_SERVICE = 'NT AUTHORITY\\LOCAL SERVICE';
const CANONICAL_NETWORK_SERVICE = 'NT AUTHORITY\\NETWORK SERVICE';

function valueOrCall(value, fallback) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer ?? fallback;
  } catch {
    return fallback;
  }
}

export function isSid(value) {
  return typeof value === 'string' && SID_SHAPE.test(value.trim());
}

/** Normalizes a Win32/account spelling to a stable display name. */
export function normalizeAccountName(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  const key = raw.toLowerCase();
  if (['localsystem', 'system', 'nt authority\\system'].includes(key)) return CANONICAL_SYSTEM;
  if (['localservice', 'nt authority\\localservice', 'nt authority\\local service'].includes(key)) {
    return CANONICAL_LOCAL_SERVICE;
  }
  if (['networkservice', 'nt authority\\networkservice', 'nt authority\\network service'].includes(key)) {
    return CANONICAL_NETWORK_SERVICE;
  }
  return raw;
}

/** True when two account names describe the same Windows account. */
export function accountsEqual(a, b) {
  const left = normalizeAccountName(a);
  const right = normalizeAccountName(b);
  if (!left || !right) return false;
  return left.toLowerCase() === right.toLowerCase();
}

/** The well-known SID for LocalSystem/LocalService/NetworkService, else null. */
export function knownAccountSid(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  return KNOWN_ACCOUNTS.get(raw.toLowerCase()) ?? null;
}

function parseJsonObject(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try {
    const whole = JSON.parse(trimmed);
    if (whole && typeof whole === 'object') return whole;
  } catch { /* try lines */ }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* next line */ }
  }
  return null;
}

function psEscape(value) {
  return String(value ?? '').replace(/'/g, "''");
}

function resolveXmlPath({ deps = {} } = {}) {
  if (typeof deps.xmlPath === 'string' && deps.xmlPath) return deps.xmlPath;
  if (typeof deps.programData === 'string' && deps.programData) {
    return path.win32.join(deps.programData, 'easy-devops', 'bin', `${SERVICE_ID}.xml`);
  }
  return path.join(programDataDir(), 'bin', `${SERVICE_ID}.xml`);
}

/** Reads the configured account from the WinSW XML (no process spawn). */
export function readConfiguredAccount({ dataDir = null, deps = {} } = {}) {
  const fallback = { account: SERVICE_ACCOUNT, source: 'default', xmlPath: null };
  const testMode = process.env.EZ_TEST === '1';
  const hasExplicit = Boolean(deps.xmlPath || deps.fsApi || deps.programData);
  if (testMode && !hasExplicit && !process.env.ProgramData) return fallback;
  if (dataDir && !deps.xmlPath && !deps.programData && testMode) {
    const candidate = path.join(dataDir, 'bin', `${SERVICE_ID}.xml`);
    if (deps.fsApi?.existsSync?.(candidate)) {
      try {
        const text = String(deps.fsApi.readFileSync(candidate, 'utf8'));
        const match = /<serviceaccount>[\s\S]*?<username>([^<]+)<\/username>[\s\S]*?<\/serviceaccount>/i.exec(text);
        if (match?.[1]?.trim()) return { account: match[1].trim(), source: 'xml', xmlPath: candidate };
      } catch { /* fall through */ }
    }
  }
  const xmlPath = resolveXmlPath({ deps });
  const fsApi = deps.fsApi ?? fs;
  try {
    const text = String(fsApi.readFileSync(xmlPath, 'utf8'));
    const match = /<serviceaccount>[\s\S]*?<username>([^<]+)<\/username>[\s\S]*?<\/serviceaccount>/i.exec(text);
    if (match?.[1]?.trim()) return { account: match[1].trim(), source: 'xml', xmlPath };
  } catch { /* missing or unreadable: default */ }
  return { ...fallback, xmlPath };
}

function identityShellTools(deps = {}) {
  const testMode = process.env.EZ_TEST === '1';
  const runFile = deps.identityRunFile ?? null;
  const run = deps.identityRun ?? null;
  if (testMode && !runFile && !run) return { runFile: null, run: null };
  return {
    runFile: runFile ?? shellRunFile,
    run: run ?? shellRun,
  };
}

async function translateSidPs(name, tools) {
  if (!name || !tools.runFile) return null;
  const script = `try { (New-Object System.Security.Principal.NTAccount('${psEscape(name)}')).Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { exit 4 }`;
  try {
    const result = await tools.runFile(windowsPowerShellPath(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { cwd: neutralCwd(), timeout: 20_000 });
    const line = String(result?.stdout ?? '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? '';
    return isSid(line) ? line.trim() : null;
  } catch {
    return null;
  }
}

async function scShowsid(serviceName, tools) {
  if (!serviceName || !tools.runFile) return null;
  try {
    const result = await tools.runFile(systemTool('sc.exe'), ['showsid', serviceName], { timeout: 20_000 });
    const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
    const match = /SERVICE\s+SID\s*:\s*(S-1-5-80-\d+-\d+-\d+-\d+-\d+)/i.exec(output);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Resolves a Windows account name to its SID (no spawn under EZ_TEST unless injected). */
export async function resolveAccountSid(name, deps = {}) {
  const account = typeof name === 'string' ? name.trim() : '';
  if (!account) return null;
  const known = knownAccountSid(account);
  if (known) return known;
  if (typeof deps.resolveSid === 'function') {
    try {
      const sid = await deps.resolveSid(account);
      return isSid(sid) ? sid.trim() : null;
    } catch {
      return null;
    }
  }
  const tools = identityShellTools(deps);
  if (!tools.runFile) return null;
  const virtual = /^NT SERVICE\\(.+)$/i.exec(account);
  if (virtual) {
    const viaSc = await scShowsid(virtual[1], tools);
    if (viaSc) return viaSc;
  }
  return translateSidPs(account, tools);
}

let virtualSidCache = { value: null, at: 0 };

/** The SID of the virtual account `NT SERVICE\EasyDevOps` (the configured default). */
export async function resolveVirtualAccountSid(deps = {}) {
  if (deps.virtualAccountSid !== undefined) {
    return isSid(deps.virtualAccountSid) ? deps.virtualAccountSid.trim() : null;
  }
  if (typeof deps.resolveSid === 'function') {
    try {
      const sid = await deps.resolveSid(SERVICE_ACCOUNT);
      if (isSid(sid)) return sid.trim();
    } catch { /* fall through */ }
  }
  const tools = identityShellTools(deps);
  if (!tools.runFile) return null;
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  if (virtualSidCache.value && now - virtualSidCache.at < VIRTUAL_SID_CACHE_MS) {
    return virtualSidCache.value;
  }
  const viaSc = await scShowsid(SERVICE_ID, tools);
  const sid = viaSc ?? await translateSidPs(SERVICE_ACCOUNT, tools);
  if (sid) virtualSidCache = { value: sid, at: now };
  return sid;
}

async function queryCurrentToken(deps = {}) {
  if (typeof deps.currentToken === 'function') {
    try {
      const value = await deps.currentToken();
      if (value && typeof value === 'object' && isSid(value.sid)) {
        return { name: value.name ?? null, sid: value.sid.trim() };
      }
      return null;
    } catch {
      return null;
    }
  }
  const tools = identityShellTools(deps);
  if (!tools.run) return null;
  try {
    const result = await tools.run(windowsCurrentUserCmd(), { timeout: 20_000 });
    const line = String(result?.stdout ?? '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? '';
    const [sid, name] = line.split('|');
    if (!isSid(sid?.trim())) return null;
    return { name: name?.trim() || null, sid: sid.trim() };
  } catch {
    return null;
  }
}

function startNameScript() {
  return [
    "$ErrorActionPreference='Stop';",
    `$svc = Get-CimInstance Win32_Service -Filter "Name='${SERVICE_ID}'" -ErrorAction SilentlyContinue | Select-Object -First 1;`,
    'if ($null -eq $svc) { exit 3 };',
    '$n = [string]$svc.StartName; $sid = \'\';',
    "$alias = @{ 'LocalSystem'='S-1-5-18'; 'SYSTEM'='S-1-5-18'; 'NT AUTHORITY\\SYSTEM'='S-1-5-18'; 'LocalService'='S-1-5-19'; 'NT AUTHORITY\\LocalService'='S-1-5-19'; 'NT AUTHORITY\\LOCAL SERVICE'='S-1-5-19'; 'NetworkService'='S-1-5-20'; 'NT AUTHORITY\\NetworkService'='S-1-5-20'; 'NT AUTHORITY\\NETWORK SERVICE'='S-1-5-20' };",
    'if ($alias.ContainsKey($n)) { $sid = $alias[$n] } else { try { $sid = (New-Object System.Security.Principal.NTAccount($n)).Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $sid = \'\' } };',
    '[pscustomobject]@{ name = $n; sid = $sid } | ConvertTo-Json -Compress',
  ].join(' ');
}

async function queryWin32Service(deps = {}) {
  if (typeof deps.queryServiceAccount === 'function') {
    try {
      const value = await deps.queryServiceAccount();
      if (value && typeof value === 'object' && typeof value.name === 'string' && value.name.trim()) {
        return { name: value.name.trim(), sid: isSid(value.sid) ? value.sid.trim() : null, via: value.via ?? 'query' };
      }
      if (value === false || value === null) return null;
    } catch { /* fall through to shell */ }
  }
  const tools = identityShellTools(deps);
  if (!tools.runFile) return null;
  try {
    const result = await tools.runFile(windowsPowerShellPath(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', startNameScript(),
    ], { cwd: neutralCwd(), timeout: 20_000 });
    const parsed = parseJsonObject(result?.stdout);
    if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
      return {
        name: parsed.name.trim(),
        sid: isSid(parsed.sid) ? parsed.sid.trim() : null,
        via: 'win32_service',
      };
    }
  } catch { /* try sc qc */ }

  try {
    const result = await tools.runFile(systemTool('sc.exe'), ['qc', SERVICE_ID], { timeout: 20_000 });
    const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
    const match = /(?:SERVICE_START_NAME|START_NAME)\s*:\s*(.+)/i.exec(output);
    const name = match?.[1]?.trim();
    if (name) return { name, sid: knownAccountSid(name), via: 'sc_qc' };
  } catch { /* nothing else to ask */ }
  return null;
}

function buildIdentity({
  liveAccount,
  liveSid,
  source,
  rawAccount,
  configured,
  configuredSid,
  virtualAccountSid,
  error = null,
}) {
  const account = normalizeAccountName(liveAccount) ?? normalizeAccountName(configured?.account) ?? null;
  const configuredAccount = normalizeAccountName(configured?.account) ?? SERVICE_ACCOUNT;
  const liveSidValue = isSid(liveSid) ? liveSid.trim() : null;
  const configuredSidValue = isSid(configuredSid) ? configuredSid.trim() : null;
  const virtualSidValue = isSid(virtualAccountSid) ? virtualAccountSid.trim() : null;
  const serviceSids = [];
  for (const sid of [liveSidValue, configuredSidValue, virtualSidValue]) {
    if (sid && !serviceSids.includes(sid)) serviceSids.push(sid);
  }
  return {
    supported: true,
    ok: Boolean(account),
    account,
    sid: liveSidValue,
    source,
    rawAccount: rawAccount ?? liveAccount ?? null,
    configuredAccount,
    configuredSid: configuredSidValue,
    virtualAccountSid: virtualSidValue,
    serviceSids,
    differsFromConfigured: !accountsEqual(account, configuredAccount),
    error,
  };
}

function unsupportedIdentity() {
  return {
    supported: false,
    ok: false,
    account: null,
    sid: null,
    source: 'unsupported',
    rawAccount: null,
    configuredAccount: SERVICE_ACCOUNT,
    configuredSid: null,
    virtualAccountSid: null,
    serviceSids: [],
    differsFromConfigured: false,
    error: null,
  };
}

let cache = { key: null, at: 0, value: null };

function isInjectedDeps(deps = {}) {
  return Boolean(
    deps.serviceIdentity
    || deps.queryServiceAccount
    || deps.currentToken
    || deps.resolveSid
    || deps.identityRunFile
    || deps.identityRun
    || deps.xmlPath
    || deps.fsApi
    || typeof deps.account === 'function'
    || (deps.account && typeof deps.account === 'object')
    || deps.serviceProcess !== undefined
    || deps.underServiceManager !== undefined
    || deps.virtualAccountSid !== undefined
    || deps.now,
  );
}

function isInjectedSyncDeps(deps = {}) {
  return Boolean(
    deps.serviceIdentity
    || deps.queryServiceAccount
    || deps.currentToken
    || deps.resolveSid
    || deps.identityRunFile
    || deps.identityRun
    || deps.xmlPath
    || deps.fsApi
    || deps.serviceProcess !== undefined
    || deps.underServiceManager !== undefined
    || deps.virtualAccountSid !== undefined
    || deps.now,
  );
}

/** Drops the cached identity (install, repair, uninstall, runtime changes). */
export function invalidateServiceIdentity() {
  cache = { key: null, at: 0, value: null };
}

/**
 * The live service identity, read fresh (or from the short TTL cache).
 *
 * @param {{ dataDir?: string, fresh?: boolean, deps?: Object }} [opts]
 * @returns {Promise<Object>}
 */
export async function getServiceIdentity({ dataDir = null, fresh = false, deps = {} } = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  if (!windows) return unsupportedIdentity();

  if (deps.serviceIdentity && typeof deps.serviceIdentity === 'object') {
    const given = deps.serviceIdentity;
    if (given.account || given.supported === false) {
      return buildIdentity({
        liveAccount: given.account ?? null,
        liveSid: given.sid ?? null,
        source: given.source ?? 'injected',
        rawAccount: given.rawAccount ?? given.account ?? null,
        configured: { account: given.configuredAccount ?? SERVICE_ACCOUNT },
        configuredSid: given.configuredSid ?? null,
        virtualAccountSid: given.virtualAccountSid ?? null,
        error: given.error ?? null,
      });
    }
  }

  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const ttlMs = Number.isFinite(deps.ttlMs) ? deps.ttlMs : IDENTITY_CACHE_MS;
  const key = dataDir ?? '';
  const injected = isInjectedDeps(deps);
  if (!fresh && !injected && cache.value && (now - cache.at) < ttlMs) {
    return cache.value;
  }

  const configured = readConfiguredAccount({ dataDir, deps });
  const account = deps.account !== undefined ? deps.account : currentAccount();
  const accountUser = String(account?.user ?? '').toLowerCase();
  const inService = deps.serviceProcess !== undefined
    ? valueOrCall(deps.serviceProcess, false)
    : (account?.serviceAccount === true
      || accountUser === 'system'
      || accountUser === 'localsystem'
      || (deps.underServiceManager !== undefined && valueOrCall(deps.underServiceManager, false)));

  let liveAccount = null;
  let liveSid = null;
  let source = null;
  let rawAccount = null;
  let error = null;

  if (inService) {
    const token = await queryCurrentToken(deps);
    if (token?.sid) {
      liveAccount = token.name ?? normalizeAccountName(configured.account);
      liveSid = token.sid;
      rawAccount = token.name ?? null;
      source = 'token';
    }
  }

  if (!liveAccount) {
    const queried = await queryWin32Service(deps);
    if (queried?.name) {
      liveAccount = queried.name;
      rawAccount = queried.name;
      source = 'query';
      liveSid = queried.sid ?? await resolveAccountSid(queried.name, deps);
    }
  }

  if (!liveAccount) {
    liveAccount = configured.account;
    rawAccount = configured.account;
    source = configured.source === 'xml' ? 'configured' : 'fallback';
    liveSid = await resolveAccountSid(configured.account, deps);
    if (!liveSid) error = 'could not read the live service account or its SID';
  }

  const virtualSid = await resolveVirtualAccountSid(deps);
  const configuredSid = accountsEqual(configured.account, liveAccount)
    ? liveSid
    : (knownAccountSid(configured.account) ?? await resolveAccountSid(configured.account, deps));

  const identity = buildIdentity({
    liveAccount,
    liveSid,
    source,
    rawAccount,
    configured,
    configuredSid,
    virtualAccountSid: virtualSid,
    error,
  });

  if (!injected) {
    cache = { key, at: now, value: identity };
  }
  return identity;
}

/** The cached identity synchronously; the configured fallback when not primed. */
export function getServiceIdentitySync({ dataDir = null, deps = {} } = {}) {
  if (deps.serviceIdentity && typeof deps.serviceIdentity === 'object') {
    const given = deps.serviceIdentity;
    if (given.account || given.supported === false) {
      return buildIdentity({
        liveAccount: given.account ?? null,
        liveSid: given.sid ?? null,
        source: given.source ?? 'injected',
        rawAccount: given.rawAccount ?? given.account ?? null,
        configured: { account: given.configuredAccount ?? SERVICE_ACCOUNT },
        configuredSid: given.configuredSid ?? null,
        virtualAccountSid: given.virtualAccountSid ?? null,
      });
    }
  }
  const windows = valueOrCall(deps.isWindows, isWindows);
  if (!windows) return unsupportedIdentity();
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  if (!isInjectedSyncDeps(deps) && cache.value && (now - cache.at) < IDENTITY_CACHE_MS) {
    return cache.value;
  }
  const configured = readConfiguredAccount({ dataDir, deps });
  const liveAccount = configured.account;
  const liveSid = knownAccountSid(configured.account) ?? null;
  return buildIdentity({
    liveAccount,
    liveSid,
    source: configured.source === 'xml' ? 'configured' : 'fallback',
    rawAccount: configured.account,
    configured,
    configuredSid: liveSid,
    virtualAccountSid: accountsEqual(configured.account, SERVICE_ACCOUNT) ? liveSid : null,
  });
}

/** The account to name in a message: the live identity, never a literal. */
export function serviceAccountLabel(identity, fallback = 'the service account') {
  const account = identity?.account ?? normalizeAccountName(identity?.configuredAccount);
  return typeof account === 'string' && account.trim() ? account.trim() : fallback;
}

export { CANONICAL_SYSTEM, CANONICAL_LOCAL_SERVICE, CANONICAL_NETWORK_SERVICE, SERVICE_ACCOUNT };
