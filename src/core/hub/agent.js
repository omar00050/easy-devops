// src/core/hub/agent.js
// Persistent outbound Socket.io agent that connects Easy DevOps to the Hub SaaS.
//
// Lives in core because it is background work, not dashboard work: the daemon
// runs it when a daemon is running, and an open dashboard runs it only while
// no daemon is (see core/jobs/index.js). It was in src/dashboard/lib/ when the
// dashboard was the only long-running process.
//
// Activated when hub-link exists in SQLite.

import { io } from 'socket.io-client';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { dbGet } from '../db.js';
import { loadConfig } from '../config.js';
import { run } from '../shell.js';
import {
  getStatus,
  start as nginxStart,
  stop as nginxStop,
  restart as nginxRestart,
  test as nginxTest,
  reload as nginxReload,
  listConfigs,
  getConfig,
  saveConfig,
  previewSave,
  listConfigBackups,
  restoreConfigBackup,
  getLogs,
} from '../nginx-service.js';
import {
  catchAllStatus,
  enableCatchAll,
  disableCatchAll,
  unknownHostsSeen,
} from '../nginx-catchall.js';
import { getConfDDir } from '../nginx-conf-generator.js';
import { markReloadFailed, markReloadOk } from '../nginx-apply.js';
import { readPendingApply } from '../nginx-pending.js';
import { listUnmanagedCertificates } from '../unmanaged-certs.js';
import { helperStatus as defaultHelperStatus } from '../service/operatorHelper.js';
import { getServiceIdentity } from '../service/identity.js';
import { serverFeatureStatus, enableAllServerFeatures } from '../server-features.js';
import { rebootWarnings as defaultRebootWarnings } from '../rebootReadiness.js';
import {
  actionLogPath,
  readActionsSince,
  toActionLogPayload,
  ACTION_LOG_FILE,
} from '../actionLog.js';
import { failingRenewals, getAutoRenewState, describeCertificate } from '../cert-renewal.js';
import { publish } from '../jobs/bus.js';
import { getLastDomainHealth, probeDomains, DOMAIN_HEALTH_POLL_MS } from '../jobs/monitors.js';
import { isWindows, platformName, isDevDataDir, currentAccount, getDataDir } from '../platform.js';
import { listAllCerts, getCertExpiry } from '../cert-reader.js';
import { backgroundServiceState, primeServiceFacts } from '../service/index.js';
import { checkDrift } from '../service/versionDrift.js';
import * as runner from '../runner.js';
import { resolveProcessOwner, ownerRefusalFields } from '../pm2Owner.js';
import { loadChannels } from '../notifier.js';
import {
  getHubLink,
  getHubPermissions,
  getHubRevision,
  resolveHubOrigin,
  isAuthRejection,
  describeRejection,
  HUB_AGENT_STATUS,
} from '../hubLink.js';
import {
  PERMISSION_TREE,
  COMING_SOON_PERMISSION_IDS,
  checkCommandAllowed,
} from '../hubPermissions.js';
import { startDeployProgress, stopDeployProgress } from './deployProgress.js';
import {
  describeDeployAppsForHub,
  projectDomainForHub,
  projectRunForHub,
  projectServerInfoForHub,
} from './telemetry.js';

/** How often the agent checks the shared revision counter. */
const REVISION_POLL_MS = 3_000;

// Network retries back off from 1s up to this cap.
const RECONNECT_DELAY_MIN = 1_000;
const RECONNECT_DELAY_MAX = 60_000;

let socket = null;
let intervals = [];
let actionLogTailer = null;

// socket.io-client does NOT auto-reconnect after a server-initiated
// disconnect ("io server disconnect"), which is exactly what the hub does when
// the shared secret is rotated. We re-dial manually on our own backoff so the
// agent learns whether its credentials are still valid instead of sitting idle.
let rejoinTimer = null;
let rejoinDelay = 0;

// ─── Connection status ─────────────────────────────────────────────────────────
// Mirrors the five states in core/hubLink.js. `lastError` is a human-readable
// explanation; it never contains the shared secret.
let agentState = {
  status: HUB_AGENT_STATUS.NOT_LINKED,
  lastError: null,
  attempts: 0,
};

function setState(status, lastError = null, attempts = agentState.attempts) {
  agentState = { ...agentState, status, lastError, attempts };
  publishAgentState();
}

/**
 * Puts the agent's state on the job bus, so a dashboard in another process can
 * report it.
 *
 * The agent runs in the process that owns the jobs, which is often the daemon.
 * The dashboard's status endpoint used to read its own (empty) agent state and
 * sat on "Connecting…" for ever. Publishing on every transition means the
 * daemon's IPC channel carries the answer, and the dashboard's view follows.
 */
function publishAgentState() {
  try {
    publish('hub:agentState', getHubAgentStatus());
  } catch { /* a status listener must never break the connection */ }
}

// ─── CPU usage helper ──────────────────────────────────────────────────────────

function getCpuPercent() {
  const cpus = os.cpus();
  let totalIdle = 0;
  let totalTick = 0;
  for (const cpu of cpus) {
    for (const type of Object.keys(cpu.times)) {
      totalTick += cpu.times[type];
    }
    totalIdle += cpu.times.idle;
  }
  return Math.round((1 - totalIdle / totalTick) * 100);
}

// ─── Disk usage helper (cross-platform) ───────────────────────────────────────

async function getDiskPercent() {
  try {
    const cmd = isWindows
      ? `(Get-PSDrive C | Select-Object -ExpandProperty Used) / ((Get-PSDrive C | Select-Object -ExpandProperty Used) + (Get-PSDrive C | Select-Object -ExpandProperty Free)) * 100`
      : `df / | awk 'NR==2 {print $5}' | tr -d '%'`;
    const result = await run(cmd, { timeout: 5000 });
    return Math.round(parseFloat(result.stdout) || 0);
  } catch {
    return 0;
  }
}

// ─── Event pushers ─────────────────────────────────────────────────────────────

async function pushServerInfo({ target = socket } = {}) {
  if (!target?.connected) return;
  try {
    const { sslDir } = loadConfig();
    target.emit('server:info', projectServerInfoForHub(
      { platform: platformName, sslDir: sslDir ?? '' },
      getPermissions(),
    ));
  } catch { /* non-fatal */ }
}

/**
 * `unknownHostsSeen()` reads up to 20 MB of nginx logs. The nginx status push
 * runs every 5 s, so the scan result is cached for five minutes; turning
 * reject-unknown on or off invalidates it.
 */
const UNKNOWN_HOSTS_CACHE_MS = 5 * 60_000;
let unknownHostsCache = { key: null, at: 0, value: null };

function invalidateUnknownHostsCache() {
  unknownHostsCache = { key: null, at: 0, value: null };
}

async function defaultUnknownHostsSeen() {
  let key = 'default';
  try {
    const config = loadConfig();
    key = `${getDataDir()}|${config.nginxDir ?? ''}`;
  } catch { /* key stays generic */ }
  const now = Date.now();
  if (unknownHostsCache.value
    && unknownHostsCache.key === key
    && now - unknownHostsCache.at < UNKNOWN_HOSTS_CACHE_MS) {
    return unknownHostsCache.value;
  }
  const value = await unknownHostsSeen({ days: 7 });
  unknownHostsCache = { key, at: now, value };
  return value;
}

// ─── 1.4.11 slow probes (cached 60 s; injectable for tests) ───────────────────

const SLOW_PROBE_CACHE_MS = 60_000;
let nginxOwnerDetectionCache = { at: 0, value: null };
let operatorHelperCache = { key: null, at: 0, value: null };
let rebootReadinessCache = { key: null, at: 0, value: null };

/**
 * Adds the derived fields the Hub renders beside a detectNginxOwner() answer.
 * When the nginx-owner module is absent (or fails) every derived field stays
 * unknown/null rather than claiming the wrong owner.
 */
async function enrichNginxOwner(raw, mod = null) {
  const out = { ...raw };
  if (typeof out.managed !== 'boolean' && mod && typeof mod.serviceManagedNginx === 'function') {
    try { out.managed = mod.serviceManagedNginx() === true; } catch { /* leave undefined */ }
  }
  if (typeof out.startWithService !== 'boolean') {
    try {
      const config = loadConfig();
      if (mod && typeof mod.startNginxWithService === 'function') {
        out.startWithService = mod.startNginxWithService(config) === true;
      } else {
        out.startWithService = out.managed === true && config?.nginxStartWithService === true;
      }
    } catch { /* leave undefined */ }
  }
  if (typeof out.text !== 'string' && mod && typeof mod.nginxOwnerStatusText === 'function') {
    try {
      const text = mod.nginxOwnerStatusText(out);
      if (typeof text === 'string') out.text = text;
    } catch { /* optional helper */ }
  }
  return out;
}

/**
 * Reads the nginx owner report. `deps[injectKey]` may be an object or a
 * function returning one (sync or async); otherwise detectNginxOwner() is
 * cached per process for 60 s so a 5 s status push does not run it every time.
 * Under EZ_TEST an un-injected probe is skipped so tests never spawn anything.
 */
async function readNginxOwnerRaw({ deps = {}, injectKey, depsKey }) {
  if (deps[injectKey] !== undefined) {
    try {
      const source = deps[injectKey];
      const value = typeof source === 'function'
        ? await source({ deps: deps[depsKey] ?? {} })
        : await source;
      if (!value || typeof value !== 'object') return null;
      return await enrichNginxOwner(value, null);
    } catch {
      return null;
    }
  }
  const now = Date.now();
  if (nginxOwnerDetectionCache.value
    && now - nginxOwnerDetectionCache.at < SLOW_PROBE_CACHE_MS) {
    return nginxOwnerDetectionCache.value;
  }
  try {
    const mod = await import('../nginx-owner.js');
    if (!mod || typeof mod.detectNginxOwner !== 'function') return null;
    const raw = await mod.detectNginxOwner({ deps: deps[depsKey] ?? {} });
    if (!raw || typeof raw !== 'object') return null;
    const value = await enrichNginxOwner(raw, mod);
    nginxOwnerDetectionCache = { at: now, value };
    return value;
  } catch {
    return null;
  }
}

function projectNginxStatusOwner(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    owner: raw.owner ?? null,
    ownerName: raw.ownerName ?? null,
    isService: raw.isService === true,
    running: raw.running === true,
    startupEntries: Array.isArray(raw.startupEntries) ? raw.startupEntries : [],
    fix: raw.fix ?? null,
    managed: raw.managed === true,
  };
}

function projectServiceNginxOwner(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    managed: raw.managed === true,
    startWithService: raw.startWithService === true,
    running: raw.running === true,
    owner: raw.owner ?? null,
    ownerName: raw.ownerName ?? null,
    isService: raw.isService === true,
    startupEntries: Array.isArray(raw.startupEntries) ? raw.startupEntries : [],
    fix: raw.fix ?? null,
    text: typeof raw.text === 'string' ? raw.text : null,
  };
}

