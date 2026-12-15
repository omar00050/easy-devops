/**
 * lib/mock/index.ts — an in-browser implementation of the REST contract.
 *
 * Enabled with VITE_MOCK=1. Requests go through the same typed API client as
 * production, so pages exercise their real loading/error paths; only the
 * transport is substituted. State lives in sessionStorage so a reload keeps
 * what you changed, and resets when the scenario changes.
 *
 * Scenarios (append `?mock=<name>` to the dev URL):
 *   dashboard           signed in, fully populated (default)
 *   service-stopped     signed in, background service installed but stopped
 *   service-stopped-by-you  signed in, stopped deliberately (starts at logon)
 *   service-not-installed   signed in, no launcher/service installed
 *   service-elevation   signed in, lifecycle actions answer 403 + sudo command
 *   service-pending     signed in, the first /api/service read has unfinished
 *                       probes (pm2 null, runtime null); the next read resolves
 *   update-elevation    signed in, an update is available but only an
 *                       administrator can replace the files (403 on POST)
 *   login               signed out, password set
 *   setup               first run, no password yet
 *   setupcode           first run with a setup code (mock code: 123456)
 *   none                no authentication mode
 */

import { ApiError } from '../errors';
import { handleDeployments } from './deployments';
import {
  CHALLENGE_STEPS,
  PRELUDE_STEPS,
  TAIL_STEPS,
  emitSslProgress,
  failMockPreflight,
  isCloudflareRedirectExample,
  mockOpId,
  mockPreflight,
  playMockStages,
} from './ssl';
import {
  COMING_SOON_IDS,
  PERMISSION_TREE,
  defaultNotifications,
  seedAccessLog,
  seedApps,
  seedCertificates,
  seedChannels,
  seedDomains,
  seedErrorLog,
  seedHub,
  seedNginxConfigs,
  seedNginxStatus,
  seedPermissions,
  seedProcesses,
  seedService,
  seedSettings,
  isoDaysFromNow,
} from './fixtures';
import type {
  BackgroundServiceEvent,
  CertConfigReference,
  Certificate,
  ChannelInput,
  Domain,
  DomainNotifications,
  HubStatus,
  HubAgentStateEvent,
  NginxStatus,
  NotificationChannel,
  PermissionMap,
  ProcessAction,
  ProcessesResponse,
  ServiceAction,
  ServiceStatus,
  Settings,
  SslCreateInput,
  UpdateElevation,
  UpdatePhase,
  UpdateRun,
  UpdateSource,
} from '../types';
import type { HttpMethod, QueryParams } from '../api';

export type MockScenario =
  | 'dashboard'
  | 'service-stopped'
  | 'service-stopped-by-you'
  | 'service-not-installed'
  | 'service-elevation'
  | 'service-pending'
  | 'update-elevation'
  | 'login'
  | 'setup'
  | 'setupcode'
  | 'setupcode-expired'
  | 'none';

const SCENARIOS: MockScenario[] = [
  'dashboard',
  'service-stopped',
  'service-stopped-by-you',
  'service-not-installed',
  'service-elevation',
  'service-pending',
  'update-elevation',
  'login',
  'setup',
  'setupcode',
  'setupcode-expired',
  'none',
];
const STORAGE_PREFIX = 'ez-mock-state-v6';
const SCENARIO_KEY = 'ez-mock-scenario';

interface MockUpdateState {
  current: string;
  latest: string;
  reachable: boolean;
  updateAvailable: boolean;
  source: UpdateSource;
  elevation: UpdateElevation;
  run: UpdateRun | null;
}

interface MockRateLimit {
  failures: number;
  blockedUntil: number | null;
}

interface MockState {
  scenario: MockScenario;
  authenticated: boolean;
  authMode: 'password' | 'none';
  setupConfigured: boolean;
  hasPassword: boolean;
  /** Failed attempts per public auth endpoint, mirroring the server's budget. */
  authRate: { login: MockRateLimit; setup: MockRateLimit };
  domains: Domain[];
  certs: Certificate[];
  channels: NotificationChannel[];
  nginx: NginxStatus;
  configs: Record<string, string>;
  errorLog: string[];
  accessLog: string[];
  processes: ProcessesResponse;
  service: ServiceStatus;
  /** `service-pending`: /service stays pending until this moment, so the
   *  first (StrictMode-doubled) reads all see the unfinished-probe shape. */
  pendingUntil: number | null;
  settings: Settings;
  /** Whether /etc/sudoers.d/easy-devops is installed and working. */
  permissionsConfigured: boolean;
  hub: HubStatus;
  update: MockUpdateState;
  pendingDns: Record<
    string,
    { txtName: string; txtValue: string; opId?: string; startedAt?: number }
  >;
}

function readScenario(): MockScenario {
  try {
    const search = new URLSearchParams(window.location.search);
    const fromHash = window.location.hash.includes('?')
      ? new URLSearchParams(window.location.hash.slice(window.location.hash.indexOf('?') + 1))
      : null;
    const requested = search.get('mock') ?? fromHash?.get('mock');
    if (requested && (SCENARIOS as string[]).includes(requested)) {
      sessionStorage.setItem(SCENARIO_KEY, requested);
      return requested as MockScenario;
    }
    const stored = sessionStorage.getItem(SCENARIO_KEY);
    if (stored && (SCENARIOS as string[]).includes(stored)) return stored as MockScenario;
  } catch {
    /* storage unavailable: fall through to the default */
  }
  return 'dashboard';
}

function serviceForScenario(scenario: MockScenario): ServiceStatus {
  const service = seedService();
  const base = service.backgroundService;
  const personalInstall = {
    command: 'ezz service install',
    needsElevation: false,
    shell: null,
  };

  if (scenario === 'service-stopped') {
    service.backgroundService = {
      ...base,
      running: false,
      connected: false,
      pid: null,
      version: null,
      startedAt: null,
      heartbeatAgeMs: null,
      jobsRunningHere: true,
      jobsOwnerPid: null,
      jobsOwnerRole: 'dashboard',
      state: 'inactive',
      detail: 'The service is stopped.',
    };
  }

  if (scenario === 'service-stopped-by-you') {
    service.install = personalInstall;
    service.backgroundService = {
      ...base,
      running: false,
      connected: false,
      pid: null,
      version: null,
      startedAt: null,
      heartbeatAgeMs: null,
      jobsRunningHere: true,
      jobsOwnerPid: null,
      jobsOwnerRole: 'dashboard',
      mechanism: 'startup-supervisor',
      mode: 'personal',
      installed: true,
      startsAt: 'logon',
      stoppedByUser: true,
      stoppedAt: new Date(Date.now() - 3_600_000).toISOString(),
      state: null,
      enabledOnBoot: true,
      detail: 'The service is stopped.',
      // A different runtime from the system Node, with a version manager on
      // the system one: exercises the comparisons on the Processes card.
      runtime: {
        systemNode: {
          path: 'C:\\Program Files\\nodejs\\node.exe',
          version: 'v22.11.0',
          abi: '127',
        },
        pinned: {
          kind: 'copy',
          path: 'C:\\Users\\deploy\\AppData\\Local\\easy-devops\\runtime\\node.exe',
          version: 'v20.18.1',
          exists: true,
          broken: false,
          differsFromSystem: true,
        },
        manager: { managed: true, manager: 'nvm-windows' },
        mixed: { mixed: false, msiPath: null, managed: null },
        warnings: [],
      },
    };
  }

  if (scenario === 'service-not-installed') {
    service.install = personalInstall;
    service.backgroundService = {
      ...base,
      running: false,
      connected: false,
      pid: null,
      version: null,
      startedAt: null,
      heartbeatAgeMs: null,
      jobsRunningHere: true,
      jobsOwnerPid: null,
      jobsOwnerRole: 'dashboard',
      mechanism: 'startup-supervisor',
      mode: 'personal',
      installed: false,
      startsAt: 'logon',
      stoppedByUser: false,
      stoppedAt: null,
      state: null,
      enabledOnBoot: null,
      restarts: 0,
      crashLooping: false,
      runtime: null,
      warnings: [],
      detail: 'The service is not installed.',
    };
  }

  if (scenario === 'service-elevation') {
    // Installed and running, but every lifecycle action needs sudo, so the
    // UI must show the command instead of claiming success.
    service.backgroundService = {
      ...base,
      mechanism: 'systemd',
      mode: null,
      installed: true,
      startsAt: 'boot',
    };
  }

  if (scenario === 'service-pending') {
    // The cached probes have never completed: measured fields are null and
    // PM2 detection is unknown. The next read resolves them.
    service.pm2 = { installed: null, version: null, path: null };
    service.probes = { ageMs: null, fresh: false, pending: true, refreshing: false };
    service.backgroundService = {
      ...base,
      state: null,
      enabledOnBoot: null,
      runtime: null,
      warnings: [],
    };
  }

  return service;
}