/** helperStatus({dataDir}), cached 60 s per data directory; failure → null. */
async function readOperatorHelperStatus({ deps = {}, dataDir }) {
  if (deps.helperStatus !== undefined) {
    try {
      const source = deps.helperStatus;
      const value = typeof source === 'function' ? await source({ dataDir }) : await source;
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  }
  const now = Date.now();
  if (operatorHelperCache.value !== null
    && operatorHelperCache.key === dataDir
    && now - operatorHelperCache.at < SLOW_PROBE_CACHE_MS) {
    return operatorHelperCache.value;
  }
  try {
    const value = await defaultHelperStatus({
      dataDir,
      deps: deps.helperStatusDeps ?? {},
    });
    const out = value && typeof value === 'object' ? value : null;
    operatorHelperCache = { key: dataDir, at: now, value: out };
    return out;
  } catch {
    return null;
  }
}

/**
 * Reboot readiness warnings for `service:state` (1.4.18). Uses the same
 * helper/owner facts already read for the payload and the shared
 * core/rebootReadiness.js module. `deps.rebootWarnings` replaces it in tests;
 * `deps.rebootReadinessDeps` supplies individual injected inputs.
 */
async function readRebootWarningsForState({
  deps = {}, dataDir, serviceRecord, operatorHelper, nginxOwner, bootChecks, serverMode,
}) {
  if (deps.rebootWarnings !== undefined) {
    try {
      const source = deps.rebootWarnings;
      const value = typeof source === 'function'
        ? await source({
          deps, dataDir, serviceState: serviceRecord, operatorHelper, nginxOwner, bootChecks,
        })
        : await source;
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }
  const injected = deps.rebootReadinessDeps && typeof deps.rebootReadinessDeps === 'object'
    ? deps.rebootReadinessDeps
    : null;
  let config = deps.config;
  if (!config || typeof config !== 'object') {
    try { config = loadConfig(); } catch { config = {}; }
  }
  const base = {
    dataDir,
    isWindows: deps.isWindows ?? isWindows,
    serverMode,
    config,
    serviceState: serviceRecord,
    helperInstalled: operatorHelper?.installed,
    helperRunning: operatorHelper?.running,
    serviceConnected: operatorHelper?.serviceConnected,
    nginx: nginxOwner && typeof nginxOwner === 'object' ? { ...nginxOwner } : {},
    bootChecks,
    ...(injected ?? {}),
  };
  if (!injected) {
    const bootKey = `${bootChecks?.pm2?.at ?? ''}|${bootChecks?.nginx?.at ?? ''}`;
    const key = `${dataDir ?? ''}|${bootKey}`;
    const now = Date.now();
    if (rebootReadinessCache.value !== null
      && rebootReadinessCache.key === key
      && now - rebootReadinessCache.at < SLOW_PROBE_CACHE_MS) {
      return rebootReadinessCache.value;
    }
    const value = await defaultRebootWarnings({ deps: base });
    rebootReadinessCache = { key, at: now, value };
    return value;
  }
  return await defaultRebootWarnings({ deps: base });
}

async function readPendingApplyForState({ deps = {}, dataDir }) {
  try {
    const reader = typeof deps.readPendingApply === 'function' ? deps.readPendingApply : readPendingApply;
    const value = await reader({ dataDir });
    return value && typeof value === 'object' ? value : { pending: false };
  } catch {
    return { pending: false };
  }
}

/** 'helper' when runner.pm2Access({deps}) is ok via the helper, else null. */
async function resolvePm2Via({ deps = {} } = {}) {
  try {
    const pm2Runner = deps.runner ?? runner;
    const accessFn = typeof deps.pm2Access === 'function'
      ? deps.pm2Access
      : (typeof pm2Runner?.pm2Access === 'function' ? pm2Runner.pm2Access : runner.pm2Access);
    if (typeof accessFn !== 'function') return null;
    const accessDeps = deps.pm2AccessDeps ?? deps.pm2Deps ?? {};
    const access = await accessFn({ deps: accessDeps });
    return access && access.ok === true && access.via === 'helper' ? 'helper' : null;
  } catch {
    return null;
  }
}

export async function pushNginxStatus({ target = socket, deps = {} } = {}) {
  if (!target?.connected) return;
  try {
    const readStatus = deps.getStatus ?? getStatus;
    const status = await readStatus();
    if (!target.connected) return;

    let catchAll = null;
    try {
      const readCatchAll = deps.catchAllStatus ?? catchAllStatus;
      catchAll = await readCatchAll({ version: status.version ?? null });
    } catch { catchAll = null; }

    let unknownHosts = null;
    try {
      unknownHosts = deps.unknownHostsSeen
        ? await deps.unknownHostsSeen({ days: 7 })
        : await defaultUnknownHostsSeen();
    } catch { unknownHosts = null; }

    const owner = projectNginxStatusOwner(await readNginxOwnerRaw({
      deps,
      injectKey: 'nginxOwnerStatus',
      depsKey: 'nginxOwnerDeps',
    }));

    if (!target.connected) return;
    target.emit('nginx:status', {
      running: status.running,
      version: status.version ?? null,
      // Additive 1.4.10 field: catch-all status plus the unknown hosts seen.
      rejectUnknown: {
        ...(catchAll && typeof catchAll === 'object' ? catchAll : {}),
        unknownHosts,
        // Additive 1.4.11 field (D.11): literal true once this agent supports
        // changing the setting, and whether the catch-all carries the ACME
        // challenge location.
        capabilities: {
          manage: true,
          challengePath: Boolean(catchAll?.challengePath),
        },
      },
      // Additive 1.4.11 field (Part B): who owns nginx and its startup entries.
      owner,
    });
  } catch { /* non-fatal */ }
}

async function pushResources({ target = socket } = {}) {
  if (!target?.connected) return;
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const disk = await getDiskPercent();
    if (!target.connected) return;
    target.emit('server:resources', {
      cpu: getCpuPercent(),
      ram: Math.round((1 - freeMem / totalMem) * 100),
      disk,
    });
  } catch { /* non-fatal */ }
}

async function pushDomainHealth({ target = socket } = {}) {
  if (!target?.connected) return;
  try {
    const domains = dbGet('domains') || [];

    // Real probe results, not the enabled flag. The monitors sweep every
    // minute in this same process; reuse that sweep while it is fresh, and
    // probe directly only when there is none yet (first push after a start).
    const last = getLastDomainHealth();
    const fresh = last && Date.now() - last.at < 3 * DOMAIN_HEALTH_POLL_MS;
    const results = fresh ? last.results : await probeDomains(domains.filter(d => d.enabled !== false));
    const upByName = new Map(results.map(r => [r.name, r.up]));

    // `enabled` travels separately so the Hub never has to infer it from
    // health. A disabled domain has no health to report: `up: null`.
    if (!target.connected) return;
    target.emit('domain:health', domains.map(d => {
      const enabled = d.enabled !== false;
      return { name: d.name, enabled, up: enabled ? (upByName.get(d.name) ?? null) : null };
    }));
  } catch { /* non-fatal */ }
}

/**
 * Adds the certificate state the dashboard already knows to each domain.
 *
 * This scan adds only the status and its label, never a path or certificate
 * body. Configured paths already on the domain follow projectDomainForHub(),
 * which exposes them only with nginx.config.view. A configured domain whose
 * certificate directory does not exist yet reports `not_issued`, which is what
 * the Hub needs to say "Not issued yet" instead of showing an error.
 */
export async function domainsWithCertState(
  domains,
  {
    listCertificates = listAllCerts,
    certificateStatus = getCertExpiry,
    permissions = getPermissions,
  } = {},
) {
  if (!Array.isArray(domains)) return [];

  const certByName = new Map();
  try {
    for (const cert of await listCertificates({ includeUnusable: true })) {
      certByName.set(cert.domain, cert);
    }
  } catch { /* an unreadable certificate directory is not fatal */ }

  const entries = [];
  for (const domain of domains) {
    if (!domain || typeof domain !== 'object' || Array.isArray(domain)) continue;
    const known = certByName.get(domain.name);
    let certStatus = known?.status ?? null;
    let certLabel = known?.label ?? null;

    if (!known && domain.name) {
      try {
        const info = await certificateStatus(domain.name);
        if (info.state === 'not_issued') {
          certStatus = 'not_issued';
          certLabel = 'Not issued yet';
        } else if (info.state === 'unreadable') {
          certStatus = 'unreadable';
        }
      } catch { /* no certificate information for this name */ }
    }

    entries.push({ domain, certStatus, certLabel });
  }

  // Every await is complete. Snapshot once, project and return without another
  // yield, so a revocation observed by this process cannot be followed by a
  // privileged payload built from the earlier grant.
  const current = permissions();
  const out = [];
  for (const { domain, certStatus, certLabel } of entries) {
    const next = projectDomainForHub(domain, current);
    if (!next) continue;
    if (certStatus) next.certStatus = certStatus;
    if (certLabel) next.certLabel = certLabel;
    out.push(next);
  }
  return out;
}

async function pushDomainConfigs({ target = socket } = {}) {
  if (!target?.connected) return;
  try {
    const domains = dbGet('domains') || [];
    const projected = await domainsWithCertState(domains);
    if (target.connected) target.emit('domain:configs', projected);
  } catch { /* non-fatal */ }
}

async function pushChannelsList({ target = socket } = {}) {
  if (!target?.connected) return;
  try {
    const channels = loadChannels();
    target.emit('channels:list', channels.map(ch => ({ id: ch.id, name: ch.name, type: ch.type })));
  } catch { /* non-fatal */ }
}

/** PM2 states that mean PM2 is installed on this machine. */
const PM2_INSTALLED_STATES = new Set(['available', 'empty', 'not_running']);

/**
 * Wraps a shell `run` so the one `pm2 jlist` a pm2State() cycle performs is
 * kept, and the process list can come from that same subprocess.
 *
 * `pm2State()` already reads the list when the daemon answers. Asking again for
 * the same payload would be a second `jlist` (1.4.9), which is slow on Windows
 * and pointless.
 *
 * @param {Function} runShell core/shell.js `run`
 */
function tapListing(runShell) {
  let stdout = null;
  let seen = false;
  return {
    run: async (command, options) => {
      const result = await runShell(command, options);
      if (/\sjlist\s*$/i.test(String(command ?? '').trim())) {
        seen = true;
        stdout = typeof result?.stdout === 'string' ? result.stdout : '';
      }
      return result;
    },
    listing: () => (seen ? stdout : null),
  };
}

/**
 * The app objects from a captured `pm2 jlist` buffer, or null when it cannot be
 * read. The same extraction `runner.list()` uses, so both agree on the shape.
 */
function appsFromListing(text) {
  if (typeof text !== 'string' || text === '') return null;
  const raw = runner.extractJsonArray(text);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(runner.normalizeApp) : null;
  } catch {
    return null;
  }
}

/**
 * The operator helper is optional and installed with `ezz operator install`
 * (1.4.11). Every Windows Server service-account refusal (and the `pm2.fix`
 * record shown beside it) says so, with the same sentence in both Hub commands.
 */
export const PM2_HELPER_INSTALL_NOTE = ' Install the operator helper: ezz operator install from an Administrator PowerShell (optional; see the docs).';
export const PM2_HELPER_PLANNED_NOTE = PM2_HELPER_INSTALL_NOTE;

export function withPm2HelperNote(fix, reason) {
  if (reason !== 'service_account' || typeof fix !== 'string' || !fix.trim()) return fix ?? null;
  if (/operator helper is (?:running|installed)/i.test(fix) || /ezz operator (?:restart|start)/i.test(fix)) return fix;
  if (fix.includes(PM2_HELPER_INSTALL_NOTE.trim())) return fix;
  return `${fix}${PM2_HELPER_INSTALL_NOTE}`;
}

/** The contract's PM2 record: exactly the fields the Hub renders. */
function pm2Record(state, via = null) {
  return {
    state: typeof state?.state === 'string' ? state.state : 'unavailable',
    reason: state?.reason ?? null,
    message: state?.message ?? null,
    fix: withPm2HelperNote(state?.fix, state?.reason),
    user: state?.user ?? null,
    via: via === 'helper' ? 'helper' : null,
  };
}

/**
 * The PM2 record for a read that failed outright: `unavailable` /
 * `list_failed`, with the reason and the next step. A payload must never be an
 * empty list with nothing to explain it.
 */
function pm2ReadFailure(error, via = null) {
  return pm2Record({
    state: 'unavailable',
    reason: 'list_failed',
    message: `PM2 did not answer: ${error?.message ?? 'unknown error'}`,
    fix: 'Run pm2 list on the server.',
  }, via);
}

/**
 * `pm2Installed`: true, false, or null when PM2 state is unknown.
 *
 * Null is the 1.4.9 value for "this process cannot see PM2 safely" (the
 * Windows Server service account). Reporting `false` there is what made the Hub
 * say "PM2 not installed" over a working PM2 owned by the operator.
 */
function pm2InstalledFor(state) {
  if (PM2_INSTALLED_STATES.has(state)) return true;
  if (state === 'not_installed') return false;
  return null;
}

/** `daemonRunning`: true/false, or null when PM2 state is unknown. */
function daemonRunningFor(state) {
  if (state === 'available' || state === 'empty') return true;
  if (state === 'not_running' || state === 'not_installed') return false;
  return null;
}

/**
 * One PM2 read for one payload.
 *
 * Calls `pm2State()` once — it checks the daemon's pid file before anything, so
 * this can never start a PM2 daemon — and takes the app list from the same
 * `jlist` that call ran. A service account refuses in pm2Access() first, so
 * nothing is spawned at all there.
 *
 * `deps` is the test seam: `runner`, `pm2State`, `pm2Deps` (passed to
 * pm2State), `run` (the shell `run`) and `list`.
 *
 * @returns {Promise<{ pm2: Object, apps: Array<Object> }>}
 */
async function readPm2({ deps = {} } = {}) {
  const pm2Runner = deps.runner ?? runner;
  const readState = deps.pm2State ?? pm2Runner.pm2State ?? runner.pm2State;
  const baseDeps = deps.pm2Deps ?? {};
  const shellRun = deps.run ?? run;
  const tap = tapListing(shellRun);

  const via = await resolvePm2Via({ deps });
  const state = await readState({ deps: { ...baseDeps, run: tap.run } });
  const pm2 = pm2Record(state, via);

  let apps = [];
  if (pm2.state === 'available' || pm2.state === 'empty') {
    const captured = appsFromListing(tap.listing());
    if (captured) {
      apps = captured;
    } else {
      // Only when a caller injected a pm2State that listed nothing (a test
      // seam): read the list once, here.
      const listFn = deps.list ?? pm2Runner.list ?? runner.list;
      try {
        const listed = await listFn({ run: shellRun, deps: baseDeps });
        apps = listed?.ok ? listed.apps : [];
      } catch {
        apps = [];
      }
    }
  }

  return { pm2, apps };
}

/**
 * Reports whether Easy DevOps is running as a background service.
 *
 * This is what lets the Hub say "offline means really down": if Easy DevOps
 * runs as the native service with start-on-boot arranged, an agent that stops
 * reporting is a genuine outage rather than someone having closed a terminal.
 *
 * Deliberately cheap and side-effect free: the state is a lock read and a few
 * existsSync calls, and the PM2 read never starts a PM2 daemon — so a server
 * that does not use PM2 is not given one just because it is paired with a Hub.
 *
 * 1.4.9 adds the fields the Hub needed to stop contradicting the local
 * dashboard for a Windows Server service (`runningAsService`, `version`,
 * `dataDir`, `serverMode`, `runAs`, `pm2`). Every pre-1.4.9 field keeps its name
 * and type; `enabledOnBoot`, `pm2Installed` and `versionDrift` may now be null,
 * which an old Hub reads as "unknown" rather than "false".
 *
 * The one claim that must NEVER go out wrong: a process the service manager
 * started is the registered service, so `installed` is not false there — not
 * even if a per-user path the service account cannot read said otherwise.
 *
 * @param {{ target?: Object, deps?: Object }} [opts] `deps` is the test seam.
 */
export async function pushServiceState({ target = socket, deps = {} } = {}) {
  if (!target?.connected) return;
  try {
    // The NATIVE service, not a PM2 app. This used to report a PM2
    // installation, which made "offline means really down" a much weaker
    // signal than the Hub believed: the agent lived inside the dashboard, so
    // there was nothing left to report when the dashboard closed.
    const readState = deps.serviceState ?? backgroundServiceState;
    const s = readState({ deps: deps.serviceDeps ?? {} }) ?? {};

    // A PM2 read that fails must not cost the Hub its service state: the two
    // are separate answers, and the service one is the safety-critical half.
    let pm2;
    try {
      ({ pm2 } = await readPm2({ deps }));
    } catch (error) {
      pm2 = pm2ReadFailure(error, await resolvePm2Via({ deps }));
    }

    let installed = s.installed ?? null;
    if (s.runningAsService === true && installed !== true) installed = true;

    const enabledOnBoot = installed === true
      ? s.startsAt === 'boot'
      : (installed === false ? false : null);

    const account = deps.account ?? currentAccount();
    const runsAsService = isWindows && (s.runningAsService === true || account?.serviceAccount === true);
    let runAs = account?.user ?? null;
    if (runsAsService) {
      try {
        const identity = await (deps.getServiceIdentity ?? getServiceIdentity)({
          dataDir: deps.dataDir ?? s.dataDir ?? null,
          deps: {
            isWindows: true,
            ...(deps.serviceIdentity ? { serviceIdentity: deps.serviceIdentity } : {}),
            ...(deps.identityDeps && typeof deps.identityDeps === 'object' ? deps.identityDeps : {}),
          },
        });
        runAs = identity?.account ?? runAs;
      } catch { /* keep the account name */ }
    }

    // Inside the daemon the installed CLI cannot always be read (the service
    // account has no per-user npm prefix), so drift is UNKNOWN — null, never
    // false (1.4.9).
    let versionDrift = null;
    try {
      versionDrift = (deps.checkDrift ?? checkDrift)() ?? null;
    } catch {
      versionDrift = null;
    }

    // 1.4.10 additions: renewal health, operator folder access and the boot
    // mechanism record. Every failure is unknown/null, never a false claim.
    let renewals = null;
    try {
      const list = (deps.failingRenewals ?? failingRenewals)();
      if (Array.isArray(list)) {
        renewals = {
          count: list.length,
          first: list.slice(0, 5).map((entry) => ({
            domain: entry?.domain ?? null,
            lastError: entry?.lastError ?? null,
          })),
        };
      }
    } catch { renewals = null; }

    let serviceRecord = {};
    try {
      serviceRecord = deps.readServiceState
        ? (deps.readServiceState() ?? {})
        : (dbGet('service-state') ?? {});
    } catch { serviceRecord = {}; }
    const operatorConfigAccess = projectOperatorConfigAccess(serviceRecord?.operatorConfigAccess);
    const pm2Boot = typeof serviceRecord?.pm2Boot === 'string' ? serviceRecord.pm2Boot : null;

    // ── 1.4.11 additions (additive; every failure is null/unknown) ────────
    let dataDir = deps.dataDir ?? null;
    if (dataDir === null) {
      try { dataDir = s.dataDir ?? getDataDir(); } catch { dataDir = null; }
    }
    let operatorHelper = null;
    let nginxOwner = null;
    try {
      [operatorHelper, nginxOwner] = await Promise.all([
        readOperatorHelperStatus({ deps, dataDir }),
        readNginxOwnerRaw({ deps, injectKey: 'nginxOwner', depsKey: 'nginxOwnerDeps' })
          .then((raw) => projectServiceNginxOwner(raw)),
      ]);
    } catch {
      operatorHelper = null;
      nginxOwner = null;
    }
    const pendingNginxApply = await readPendingApplyForState({ deps, dataDir });

    // 1.4.18: what will not come back after a reboot without sign-in.
    let bootChecks = null;
    try {
      bootChecks = deps.bootChecks !== undefined
        ? deps.bootChecks
        : (deps.readBootChecks ? deps.readBootChecks() : (dbGet('boot-checks') ?? null));
    } catch {
      bootChecks = null;
    }
    let rebootWarnings = [];
    try {
      rebootWarnings = await readRebootWarningsForState({
        deps,
        dataDir,
        serviceRecord,
        operatorHelper,
        nginxOwner,
        bootChecks,
        serverMode: deps.serverMode ?? (s.serverMode === true || s.mode === 'server'),
      });
    } catch {
      rebootWarnings = [];
    }

    // 1.4.12 (Part C): each Windows Server feature's state, built from the
    // helper and owner values already gathered above so no extra probe runs.
    let serverFeatures = null;
    try {
      const readFeatures = deps.serverFeatureStatus ?? serverFeatureStatus;
      const status = await readFeatures({
        dataDir,
        deps: {
          loadConfig: deps.loadConfig ?? loadConfig,
          ...(deps.isServerMode !== undefined ? { isServerMode: deps.isServerMode } : {}),
          ...(deps.serverFeatureDeps ?? {}),
        },
        helper: operatorHelper,
        owner: nginxOwner,
      });
      if (status && typeof status === 'object') {
        serverFeatures = status.supported
          ? {
            supported: true,
            needed: true,
            features: status.features ?? {},
            allOn: status.allOn === true,
            text: typeof status.text === 'string' ? status.text : '',
            capabilities: status.capabilities ?? { enableAll: true, undo: true },
          }
          : {
            supported: false,
            needed: false,
            features: {},
            allOn: false,
            text: typeof status.text === 'string' ? status.text : '',
            capabilities: { enableAll: false, undo: false },
          };
      }
    } catch { serverFeatures = null; }

    if (!target.connected) return;
    target.emit('service:state', {
      // ── pre-1.4.9 fields, unchanged names and types ──────────────────────
      installed,
      running: s.running === true,
      status: s.detail ?? null,
      mechanism: s.mechanism ?? null,
      mode: s.mode ?? null,
      startsAt: s.startsAt ?? null,
      stoppedByUser: s.stoppedByUser === true,
      jobsRunningHere: s.jobsRunningHere === true,
      enabledOnBoot,
      dev: deps.dev ?? isDevDataDir(),
      // The user's OWN PM2 installation, which is a different thing and the
      // only reason these two fields still exist.
      pm2Installed: pm2InstalledFor(pm2.state),
      // A `pm2 --version` is itself a PM2 command and would start the daemon:
      // it is never asked for from a status push (unchanged from 1.4.8).
      pm2Version: null,
      uptimeMs: s.startedAt ? Date.now() - s.startedAt : null,
      versionDrift,
      // ── 1.4.9 ────────────────────────────────────────────────────────────
      runningAsService: s.runningAsService === true,
      version: s.version ?? null,
      dataDir: s.dataDir ?? null,
      serverMode: s.serverMode === true,
      runAs,
      pm2,
      // ── 1.4.10 ───────────────────────────────────────────────────────────
      failingRenewals: renewals,
      operatorConfigAccess,
      pm2Boot,
      // ── 1.4.11 ───────────────────────────────────────────────────────────
      operatorHelper,
      nginxOwner,
      pendingNginxApply,
      rebootWarnings,
      bootChecks,
      // ── 1.4.12 (Part C) ──────────────────────────────────────────────────
      serverFeatures,
    });
  } catch { /* non-fatal */ }
}

/** Projects the recorded operator folder-access outcome to the Hub shape. */
function projectOperatorConfigAccess(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const dirs = Array.isArray(raw.dirs)
    ? raw.dirs.map((entry) => ({
      dir: entry?.dir ?? null,
      status: entry?.status ?? null,
      reason: entry?.reason ?? null,
    }))
    : [];
  return {
    ok: raw.ok === true,
    fix: raw.fix ?? null,
    dirs,
  };
}

/**
 * Reports the PM2 process list, as read-only telemetry.
 *
 * Monitoring is never gated in this project's permission catalog — a paired
 * server is a monitored server. Acting on a process is a separate matter and
 * needs process.start / process.stop / process.restart (hub:manageProcess).
 *
 * Sent on EVERY cycle — connect, the 60-second timer, and after a process
 * action — because the Hub has no way to ask for it. It is never skipped: a
 * payload the Hub cannot tell apart from "nothing to report" is what left it
 * on "Waiting for the process list…" for ever (1.4.9). When PM2 cannot be read
 * safely the payload says so in `pm2.reason` and `daemonRunning` is null.
 *
 * `readPm2()` checks the daemon's pid file first and reuses the one `jlist`, so
 * this never starts a PM2 daemon and never lists twice.
 *
 * @param {{ target?: Object, deps?: Object }} [opts] `deps` is the test seam.
 */
export async function pushProcesses({ target = socket, deps = {} } = {}) {
  if (!target?.connected) return;
  try {
    const { pm2, apps } = await readPm2({ deps });
    if (!target.connected) return;
    target.emit('processes:list', {
      daemonRunning: daemonRunningFor(pm2.state),
      apps,
      pm2,
    });
  } catch (error) {
    // Never silent, and never an empty list without a reason: the Hub would
    // otherwise keep waiting for a frame that is not coming.
    if (!target?.connected) return;
    target.emit('processes:list', {
      daemonRunning: null,
      apps: [],
      pm2: pm2ReadFailure(error, await resolvePm2Via({ deps })),
    });
  }
}

export async function pushCertExpiry({ target = socket, deps = {} } = {}) {
  if (!target?.connected) return;
  try {
    const listCerts = deps.listCerts ?? listAllCerts;
    const describe = deps.describeCertificate ?? describeCertificate;
    const readState = deps.getAutoRenewState ?? getAutoRenewState;
    const certs = await listCerts({ includeUnusable: true });
    let renewState = {};
    try {
      const raw = readState();
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) renewState = raw;
    } catch { renewState = {}; }

    const rows = await Promise.all((Array.isArray(certs) ? certs : []).map(async (c) => {
      let info = null;
      try { info = await describe(c.domain); } catch { info = null; }
      const servedRaw = info?.served;
      const served = servedRaw && typeof servedRaw === 'object'
        ? {
          notAfter: servedRaw.notAfter ?? null,
          fingerprintMatches: servedRaw.fingerprintMatches === true,
        }
        : null;
      const st = renewState?.[c.domain] ?? {};
      const failures = Number(st.failures);
      const renewal = {
        lastResult: typeof st.lastResult === 'string' ? st.lastResult : null,
        lastError: typeof st.lastError === 'string' ? st.lastError : null,
        failures: Number.isFinite(failures) ? failures : 0,
        lastAttemptAt: typeof st.lastAttemptAt === 'number' ? st.lastAttemptAt : null,
      };
      return {
        domain: c.domain,
        expiresAt: c.expiry ?? null,
        daysLeft: c.daysLeft ?? null,
        status: c.status ?? null,
        label: c.label ?? null,
        renewal,
        served,
      };
    }));

    let unmanaged = null;
    try {
      let config = {};
      try { config = loadConfig() ?? {}; } catch { config = {}; }
      const lister = deps.listUnmanaged ?? deps.listUnmanagedCertificates ?? listUnmanagedCertificates;
      const listed = await lister({ nginxDir: config.nginxDir, sslDir: config.sslDir });
      unmanaged = Array.isArray(listed) ? listed : null;
    } catch { unmanaged = null; }

    if (!target.connected) return;
    // Keep the array payload byte-for-byte compatible for old Hubs; the new
    // additive ssl:certs event carries the same rows plus the unmanaged list.
    try {
      Object.defineProperty(rows, 'unmanaged', {
        value: unmanaged, enumerable: false, configurable: true, writable: true,
      });
    } catch { /* property is best-effort on frozen test arrays */ }
    target.emit('cert:expiry', rows);
    target.emit('ssl:certs', { certs: rows, unmanaged });
  } catch { /* non-fatal */ }
}