function createState(scenario: MockScenario): MockState {
  const domains = seedDomains();
  const apps = seedApps();
  const permissions = seedPermissions();
  const settings = seedSettings();

  const authenticated =
    scenario === 'dashboard' || scenario === 'none' || scenario.startsWith('service-');
  const firstRun =
    scenario === 'setup' || scenario === 'setupcode' || scenario === 'setupcode-expired';

  return {
    scenario,
    authenticated,
    authMode: scenario === 'none' ? 'none' : 'password',
    setupConfigured: !firstRun,
    hasPassword: !firstRun,
    authRate: {
      login: { failures: 0, blockedUntil: null },
      setup: { failures: 0, blockedUntil: null },
    },
    domains,
    certs: seedCertificates(),
    channels: seedChannels(),
    nginx: seedNginxStatus(),
    configs: seedNginxConfigs(),
    errorLog: seedErrorLog(),
    accessLog: seedAccessLog(),
    processes: { ...seedProcesses(), apps },
    service: serviceForScenario(scenario),
    pendingUntil: scenario === 'service-pending' ? Date.now() + 1_200 : null,
    settings: {
      ...settings,
      dashboardAuth: scenario === 'none' ? 'none' : 'password',
      canUseNoPassword: true,
    },
    permissionsConfigured: false,
    hub: seedHub(permissions),
    update: {
      current: '1.3.4',
      latest: '1.3.5',
      reachable: true,
      updateAvailable: true,
      source: {
        kind: 'npm',
        reason: 'an npm-installed package at /usr/lib/node_modules/easy-devops',
        npmUpdatable: true,
        howToUpdate: [],
      },
      elevation:
        scenario === 'update-elevation'
          ? { required: true, command: 'ezz update', shell: 'Administrator PowerShell' }
          : { required: false, command: null, shell: null },
      run: null,
    },
    pendingDns: {},
  };
}

let state: MockState | null = null;

function storageKey(scenario: MockScenario): string {
  return `${STORAGE_PREFIX}:${scenario}`;
}

function getState(): MockState {
  if (state) return state;
  const scenario = readScenario();
  try {
    const raw = sessionStorage.getItem(storageKey(scenario));
    if (raw) {
      const parsed = JSON.parse(raw) as MockState;
      if (parsed && parsed.scenario === scenario) {
        state = parsed;
        return state;
      }
    }
  } catch {
    /* corrupt or unavailable: reseed */
  }
  state = createState(scenario);
  persist();
  return state;
}

function persist(): void {
  if (!state) return;
  try {
    sessionStorage.setItem(storageKey(state.scenario), JSON.stringify(state));
  } catch {
    /* over quota or blocked: keep the in-memory copy */
  }
}

const clone = <T>(value: T): T => structuredClone(value);

type ServiceChangeListener = (payload: BackgroundServiceEvent) => void;
const serviceChangeListeners = new Set<ServiceChangeListener>();

/** The same cheap snapshot the real `service:changed` event carries. */
export function mockServiceSnapshot(): BackgroundServiceEvent | null {
  try {
    return clone(getState().service.backgroundService);
  } catch {
    return null;
  }
}

export function subscribeMockServiceChanges(listener: ServiceChangeListener): () => void {
  serviceChangeListeners.add(listener);
  return () => {
    serviceChangeListeners.delete(listener);
  };
}

/** The agent half of the Hub status, as the `hub:agentState` event carries it. */
export function mockHubAgentSnapshot(): HubAgentStateEvent | null {
  try {
    const { linked, connected, status, lastError, attempts } = getState().hub;
    return clone({ linked, connected, status, lastError, attempts });
  } catch {
    return null;
  }
}

function notifyServiceChanged(): void {
  const snapshot = mockServiceSnapshot();
  if (!snapshot) return;
  for (const listener of [...serviceChangeListeners]) listener(snapshot);
}

function delay(ms?: number): Promise<void> {
  let preset = ms;
  if (preset === undefined) {
    // Browser review of slow loads only: `localStorage['ez-mock-delay']` (ms)
    // overrides the default. Mock mode only; the production build never runs
    // this adapter.
    try {
      const raw = window.localStorage.getItem('ez-mock-delay');
      const parsed = raw === null ? Number.NaN : Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) preset = parsed;
    } catch {
      /* localStorage can be unavailable. */
    }
  }
  const wait = preset ?? 140 + Math.random() * 180;
  return new Promise((resolve) => setTimeout(resolve, wait));
}