// ─── Command handlers ──────────────────────────────────────────────────────────
//
// Every command goes through runCommand(), which performs the local permission
// check against core/hubPermissions.js and always replies with command:result.
// The local check is the real security gate: the Hub's own copy of the
// permissions is only a UI hint and is never trusted here.

function getPermissions() {
  return getHubPermissions();
}

// ─── Live command progress ────────────────────────────────────────────────────
//
// A long Hub command (a certificate request, a deployment) used to be silent
// between its dispatch and its one `command:result`, so the browser could only
// show "busy". `command:progress` fills that gap. It is deliberately small:
// a step name, a status and an optional one-line detail — never file contents,
// paths or anything a secret could hide in.
//
// At most five events leave per requestId per second. Beyond that the LAST
// event of each step is kept and sent when the window reopens, so a step's
// running → ok/failed pair cannot be lost to the throttle.

const PROGRESS_WINDOW_MS = 1_000;
const PROGRESS_MAX_PER_WINDOW = 5;
const PROGRESS_DETAIL_MAX = 300;
const PROGRESS_STATUSES = new Set(['running', 'ok', 'failed', 'skipped']);

/**
 * Builds the `onProgress(step, status, detail, domain?)` handed to a command
 * handler.
 *
 * Bound to one requestId. It is a no-op when there is no requestId (nothing to
 * correlate the event with) or when the socket is down, and it never throws:
 * progress is a convenience, and a broken listener must not fail the command
 * that is doing the real work.
 *
 * `domain` is optional and names which domain an SSL stage belongs to; it is
 * what lets renewAll show per-domain progress. Other commands omit it.
 *
 * @param {string|null} requestId
 * @returns {(step: string, status: 'running'|'ok'|'failed'|'skipped', detail?: string, domain?: string) => void}
 */
export function createCommandProgress(
  requestId,
  {
    target = socket,
    isAllowed = () => true,
    isConnected = () => Boolean(target?.connected),
    getRevision = getHubRevision,
    getServerId = () => {
      try { return getHubLink()?.serverId ?? null; } catch { return null; }
    },
    emit: deliver = (payload) => {
      if (target?.connected) target.emit('command:progress', payload);
    },
  } = {},
) {
  if (!requestId) return () => {};

  let serverId = null;
  try {
    const value = getServerId();
    if (typeof value === 'string' && value.trim()) serverId = value.trim();
  } catch { serverId = null; }

  let windowStartedAt = 0;
  let sentInWindow = 0;
  let timer = null;
  // step -> newest event held back by the throttle
  const deferred = new Map();
  const startedAtRevision = (() => {
    try {
      return getRevision();
    } catch {
      // The caller may still perform the command, but an event whose authority
      // cannot be tied to a revision must not be emitted.
      return Symbol('revision-unavailable');
    }
  })();

  const stillAuthorized = () => {
    try {
      return isAllowed() && getRevision() === startedAtRevision;
    } catch {
      return false;
    }
  };

  const emit = (payload) => {
    try {
      if (stillAuthorized()) deliver(payload);
    } catch { /* a progress event must never break the command */ }
  };

  const flush = () => {
    timer = null;
    try {
      if (!deferred.size || !stillAuthorized()) {
        deferred.clear();
        return;
      }
      const now = Date.now();
      if (now - windowStartedAt >= PROGRESS_WINDOW_MS) {
        windowStartedAt = now;
        sentInWindow = 0;
      }
      for (const [step, payload] of [...deferred]) {
        if (sentInWindow >= PROGRESS_MAX_PER_WINDOW) break;
        deferred.delete(step);
        sentInWindow += 1;
        emit(payload);
      }
      if (deferred.size) {
        timer = setTimeout(flush, Math.max(10, windowStartedAt + PROGRESS_WINDOW_MS - Date.now()));
      }
    } catch { /* never throw from a timer */ }
  };

  return function onProgress(step, status, detail, domain) {
    try {
      if (!isConnected()) return;
      if (!stillAuthorized()) return;
      if (!PROGRESS_STATUSES.has(status)) return;

      const now = Date.now();
      if (now - windowStartedAt >= PROGRESS_WINDOW_MS) {
        windowStartedAt = now;
        sentInWindow = 0;
      }

      const payload = { requestId, step: String(step), status, at: new Date().toISOString() };
      if (serverId) payload.serverId = serverId;
      if (typeof detail === 'string' && detail) {
        payload.detail = detail.length > PROGRESS_DETAIL_MAX
          ? detail.slice(0, PROGRESS_DETAIL_MAX)
          : detail;
      }
      if (typeof domain === 'string' && domain.trim()) {
        payload.domain = domain.trim();
      }

      if (sentInWindow < PROGRESS_MAX_PER_WINDOW) {
        sentInWindow += 1;
        emit(payload);
        return;
      }

      // Over the limit: remember only the newest event for this step.
      // renewAll sends the same step for several domains, so the key includes
      // the domain; otherwise one domain's stage would replace another's.
      deferred.set(`${payload.step}\u0000${payload.domain ?? ''}`, payload);
      if (!timer) {
        timer = setTimeout(flush, Math.max(10, windowStartedAt + PROGRESS_WINDOW_MS - now));
      }
    } catch { /* never throw */ }
  };
}

// ─── Local action log tail (P1) ───────────────────────────────────────────────
//
// The dashboard and the CLI record local actions in <dataDir>/action-log.jsonl.
// The agent usually runs in another process (the daemon), so it tails that file
// while connected and emits each new entry as `action:log`. On connect it
// starts at the current end of the file: history is never replayed.

export const ACTION_LOG_POLL_MS = 5_000;
export const ACTION_LOG_MAX_SEEN = 500;

/**
 * Builds a tailer for one connection. Exported so tests can drive it with a
 * fake target and a scratch data directory.
 *
 * @param {Object} [opts]
 */
export function createActionLogTailer({
  target = null,
  getTarget = () => target,
  dataDir = undefined,
  pollMs = ACTION_LOG_POLL_MS,
  readSince = readActionsSince,
  toPayload = toActionLogPayload,
  fsWatch = fs.watch,
  watch = true,
} = {}) {
  let offset = null;
  let timer = null;
  let watcher = null;
  const seen = new Set();
  const dir = () => dataDir ?? getDataDir();
  const currentTarget = () => (typeof getTarget === 'function' ? getTarget() : target) ?? target;

  const remember = (id) => {
    if (typeof id !== 'string' || !id) return false;
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > ACTION_LOG_MAX_SEEN) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    return true;
  };

  const poll = () => {
    if (offset === null) return;
    try {
      const { entries, offset: next } = readSince(offset, { dataDir: dir() });
      if (Number.isInteger(next)) offset = next;
      if (!Array.isArray(entries) || entries.length === 0) return;
      const current = currentTarget();
      for (const entry of entries) {
        if (!remember(entry?.id)) continue;
        if (!current?.connected) continue;
        try { current.emit('action:log', toPayload(entry)); } catch { /* one bad emit must not stop the tail */ }
      }
    } catch { /* a tail must never break the connection */ }
  };

  const stop = () => {
    if (timer) { clearInterval(timer); timer = null; }
    if (watcher) {
      try { watcher.close(); } catch { /* already closed */ }
      watcher = null;
    }
    offset = null;
  };

  const start = () => {
    stop();
    let size = 0;
    try { size = fs.statSync(actionLogPath(dir())).size; } catch { size = 0; }
    offset = size;
    timer = setInterval(poll, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (watch) {
      try {
        watcher = fsWatch(dir(), (_event, filename) => {
          if (filename === undefined || filename === null) { poll(); return; }
          if (String(filename).includes(ACTION_LOG_FILE)) poll();
        });
        if (typeof watcher?.on === 'function') {
          watcher.on('error', () => {
            try { watcher?.close(); } catch { /* already closed */ }
            watcher = null;
          });
        }
        if (typeof watcher?.unref === 'function') watcher.unref();
      } catch { watcher = null; }
    }
  };

  return {
    start,
    stop,
    poll,
    get offset() { return offset; },
    seenCount: () => seen.size,
  };
}

function startActionLogTailing({ target = socket } = {}) {
  stopActionLogTailing();
  try {
    actionLogTailer = createActionLogTailer({ target });
    actionLogTailer.start();
  } catch {
    actionLogTailer = null;
  }
}

function stopActionLogTailing() {
  if (!actionLogTailer) return;
  try { actionLogTailer.stop(); } catch { /* best effort */ }
  actionLogTailer = null;
}

/**
 * An Error carrying a handler's own { ok: false, ... } result as `data`, so a
 * refusal reaches the Hub with its details (the failed stage, the domains that
 * still use a certificate) instead of only a message. Handlers build that
 * result from fields meant for the Hub; nothing secret goes in it.
 *
 * @param {Object} result
 * @param {string} fallback
 */
function refusalError(result, fallback) {
  const message = typeof result?.error === 'string'
    ? result.error
    : (result?.error?.cause || fallback);
  const err = new Error(message);
  err.data = result;
  return err;
}

/** Emits the acknowledgement the Hub and its browser clients wait for. */
function sendResult(requestId, ok, { error = null, data = null } = {}, ack = null, target = socket) {
  if (!requestId) return;
  const payload = { requestId, ok, error, data };

  // A current Hub emits the command WITH a socket.io acknowledgement and
  // answers its HTTP request from it; an older one only relays
  // `command:result`, so both are sent. The ack goes first: the Hub relays a
  // `command:result` it did not consume to the browser, and answering the ack
  // before that lets the HTTP response and the live event tell the same story.
  if (typeof ack === 'function') {
    try { ack(payload); } catch { /* a stale ack must never break the handler */ }
  }

  if (target?.connected) target.emit('command:result', payload);
}

/**
 * Logs how long one command took, with its outcome and nothing else.
 *
 * The first run of a command after a Hub restart can be slow (cold imports,
 * certificate scans, a first PM2 read). Without this line that shows up only as
 * a browser timing out, with no way to tell which command was responsible.
 *
 * NEVER log the payload: it can carry environment values, config contents and
 * deploy tokens. The command name, duration and ok/error are enough.
 *
 * @param {string} command
 * @param {number} startedAt Date.now() when handling began
 * @param {boolean} ok
 */
function logCommandTiming(command, startedAt, ok) {
  console.log(`[hubAgent] ${command} ${Math.max(0, Date.now() - startedAt)}ms ${ok ? 'ok' : 'error'}`);
}

function commandVerdict(command, payload) {
  return checkCommandAllowed(command, payload, getPermissions());
}

function assertCommandStillAllowed(command, payload) {
  const verdict = commandVerdict(command, payload);
  if (!verdict.allowed) {
    const error = new Error(`Permission was revoked while the command was running: ${verdict.reason}`);
    error.code = 'HUB_PERMISSION_REVOKED';
    throw error;
  }
}

function guardSideEffect(command, payload, fn) {
  return (...args) => {
    if (!commandVerdict(command, payload).allowed) return;
    return fn(...args);
  };
}

/**
 * Runs one hub command: permission check, execution, acknowledgement.
 *
 * @param {string} command
 * @param {Object} payload  May carry a requestId added by the Hub
 * @param {(payload: Object) => Promise<Object|void>} fn
 * @param {Function|null} [ack] socket.io acknowledgement, when the Hub waits
 * @param {{target?: Object}} [options] the exact connection that dispatched it
 */
export async function runCommand(command, payload, fn, ack = null, { target = socket } = {}) {
  const commandPayload = payload ?? {};
  const requestId = commandPayload.requestId ?? null;
  const startedAt = Date.now();

  const verdict = commandVerdict(command, commandPayload);
  if (!verdict.allowed) {
    console.warn('[hubAgent] refused', command, '-', verdict.reason);
    logCommandTiming(command, startedAt, false);
    sendResult(requestId, false, { error: verdict.reason }, ack, target);
    return;
  }

  try {
    const stillAllowed = () => assertCommandStillAllowed(command, commandPayload);
    const data = await fn(commandPayload, stillAllowed, { target });
    // Recheck after the final await and immediately before the acknowledgement.
    stillAllowed();
    logCommandTiming(command, startedAt, true);
    sendResult(requestId, true, { data: data ?? null }, ack, target);
  } catch (err) {
    const current = commandVerdict(command, commandPayload);
    const message = current.allowed
      ? err.message
      : 'Permission was revoked while the command was running, so its result was withheld.';
    console.error('[hubAgent]', command, 'failed:', message);
    logCommandTiming(command, startedAt, false);
    // A handler may attach a structured refusal (refusalError above) so the
    // Hub can show it as well as the message.
    sendResult(requestId, false, {
      error: message,
      data: current.allowed ? (err.data ?? null) : null,
    }, ack, target);
  }
}

async function handleReloadNginx(payload, ack, { target = socket } = {}) {
  return runCommand('hub:reloadNginx', payload, async (_body, stillAllowed) => {
    // Reuse the dashboard's reload path instead of rebuilding the command
    // here: it resolves the nginx.exe path on Windows and uses `sudo -n`.
    const r = await nginxReload();
    stillAllowed();
    pushNginxStatus({ target });
    notifyLocalDashboard('nginx');
    if (!r?.success) throw new Error(r?.output || 'nginx reload failed');
    return { output: r.output ?? '' };
  }, ack, { target });
}