function fail(status: number, error: string, extra: Record<string, unknown> = {}): never {
  throw new ApiError(status, { error, ...extra });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function requireAuth(s: MockState): void {
  if (s.authMode !== 'none' && !s.authenticated) {
    throw new ApiError(401, { error: 'Unauthorized' });
  }
}

type AuthRateKey = 'login' | 'setup';
const RATE_LIMIT_AFTER = 3;
// Fifteen minutes on the server. The mock uses a window short enough to watch
// the countdown finish: three failed attempts, then a 30-second wait.
const RATE_LIMIT_MS = 30_000;

function rateLimitWait(s: MockState, key: AuthRateKey): number | null {
  const entry = s.authRate[key];
  if (entry.blockedUntil === null) return null;
  const remaining = entry.blockedUntil - Date.now();
  if (remaining <= 0) {
    entry.failures = 0;
    entry.blockedUntil = null;
    persist();
    return null;
  }
  return Math.ceil(remaining / 1000);
}

function recordAuthFailure(s: MockState, key: AuthRateKey): void {
  const entry = s.authRate[key];
  entry.failures += 1;
  if (entry.failures >= RATE_LIMIT_AFTER) entry.blockedUntil = Date.now() + RATE_LIMIT_MS;
  persist();
}

function resetAuthFailures(s: MockState, key: AuthRateKey): void {
  s.authRate[key] = { failures: 0, blockedUntil: null };
}

function normalisePermissions(input: unknown): PermissionMap {
  const stored = asRecord(input);
  const map: PermissionMap = {};
  for (const group of PERMISSION_TREE) {
    for (const child of group.children) {
      map[child.id] = !child.comingSoon && stored[child.id] === true;
    }
  }
  return map;
}

function normaliseNotifications(input: unknown): DomainNotifications {
  const stored = asRecord(input);
  const result = defaultNotifications();
  for (const type of ['nginx_down', 'cert_expiry', 'domain_health'] as const) {
    const entry = asRecord(stored[type]);
    if (typeof entry.enabled === 'boolean') result[type].enabled = entry.enabled;
    if (Array.isArray(entry.channelIds)) {
      result[type].channelIds = entry.channelIds.filter((id): id is string => typeof id === 'string');
    }
  }
  return result;
}

function certStatus(daysLeft: number | null): Certificate['status'] {
  if (daysLeft === null) return 'unreadable';
  if (daysLeft <= 0) return 'expired';
  if (daysLeft < 30) return 'expiring';
  return 'valid';
}

function upsertCertificate(s: MockState, name: string, days = 90): void {
  const daysLeft = days;
  s.certs = s.certs.filter((c) => c.domain !== name);
  s.certs.push({
    domain: name,
    expiry: isoDaysFromNow(days),
    daysLeft,
    status: certStatus(daysLeft),
  });
}

function emptyDomain(input: Record<string, unknown>): Domain {
  const name = String(input.name ?? '').trim();
  const now = new Date().toISOString();
  const ssl = asRecord(input.ssl);
  const performance = asRecord(input.performance);
  const security = asRecord(input.security);
  const advanced = asRecord(input.advanced);
  const defaults = seedDomains()[2];

  return {
    name,
    port: Number(input.port ?? 80),
    backendHost: String(input.backendHost ?? defaults.backendHost),
    upstreamType: (input.upstreamType as Domain['upstreamType']) ?? 'http',
    www: Boolean(input.www ?? false),
    wildcard: Boolean(input.wildcard ?? false),
    enabled: true,
    configFile: `/etc/nginx/conf.d/${name}.conf`,
    createdAt: now,
    updatedAt: now,
    ssl: {
      enabled: Boolean(ssl.enabled ?? false),
      certPath: String(ssl.certPath ?? ''),
      keyPath: String(ssl.keyPath ?? ''),
      redirect: Boolean(ssl.redirect ?? true),
      hsts: Boolean(ssl.hsts ?? false),
      hstsMaxAge: Number(ssl.hstsMaxAge ?? 31_536_000),
    },
    performance: {
      ...defaults.performance,
      ...(performance as Partial<Domain['performance']>),
    },
    security: {
      ...defaults.security,
      ...(security as Partial<Domain['security']>),
    },
    advanced: {
      ...defaults.advanced,
      ...(advanced as Partial<Domain['advanced']>),
    },
    certExpiry: null,
    daysLeft: null,
    notifications: normaliseNotifications(input.notifications),
  };
}

/** Mirrors the server's scan of nginx configs for lines pointing at a certificate. */
function certConfigReferences(s: MockState, domain: string): CertConfigReference[] {
  const base = s.settings.sslDir
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
  const needle = `${base}/${domain}/`;
  const references: CertConfigReference[] = [];

  for (const [file, content] of Object.entries(s.configs)) {
    content.split(/\r?\n/).forEach((text, index) => {
      const normalized = text.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
      if (normalized.includes(needle)) {
        references.push({
          file: `/etc/nginx/conf.d/${file}`,
          line: index + 1,
          text: text.trim(),
        });
      }
    });
  }

  return references;
}

function sslShapeCheck(s: MockState, domain: Domain): void {
  if (!domain.ssl.enabled) return;

  const base = s.settings.sslDir
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
  const certPath = domain.ssl.certPath || `${base}/${domain.name}/fullchain.pem`;
  const keyPath = domain.ssl.keyPath || `${base}/${domain.name}/privkey.pem`;
  const known =
    s.certs.some((c) => c.domain === domain.name) ||
    (Boolean(domain.ssl.certPath) &&
      s.domains.some((d) => d.name !== domain.name && d.ssl.certPath === domain.ssl.certPath));

  if (!known) {
    throw new ApiError(422, {
      error: 'cert_missing',
      certPath,
      keyPath,
      hint: 'The SSL certificate files do not exist at the configured paths. Create the certificate first, or disable SSL.',
    });
  }
}

function nginxTestOutput(): string {
  return [
    'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok',
    'nginx: configuration file /etc/nginx/nginx.conf test is successful',
  ].join('\n');
}

function processLogLines(name: string): string[] {
  const now = Date.now();
  const stamp = (offset: number) => new Date(now - offset).toISOString().slice(11, 19);
  return [
    `${stamp(120_000)} PM2 | ${name} starting…`,
    `${stamp(118_000)} ${name} | server listening on port 3000`,
    `${stamp(60_000)} ${name} | GET /health 200 3ms`,
    `${stamp(12_000)} ${name} | GET /api/items 200 18ms`,
  ];
}

function getAuthPayload(s: MockState) {
  const codePending =
    (s.scenario === 'setupcode' || s.scenario === 'setupcode-expired') && !s.setupConfigured;
  return {
    authenticated: s.authMode === 'none' ? true : s.authenticated,
    needsSetup: s.authMode === 'password' && !s.hasPassword,
    authMode: s.authMode,
    canUseNoPassword: s.settings.bindsToLoopbackOnly,
    bindAddress: s.settings.dashboardBindAddress,
    minPasswordLength: 6,
    setupCodeRequired: codePending,
    // Null when the code is no longer usable, matching core/setupCode.js.
    setupCodeExpiresAt:
      codePending && s.scenario !== 'setupcode-expired' ? Date.now() + 24 * 60 * 60 * 1000 : null,
  };
}

// ─── Updating Easy DevOps (simulated) ────────────────────────────────────────

/**
 * A simulated run, so the Settings > Update panel can be exercised without
 * installing anything. Phases advance with the wall clock from the moment the
 * POST arrives; the log lines and the final record match what the detached
 * worker writes in production.
 *
 * The real dashboard is dead between "stopping" and "restarting" — polling is
 * expected to fail there — so `/update/status` throws the same status-0 error
 * while the simulated run is stopping or updating. That exercises the "it is
 * coming back" path instead of only the happy one; once the simulated process
 * is back (phase "restarting") the endpoint answers again.
 */
const UPDATE_LIFECYCLE: Array<{ at: number; phase: UpdatePhase }> = [
  { at: 0, phase: 'starting' },
  { at: 1_600, phase: 'stopping' },
  { at: 2_600, phase: 'updating' },
  { at: 7_600, phase: 'restarting' },
  { at: 10_500, phase: 'done' },
];

function isFinalPhase(phase: UpdatePhase): boolean {
  return phase === 'done' || phase === 'failed' || phase === 'interrupted';
}

function updateLogLines(s: MockState, run: UpdateRun, elapsed: number): string[] {
  const lines: Array<[number, string]> = [
    [700, `Updating Easy DevOps v${run.from} -> v${run.to}`],
    [1_600, 'Dashboard stopped'],
    [2_600, 'Stopping the background service...'],
    [4_200, `Installing easy-devops@${run.to}...`],
    [7_600, 'Starting the service on the new version...'],
    [9_000, `Dashboard restarted on port ${s.settings.dashboardPort}`],
  ];
  return lines.filter(([at]) => elapsed >= at).map(([, line]) => line);
}

function advanceUpdateRun(s: MockState): void {
  const run = s.update.run;
  if (!run || isFinalPhase(run.phase)) return;

  const elapsed = Date.now() - run.startedAt;
  let phase: UpdatePhase = 'starting';
  for (const step of UPDATE_LIFECYCLE) if (elapsed >= step.at) phase = step.phase;

  const logTail = updateLogLines(s, run, elapsed);
  if (phase === run.phase && logTail.length === run.logTail.length) return;

  if (phase === 'done') {
    s.update.run = {
      ...run,
      phase,
      logTail,
      updatedAt: Date.now(),
      finishedAt: Date.now(),
      serviceInstalled: true,
      runningVersion: run.to,
      versionConfirmed: true,
      dashboardRestarted: true,
      dashboardPort: s.settings.dashboardPort,
    };
    // The process that comes back runs the new version.
    s.update.current = run.to;
    s.update.updateAvailable = false;
  } else {
    s.update.run = { ...run, phase, logTail, updatedAt: Date.now() };
  }
  persist();
}

// ─── Request router ──────────────────────────────────────────────────────────

function handle(
  method: HttpMethod,
  path: string,
  body: unknown,
  query: QueryParams
): unknown {
  const s = getState();
  const data = asRecord(body);

  // Public auth surface.
  if (path === '/auth' && method === 'GET') return getAuthPayload(s);

  if (path === '/login' && method === 'POST') {
    const wait = rateLimitWait(s, 'login');
    if (wait !== null) {
      fail(429, 'Too many login attempts. Try again later.', { retryAfterSeconds: wait });
    }
    if (s.authMode === 'none') {
      fail(409, 'This dashboard is configured without a password.', { authMode: 'none' });
    }
    if (!s.hasPassword) {
      fail(401, 'No dashboard password is set. Set one to continue.', { needsSetup: true });
    }
    const password = String(data.password ?? '');
    if (!password) fail(401, 'Invalid password');
    // Any password works except this one, which exists to exercise the
    // failure and rate-limit paths without a real credential.
    if (password === 'wrong') {
      recordAuthFailure(s, 'login');
      fail(401, 'Invalid password');
    }
    resetAuthFailures(s, 'login');
    s.authenticated = true;
    persist();
    return { ok: true };
  }

  if (path === '/setup' && method === 'POST') {
    if (s.setupConfigured) {
      fail(409, 'This dashboard is already configured. Sign in, then change it in Settings.');
    }
    const wait = rateLimitWait(s, 'setup');
    if (wait !== null) {
      fail(429, 'Too many setup attempts. Try again later.', { retryAfterSeconds: wait });
    }
    if (data.mode === 'none') {
      s.authMode = 'none';
      s.setupConfigured = true;
      s.authenticated = true;
      s.settings.dashboardAuth = 'none';
      persist();
      return { ok: true, authMode: 'none' };
    }
    const password = String(data.password ?? '');
    if (password.length < 6) {
      recordAuthFailure(s, 'setup');
      fail(400, 'Password must be at least 6 characters long.');
    }
    if (s.scenario === 'setupcode-expired') {
      recordAuthFailure(s, 'setup');
      fail(400, 'That setup code has expired. Issue a new one on the server: ezz dashboard setup-code');
    }
    if (s.scenario === 'setupcode' && data.setupCode !== '123456') {
      recordAuthFailure(s, 'setup');
      fail(400, 'That setup code is not valid.');
    }
    resetAuthFailures(s, 'setup');
    s.authMode = 'password';
    s.setupConfigured = true;
    s.hasPassword = true;
    s.authenticated = true;
    s.settings.dashboardAuth = 'password';
    s.settings.hasPassword = true;
    persist();
    return { ok: true, authMode: 'password' };
  }

  if (path === '/logout' && method === 'POST') {
    s.authenticated = false;
    persist();
    return { ok: true };
  }

  requireAuth(s);

  // ── Domains ───────────────────────────────────────────────────────────────
  // The real API derives expiry from the certificate files on every list call,
  // so a newly issued certificate shows its days left without a domain save.
  if (path === '/domains' && method === 'GET') {
    return s.domains.map((domain) => {
      const cert = s.certs.find((candidate) => candidate.domain === domain.name);
      return cert ? { ...domain, certExpiry: cert.expiry, daysLeft: cert.daysLeft } : domain;
    });
  }

  if (path === '/domains' && method === 'POST') {
    const name = String(data.name ?? '').trim();
    if (!name) fail(400, 'Domain name is required.');
    if (s.domains.some((d) => d.name === name)) fail(409, `Domain already exists: ${name}`);
    if (Number.isNaN(Number(data.port)) || Number(data.port) < 1 || Number(data.port) > 65535) {
      fail(400, 'Port must be between 1 and 65535.');
    }
    const created = emptyDomain(data);
    sslShapeCheck(s, created);
    s.domains.push(created);
    persist();
    return created;
  }

  const suggestionMatch = /^\/domains\/([^/]+)\/ssl-suggestion$/.exec(path);
  if (suggestionMatch && method === 'GET') {
    const name = decodeURIComponent(suggestionMatch[1]);
    if (!name.trim()) fail(400, 'A domain name is required.');
    // The real endpoint answers for names that are not domains yet: linking a
    // domain to an app is exactly when "is there a certificate for this?" is asked.

    // Mirrors the server's rule: an unreadable certificate is never offered,
    // and the mock has no SAN metadata, so only the exact folder name matches.
    // A leading `*.` is ignored, as `findCertificateForDomain` does.
    const bare = name.startsWith('*.') ? name.slice(2) : name;
    const cert = s.certs.find((candidate) => candidate.domain === bare && candidate.status !== 'unreadable' && candidate.status !== 'not_issued');
    if (!cert) return { found: false };

    const base = s.settings.sslDir
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '');
    return {
      found: true,
      match: 'exact',
      certificate: {
        domain: cert.domain,
        names: [cert.domain],
        certPath: `${base}/${cert.domain}/fullchain.pem`,
        keyPath: `${base}/${cert.domain}/privkey.pem`,
        expiry: cert.expiry,
        daysLeft: cert.daysLeft,
        status: cert.status,
      },
    };
  }

  const domainMatch = /^\/domains\/([^/]+)(\/[a-z]+)?$/.exec(path);
  if (domainMatch) {
    const name = decodeURIComponent(domainMatch[1]);
    const suffix = domainMatch[2] ?? '';
    const index = s.domains.findIndex((d) => d.name === name);
    const existing = index >= 0 ? s.domains[index] : undefined;

    if (suffix === '/notifications') {
      if (!existing) fail(404, `Domain not found: ${name}`);
      if (method === 'GET') return existing.notifications;
      if (method === 'PUT') {
        existing.notifications = normaliseNotifications(data);
        persist();
        return existing.notifications;
      }
    }

    if (suffix === '/toggle' && method === 'PUT') {
      if (!existing) fail(404, `Domain not found: ${name}`);
      existing.enabled = !existing.enabled;
      existing.configFile = existing.enabled
        ? `/etc/nginx/conf.d/${name}.conf`
        : `/etc/nginx/conf.d/${name}.conf.disabled`;
      existing.updatedAt = new Date().toISOString();
      persist();
      return { enabled: existing.enabled };
    }

    if (suffix === '/reload' && method === 'POST') {
      if (!existing) fail(404, `Domain not found: ${name}`);
      return { message: 'nginx reloaded successfully' };
    }

    if (suffix && suffix !== '/notifications' && suffix !== '/toggle' && suffix !== '/reload') {
      fail(404, 'Not found');
    }

    if (!suffix && method === 'PUT') {
      if (!existing) fail(404, `Domain not found: ${name}`);
      const merged: Domain = {
        ...existing,
        ...(data as Partial<Domain>),
        name,
        updatedAt: new Date().toISOString(),
        ssl: { ...existing.ssl, ...asRecord(data.ssl) },
        performance: { ...existing.performance, ...asRecord(data.performance) },
        security: { ...existing.security, ...asRecord(data.security) },
        advanced: { ...existing.advanced, ...asRecord(data.advanced) },
        notifications: data.notifications
          ? normaliseNotifications(data.notifications)
          : existing.notifications,
      };
      sslShapeCheck(s, merged);
      s.domains[index] = merged;
      persist();
      return merged;
    }

    if (!suffix && method === 'DELETE') {
      if (!existing) fail(404, `Domain not found: ${name}`);
      const deleteCert = query?.deleteCert === true || query?.deleteCert === 'true';
      s.domains.splice(index, 1);
      if (deleteCert) s.certs = s.certs.filter((c) => c.domain !== name);
      persist();
      return { deleted: name, certDeleted: Boolean(deleteCert) };
    }
  }

  // ── SSL ───────────────────────────────────────────────────────────────────
  if (path === '/ssl' && method === 'GET') return s.certs;

  if (path === '/ssl/create' && method === 'POST') {
    const input = data as unknown as SslCreateInput;
    const name = String(input.domain ?? '').trim();
    if (!name) fail(400, 'domain is required');
    const opId = mockOpId(input.opId);
    const startedAt = Date.now();

    if (input.validationMethod === 'dns') {
      const token = Math.random().toString(36).slice(2, 12);
      s.pendingDns[name] = {
        txtName: `_acme-challenge.${name.replace(/^\*\./, '')}`,
        txtValue: `${token}${token.split('').reverse().join('')}`,
        opId,
        startedAt,
      };
      persist();
      // The server reports the stages up to the paused challenge, then waits
      // for the TXT record. The 202 itself arrives immediately.
      void playMockStages(opId, name, startedAt, PRELUDE_STEPS).then(() =>
        emitSslProgress(
          opId,
          name,
          startedAt,
          'challenge ready',
          'running',
          'Waiting for the DNS TXT record'
        )
      );
      return {
        status: 'waiting_dns',
        opId,
        domain: name,
        txtName: s.pendingDns[name].txtName,
        txtValue: s.pendingDns[name].txtValue,
        hint: 'Add a DNS TXT record with the name and value above, then confirm.',
      };
    }

    if (isCloudflareRedirectExample(name)) {
      return failMockPreflight(opId, name, startedAt);
    }

    return playMockStages(opId, name, startedAt, [...PRELUDE_STEPS, ...CHALLENGE_STEPS, ...TAIL_STEPS])
      .then(() => {
        upsertCertificate(s, name, 90);
        persist();
        return {
          success: true,
          opId,
          certPath: `/etc/easy-devops/ssl/${name}/fullchain.pem`,
          keyPath: `/etc/easy-devops/ssl/${name}/privkey.pem`,
          mode: 'proxy',
          fellBack: false,
          nginxDownMs: 0,
          staging: false,
          preflight: mockPreflight(name),
          summary:
            'The HTTP-01 challenge was answered through nginx, so nginx stayed running for the whole issuance.',
        };
      });
  }

  if (path === '/ssl/create-confirm' && method === 'POST') {
    const name = String(data.domain ?? '').trim();
    const pending = s.pendingDns[name];
    if (!pending) {
      fail(404, 'No DNS challenge is pending for this domain. Start a new certificate issuance.', {
        error: 'no_pending_challenge',
      });
    }
    const opId = pending.opId ?? mockOpId(undefined);
    const startedAt = pending.startedAt ?? Date.now();
    delete s.pendingDns[name];
    persist();
    return playMockStages(opId, name, startedAt, [
      {
        stage: 'challenge ready',
        status: 'ok',
        detail: 'The DNS TXT record is ready',
        wait: 120,
      },
      {
        stage: 'waiting for validation',
        status: 'running',
        detail: "Waiting for Let's Encrypt validation",
        wait: 320,
      },
      {
        stage: 'waiting for validation',
        status: 'ok',
        detail: "Let's Encrypt validated the DNS record",
        wait: 260,
      },
      ...TAIL_STEPS,
    ]).then(() => {
      upsertCertificate(s, name, 90);
      persist();
      return {
        success: true,
        opId,
        certPath: `/etc/easy-devops/ssl/${name}/fullchain.pem`,
        keyPath: `/etc/easy-devops/ssl/${name}/privkey.pem`,
        mode: 'dns',
        staging: false,
        preflight: mockPreflight(name),
        summary: 'The DNS TXT record was found and the certificate was issued.',
      };
    });
  }

  if (path === '/ssl/create-cancel' && method === 'POST') {
    const name = String(data.domain ?? '').trim();
    if (!s.pendingDns[name]) {
      fail(404, 'No DNS challenge is pending for this domain.', { error: 'no_pending_challenge' });
    }
    delete s.pendingDns[name];
    persist();
    return { cancelled: true };
  }

  const renewMatch = /^\/ssl\/renew\/([^/]+)$/.exec(path);
  if (renewMatch && method === 'POST') {
    const name = decodeURIComponent(renewMatch[1]);
    if (!s.certs.some((c) => c.domain === name)) fail(404, `Domain '${name}' not found`);
    const opId = mockOpId(data.opId);
    const startedAt = Date.now();
    // Renewal plays the same nine stages; the mock keeps it a little shorter.
    return playMockStages(
      opId,
      name,
      startedAt,
      [...PRELUDE_STEPS, ...CHALLENGE_STEPS, ...TAIL_STEPS],
      0.6
    ).then(() => {
      upsertCertificate(s, name, 90);
      persist();
      return {
        success: true,
        opId,
        certPath: `/etc/easy-devops/ssl/${name}/fullchain.pem`,
        keyPath: `/etc/easy-devops/ssl/${name}/privkey.pem`,
        mode: 'proxy',
        fellBack: false,
        nginxDownMs: 0,
        staging: false,
        preflight: mockPreflight(name),
        summary: 'Renewed over HTTP-01 with nginx serving the challenge.',
      };
    });
  }

  if (path === '/ssl/renew-all' && method === 'POST') {
    const opId = mockOpId(data.opId);
    const startedAt = Date.now();
    const expiring = s.certs.filter((c) => c.daysLeft !== null && c.daysLeft < 30);

    // One domain at a time, exactly like the server: every frame shares the
    // request's opId and is told apart by its domain.
    return (async () => {
      const results = [];
      for (const cert of expiring) {
        await playMockStages(
          opId,
          cert.domain,
          startedAt,
          [...PRELUDE_STEPS, ...CHALLENGE_STEPS, ...TAIL_STEPS],
          0.35
        );
        upsertCertificate(s, cert.domain, 90);
        persist();
        results.push({
          domain: cert.domain,
          opId,
          success: true,
          certPath: `/etc/easy-devops/ssl/${cert.domain}/fullchain.pem`,
          keyPath: `/etc/easy-devops/ssl/${cert.domain}/privkey.pem`,
          mode: 'proxy',
          fellBack: false,
          nginxDownMs: 0,
          configRegenerated: false,
          nginxReloaded: true,
          preflight: mockPreflight(cert.domain),
          summary: 'Renewed over HTTP-01 with nginx serving the challenge.',
        });
      }
      return results;
    })();
  }

  const deleteSslMatch = /^\/ssl\/([^/]+)$/.exec(path);
  if (deleteSslMatch && method === 'DELETE') {
    const name = decodeURIComponent(deleteSslMatch[1]);
    if (!s.certs.some((c) => c.domain === name)) fail(404, `Certificate '${name}' not found`);

    const base = s.settings.sslDir
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '');
    const directory = `${base}/${name}`;
    const references = certConfigReferences(s, name);

    if (references.length > 0) {
      fail(409, 'certificate is still referenced by nginx', {
        error: 'cert_in_use',
        directory,
        references,
        hint:
          'At least one nginx config still points at this certificate. ' +
          'Disable SSL on those domains (or remove the lines) before deleting it.',
      });
    }

    s.certs = s.certs.filter((c) => c.domain !== name);
    persist();
    return { deleted: name, directory };
  }

  // ── Nginx ─────────────────────────────────────────────────────────────────
  if (path === '/nginx/status' && method === 'GET') return s.nginx;

  if (path === '/nginx/configs' && method === 'GET') return Object.keys(s.configs);

  if (path === '/nginx/logs' && method === 'GET') return { lines: s.errorLog };

  const configMatch = /^\/nginx\/config\/([^/]+)$/.exec(path);
  if (configMatch) {
    const filename = decodeURIComponent(configMatch[1]);
    if (method === 'GET') {
      const content = s.configs[filename];
      if (content === undefined) throw new ApiError(404, { error: 'Config file not found' });
      return { content };
    }
    if (method === 'POST') {
      const content = String(data.content ?? '');
      if (content.includes('definitely-broken')) {
        throw new ApiError(400, {
          error: 'nginx config test failed',
          success: false,
          output:
            'nginx: [emerg] unknown directive "definitely-broken" in /etc/nginx/conf.d/' +
            filename +
            ':1\nnginx: configuration file /etc/nginx/nginx.conf test failed\nThe previous file was restored.',
        });
      }
      s.configs[filename] = content;
      persist();
      return { success: true, output: nginxTestOutput() };
    }
  }

  const nginxAction = /^\/nginx\/(start|stop|restart|reload|test)$/.exec(path);
  if (nginxAction && method === 'POST') {
    const action = nginxAction[1];
    if (action === 'start') s.nginx = { ...s.nginx, running: true, pid: s.nginx.pid ?? 1421 };
    if (action === 'stop') s.nginx = { ...s.nginx, running: false, pid: null };
    if (action === 'test') persist();
    if (action !== 'test') persist();
    return { success: true, output: action === 'test' ? nginxTestOutput() : `nginx ${action}: ok` };
  }

  // ── Processes & service ───────────────────────────────────────────────────
  if (path === '/processes' && method === 'GET') return s.processes;

  if (path === '/service' && method === 'GET') {
    if (s.scenario === 'service-pending' && s.service.probes?.pending) {
      if (s.pendingUntil !== null && Date.now() < s.pendingUntil) return s.service;
      // The probes finish: answer with the measured shape from now on, the way
      // the real cache fills in between two reads.
      s.service = {
        ...s.service,
        pm2: { installed: true, version: '6.0.14', path: '/usr/local/bin/pm2' },
        probes: { ageMs: 2_400, fresh: true, pending: false, refreshing: false },
        backgroundService: {
          ...s.service.backgroundService,
          state: 'active',
          enabledOnBoot: true,
        },
      };
      s.pendingUntil = null;
      persist();
    }
    return s.service;
  }

  const serviceActionMatch = /^\/service\/(start|stop|restart)$/.exec(path);
  if (serviceActionMatch && method === 'POST') {
    const action = serviceActionMatch[1] as ServiceAction;
    const bg = s.service.backgroundService;

    if (!bg.installed) {
      fail(409, 'not_installed', {
        action,
        message: 'The background service is not installed.',
        command: 'ezz service install',
        backgroundService: clone(bg),
      });
    }

    if (s.scenario === 'service-elevation') {
      fail(403, 'elevation_required', {
        action,
        message: `${action === 'start' ? 'Starting' : action === 'stop' ? 'Stopping' : 'Restarting'} the service needs root, and the dashboard cannot elevate itself.`,
        command: `sudo systemctl ${action} easy-devops`,
        shell: 'a terminal with sudo',
        backgroundService: clone(bg),
      });
    }

    if (action === 'start' && bg.running) {
      fail(409, 'already_running', {
        action,
        message: 'The background service is already running.',
        backgroundService: clone(bg),
      });
    }

    if (action === 'stop' && bg.running) {
      s.service.backgroundService = {
        ...bg,
        running: false,
        connected: false,
        pid: null,
        version: null,
        startedAt: null,
        heartbeatAgeMs: null,
        jobsRunningHere: true,
        jobsOwnerPid: null,
        jobsOwnerRole: 'dashboard',
        stoppedByUser: true,
        stoppedAt: new Date().toISOString(),
        state: 'inactive',
        detail: 'The service is stopped.',
      };
    } else if (action !== 'stop') {
      const pid = 4000 + Math.floor(Math.random() * 800);
      s.service.backgroundService = {
        ...bg,
        running: true,
        connected: true,
        pid,
        version: '1.2.1',
        startedAt: Date.now(),
        heartbeatAgeMs: 1_000,
        jobsRunningHere: false,
        jobsOwnerPid: pid,
        jobsOwnerRole: 'daemon',
        stoppedByUser: false,
        stoppedAt: null,
        state: 'active',
        detail: null,
        restarts: action === 'restart' ? bg.restarts + 1 : bg.restarts,
      };
    }

    persist();
    notifyServiceChanged();
    return {
      ok: true,
      action,
      output: `service ${action}: ok`,
      backgroundService: clone(s.service.backgroundService),
    };
  }

  const processMatch = /^\/processes\/([^/]+)\/(logs|start|stop|restart|reload)$/.exec(path);
  if (processMatch) {
    const name = decodeURIComponent(processMatch[1]);
    const action = processMatch[2];
    const app = s.processes.apps.find((a) => a.name === name);
    if (!app && action !== 'logs') fail(404, `PM2 has no process named "${name}"`);

    if (action === 'logs' && method === 'GET') {
      if (!app) fail(404, `PM2 has no process named "${name}"`);
      return { name, lines: processLogLines(name) };
    }

    if (method === 'POST' && app) {
      if (action === 'stop') {
        app.status = 'stopped';
        app.pid = null;
        app.cpu = null;
        app.memoryBytes = null;
        app.uptimeMs = null;
      } else {
        app.status = 'online';
        app.pid = 2000 + Math.floor(Math.random() * 800);
        app.cpu = 0.4;
        app.memoryBytes = 90_000_000;
        app.uptimeMs = 1_000;
        app.startedAt = Date.now();
        if (action === 'restart' || action === 'reload') app.restarts += 1;
      }
      persist();
      return {
        ok: true,
        name,
        action: action as ProcessAction,
        managed: app.managed,
        output: `pm2 ${action} ${name}: ok`,
      };
    }
  }

  // ── Settings ──────────────────────────────────────────────────────────────
  if (path === '/settings' && method === 'GET') return s.settings;

  if (path === '/settings' && method === 'POST') {
    const next = { ...s.settings };
    let needsRestart = false;

    if (data.dashboardPort !== undefined) {
      const port = Number(data.dashboardPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        fail(400, 'Port must be between 1 and 65535.');
      }
      if (port !== s.settings.dashboardPort) needsRestart = true;
      next.dashboardPort = port;
    }
    if (data.dashboardPassword !== undefined) {
      const password = String(data.dashboardPassword);
      if (password.length < 6) fail(400, 'Password must be at least 6 characters long.');
      next.hasPassword = true;
      next.dashboardAuth = 'password';
      s.hasPassword = true;
      s.authMode = 'password';
    }
    if (data.dashboardBindAddress !== undefined) {
      const bind = String(data.dashboardBindAddress);
      if (!['127.0.0.1', '::1'].includes(bind)) {
        fail(400, 'The dashboard must listen on this machine. Use a local HTTPS proxy or secure tunnel for remote access.', {
          reason: 'dashboard_requires_loopback',
        });
      }
      if (bind !== s.settings.dashboardBindAddress) needsRestart = true;
      next.dashboardBindAddress = bind;
      next.bindsToLoopbackOnly = true;
    }
    if (data.dashboardAuth !== undefined) {
      if (!['password', 'none'].includes(String(data.dashboardAuth))) {
        fail(400, "Authentication must be 'password' or 'none'");
      }
      next.dashboardAuth = data.dashboardAuth as 'password' | 'none';
    }
    if (data.dashboardUi !== undefined) {
      if (data.dashboardUi !== 'classic' && data.dashboardUi !== 'new') {
        fail(400, "The dashboard UI must be 'classic' or 'new'.");
      }
      if (data.dashboardUi !== s.settings.dashboardUi) needsRestart = true;
      next.dashboardUi = data.dashboardUi;
    }
    if (data.nginxDir !== undefined) {
      const value = String(data.nginxDir).trim();
      if (!value) fail(400, 'Nginx directory must be a non-empty string');
      next.nginxDir = value;
    }
    if (data.sslDir !== undefined) {
      const value = String(data.sslDir).trim();
      if (!value) fail(400, 'SSL directory must be a non-empty string');
      next.sslDir = value;
    }
    if (data.acmeEmail !== undefined) {
      const value = String(data.acmeEmail).trim();
      if (value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        fail(400, 'Enter a valid email address.');
      }
      next.acmeEmail = value;
    }
    if (data.deployDir !== undefined) {
      const value = String(data.deployDir ?? '').trim();
      if (value && !/^(\/|[A-Za-z]:[\\/])/.test(value)) fail(400, 'Use an absolute path, such as /srv/ez_deploys or D:\\ez_deploys.');
      next.deployDir = value || next.deployDirDefault;
      next.deployDirIsDefault = !value;
    }
    if (data.sslAutoRenew !== undefined) {
      if (typeof data.sslAutoRenew !== 'boolean') fail(400, 'sslAutoRenew must be true or false');
      next.sslAutoRenew = data.sslAutoRenew;
    }
    if (data.sslAutoRenewDays !== undefined) {
      const days = Number(data.sslAutoRenewDays);
      if (!Number.isInteger(days) || days < 1 || days > 30) {
        fail(400, 'Auto-renew days must be a whole number from 1 to 30');
      }
      next.sslAutoRenewDays = days;
    }

    const nextAuth = next.dashboardAuth;

    s.settings = next;
    s.authMode = nextAuth;
    persist();
    return {
      success: true,
      needsRestart,
      dashboardAuth: nextAuth,
      dashboardUi: next.dashboardUi ?? 'classic',
    };
  }

  if (path === '/settings/permissions' && method === 'GET') {
    return { configured: s.permissionsConfigured };
  }

  if (path === '/settings/permissions/setup' && method === 'POST') {
    // Same shape as the server: nothing is installed here. The lines below
    // are the ones the operator runs once in their own terminal.
    return {
      configured: s.permissionsConfigured,
      commands: [
        `t="$(mktemp)" && printf '%s\\n' 'dev ALL=(root) NOPASSWD: /usr/bin/systemctl start nginx, /usr/bin/systemctl stop nginx, /usr/bin/systemctl reload nginx, /usr/bin/systemctl restart nginx, /usr/bin/systemctl status nginx' > "$t" && sudo visudo -cf "$t" && sudo install -o root -g root -m 0440 "$t" /etc/sudoers.d/easy-devops; rc=$?; rm -f "$t"; test $rc -eq 0`,
        'sudo mkdir -p /etc/easy-devops/ssl',
        'sudo chown dev:dev /etc/easy-devops/ssl',
      ],
      refusedDirs: [],
    };
  }

  if (path === '/settings/backup' && method === 'GET') {
    const { hasPassword: _hasPassword, ...safeSettings } = s.settings;
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      config: safeSettings,
      domains: s.domains,
    };
  }

  if (path === '/settings/restore' && method === 'POST') {
    const incoming = asRecord(data);
    if (!incoming.config || typeof incoming.config !== 'object') {
      fail(400, 'Invalid backup: missing config');
    }
    if (Array.isArray(incoming.domains)) {
      s.domains = incoming.domains as Domain[];
    }
    const config = asRecord(incoming.config);
    s.settings = {
      ...s.settings,
      ...(config as Partial<Settings>),
      dashboardAuth: s.settings.dashboardAuth,
      dashboardBindAddress: s.settings.dashboardBindAddress,
      hasPassword: s.hasPassword,
    };
    persist();
    return { success: true };
  }

  if (path === '/settings/channels' && method === 'GET') return s.channels;

  if (path === '/settings/channels' && method === 'POST') {
    const input = data as unknown as ChannelInput;
    if (!input.name?.trim()) fail(400, 'Channel name is required.');
    if (input.type !== 'discord' && input.type !== 'telegram') {
      fail(400, 'Channel type must be discord or telegram.');
    }
    if (input.type === 'discord' && !input.webhookUrl?.trim()) {
      fail(400, 'Discord channels require a webhookUrl.');
    }
    if (input.type === 'telegram' && (!input.botToken?.trim() || !input.chatId?.trim())) {
      fail(400, 'Telegram channels require a botToken and a chatId.');
    }
    const channel: NotificationChannel = {
      id: `ch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: input.name.trim(),
      type: input.type,
      ...(input.type === 'discord'
        ? { webhookUrl: input.webhookUrl?.trim() }
        : { botToken: input.botToken?.trim(), chatId: input.chatId?.trim() }),
      ...(input.message?.trim() ? { message: input.message.trim() } : {}),
    };
    s.channels.push(channel);
    persist();
    return channel;
  }

  const channelMatch = /^\/settings\/channels\/([^/]+)(\/test)?$/.exec(path);
  if (channelMatch) {
    const id = decodeURIComponent(channelMatch[1]);
    const isTest = Boolean(channelMatch[2]);
    const index = s.channels.findIndex((c) => c.id === id);
    if (index === -1) fail(404, 'Channel not found');

    if (isTest && method === 'POST') {
      if (s.channels[index].name.toLowerCase().includes('broken')) {
        fail(500, 'Webhook returned 404 Not Found.');
      }
      return { success: true };
    }
    if (!isTest && method === 'PUT') {
      const existing = s.channels[index];
      const updated: NotificationChannel = {
        ...existing,
        ...(data.name !== undefined ? { name: String(data.name).trim() } : {}),
        ...(existing.type === 'discord' && data.webhookUrl !== undefined
          ? { webhookUrl: String(data.webhookUrl).trim() }
          : {}),
        ...(existing.type === 'telegram' && data.botToken !== undefined
          ? { botToken: String(data.botToken).trim() }
          : {}),
        ...(existing.type === 'telegram' && data.chatId !== undefined
          ? { chatId: String(data.chatId).trim() }
          : {}),
        ...(data.message !== undefined
          ? String(data.message).trim()
            ? { message: String(data.message).trim() }
            : { message: undefined }
          : {}),
      };
      if (!updated.name) fail(400, 'Channel name cannot be empty.');
      s.channels[index] = updated;
      persist();
      return updated;
    }
    if (!isTest && method === 'DELETE') {
      s.channels.splice(index, 1);
      persist();
      return { deleted: id };
    }
  }

  // ── Update ────────────────────────────────────────────────────────────────
  if (path === '/update' && method === 'GET') {
    advanceUpdateRun(s);
    return {
      current: s.update.current,
      latest: s.update.latest,
      reachable: s.update.reachable,
      updateAvailable: s.update.updateAvailable,
      source: s.update.source,
      elevation: s.update.elevation ?? { required: false, command: null, shell: null },
      run: s.update.run,
    };
  }

  if (path === '/update/status' && method === 'GET') {
    advanceUpdateRun(s);
    if (s.update.run?.phase === 'stopping' || s.update.run?.phase === 'updating') {
      // This process has been stopped for the update; see UPDATE_LIFECYCLE.
      throw new ApiError(0, { error: 'Cannot reach the dashboard.' });
    }
    return { current: s.update.current, run: s.update.run };
  }

  if (path === '/update' && method === 'POST') {
    advanceUpdateRun(s);
    // The real server checks this before the source or a running run: the
    // worker would refuse at its first file write anyway.
    if (s.update.elevation?.required) {
      fail(403, 'elevation_required', {
        message:
          'This server runs Easy DevOps as a Windows service in Server mode, so the files this dashboard runs from can only be replaced by an administrator.',
        command: s.update.elevation.command,
        shell: s.update.elevation.shell,
      });
    }
    if (!s.update.source.npmUpdatable) {
      fail(409, `This copy is ${s.update.source.reason}, so npm cannot update it in place.`, {
        source: s.update.source,
      });
    }
    if (s.update.run && !isFinalPhase(s.update.run.phase)) {
      fail(409, 'An update is already running.', { run: s.update.run });
    }
    const version = String(data.version ?? '').trim();
    if (!/^\d+\.\d+\.\d+$/.test(version)) fail(400, 'A version is required.');
    if (version === s.update.current) {
      fail(409, `Easy DevOps is already up to date (v${s.update.current}).`);
    }
    const now = Date.now();
    const run: UpdateRun = {
      id: `upd-${now.toString(36)}`,
      phase: 'starting',
      from: s.update.current,
      to: version,
      step: null,
      reason: null,
      logTail: [],
      startedAt: now,
      updatedAt: now,
    };
    s.update = { ...s.update, run };
    persist();
    return { started: true, run };
  }

  // ── Hub ───────────────────────────────────────────────────────────────────
  if (path === '/hub/status' && method === 'GET') {
    return { ...s.hub, tree: PERMISSION_TREE, comingSoon: COMING_SOON_IDS };
  }

  if (path === '/hub/connect' && method === 'POST') {
    const connectionString = String(data.connectionString ?? '');
    const parsed = /^ezops:\/\/([^|\s]+)\|([^|\s]+)\|([^|\s]+)$/.exec(connectionString);
    if (!parsed) {
      fail(400, 'Paste the connection string exactly as the Hub shows it, including the ezops:// prefix.');
    }
    s.hub = {
      ...seedHub(normalisePermissions({})),
      linked: true,
      hubUrl: parsed[1].startsWith('http') ? parsed[1] : `https://${parsed[1]}`,
      serverId: parsed[2],
      connected: true,
      status: 'connected',
    };
    persist();
    return { ok: true, status: { ...s.hub, tree: PERMISSION_TREE, comingSoon: COMING_SOON_IDS } };
  }

  if (path === '/hub/link' && method === 'DELETE') {
    s.hub = {
      ...s.hub,
      linked: false,
      hubUrl: null,
      serverId: null,
      connected: false,
      status: 'not_linked',
      permissions: normalisePermissions({}),
      lastError: null,
      attempts: 0,
    };
    persist();
    return { ok: true };
  }

  if (path === '/hub/permissions' && method === 'PUT') {
    const permissions = normalisePermissions({ ...s.hub.permissions, ...data });
    s.hub = {
      ...s.hub,
      permissions,
      tree: PERMISSION_TREE,
      comingSoon: COMING_SOON_IDS,
    };
    persist();
    return { permissions, tree: PERMISSION_TREE, comingSoon: COMING_SOON_IDS };
  }

  // ── Deployments ───────────────────────────────────────────────────────────
  if (path === '/deployments' || path.startsWith('/deployments/')) {
    return handleDeployments(method, path, data);
  }

  throw new ApiError(404, { error: `Not found: ${method} ${path}` });
}

/** Entry point used by lib/api.ts when VITE_MOCK=1. */
export async function mockRequest<T>(
  method: HttpMethod,
  path: string,
  body?: unknown,
  query?: QueryParams
): Promise<T> {
  const slow = path.startsWith('/ssl/') || path === '/settings/restore';
  await delay(slow ? 650 + Math.random() * 400 : undefined);
  const result = await Promise.resolve(handle(method, path, body, query ?? {}));
  return clone(result) as T;
}

export function resetMockState(): void {
  const scenario = readScenario();
  state = createState(scenario);
  persist();
  notifyServiceChanged();
}