export async function handleNginxAction(
  payload,
  ack,
  {
    target = socket,
    catchAll = null,
    pushStatus = (t) => pushNginxStatus({ target: t }),
    notify = notifyLocalDashboard,
  } = {},
) {
  return runCommand('hub:nginxAction', payload, async (body, stillAllowed) => {
    const { action } = body ?? {};
    if (action === 'rejectUnknown') {
      if (typeof body?.enabled !== 'boolean') {
        throw new Error('enabled must be true or false (turn reject unknown domains on or off).');
      }
      const hasExpected = body?.expectedEnabled !== undefined && body?.expectedEnabled !== null;
      if (hasExpected && typeof body.expectedEnabled !== 'boolean') {
        throw new Error('expectedEnabled must be true, false or null.');
      }
      if (hasExpected) {
        const readCatchAll = catchAll?.status ?? catchAllStatus;
        let current;
        try {
          current = await readCatchAll();
        } catch (error) {
          throw refusalError({
            ok: false,
            code: 'status_unavailable',
            error: `Could not read the current "Reject unknown domains" state: ${error?.message ?? String(error)}`,
            fix: 'Refresh the server status and try again.',
          }, 'Could not read the current "Reject unknown domains" state.');
        }
        const currentEnabled = current?.enabled === true;
        if (currentEnabled !== body.expectedEnabled) {
          const currentView = {
            enabled: currentEnabled,
            setting: current?.setting === true,
            notice: current?.notice === true,
            mode: current?.mode ?? null,
            nginxVersion: current?.nginxVersion ?? null,
          };
          const message = 'The "Reject unknown domains" setting changed on the server since it was last read. Refresh and confirm again.';
          throw refusalError({
            ok: false,
            code: 'state_changed',
            current: currentView,
            error: message,
            fix: 'Refresh the server status, then confirm the change again.',
          }, message);
        }
      }
      const enable = catchAll?.enable ?? enableCatchAll;
      const disable = catchAll?.disable ?? disableCatchAll;
      const r = body.enabled
        ? await enable({ confirmDisableDistroDefault: body.confirmDisableDistroDefault === true })
        : await disable();
      stillAllowed();
      if (r && r.ok === false) {
        throw refusalError(r, r.fix || r.error || 'Could not update reject unknown domains.');
      }
      invalidateUnknownHostsCache();
      try { await pushStatus(target); } catch { /* status refresh is best effort */ }
      notify('nginx');
      return { action: 'rejectUnknown', ...(r && typeof r === 'object' ? r : { ok: true }) };
    }

    const actions = {
      start: nginxStart, stop: nginxStop, restart: nginxRestart, test: nginxTest,
    };
    const fn = actions[action];
    if (!fn) throw new Error(`Unknown nginx action: ${action}`);

    const r = await fn();
    stillAllowed();
    pushStatus(target);
    notify('nginx');
    if (r && r.success === false) throw new Error(r.output || `nginx ${action} failed`);
    return { action, output: r?.output ?? '' };
  }, ack, { target });
}

export async function handleGetConfigs(
  payload,
  ack,
  { list = listConfigs, read = getConfig, target = socket } = {},
) {
  return runCommand('hub:getConfigs', payload, async (_body, stillAllowed) => {
    const files = await list();
    const configs = [];
    for (const f of files) {
      try {
        const result = await read(f);
        configs.push({ name: f, content: result.content });
      } catch { configs.push({ name: f, content: '' }); }
    }
    stillAllowed();
    if (target?.connected) target.emit('nginx:configs', configs);
    return { count: configs.length };
  }, ack, { target });
}

/**
 * Decides whether a `hub:saveConfig` should also reload nginx.
 *
 * Saving and reloading are two different capabilities, and a server may grant
 * one without the other: `nginx.config.edit` lets the Hub change a file that
 * `nginx -t` accepts, while `nginx.reload` lets it affect live traffic. An
 * operator who allows editing but not reloading has said something specific,
 * so a `reload: true` from the Hub must not quietly override it.
 *
 * The save therefore always stands on its own, and a refused reload is
 * reported rather than treated as a failure — the file is written and valid
 * either way.
 *
 * Exported so the decision can be tested without nginx: it is a pure function
 * of the payload and the stored permission map.
 *
 * @param {Object} payload The command payload
 * @param {Object} permissions The granted permission map
 * @returns {{ requested: boolean, allowed: boolean, reason: string|null }}
 */
export function resolveSaveConfigReload(payload, permissions) {
  // Only an explicit `true` asks for a reload. Anything else — absent, false,
  // "true", 1 — is not a request, because a reload affects live traffic and
  // should never happen through a loose coercion.
  const requested = payload?.reload === true;
  if (!requested) return { requested: false, allowed: false, reason: null };

  const verdict = checkCommandAllowed('hub:reloadNginx', {}, permissions);
  return {
    requested: true,
    allowed: verdict.allowed,
    reason: verdict.allowed ? null : verdict.reason,
  };
}

function resolveAgentDataDir(override = null) {
  try { return override ?? getDataDir(); } catch { return override; }
}

function configFilePathFor(filename) {
  try {
    const config = loadConfig();
    if (config?.nginxDir) return path.join(getConfDDir(config.nginxDir), filename);
  } catch { /* fall back to the bare filename */ }
  return filename;
}

function warningLinesFrom(...texts) {
  const seen = [];
  for (const text of texts) {
    for (const line of String(text ?? '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/\[warn\]/i.test(trimmed) && !seen.includes(trimmed)) seen.push(trimmed);
    }
  }
  return seen;
}

export async function handleSaveConfig(
  payload,
  ack,
  {
    save = saveConfig,
    preview = previewSave,
    reload = nginxReload,
    permissions = getPermissions,
    target = socket,
    pushStatus = (t) => pushNginxStatus({ target: t }),
    pushConfigs = (t) => pushDomainConfigs({ target: t }),
    notify = notifyLocalDashboard,
    dataDir = null,
  } = {},
) {
  return runCommand('hub:saveConfig', payload, async (body, stillAllowed) => {
    const { filename, content } = body;
    if (typeof filename !== 'string' || !filename.trim()) throw new Error('filename is required');
    if (typeof content !== 'string') throw new Error('content must be a string');

    // Preview computes a unified diff and writes nothing. The outer permission
    // check already chose nginx.config.view for an explicit preview: true.
    if (body?.preview === true) {
      const p = await preview(filename, content);
      stillAllowed();
      return {
        filename,
        diff: typeof p?.diff === 'string' ? p.diff : '',
        exists: p?.exists === true,
        status: p?.status ?? null,
      };
    }

    // Decided BEFORE the write, so the answer cannot depend on anything the
    // save itself changes.
    const wanted = resolveSaveConfigReload(body, permissions());
    const markerDataDir = resolveAgentDataDir(dataDir);
    const confPath = configFilePathFor(filename);

    // saveConfig() validates the filename, keeps the write inside the nginx
    // config directory, tests with isNginxTestOk() and restores the previous
    // bytes when nginx rejects the result. `reload: false` is deliberate:
    // reloading is a separate capability, checked here, so the Hub's
    // nginx.reload permission can never be bypassed by the save.
    let r;
    try {
      r = await save(filename, content, { reload: false });
    } catch (err) {
      const rawOutput = typeof err?.reloadOutput === 'string'
        ? err.reloadOutput
        : (typeof err?.output === 'string' ? err.output : (err?.message ?? ''));
      const code = typeof err?.code === 'string' ? err.code : 'nginx_test_failed';
      if (code === 'reload_failed') {
        const output = String(rawOutput ?? '');
        try {
          markReloadFailed({ detail: output, files: [confPath], dataDir: markerDataDir });
        } catch { /* the refusal still reports the failure */ }
        const message = `Saved, but nginx did not take it - reload failed: ${output || '(no output)'}`;
        throw refusalError({
          ok: false,
          code: 'reload_failed',
          filename,
          saved: true,
          restored: err?.restored === true,
          pendingApply: true,
          output,
          error: message,
          fix: 'Check that nginx is running and reload it; the saved file is still on disk.',
        }, message);
      }
      const saved = err?.saved === true;
      const restored = err?.restored !== undefined ? err.restored === true : !saved;
      const message = err?.message || rawOutput || 'nginx rejected the config';
      throw refusalError({
        ok: false,
        code,
        filename,
        saved,
        restored,
        pendingApply: err?.pendingApply === true,
        output: String(rawOutput || message),
        error: message,
        fix: err?.fix ?? 'Fix the nginx configuration error shown above, then save again.',
      }, message);
    }
    if (!r?.success) {
      const output = String(r?.output ?? 'nginx rejected the config');
      throw refusalError({
        ok: false,
        code: typeof r?.code === 'string' ? r.code : 'nginx_test_failed',
        filename,
        saved: false,
        restored: r?.restored !== false,
        pendingApply: r?.pendingApply === true,
        output,
        error: output,
        fix: r?.fix ?? 'Fix the nginx configuration error shown above, then save again.',
      }, output);
    }

    const result = {
      filename,
      output: r.output ?? '',
      backupId: r.backupId ?? null,
      reloadRequested: wanted.requested,
      reloaded: false,
      reloadDetail: wanted.reason,
      warnings: Array.isArray(r.warnings)
        ? r.warnings
        : warningLinesFrom(r.output),
    };

    // The save can take long enough for nginx.reload to be revoked. Saving and
    // affecting live traffic are separate capabilities, so ask again at the
    // instant the second side effect is about to happen.
    const reloadStillAllowed = wanted.requested
      && wanted.allowed
      && checkCommandAllowed('hub:reloadNginx', body, permissions()).allowed;
    if (reloadStillAllowed) {
      // The config has already passed `nginx -t`, so this is the only step
      // left. A reload that fails does NOT undo the save (D.9): the tested
      // file stays on disk, a pending marker is written, and the refusal
      // reports the exact reload output.
      let reloaded;
      let reloadThrew = null;
      try {
        reloaded = await reload();
      } catch (err) {
        reloadThrew = err;
        reloaded = { success: false, output: err?.message ?? String(err) };
      }
      const reloadOk = reloadThrew === null
        && (reloaded === true || reloaded?.success === true || reloaded?.ok === true);
      if (!reloadOk) {
        const output = String(
          reloaded?.output
          ?? reloaded?.reloadOutput
          ?? reloaded?.error?.message
          ?? (typeof reloaded?.error === 'string' ? reloaded.error : '')
          ?? '',
        );
        try {
          markReloadFailed({ detail: output, files: [confPath], dataDir: markerDataDir });
        } catch { /* the refusal still reports the failure */ }
        const message = `Saved, but nginx did not take it - reload failed: ${output || '(no output)'}`;
        throw refusalError({
          ok: false,
          code: 'reload_failed',
          filename,
          saved: true,
          restored: false,
          pendingApply: true,
          output,
          error: message,
          fix: 'Check that nginx is running and reload it; the saved file is still on disk.',
        }, message);
      }
      result.reloaded = true;
      result.reloadDetail = String(reloaded?.output ?? '').trim() || 'nginx reloaded';
      const reloadWarnings = Array.isArray(reloaded?.warnings)
        ? reloaded.warnings
        : warningLinesFrom(reloaded?.output);
      for (const warning of reloadWarnings) {
        if (!result.warnings.includes(warning)) result.warnings.push(warning);
      }
      try { markReloadOk({ dataDir: markerDataDir }); } catch { /* reload succeeded */ }
    } else if (!wanted.requested) {
      result.reloadDetail = 'no reload was requested; the new config takes effect on the next reload';
    }

    stillAllowed();
    pushStatus(target);
    pushConfigs(target);
    notify('nginx');
    return result;
  }, ack, { target });
}

// ─── Config backups ───────────────────────────────────────────────────────────

export async function handleConfigBackup(
  payload,
  ack,
  {
    list = listConfigBackups,
    restore = restoreConfigBackup,
    target = socket,
    pushStatus = (t) => pushNginxStatus({ target: t }),
    pushConfigs = (t) => pushDomainConfigs({ target: t }),
    notify = notifyLocalDashboard,
    dataDir = null,
  } = {},
) {
  return runCommand('hub:configBackup', payload, async (body, stillAllowed) => {
    const { action, filename } = body ?? {};
    if (typeof filename !== 'string' || !filename.trim()) throw new Error('filename is required');

    if (action === 'list') {
      const backups = await list(filename);
      stillAllowed();
      // The backup store's `path` is a server-local absolute path; the Hub
      // needs the id and metadata, never the path.
      return {
        filename,
        backups: (Array.isArray(backups) ? backups : []).map((entry) => ({
          id: entry?.id ?? null,
          reason: entry?.reason ?? null,
          at: entry?.at ?? null,
          size: entry?.size ?? null,
          sha256: entry?.sha256 ?? null,
        })),
      };
    }

    if (action === 'restore') {
      if (typeof body.id !== 'string' || !body.id.trim()) throw new Error('id is required');
      const id = body.id.trim();
      const markerDataDir = resolveAgentDataDir(dataDir);
      const confPath = configFilePathFor(filename);
      // restoreConfigBackup() backs up the current file, writes the exact
      // bytes, runs nginx -t and reloads. D.9: a failed test restores the
      // previous bytes; a passed test whose reload fails keeps the restored
      // file, writes the pending marker and refuses with reload_failed.
      let r;
      try {
        r = await restore(filename, id);
      } catch (err) {
        const code = typeof err?.code === 'string' ? err.code : 'nginx_test_failed';
        const rawOutput = typeof err?.reloadOutput === 'string'
          ? err.reloadOutput
          : (typeof err?.output === 'string' ? err.output : (err?.message ?? ''));
        const output = String(rawOutput ?? '');
        if (code === 'reload_failed') {
          try {
            markReloadFailed({ detail: output, files: [confPath], dataDir: markerDataDir });
          } catch { /* the refusal still reports the failure */ }
          const message = `Saved, but nginx did not take it - reload failed: ${output || '(no output)'}`;
          throw refusalError({
            ok: false,
            filename,
            id,
            code: 'reload_failed',
            saved: true,
            restored: err?.restored === true,
            pendingApply: true,
            output,
            error: message,
            fix: 'Check that nginx is running and reload it; the restored file is still on disk.',
          }, message);
        }
        const saved = err?.saved === true;
        const restored = err?.restored !== undefined ? err.restored === true : !saved;
        const message = err?.message || output || 'nginx rejected the restored config';
        throw refusalError({
          ok: false,
          filename,
          id,
          code,
          saved,
          restored,
          pendingApply: err?.pendingApply === true,
          output: output || message,
          error: message,
          fix: err?.fix ?? 'Choose a different backup or fix the config file by hand.',
        }, message);
      }
      if (r && r.success === false) {
        const output = String(r.output || 'nginx rejected the restored config');
        throw refusalError({
          ok: false,
          filename,
          id,
          code: typeof r.code === 'string' ? r.code : 'nginx_test_failed',
          saved: r.saved === true,
          restored: r.restored !== false,
          pendingApply: r.pendingApply === true,
          output,
          error: output,
          fix: 'Choose a different backup or fix the config file by hand.',
        }, output);
      }

      stillAllowed();
      try { markReloadOk({ dataDir: markerDataDir }); } catch { /* restore succeeded */ }
      pushStatus(target);
      pushConfigs(target);
      notify('nginx');
      return {
        filename,
        id,
        output: r?.output ?? '',
        backupId: r?.backupId ?? null,
        reloaded: r?.reloaded === true,
      };
    }

    throw new Error(`Unknown config backup action: ${action}`);
  }, ack, { target });
}

export async function handleGetLogs(payload, ack, { read = getLogs, target = socket } = {}) {
  return runCommand('hub:getLogs', payload, async ({ lines }, stillAllowed) => {
    const result = await read(lines ?? 200);
    stillAllowed();
    if (target?.connected) target.emit('nginx:logs', result);
    return { lines: result?.lines?.length ?? 0 };
  }, ack, { target });
}

export async function handleManageDomain(
  payload,
  ack,
  {
    loadCommand = () => import('../domains-db.js'),
    loadRewrite = () => import('../nginx-apply.js'),
    target = socket,
    deps = {},
    pushStatus = (t) => pushNginxStatus({ target: t }),
    pushConfigs = (t) => pushDomainConfigs({ target: t }),
    notify = notifyLocalDashboard,
  } = {},
) {
  return runCommand('hub:manageDomain', payload, async (p, stillAllowed) => {
    if (p?.action === 'rewrite') {
      const name = p?.name;
      if (typeof name !== 'string' || !name.trim()) throw new Error('name is required');
      if (name.length > 253) throw new Error('That domain name is too long.');
      if (/[\\/\0]/.test(name)) throw new Error('The domain name must not contain path separators.');

      let rewriteFn = null;
      {
        const mod = await loadRewrite();
        rewriteFn = typeof mod === 'function'
          ? mod
          : (mod?.rewriteDomainConfig ?? mod?.rewrite ?? mod?.default ?? null);
      }
      if (typeof rewriteFn !== 'function') {
        throw new Error('The nginx config rewrite is not available on this server.');
      }
      stillAllowed();
      let result;
      try {
        result = await rewriteFn(name, { overwrite: p?.overwrite === true, deps });
      } catch (err) {
        const code = typeof err?.code === 'string' ? err.code : 'rewrite_failed';
        const errorMessage = err?.message || 'Could not rewrite the nginx config from the domain settings.';
        throw refusalError({
          ok: false,
          action: 'rewrite',
          domain: name,
          code,
          error: errorMessage,
          ...(code === 'hand_edited'
            ? { fix: 'Pass overwrite: true to replace the hand-edited file (a backup is kept first).' }
            : {}),
        }, errorMessage);
      }
      if (!result || result.ok === false) {
        const refusal = {
          ok: false,
          action: 'rewrite',
          domain: name,
          ...(result && typeof result === 'object' ? result : {}),
        };
        if (!refusal.code) refusal.code = 'rewrite_failed';
        if (!refusal.error) refusal.error = refusal.fix || 'Could not rewrite the nginx config.';
        throw refusalError(refusal, refusal.fix || refusal.error);
      }

      stillAllowed();
      try { await pushStatus(target); } catch { /* best effort */ }
      try { await pushConfigs(target); } catch { /* best effort */ }
      notify('nginx');
      notify('domains');
      return { action: 'rewrite', ...result };
    }

    const { handleHubDomainCommand } = await loadCommand();
    stillAllowed();
    const result = await handleHubDomainCommand(p, { recheck: stillAllowed });
    if (result && result.ok === false) throw refusalError(result, 'domain command failed');

    // Re-sync to the hub and refresh any open local dashboard tab.
    stillAllowed();
    pushDomainHealth({ target });
    pushDomainConfigs({ target });
    notifyLocalDashboard('domains');
    return result ?? null;
  }, ack, { target });
}

export async function handleManageSSL(
  payload,
  ack,
  { loadCommand = () => import('../cert-operations.js'), target = socket } = {},
) {
  return runCommand('hub:manageSSL', payload, async (p, stillAllowed) => {
    const { handleHubSslCommand } = await loadCommand();
    stillAllowed();
    const result = await handleHubSslCommand(p, {
      recheck: stillAllowed,
      onProgress: guardSideEffect(
        'hub:manageSSL',
        p,
        createCommandProgress(p?.requestId, {
          target,
          isAllowed: () => commandVerdict('hub:manageSSL', p).allowed,
        }),
      ),
    });
    if (result && result.ok === false) throw refusalError(result, 'ssl command failed');

    stillAllowed();
    pushCertExpiry({ target });
    pushDomainConfigs({ target });
    notifyLocalDashboard('ssl');
    return result ?? null;
  }, ack, { target });
}

/**
 * Reports the deployed apps and where each one stands.
 *
 * Monitoring, like the process list: a paired server is a monitored server.
 * publicApp() is what makes that safe — environment variable NAMES, never
 * values, and no credentials of any kind.
 */
let lastProjectedDeployApps = [];
let lastDeployLogsGranted = null;

/**
 * Re-projects the last emitted deployment list when log access is revoked.
 *
 * Loading a fresh PM2 snapshot can take seconds on Windows. Waiting for it
 * would leave diagnostics already accepted by the Hub visible after the local
 * grant was revoked. The cached list contains only an earlier explicit
 * projection, and projectRunForHub() removes every diagnostic field here before
 * the synchronous emit.
 */
export function emitCachedDeployAppsAfterRevocation(
  permissions,
  { target = socket, remember = true } = {},
) {
  if (!target?.connected || permissions?.['deploy.logs'] === true) return false;
  if (lastDeployLogsGranted !== true || lastProjectedDeployApps.length === 0) {
    if (remember) lastDeployLogsGranted = false;
    return false;
  }

  const redacted = lastProjectedDeployApps.map((app) => ({
    ...app,
    lastRun: app?.lastRun ? projectRunForHub(app.lastRun, permissions) : null,
  }));
  target.emit('deploy:apps', redacted);
  if (remember) {
    lastProjectedDeployApps = redacted;
    lastDeployLogsGranted = false;
  }
  return true;
}

export async function pushDeployApps({
  describe = describeDeployAppsForHub,
  target = socket,
  remember = true,
} = {}) {
  if (!target?.connected) return;
  try {
    let logsGranted = false;
    const apps = await describe(async () => {
      const { describeApps } = await import('../deploy/status.js');
      const { publicApp } = await import('../deploy/apps.js');
      return describeApps({
        view: publicApp,
        runView: (run) => run,
      });
    }, () => {
      const permissions = getPermissions();
      logsGranted = permissions['deploy.logs'] === true;
      return permissions;
    });
    if (!target.connected) return;
    target.emit('deploy:apps', apps);
    if (remember) {
      lastProjectedDeployApps = apps;
      lastDeployLogsGranted = logsGranted;
    }
  } catch { /* non-fatal */ }
}

export async function handleManageDeploy(
  payload,
  ack,
  {
    handleHubDeployCommand = null,
    loadHubDeployCommand = () => import('../deploy/hubCommands.js'),
    loadApps = () => import('../deploy/apps.js'),
    runner: deployRunner = runner,
    deps = {},
    pushApps = pushDeployApps,
    target = socket,
  } = {},
) {
  return runCommand('hub:manageDeploy', payload, async (p, stillAllowed) => {
    // 1.4.10: start/stop/restart a deployed app's own PM2 process. Resolved
    // through the deploy registry to the PM2 name `ez-<id>` and run by
    // runner.js; never by a name the Hub supplied.
    if (['start', 'stop', 'restart'].includes(p?.action)) {
      return runDeployProcessAction(p, stillAllowed, {
        target,
        runner: deployRunner,
        deps,
        loadApps,
      });
    }

    if (!handleHubDeployCommand) {
      ({ handleHubDeployCommand } = await loadHubDeployCommand());
    }
    stillAllowed();
    const permissions = getPermissions();
    const startedWithLogs = permissions['deploy.logs'] === true;
    const progress = createCommandProgress(p?.requestId, {
      target,
      isAllowed: () => commandVerdict('hub:manageDeploy', p).allowed,
    });
    try {
      const result = await handleHubDeployCommand(p, {
        permissions,
        recheck: stillAllowed,
        onFinished: () => {
          if (commandVerdict('hub:manageDeploy', p).allowed) pushApps({ target });
        },
        onProgress: guardSideEffect('hub:manageDeploy', p, progress),
      });
      if (startedWithLogs && getPermissions()['deploy.logs'] !== true) {
        const error = new Error('Permission was revoked while the deployment command was running, so its result was withheld.');
        error.code = 'HUB_PERMISSION_REVOKED';
        throw error;
      }
      return result;
    } finally {
      // Whatever the action was, the list is the thing that may have changed.
      const allowedNow = commandVerdict('hub:manageDeploy', p).allowed;
      if (allowedNow && !['list', 'detail', 'run', 'github', 'getEnv'].includes(p?.action)) {
        pushApps({ target });
      }
      // Linking or deleting with a domain changes the domain list too.
      if (allowedNow && ['linkDomain', 'delete'].includes(p?.action)) {
        pushDomainConfigs({ target }); pushDomainHealth({ target }); notifyLocalDashboard('domains');
      }
    }
  }, ack, { target });
}

/**
 * The owner check's test seams: the process's own user plus anything the
 * caller injected (operator record, live identity, helper state).
 */
function ownerDepsFor(processRunner, deps = {}) {
  return {
    ...(deps ?? {}),
    ...(deps?.currentUser === undefined && typeof processRunner?.currentUser === 'function'
      ? { currentUser: processRunner.currentUser }
      : {}),
  };
}

/** The PM2 entry for `name`, when it can be read; null when it is not there. */
async function findPm2App(processRunner, name, deps = {}) {
  try {
    if (typeof processRunner?.list !== 'function') return null;
    let pm2Path = 'pm2';
    if (typeof processRunner.detect === 'function') {
      const pm2 = await processRunner.detect({ run: deps?.run, probeVersion: false });
      if (pm2 && pm2.installed === false) return null;
      if (pm2?.path) pm2Path = pm2.path;
    }
    const listed = await processRunner.list({ run: deps?.run, pm2Path });
    if (!listed?.ok) return null;
    return (listed.apps ?? []).find((app) => app.name === name) ?? null;
  } catch {
    return null;
  }
}

/**
 * Runs hub:manageDeploy { action: start|stop|restart, id } for one registered
 * app. A Windows Server service account is refused before anything at all is
 * spawned, with the same refusal shape and wording as hub:manageProcess.
 */
async function runDeployProcessAction(payload, stillAllowed, {
  runner: processRunner = runner,
  deps = {},
  loadApps = () => import('../deploy/apps.js'),
} = {}) {
  const access = (processRunner.pm2Access ?? runner.pm2Access)({ deps });
  if (!access.ok) {
    const fix = withPm2HelperNote(access.fix, access.reason);
    throw refusalError({
      ok: false,
      reason: access.reason,
      message: access.message,
      fix,
      user: access.user ?? null,
    }, access.message);
  }

  const id = payload?.id;
  const apps = await loadApps();
  const getApp = apps?.getApp;
  const pm2Name = apps?.pm2Name;
  const validateAppId = apps?.validateAppId;
  let app = null;
  if (typeof getApp === 'function'
    && typeof id === 'string'
    && (typeof validateAppId !== 'function' || validateAppId(id) === null)) {
    app = getApp(id) ?? null;
  }
  if (!app) {
    const message = `No app named "${id}".`;
    throw refusalError({
      ok: false,
      status: 404,
      code: 'app_not_found',
      error: message,
    }, message);
  }
  const processName = typeof pm2Name === 'function' ? pm2Name(app.id) : null;
  if (typeof processName !== 'string' || !processName.trim() || processName.length > 200) {
    throw new Error(`Could not resolve a valid PM2 process name for app "${app.id}".`);
  }

  const actions = {
    // PM2 "start" for an app that exists is a restart, as in hub:manageProcess.
    start: processRunner.restart,
    restart: processRunner.restart,
    stop: processRunner.stop,
  };
  const fn = actions[payload?.action];
  if (typeof fn !== 'function') throw new Error(`Unknown deployment action: ${payload?.action}`);

  // The app's PM2 process may already exist under someone else's account.
  // Route by its recorded owner exactly like hub:manageProcess.
  const existing = await findPm2App(processRunner, processName, deps);
  if (existing) {
    const owner = resolveProcessOwner({
      name: processName,
      appUser: existing.user,
      access,
      deps: ownerDepsFor(processRunner, deps),
    });
    if (!owner.ok) {
      throw refusalError({
        ok: false,
        ...ownerRefusalFields(owner),
        message: owner.message,
        fix: owner.fix,
        user: owner.owner ?? owner.operator ?? null,
      }, owner.message);
    }
  }

  stillAllowed();
  const result = await fn(processName);
  if (!result?.ok) throw new Error(result?.output || `pm2 ${payload?.action} failed`);
  stillAllowed();
  return {
    id: app.id,
    action: payload?.action,
    name: processName,
    managed: true,
    output: result.output ?? '',
  };
}

export async function handleDeployHook(
  payload,
  ack,
  { loadHubDeployHook = () => import('../deploy/hubCommands.js'), target = socket } = {},
) {
  return runCommand('hub:deployHook', payload, async (p, stillAllowed) => {
    const { handleHubDeployHook } = await loadHubDeployHook();
    stillAllowed();
    const startedWithLogs = getPermissions()['deploy.logs'] === true;
    const result = await handleHubDeployHook(p, {
      permissions: getPermissions(),
      onFinished: () => {
          if (commandVerdict('hub:deployHook', p).allowed) pushDeployApps({ target });
      },
    });
    if (startedWithLogs && getPermissions()['deploy.logs'] !== true) {
      const error = new Error('Permission was revoked while the CI status was loading, so its result was withheld.');
      error.code = 'HUB_PERMISSION_REVOKED';
      throw error;
    }
    if (result?.started) {
      stillAllowed();
      pushDeployApps({ target });
    }
    return result;
  }, ack, { target });
}

/**
 * Enables every optional Windows Server feature or undoes it, per step.
 * Permission: system.serverFeatures. The same action as
 * `ezz server enable-all [--undo] --confirm`, with the same summary when
 * confirmation is missing and the same per-step results.
 */
export async function handleServerFeatures(
  payload,
  ack,
  { target = socket, deps = {} } = {},
) {
  return runCommand('hub:serverFeatures', payload, async (body, stillAllowed) => {
    const action = body?.action === 'undo'
      ? 'undo'
      : body?.action === 'enableAll'
        ? 'enableAll'
        : null;
    if (!action) {
      throw refusalError({
        ok: false,
        code: 'bad_request',
        error: 'action must be enableAll or undo.',
        fix: 'Send { "action": "enableAll", "confirm": true } or { "action": "undo", "confirm": true }.',
      }, 'Unknown Windows Server feature action.');
    }
    let dataDir = deps.dataDir ?? null;
    if (dataDir === null) {
      try { dataDir = getDataDir(); } catch { dataDir = null; }
    }
    const runFeatures = deps.enableAllServerFeatures ?? enableAllServerFeatures;
    const result = await runFeatures({
      dataDir,
      undo: action === 'undo',
      confirm: body?.confirm === true,
      log: () => {},
      deps: deps.featureDeps ?? {},
    });
    stillAllowed();
    if (result?.code === 'needs_confirmation') {
      throw refusalError({ ok: false, ...result }, result.message ?? 'Confirmation is required.');
    }
    if (result?.code === 'elevation_required' || result?.needsElevation === true) {
      throw refusalError({ ok: false, ...result }, result.error ?? 'This action needs an Administrator PowerShell.');
    }
    if (result?.supported === false || result?.needed === false) {
      throw refusalError({
        ok: false,
        code: 'unsupported',
        needed: false,
        ...result,
      }, result?.message ?? result?.text ?? 'Windows Server features are not needed on this machine.');
    }
    try { await pushServiceState({ target, deps: deps.serviceStateDeps ?? {} }); } catch { /* non-fatal */ }
    stillAllowed();
    if (result?.ok !== true) {
      throw refusalError({
        ok: false,
        ...result,
        action,
      }, result?.error ?? 'Some Windows Server feature steps failed.');
    }
    return {
      ok: true,
      action,
      steps: Array.isArray(result.steps) ? result.steps : [],
      status: result.status ?? null,
    };
  }, ack, { target });
}

/**
 * Starts, stops or restarts one PM2 process, mirroring the dashboard's own
 * processes controller.
 *
 * The checks are the same ones, in the same order, and they are deliberately
 * repeated here rather than trusted from the Hub: the Hub's copy of the
 * permission map is a hint, and its process list is whatever the agent last
 * pushed. The agent is the only place that sees the real PM2 state of this
 * machine.
 */
export async function handleManageProcess(
  payload,
  ack,
  { runner: processRunner = runner, target = socket, deps = {} } = {},
) {
  return runCommand('hub:manageProcess', payload, async ({ action, name }, stillAllowed) => {
    // A Windows Server service account cannot reach the operator's PM2 without
    // spawning a second, service-owned daemon (see runner.pm2Access). Refuse
    // BEFORE anything is spawned, listed or acted on, and say why — the Hub
    // renders `data` from this shape (`ok: false` plus the four explanatory
    // fields) exactly as it does for every other refused command.
    const access = (processRunner.pm2Access ?? runner.pm2Access)({ deps });
    if (!access.ok) {
      const fix = withPm2HelperNote(access.fix, access.reason);
      throw refusalError({
        ok: false,
        reason: access.reason,
        message: access.message,
        fix,
        user: access.user ?? null,
      }, access.message);
    }

    const processActions = {
      // PM2 "start" for an app that exists is a restart.
      start: processRunner.restart,
      restart: processRunner.restart,
      stop: processRunner.stop,
    };
    const fn = processActions[action];
    if (!fn) throw new Error(`Unknown process action: ${action}`);
    if (typeof name !== 'string' || !name.trim()) throw new Error('A process name is required');
    if (name.length > 200) throw new Error('That process name is too long');

    const pm2 = await processRunner.detect();
    if (!pm2.installed) throw new Error('PM2 is not installed on this server');
    const pm2Path = pm2.path ?? 'pm2';

    // Only act on something PM2 actually knows, so a typo cannot be reported
    // as a success.
    const listed = await processRunner.list({ pm2Path });
    if (!listed.ok) throw new Error(listed.error || 'Could not read the PM2 process list');
    const app = listed.apps.find((a) => a.name === name);
    if (!app) throw new Error(`PM2 has no process named "${name}"`);

    // PM2 keeps one process list per OS user. The owner check compares the
    // app's owner with the live service identity, the recorded operator and
    // the operator helper's state — never a fixed account name. An app in the
    // operator's helper-served PM2 is allowed and runs through the helper.
    const owner = resolveProcessOwner({
      name,
      appUser: app.user,
      access,
      deps: ownerDepsFor(processRunner, deps),
    });
    if (!owner.ok) {
      throw refusalError({
        ok: false,
        ...ownerRefusalFields(owner),
        message: owner.message,
        fix: owner.fix,
        user: owner.owner ?? owner.operator ?? null,
      }, owner.message);
    }

    // detect() and list() can both be slow on a cold Windows host. A
    // revocation that arrived during discovery must prevent the mutation.
    stillAllowed();
    const result = await fn(name, { pm2Path });
    if (!result.ok) throw new Error(result.output || `pm2 ${action} failed`);

    // The Hub's process table is fed by this push; without it the row would
    // keep showing the old status until the next 60-second heartbeat.
    stillAllowed();
    pushProcesses({ target, deps: { runner: processRunner } });
    return { name, action, managed: Boolean(app.managed), output: result.output ?? '' };
  }, ack, { target });
}

// ─── Permission + revision sync ───────────────────────────────────────────────

/**
 * Sends the permission catalog and the current state to the Hub.
 * Called on connect and whenever permissions change, so the Hub UI can grey
 * out actions immediately instead of waiting for a poll.
 */
export function pushPermissions({ target = socket } = {}) {
  if (!target?.connected) return;
  try {
    target.emit('permissions:state', {
      tree: PERMISSION_TREE,
      permissions: getHubPermissions(),
      comingSoon: COMING_SOON_PERMISSION_IDS,
    });
  } catch { /* non-fatal */ }
}

/**
 * Watches the shared revision counter.
 *
 * The CLI runs in a different process from the agent, so an in-process event
 * cannot reach here. core/hubLink.js bumps a counter in SQLite on every change
 * the Hub should learn about; polling it is a cheap read and only triggers a
 * push when it actually moved — far better than the old 5-minute interval.
 */
let lastRevision = -1;

/**
 * Serialize revision refreshes and collapse requests that arrive while one is
 * running into one follow-up pass. The follow-up re-reads the counter, so an
 * older, slower telemetry build can never finish after a newer revision.
 */
export function createSerializedRevisionRunner(runOnce, { isConnected = () => true } = {}) {
  let current = null;
  let queued = false;

  return function requestRun() {
    if (current) {
      queued = true;
      return current;
    }
    current = (async () => {
      do {
        queued = false;
        await runOnce();
      } while (queued && isConnected());
    })().finally(() => {
      current = null;
    });
    return current;
  };
}

export async function refreshRevisionOnce({
  target = socket,
  revision = getHubRevision(),
  permissionSnapshot = null,
  pushServerInfoFn = pushServerInfo,
  pushDomainConfigsFn = pushDomainConfigs,
  pushDomainHealthFn = pushDomainHealth,
  pushCertExpiryFn = pushCertExpiry,
  pushServiceStateFn = pushServiceState,
  pushDeployAppsFn = pushDeployApps,
} = {}) {
  if (!target?.connected) return;
  const rev = revision;
  if (rev === lastRevision) return;
  lastRevision = rev;

  pushPermissions({ target });
  const permissions = permissionSnapshot ?? getPermissions();
  // Revocation is time-sensitive and does not need a PM2 call. Redact the
  // already-emitted snapshot now, then refresh PM2 state in the background.
  emitCachedDeployAppsAfterRevocation(permissions, { target });
  // `sslDir` is configuration data too. Re-send it so a view revocation
  // replaces a path the Hub already learned instead of waiting for the next
  // reconnect, and a grant makes it available without a restart.
  await Promise.all([
    pushServerInfoFn({ target }),
    pushDomainConfigsFn({ target }),
    pushDomainHealthFn({ target }),
    pushCertExpiryFn({ target }),
    pushServiceStateFn({ target }),
    pushDeployAppsFn({ target }),
  ]);
}

/**
 * Re-reads the shared revision for every serialized pass. If revision N+1
 * arrives while N is still refreshing, the queued pass sees N+1 rather than
 * repeating the stale value captured by the caller.
 */
export function createHubRevisionRefreshRunner({
  readRevision = getHubRevision,
  refresh = refreshRevisionOnce,
  isConnected = () => Boolean(socket?.connected),
} = {}) {
  return createSerializedRevisionRunner(async () => {
    try {
      const revision = readRevision();
      await refresh({ revision, target: socket });
    } catch { /* non-fatal telemetry refresh */ }
  }, { isConnected });
}

const checkRevision = createHubRevisionRefreshRunner();

/**
 * Tells any open dashboard that something changed, so the UI refreshes the
 * affected section without a page reload.
 *
 * This used to call the socket layer directly, which is what tied the agent to
 * a process that had a Socket.io server in it. It now publishes to the job bus,
 * and the transport is someone else's problem: a dashboard running the jobs
 * itself forwards it to its own browsers, and the daemon forwards it over IPC
 * to a dashboard in another process. The payload is unchanged, so
 * API-CONTRACT.md still describes it exactly.
 *
 * @param {'domains'|'ssl'|'nginx'|'settings'} section
 */
function notifyLocalDashboard(section) {
  try {
    publish('local:changed', { section, source: 'hub', at: Date.now() });
  } catch { /* never let a listener break a hub command */ }
}

// ─── Lifecycle ─────────────────────────────────────────────────────────────────

function startHeartbeats({ target = socket } = {}) {
  stopHeartbeats(); // clear any existing intervals first
  lastProjectedDeployApps = [];
  lastDeployLogsGranted = null;
  startActionLogTailing({ target });

  // Forget the revision we had last pushed. Anything could have changed while
  // the socket was down, and the hub may have been restarted or re-seeded, so
  // the next poll must be allowed to push even if the counter has not moved.
  lastRevision = -1;
  intervals.push(setInterval(() => pushNginxStatus({ target }), 5_000));
  intervals.push(setInterval(() => pushResources({ target }), 30_000));
  intervals.push(setInterval(() => pushDomainHealth({ target }), 60_000));
  intervals.push(setInterval(() => pushDomainConfigs({ target }), 5 * 60_000));
  intervals.push(setInterval(() => pushChannelsList({ target }), 5 * 60_000));
  intervals.push(setInterval(() => pushCertExpiry({ target }), 12 * 60 * 60 * 1000));
  // Both of these shell out to PM2, so they are deliberately infrequent.
  intervals.push(setInterval(() => pushServiceState({ target }), 5 * 60_000));
  intervals.push(setInterval(() => pushProcesses({ target }), 60_000));
  // A deployment can be started from the dashboard or by CI, in another
  // process, so the Hub learns about it from this rather than from an event.
  intervals.push(setInterval(() => pushDeployApps({ target }), 20_000));
  // Cheap shared signal so CLI-side changes reach the Hub in seconds.
  intervals.push(setInterval(checkRevision, REVISION_POLL_MS));
  // Push immediately on connect
  pushNginxStatus({ target });
  pushResources({ target });
  pushDomainHealth({ target });
  pushDomainConfigs({ target });
  pushChannelsList({ target });
  pushCertExpiry({ target });
  pushPermissions({ target });
  pushServiceState({ target });
  pushProcesses({ target });
  pushDeployApps({ target });
  // The daemon never runs `sc query` (core/daemon/run.js does not import the
  // service status code), so a synchronous backgroundServiceState() there has
  // no live registration answer. Prime it once per process, WITHOUT delaying
  // the pushes above, and re-push service:state when the answer is in.
  primeServiceFactsThenPush({ target });
}

/**
 * Primes the live service registration and re-sends service:state when it is
 * known.
 *
 * Called on connect, never awaited: the first push must not wait for a
 * subprocess. When the probe fails the answer stays unknown, which is what the
 * first push already said.
 *
 * @param {{ target?: Object }} [opts]
 */
function primeServiceFactsThenPush({ target = socket } = {}) {
  let pending;
  try {
    pending = primeServiceFacts();
  } catch {
    return;
  }
  Promise.resolve(pending)
    .then(() => pushServiceState({ target }))
    .catch(() => { /* unknown stays unknown; nothing more can be said */ });
}

function stopHeartbeats() {
  for (const id of intervals) clearInterval(id);
  intervals = [];
  stopActionLogTailing();
}

function cancelRejoin() {
  if (rejoinTimer) {
    clearTimeout(rejoinTimer);
    rejoinTimer = null;
  }
  rejoinDelay = 0;
}

/**
 * Binds one command to the exact socket instance that received it.
 *
 * Socket.IO handlers live for the lifetime of their client. Re-pairing replaces
 * that client, so a handler that later writes through the module-level
 * `socket` would deliver an old command's result or progress to the new Hub.
 * Keeping the source instance in the handler context prevents that hand-off.
 */
export function bindCommandSocket(target, event, handler) {
  target.on(event, (payload, ack) => handler(payload, ack, { target }));
}

export function initHubAgent({ commandHandlers = null } = {}) {
  const link = getHubLink();
  if (!link) {
    setState(HUB_AGENT_STATUS.NOT_LINKED, null, 0);
    return;
  }

  const { hubUrl, serverId, secret } = link;
  const url = resolveHubOrigin(hubUrl);

  // Tear down any existing socket FIRST.
  //
  // This is the fix for a connection flap that looked like a hub problem.
  // Reassigning `socket` below without disconnecting the old one left it
  // CONNECTED but unreferenced — and the hub keeps one socket per serverId
  // (agentServer.ts), evicting the older when a second arrives. The evicted
  // client sees 'io server disconnect', re-dials, and evicts the other one:
  // two sockets taking turns, "Connected"/"Disconnected" every few seconds,
  // for ever. Reproduced against a test hub, which counted two live sockets
  // from a single process.
  //
  // So this function is now idempotent: calling it twice leaves exactly one
  // socket. That matters because it is reachable from more than one place —
  // the job owner starts it, and re-pairing restarts it.
  stopHubAgent();

  // Recorded AFTER the teardown, because stopHubAgent() clears it. Setting it
  // first left it null, so the next reconcile saw a mismatch and redialled —
  // the very churn this signature exists to prevent.
  activeLink = linkSignature(link);

  cancelRejoin();
  setState(HUB_AGENT_STATUS.CONNECTING, null, 0);

  // Bind handlers to this specific instance. Re-pairing replaces `socket`, and
  // a late event from a discarded instance must not mutate the new one's state.
  const self = io(`${url}/agent-socket`, {
    auth: { serverId, secret },
    reconnection: true,
    reconnectionDelay: RECONNECT_DELAY_MIN,
    reconnectionDelayMax: RECONNECT_DELAY_MAX,
    transports: ['websocket'],
  });
  socket = self;

  const isCurrent = () => socket === self;

  self.on('connect', () => {
    if (!isCurrent()) return;
    console.log('[hubAgent] Connected to hub');
    cancelRejoin();
    setState(HUB_AGENT_STATUS.CONNECTED, null, 0);
    pushServerInfo({ target: self });
    startHeartbeats({ target: self });
    startDeployProgress({
      emit: (event, payload) => {
        if (socket === self && self.connected) self.emit(event, payload);
      },
      onAppsChanged: () => pushDeployApps(),
    });
  });

  self.on('disconnect', (reason) => {
    if (!isCurrent()) return;
    console.log('[hubAgent] Disconnected:', reason);
    stopDeployProgress();
    stopHeartbeats();

    if (agentState.status === HUB_AGENT_STATUS.CONNECTED) {
      setState(HUB_AGENT_STATUS.CONNECTING, null);
    }

    // 'io server disconnect' means the hub closed us deliberately — the most
    // common cause is a rotated secret. socket.io will not retry on its own
    // for this reason, so re-dial here: the next handshake either succeeds or
    // fails with INVALID_SECRET, which is how we reach the 'rejected' state.
    if (reason === 'io server disconnect') scheduleRejoin();
  });

  /** Manual re-dial with its own capped backoff (socket.io's is not used here). */
  function scheduleRejoin() {
    if (rejoinTimer) return;

    rejoinDelay = rejoinDelay
      ? Math.min(rejoinDelay * 2, RECONNECT_DELAY_MAX)
      : RECONNECT_DELAY_MIN;

    rejoinTimer = setTimeout(() => {
      rejoinTimer = null;
      if (!isCurrent()) return;
      // A rejection already decided the outcome; do not fight it.
      if (agentState.status === HUB_AGENT_STATUS.REJECTED) return;
      try {
        self.connect();
      } catch { /* manager torn down */ }
    }, rejoinDelay);
  }

  self.on('connect_error', (err) => {
    const message = err?.message ?? 'unknown error';

    if (isAuthRejection(message)) {
      // Permanent until the user pastes a new string — retrying cannot help,
      // so stop the manager's backoff instead of looping forever.
      console.error('[hubAgent] Hub rejected the handshake:', message);
      try {
        self.io.reconnection(false);
        self.disconnect();
      } catch { /* already torn down */ }

      if (!isCurrent()) return;
      cancelRejoin();
      setState(HUB_AGENT_STATUS.REJECTED, describeRejection(message));
      stopDeployProgress();
      stopHeartbeats();
      return;
    }

    if (!isCurrent()) return;

    // A manual re-dial that fails on the transport gets its own retry, since
    // socket.io's backoff is not driving this attempt.
    if (!self.active) scheduleRejoin();

    // Transport/network failure — socket.io keeps retrying with backoff.
    setState(
      HUB_AGENT_STATUS.UNREACHABLE,
      `Cannot reach the hub (${message}). Retrying...`,
      agentState.attempts + 1,
    );
    console.error('[hubAgent] Connection error:', message);
  });

  const handlers = {
    'hub:reloadNginx': handleReloadNginx,
    'hub:manageDomain': handleManageDomain,
    'hub:manageSSL': handleManageSSL,
    'hub:nginxAction': handleNginxAction,
    'hub:getConfigs': handleGetConfigs,
    'hub:saveConfig': handleSaveConfig,
    'hub:configBackup': handleConfigBackup,
    'hub:getLogs': handleGetLogs,
    'hub:manageDeploy': handleManageDeploy,
    'hub:deployHook': handleDeployHook,
    'hub:manageProcess': handleManageProcess,
    'hub:serverFeatures': handleServerFeatures,
    ...(commandHandlers ?? {}),
  };
  for (const [event, handler] of Object.entries(handlers)) {
    if (typeof handler === 'function') bindCommandSocket(self, event, handler);
  }
}

/**
 * Identity of the pairing a socket was started with.
 *
 * Used to decide whether a stored pairing CHANGED, which is a different
 * question from whether the agent happens to be connected right now. The
 * secret is included as a hash so a rotated secret counts as a change, and
 * never as plain text — this value is compared, logged and kept in memory.
 */
function linkSignature(link) {
  if (!link) return null;
  const secretMark = createHash('sha256').update(String(link.secret ?? '')).digest('hex').slice(0, 12);
  return `${resolveHubOrigin(link.hubUrl)}|${link.serverId}|${secretMark}`;
}

/** The signature the current socket was created for, or null when stopped. */
let activeLink = null;

/**
 * Brings the agent into line with the stored pairing, and does nothing
 * otherwise.
 *
 * Called by the job owner when the shared revision counter moves, which is how
 * a pairing made in the dashboard or the CLI reaches the process that actually
 * holds the agent.
 *
 * ── Why this compares identity, not connectedness ──────────────────────────
 *
 * The first version re-ran `initHubAgent()` whenever the agent was not
 * CONNECTED. That looked harmless and was not: the revision counter also moves
 * on every domain, certificate and permission change, so a busy server tore
 * the socket down and redialled it repeatedly — including while it was still
 * mid-connect, which is a perfectly normal state. It showed up as Hub updates
 * arriving seconds late.
 *
 * So a socket that exists and was created for the pairing that is still stored
 * is left strictly alone, connected or not: socket.io's own reconnection is
 * what handles a transport problem, and this function must not fight it.
 *
 * @returns {{ action: 'none'|'started'|'restarted'|'stopped', reason: string }}
 */
export function reconcileHubAgent() {
  const link = getHubLink();

  if (!link) {
    if (!socket && !activeLink) return { action: 'none', reason: 'not linked, no agent running' };
    stopHubAgent();
    return { action: 'stopped', reason: 'the pairing was removed' };
  }

  const wanted = linkSignature(link);

  if (!socket) {
    initHubAgent();
    return { action: 'started', reason: 'a pairing exists but no agent was running' };
  }

  if (activeLink !== wanted) {
    initHubAgent();
    return { action: 'restarted', reason: 'the pairing changed' };
  }

  return { action: 'none', reason: 'the agent already matches the stored pairing' };
}

export function stopHubAgent() {
  stopDeployProgress();
  stopHeartbeats();
  cancelRejoin();
  activeLink = null;
  if (socket) {
    try {
      socket.io.reconnection(false);
    } catch { /* manager already gone */ }
    socket.disconnect();
    socket = null;
  }
  setState(HUB_AGENT_STATUS.NOT_LINKED, null, 0);
}

/**
 * Current agent state for the status API.
 * `connected` is kept as a derived boolean for existing consumers.
 * Never includes the shared secret.
 */
export function getHubAgentStatus() {
  const linked = getHubLink() !== null;
  const connected = socket?.connected ?? false;

  let status = agentState.status;

  if (!linked) {
    // The link may have been cleared out of band; never report a stale state.
    status = HUB_AGENT_STATUS.NOT_LINKED;
  } else if (connected) {
    status = HUB_AGENT_STATUS.CONNECTED;
  } else if (status === HUB_AGENT_STATUS.NOT_LINKED) {
    // Linked, but this process has not started the agent yet (initHubAgent
    // runs at dashboard startup). Report it as on its way, not unlinked.
    status = HUB_AGENT_STATUS.CONNECTING;
  }

  return {
    linked,
    connected,
    status,
    lastError: linked ? agentState.lastError : null,
    attempts: linked ? agentState.attempts : 0,
  };
}
