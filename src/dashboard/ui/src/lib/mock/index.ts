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
  challengeFixCheck,
  emitSslProgress,
  failMockChallengeFix,
  failMockPreflight,
  isCloudflareRedirectExample,
  mockChallengeDiff,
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
  seedConflicts,
  seedDomains,
  seedErrorLog,
  seedForeignNginxOwner,
  seedHub,
  seedNginxConfigs,
  seedNginxOwner,
  seedNginxStatus,
  seedPermissions,
  seedProcesses,
  seedService,
  seedSettings,
  seedUnmanagedCertificates,
  seedUnsupportedNginxOwner,
  isoDaysFromNow,
} from './fixtures';
import type {
  BackgroundServiceEvent,
  ApplyWarning,
  CertConfigReference,
  Certificate,
  ChannelInput,
  Domain,
  DomainNotifications,
  HubStatus,
  HubAgentStateEvent,
  NginxBackup,
  NginxOwner,
  NginxStatus,
  NotificationChannel,
  PendingApply,
  PermissionMap,
  ProcessAction,
  ProcessesResponse,
  ServerFeaturePlan,
  ServerFeaturesSnapshot,
  ServerFeaturesState,
  ServerNameConflict,
  ServiceAction,
  ServiceOperatorHelper,
  ServiceStatus,
  Settings,
  SslCreateInput,
  UnmanagedCertificate,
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
  | 'service-operator-access'
  | 'service-windows-server'
  | 'service-helper-not-installed'
  | 'service-helper-failed'
  | 'nginx-reject-on'
  | 'nginx-reject-conflict'
  | 'nginx-owner-foreign'
  | 'nginx-pending'
  | 'nginx-pending-stopped'
  | 'nginx-elevation'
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
  'service-operator-access',
  'service-windows-server',
  'service-helper-not-installed',
  'service-helper-failed',
  'nginx-reject-on',
  'nginx-reject-conflict',
  'nginx-owner-foreign',
  'nginx-pending',
  'nginx-pending-stopped',
  'nginx-elevation',
  'update-elevation',
  'login',
  'setup',
  'setupcode',
  'setupcode-expired',
  'none',
];
const STORAGE_PREFIX = 'ez-mock-state-v7';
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

interface MockBackup extends NginxBackup {
  content: string;
}

interface MockRejectUnknownState {
  enabled: boolean;
  setting: boolean;
  notice: boolean;
  mode: 'reject_handshake' | 'self_signed' | null;
  conflicts: Array<{ file: string; port: number; line: number; distroDefault: boolean }>;
  hosts: Array<{ host: string; count: number; lastSeen: string }>;
  source: string;
  note: string;
  challengePath: boolean;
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
  serverFeatures: ServerFeaturesSnapshot;
  /** `service-pending`: /service stays pending until this moment, so the
   *  first (StrictMode-doubled) reads all see the unfinished-probe shape. */
  pendingUntil: number | null;
  settings: Settings;
  handEditedDomains: string[];
  nginxBackups: Record<string, MockBackup[]>;
  challengeFixed: string[];
  rejectUnknown: MockRejectUnknownState;
  /** 1.4.11 additive mock state. */
  nginxOwner: NginxOwner;
  pendingNginxApply: PendingApply | null;
  conflicts: ServerNameConflict[];
  unmanagedCerts: UnmanagedCertificate[];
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

function runningOperatorHelper(version = '1.4.11'): ServiceOperatorHelper {
  return {
    supported: true,
    installed: true,
    running: true,
    state: 'running',
    version,
    expectedVersion: version,
    serviceConnected: true,
    lastError: null,
    fix: null,
    text: `Operator helper: running (v${version})`,
  };
}

function notInstalledOperatorHelper(): ServiceOperatorHelper {
  return {
    supported: true,
    installed: false,
    running: false,
    state: 'not_installed',
    version: null,
    expectedVersion: '1.4.11',
    serviceConnected: false,
    lastError: null,
    fix: 'run ezz operator install from an Administrator PowerShell.',
    text:
      'Operator helper: not installed (optional) — install with ezz operator install from an Administrator PowerShell (Settings → Service also offers it).',
  };
}

function failedOperatorHelper(): ServiceOperatorHelper {
  return {
    supported: true,
    installed: true,
    running: false,
    state: 'failed',
    version: '1.4.11',
    expectedVersion: '1.4.11',
    serviceConnected: false,
    lastError: 'pipe host exited with code 1',
    fix: 'run ezz operator start from an Administrator PowerShell.',
    text:
      'Operator helper: failed - pipe host exited with code 1. Fix: run ezz operator start from an Administrator PowerShell.',
  };
}

function unsupportedOperatorHelper(): ServiceOperatorHelper {
  return {
    supported: false,
    installed: false,
    running: false,
    state: 'unsupported',
    version: null,
    expectedVersion: null,
    serviceConnected: false,
    lastError: null,
    fix: null,
    text: 'The operator helper is only for Windows Server installs.',
  };
}

/** 1.4.12 Part C: Windows Server features snapshot (all on by default in the mock). */
function createServerFeaturesSnapshot(on: boolean): ServerFeaturesSnapshot {
  const features: ServerFeaturesState = on
    ? {
        operatorHelper: {
          on: true,
          state: 'running',
          installed: true,
          running: true,
          version: '1.4.12',
          expectedVersion: '1.4.12',
          lastError: null,
          text: 'on — running (v1.4.12)',
          fix: null,
        },
        nginxManagedByService: { on: true, text: 'on' },
        nginxStartWithService: { on: true, effective: true, text: 'on' },
        nginxOwner: {
          on: true,
          running: true,
          owner: 'service',
          ownerName: 'NT SERVICE\\EasyDevOps',
          isService: true,
          text: 'on — owned by NT SERVICE\\EasyDevOps',
          fix: null,
        },
        startupEntries: {
          on: true,
          count: 0,
          moved: 0,
          entries: [],
          text: 'on — no nginx Startup entries found',
          fix: null,
        },
      }
    : {
        operatorHelper: {
          on: false,
          state: 'not_installed',
          installed: false,
          running: false,
          version: null,
          expectedVersion: '1.4.12',
          lastError: null,
          text: 'off — not installed',
          fix: 'Run ezz operator install from an Administrator PowerShell.',
        },
        nginxManagedByService: { on: false, text: 'off — only the service controls nginx' },
        nginxStartWithService: { on: false, effective: false, text: 'off' },
        nginxOwner: {
          on: false,
          running: true,
          owner: 'user',
          ownerName: 'OPS\\deploy',
          isService: false,
          text: 'off — running as OPS\\deploy, not the service',
          fix: 'Run ezz server enable-all --confirm from an Administrator PowerShell to move nginx under the service.',
        },
        startupEntries: {
          on: true,
          count: 0,
          moved: 0,
          entries: [],
          text: 'on — no nginx Startup entries found',
          fix: null,
        },
      };

  const lines = [
    `  Operator helper: ${features.operatorHelper.text}`,
    `  nginx is managed by the service: ${features.nginxManagedByService.on ? 'on' : 'off'}`,
    `  Start nginx with the service: ${features.nginxStartWithService.on ? 'on' : 'off'}`,
    `  nginx owner: ${features.nginxOwner.text}`,
    `  nginx Startup entries: ${features.startupEntries.text}`,
    on
      ? 'All Windows Server features are on.'
      : 'Not all Windows Server features are on — run ezz server enable-all --confirm from an Administrator PowerShell.',
  ];

  const plan = (undo: boolean): ServerFeaturePlan => {
    const steps = undo
      ? [
          {
            id: 'startup-restore',
            title: 'Restore the moved nginx Startup entries from the backup folder',
            willRun: false,
            detail: 'No moved Startup entries to restore.',
          },
          {
            id: 'nginx-owner-restore',
            title: 'Hand nginx back to your account — sites down a few seconds',
            willRun: on,
            detail: on
              ? 'nginx will be stopped for a few seconds and started directly by your administrator account.'
              : 'nginx is not running under the service; nothing to hand back.',
          },
          {
            id: 'nginx-settings',
            title: 'Turn off "nginx is managed by the service" and "Start nginx with the service"',
            willRun: on,
            detail: on
              ? 'Both settings are turned off; the service stops controlling nginx.'
              : 'Both settings are already off.',
          },
          {
            id: 'operator-helper',
            title: 'Uninstall the operator helper',
            willRun: on,
            detail: on
              ? 'Ends and deletes the task and removes the helper key and script; PM2 apps, nginx and certificates are untouched.'
              : 'The operator helper is not installed.',
          },
        ]
      : [
          {
            id: 'operator-helper',
            title: 'Install and start the operator helper',
            willRun: !on,
            detail: on
              ? 'Already on — running (v1.4.12).'
              : 'Creates the locked-down pipe host task and key; the helper runs as your account with least privilege.',
          },
          {
            id: 'nginx-settings',
            title: 'Turn on "nginx is managed by the service" and "Start nginx with the service"',
            willRun: !on,
            detail: on ? 'Already on.' : 'Lets the background service control nginx and start it at boot.',
          },
          {
            id: 'nginx-owner',
            title: 'Move nginx under the Easy DevOps service — sites down a few seconds',
            willRun: !on,
            detail: on
              ? 'Already owned by the service.'
              : 'Currently running as OPS\\deploy; nginx will be stopped for a few seconds while it is moved.',
          },
          {
            id: 'startup-cleanup',
            title: 'Move nginx Startup shortcuts/scripts into the backup folder (never deleted)',
            willRun: false,
            detail: 'No nginx Startup entries found.',
          },
        ];
    const heading = undo
      ? 'Undo all Windows Server features (restore the 1.4.11 state):'
      : 'Enable all Windows Server features:';
    const planLines = [heading];
    for (const step of steps) {
      planLines.push(`  [${step.willRun ? 'run' : 'skip'}] ${step.title}`);
      if (step.detail) planLines.push(`         ${step.detail}`);
    }
    const willRun = steps.filter((step) => step.willRun).length;
    if (willRun === 0) {
      planLines.push(
        undo ? 'Nothing to undo — every feature is already off.' : 'Everything is already on.'
      );
    } else {
      planLines.push('Steps run independently; a failed step never undoes or blocks the others.');
    }
    return {
      action: undo ? 'undo' : 'enableAll',
      supported: true,
      steps,
      lines: planLines,
      summary: planLines.join('\n'),
      willRun,
    };
  };

  return {
    ok: true,
    supported: true,
    needed: true,
    platform: 'windows',
    serverMode: true,
    features,
    allOn: on,
    capabilities: { enableAll: true, undo: true },
    text: `Windows Server features:\n${lines.join('\n')}`,
    lines,
    plans: { enableAll: plan(false), undo: plan(true) },
  };
}

const SERVER_SCENARIOS: ReadonlySet<MockScenario> = new Set([
  'service-windows-server',
  'service-helper-not-installed',
  'service-helper-failed',
  'nginx-owner-foreign',
  'nginx-pending',
  'nginx-pending-stopped',
]);

function serviceForScenario(scenario: MockScenario): ServiceStatus {
  const service = seedService();
  const base = service.backgroundService;
  service.operatorHelper = unsupportedOperatorHelper();
  service.nginxOwner = seedUnsupportedNginxOwner();
  service.pendingNginxApply = null;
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

  if (scenario === 'service-operator-access') {
    service.configDirAccess = {
      ok: false,
      failures: [{ dir: 'C:\\nginx', status: 'denied', code: 'EACCES', op: 'write' }],
      results: [{ dir: 'C:\\nginx', status: 'denied', code: 'EACCES', op: 'write' }],
      fix: 'Run the same command from an Administrator PowerShell (ezz --dash), or once: ezz service repair from an Administrator PowerShell, which gives your account access.',
    };
    service.operatorConfigAccess = {
      ok: false,
      dirs: [
        {
          dir: 'C:\\nginx',
          status: 'failed',
          reason: 'the grant failed: access is denied',
          restored: true,
        },
        {
          dir: 'C:\\ssl',
          status: 'failed',
          reason: 'the grant failed: access is denied',
          restored: true,
        },
      ],
      fix: 'Run ezz service repair from an Administrator PowerShell.',
      at: new Date().toISOString(),
    };
    service.pm2Boot = 'pm2-startup';
  }

  if (SERVER_SCENARIOS.has(scenario)) {
    service.backgroundService = {
      ...base,
      mechanism: 'winsw',
      mode: 'server',
      serverMode: true,
    };
  }

  if (scenario === 'service-windows-server') {
    service.operatorHelper = runningOperatorHelper();
    service.nginxOwner = seedNginxOwner();
    service.pm2 = { ...service.pm2, via: 'helper' };
  }

  if (scenario === 'service-helper-not-installed') {
    service.operatorHelper = notInstalledOperatorHelper();
    service.nginxOwner = seedForeignNginxOwner();
  }

  if (scenario === 'service-helper-failed') {
    service.operatorHelper = failedOperatorHelper();
    service.nginxOwner = seedForeignNginxOwner();
  }

  if (scenario === 'nginx-owner-foreign') {
    service.operatorHelper = notInstalledOperatorHelper();
    service.nginxOwner = seedForeignNginxOwner();
  }

  if (scenario === 'nginx-pending') {
    service.operatorHelper = runningOperatorHelper();
    service.nginxOwner = seedNginxOwner();
    service.pendingNginxApply = {
      pending: true,
      reason: 'reload_failed',
      detail:
        'nginx reload failed: Access is denied (OpenEvent). nginx is owned by OPS\\deploy, not the Easy DevOps service (NT SERVICE\\EasyDevOps), so the service cannot signal it. Fix: turn on "nginx is managed by the service" (Settings → Service) and use the one-click owner fix (ezz nginx owner-fix from an Administrator PowerShell).',
      files: ['/etc/nginx/conf.d/app.example.com.conf'],
      at: new Date().toISOString(),
    };
  }

  if (scenario === 'nginx-pending-stopped') {
    service.operatorHelper = runningOperatorHelper();
    service.nginxOwner = { ...seedNginxOwner(), running: false, pids: [], text: 'nginx is not running.' };
    service.pendingNginxApply = {
      pending: true,
      reason: 'nginx_stopped',
      detail: null,
      files: ['/etc/nginx/conf.d/app.example.com.conf'],
      at: new Date().toISOString(),
    };
  }

  return service;
}

function seedRejectUnknown(scenario: MockScenario): MockRejectUnknownState {
  const hosts = [
    { host: 'unknown.example.net', count: 14, lastSeen: isoDaysFromNow(-0.2) },
    { host: 'scanner.invalid', count: 3, lastSeen: isoDaysFromNow(-1.4) },
  ];
  if (scenario === 'nginx-reject-on') {
    return {
      enabled: true,
      setting: true,
      notice: false,
      mode: 'reject_handshake',
      conflicts: [],
      hosts,
      source: '/etc/nginx/logs/easy-devops-unknown.log',
      note: '',
      challengePath: false,
    };
  }
  if (scenario === 'nginx-reject-conflict') {
    return {
      enabled: false,
      setting: false,
      notice: true,
      mode: null,
      conflicts: [
        {
          file: '/etc/nginx/conf.d/custom-default.conf',
          port: 80,
          line: 2,
          distroDefault: false,
        },
      ],
      hosts,
      source: '/var/log/nginx/access.log',
      note: '',
      challengePath: true,
    };
  }
  return {
    enabled: false,
    setting: false,
    notice: true,
    mode: null,
    conflicts: [
      {
        file: '/etc/nginx/sites-enabled/default',
        port: 80,
        line: 2,
        distroDefault: true,
      },
    ],
    hosts,
    source: '/var/log/nginx/access.log',
    note: '',
    challengePath: true,
  };
}

function seedMockBackups(configs: Record<string, string>): Record<string, MockBackup[]> {
  const appConfig = configs['app.example.com.conf'] ?? '';
  const brokenConfig = configs['broken.example.com.conf'] ?? '';
  return {
    'app.example.com.conf': [
      {
        id: '2026-12-14T10-00-00-000Z-a1b2c3',
        path: '/var/lib/easy-devops/nginx-backups/app.example.com.conf-a1b2c3d4/2026-12-14T10-00-00-000Z-a1b2c3.conf',
        reason: 'editor',
        at: isoDaysFromNow(-1),
        size: appConfig.length,
        sha256: 'a1b2c3d4e5f6',
        content: appConfig.replace(
          'proxy_pass http://127.0.0.1:3000;',
          'proxy_pass http://127.0.0.1:3001;'
        ),
      },
      {
        id: '2026-12-12T08-30-00-000Z-d4e5f6',
        path: '/var/lib/easy-devops/nginx-backups/app.example.com.conf-a1b2c3d4/2026-12-12T08-30-00-000Z-d4e5f6.conf',
        reason: 'domain-save',
        at: isoDaysFromNow(-3),
        size: appConfig.length,
        sha256: 'd4e5f6a1b2c3',
        content: appConfig.replace('gzip on;', 'gzip off;'),
      },
    ],
    'broken.example.com.conf': [
      {
        id: '2026-12-13T09-15-00-000Z-b2c3d4',
        path: '/var/lib/easy-devops/nginx-backups/broken.example.com.conf-b2c3d4e5/2026-12-13T09-15-00-000Z-b2c3d4.conf',
        reason: 'editor',
        at: isoDaysFromNow(-2),
        size: brokenConfig.length,
        sha256: 'b2c3d4e5f6a1',
        content: brokenConfig,
      },
    ],
  };
}

function createState(scenario: MockScenario): MockState {
  const domains = seedDomains();
  const apps = seedApps();
  const permissions = seedPermissions();
  const settings = seedSettings();

  const authenticated =
    scenario === 'dashboard' ||
    scenario === 'none' ||
    scenario.startsWith('service-') ||
    scenario.startsWith('nginx-');
  const firstRun =
    scenario === 'setup' || scenario === 'setupcode' || scenario === 'setupcode-expired';
  const certs = seedCertificates();
  const configs = seedNginxConfigs();
  const service = serviceForScenario(scenario);
  const winServer = SERVER_SCENARIOS.has(scenario);
  const nginxStopped = scenario === 'nginx-pending-stopped';
  const nginx = nginxStopped
    ? { ...seedNginxStatus(), running: false, pid: null }
    : seedNginxStatus();
  service.failingRenewals = certs
    .filter((cert) => cert.renewal?.lastResult === 'failed')
    .map((cert) => ({
      domain: cert.domain,
      lastError: cert.renewal?.lastError ?? null,
      failures: cert.renewal?.failures ?? 0,
      lastAttemptAt: cert.renewal?.lastAttemptAt ?? null,
      lastResult: cert.renewal?.lastResult ?? null,
    }));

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
    certs,
    channels: seedChannels(),
    nginx,
    configs,
    errorLog: seedErrorLog(),
    accessLog: seedAccessLog(),
    processes: { ...seedProcesses(), apps },
    service,
    serverFeatures: createServerFeaturesSnapshot(true),
    pendingUntil: scenario === 'service-pending' ? Date.now() + 1_200 : null,
    settings: {
      ...settings,
      dashboardAuth: scenario === 'none' ? 'none' : 'password',
      canUseNoPassword: true,
      platform: (scenario === 'service-operator-access' || winServer
        ? 'win32'
        : settings.platform) as Settings['platform'],
      ...(winServer
        ? {
            nginxManagedByService:
              scenario === 'service-windows-server' ||
              scenario === 'nginx-pending' ||
              scenario === 'nginx-pending-stopped',
            nginxStartWithService:
              scenario === 'service-windows-server' ||
              scenario === 'nginx-pending' ||
              scenario === 'nginx-pending-stopped',
          }
        : {}),
    },
    handEditedDomains: ['blog.example.com'],
    nginxBackups: seedMockBackups(configs),
    challengeFixed: [],
    rejectUnknown: seedRejectUnknown(scenario),
    nginxOwner: service.nginxOwner ?? seedUnsupportedNginxOwner(),
    pendingNginxApply: service.pendingNginxApply ?? null,
    conflicts: seedConflicts(),
    unmanagedCerts: seedUnmanagedCertificates(),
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
        parsed.handEditedDomains ??= ['blog.example.com'];
        parsed.nginxBackups ??= seedMockBackups(parsed.configs ?? {});
        parsed.challengeFixed ??= [];
        parsed.rejectUnknown ??= seedRejectUnknown(scenario);
        parsed.rejectUnknown.challengePath ??= true;
        parsed.settings.pm2RestoreAfterReboot ??= true;
        parsed.settings.nginxManagedByService ??= false;
        parsed.settings.nginxStartWithService ??= false;
        parsed.service ??= serviceForScenario(scenario);
        parsed.serverFeatures ??= createServerFeaturesSnapshot(true);
        parsed.nginxOwner ??= parsed.service.nginxOwner ?? seedUnsupportedNginxOwner();
        parsed.pendingNginxApply ??= null;
        parsed.conflicts ??= seedConflicts();
        parsed.unmanagedCerts ??= seedUnmanagedCertificates();
        parsed.service.operatorHelper ??= unsupportedOperatorHelper();
        parsed.service.nginxOwner ??= parsed.nginxOwner;
        parsed.service.pendingNginxApply ??= parsed.pendingNginxApply;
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
  const expiry = isoDaysFromNow(days);
  s.certs = s.certs.filter((c) => c.domain !== name);
  s.certs.push({
    domain: name,
    expiry,
    daysLeft,
    status: certStatus(daysLeft),
    renewal: { lastResult: 'renewed', lastError: null, failures: 0, lastAttemptAt: Date.now() },
    served: { notAfter: expiry, fingerprintMatches: true, reason: null, servingFile: null },
  });
}

function failingFromState(s: MockState) {
  return s.certs
    .filter((cert) => cert.renewal?.lastResult === 'failed')
    .map((cert) => ({
      domain: cert.domain,
      lastError: cert.renewal?.lastError ?? null,
      failures: cert.renewal?.failures ?? 0,
      lastAttemptAt: cert.renewal?.lastAttemptAt ?? null,
      lastResult: cert.renewal?.lastResult ?? null,
    }));
}

function mockSslBase(s: MockState): string {
  return s.settings.sslDir
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
}

function domainsUsingCertMock(s: MockState, name: string): string[] {
  const base = mockSslBase(s);
  const needle = `${base}/${name}/`;
  return s.domains
    .filter((domain) => domain.enabled !== false && domain.ssl?.enabled)
    .filter((domain) => {
      const certPath = (
        domain.ssl.certPath || `${base}/${domain.name}/fullchain.pem`
      )
        .replace(/\\/g, '/')
        .replace(/\/{2,}/g, '/');
      const keyPath = (domain.ssl.keyPath || `${base}/${domain.name}/privkey.pem`)
        .replace(/\\/g, '/')
        .replace(/\/{2,}/g, '/');
      if (certPath.includes(needle) || keyPath.includes(needle)) return true;
      return !domain.ssl.certPath && domain.name === name;
    })
    .map((domain) => domain.name);
}

function pushMockBackup(
  s: MockState,
  filename: string,
  content: string,
  reason: string
): MockBackup | null {
  if (content === undefined) return null;
  const at = new Date().toISOString();
  const suffix = Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0');
  const id = `${at.replace(/[:.]/g, '-')}-${suffix}`;
  const backup: MockBackup = {
    id,
    path: `/var/lib/easy-devops/nginx-backups/${filename}/${id}.conf`,
    reason,
    at,
    size: content.length,
    sha256: 'mock-sha256',
    content,
  };
  s.nginxBackups[filename] = [backup, ...(s.nginxBackups[filename] ?? [])].slice(0, 20);
  return backup;
}

function publicBackups(s: MockState, filename: string): NginxBackup[] {
  return (s.nginxBackups[filename] ?? []).map((backup) => ({
    id: backup.id,
    path: backup.path,
    reason: backup.reason,
    at: backup.at,
    size: backup.size,
    sha256: backup.sha256,
  }));
}

function mockConfigDiff(oldText: string, newText: string, filename: string): string {
  if (oldText === newText) return '';
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const out = [
    `--- ${filename}`,
    `+++ ${filename}`,
    `@@ -${start + 1},${oldLines.length} +${start + 1},${newLines.length} @@`,
    ...oldLines.slice(Math.max(0, start - 3), start).map((line) => ` ${line}`),
    ...oldLines.slice(start, oldEnd).map((line) => `-${line}`),
    ...newLines.slice(start, newEnd).map((line) => `+${line}`),
    ...oldLines.slice(oldEnd, oldEnd + 3).map((line) => ` ${line}`),
  ];
  return out.join('\n');
}

function mockElevationFailure(): never {
  fail(403, 'elevation_required', {
    code: 'elevation_required',
    message: 'EACCES: permission denied writing the nginx configuration folder.',
    command: 'ezz --dash',
    shell: 'Administrator PowerShell',
    fix: 'Run the same command from an Administrator PowerShell (ezz --dash), or once: ezz service repair from an Administrator PowerShell, which gives your account access.',
  });
}

function mockNeedsStop(name: string, opId: string): never {
  fail(409, 'needs_stop_confirmation', {
    code: 'needs_stop_confirmation',
    reason: `Standalone mode stops nginx for a few seconds to answer the ACME HTTP-01 challenge for ${name}.`,
    fix: 'Confirm the brief nginx stop (SSL page → Renew, confirm the brief stop; CLI: pass --allow-stop; API: allowStop: true), then retry.',
    opId,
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
    behindCloudflare: Boolean(input.behindCloudflare ?? false),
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

function mockDomainWarnings(domain: Domain): ApplyWarning[] {
  const warnings: ApplyWarning[] = [];
  if (domain.behindCloudflare === true && domain.ssl?.redirect === true) {
    warnings.push({
      code: 'cloudflare_redirect_loop',
      message:
        "This domain is behind Cloudflare with the HTTP → HTTPS redirect on. If Cloudflare's SSL/TLS mode is Flexible the redirect loops.",
      fix: 'Set Cloudflare SSL/TLS encryption mode to Full (strict).',
    });
  }
  // Real answers can also carry plain nginx warning lines next to structured
  // warning objects; keep one in the mock to exercise both shapes.
  if (domain.name === 'api.example.com') {
    warnings.push(
      'nginx: [warn] conflicting server name "api.example.com" on 0.0.0.0:80, ignored'
    );
  }
  return warnings;
}

/**
 * D.9 applied/pending answer shared by the mock domain writes. `nginx-pending`
 * simulates a reload failure after nginx -t passed; `nginx-pending-stopped`
 * simulates a stopped nginx; default answers Applied.
 */
function mockApplyOutcome(
  s: MockState,
  warnings: ApplyWarning[] = [],
  files: string[] = []
): Record<string, unknown> {
  const reloadFailed = s.scenario === 'nginx-pending';
  const stopped = s.scenario === 'nginx-pending-stopped' || s.nginx.running === false;
  if (reloadFailed) {
    const detail =
      s.pendingNginxApply?.detail ??
      'nginx reload failed: Access is denied (OpenEvent). nginx is owned by OPS\\deploy, not the Easy DevOps service (NT SERVICE\\EasyDevOps), so the service cannot signal it. Fix: turn on "nginx is managed by the service" (Settings → Service) and use the one-click owner fix (ezz nginx owner-fix from an Administrator PowerShell).';
    const pending: PendingApply = {
      pending: true,
      reason: 'reload_failed',
      detail,
      files,
      at: new Date().toISOString(),
    };
    s.pendingNginxApply = pending;
    s.service.pendingNginxApply = pending;
    return {
      applied: false,
      saved: true,
      reloaded: false,
      nginxRunning: true,
      code: 'reload_failed',
      error: detail,
      pendingApply: { reason: 'reload_failed' },
      warnings,
    };
  }
  if (stopped) {
    const pending: PendingApply = {
      pending: true,
      reason: 'nginx_stopped',
      detail: null,
      files,
      at: new Date().toISOString(),
    };
    s.pendingNginxApply = pending;
    s.service.pendingNginxApply = pending;
    return {
      applied: false,
      saved: true,
      reloaded: false,
      nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' },
      message: 'Saved; nginx is not running, it will use this when it starts',
      warnings,
    };
  }
  s.pendingNginxApply = null;
  s.service.pendingNginxApply = null;
  return {
    applied: true,
    saved: true,
    reloaded: true,
    nginxRunning: true,
    pendingApply: null,
    warnings,
  };
}

function mockDomainConfigDiff(name: string): string {
  return [
    `--- ${name}.conf`,
    `+++ ${name}.conf (settings)`,
    '@@ -2,3 +2,3 @@',
    ' server {',
    `-    server_name ${name};`,
    `+    server_name ${name} www.${name};`,
    '     listen 80;',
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
    const outcome = mockApplyOutcome(s, mockDomainWarnings(created), [`/etc/nginx/conf.d/${name}.conf`]);
    persist();
    return { ...created, ...outcome };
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

  const configStatusMatch = /^\/domains\/([^/]+)\/config-status$/.exec(path);
  if (configStatusMatch && method === 'GET') {
    const name = decodeURIComponent(configStatusMatch[1]);
    const existing = s.domains.find((d) => d.name === name);
    if (!existing) fail(404, `Domain not found: ${name}`);
    const matches = existing.configStatus?.matchesSettings !== false;
    return {
      file: existing.configFile,
      exists: true,
      status: matches ? 'managed' : 'out-of-step',
      matches: matches ? 'ok' : 'out-of-step',
      matchesSettings: matches,
      diff: matches ? '' : `${mockDomainConfigDiff(name)}\n`,
      reason: matches ? 'the generated config matches the settings' : 'the config file differs from the settings',
    };
  }

  const rewriteMatch = /^\/domains\/([^/]+)\/rewrite-config$/.exec(path);
  if (rewriteMatch && method === 'POST') {
    const name = decodeURIComponent(rewriteMatch[1]);
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const existing = s.domains.find((d) => d.name === name);
    if (!existing) fail(404, `Domain not found: ${name}`);
    if (s.handEditedDomains.includes(name) && data.overwrite !== true) {
      fail(409, 'hand_edited', {
        code: 'hand_edited',
        message: `The nginx config for ${name} was edited by hand. Overwriting replaces it with the generated config.`,
        fix: 'Retry with overwrite: true (the manual version is backed up first).',
      });
    }
    if (s.handEditedDomains.includes(name) && data.overwrite === true) {
      s.handEditedDomains = s.handEditedDomains.filter((entry) => entry !== name);
      pushMockBackup(s, `${name}.conf`, s.configs[`${name}.conf`] ?? '', 'overwrite-hand-edited');
    }
    existing.configStatus = { matches: 'ok', matchesSettings: true };
    const outcome = mockApplyOutcome(s, [], [`/etc/nginx/conf.d/${name}.conf`]);
    persist();
    return {
      ok: outcome.code === 'reload_failed' ? false : true,
      domain: name,
      file: existing.configFile,
      ...outcome,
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
      const outcome = mockApplyOutcome(s, [], [existing.configFile]);
      persist();
      return { enabled: existing.enabled, ...outcome };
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
      if (s.handEditedDomains.includes(name) && data.overwrite !== true) {
        fail(409, 'hand_edited', {
          code: 'hand_edited',
          message:
            `The nginx config for ${name} (/etc/nginx/conf.d/${name}.conf) was edited by hand. ` +
            'To keep your changes, copy the manual version or keep it as a backup and edit the ' +
            'domain settings there; to replace it with the generated config, save with ' +
            'overwrite: true (the manual version is backed up first).',
          fix:
            'Save with overwrite: true to replace the generated config, or keep the manual version (it is backed up first).',
        });
      }
      const { overwrite: _overwrite, ...domainData } = data;
      const merged: Domain = {
        ...existing,
        ...(domainData as Partial<Domain>),
        name,
        updatedAt: new Date().toISOString(),
        ssl: { ...existing.ssl, ...asRecord(domainData.ssl) },
        performance: { ...existing.performance, ...asRecord(domainData.performance) },
        security: { ...existing.security, ...asRecord(domainData.security) },
        advanced: { ...existing.advanced, ...asRecord(domainData.advanced) },
        notifications: domainData.notifications
          ? normaliseNotifications(domainData.notifications)
          : existing.notifications,
      };
      sslShapeCheck(s, merged);
      if (s.handEditedDomains.includes(name) && data.overwrite === true) {
        s.handEditedDomains = s.handEditedDomains.filter((entry) => entry !== name);
        pushMockBackup(
          s,
          `${name}.conf`,
          s.configs[`${name}.conf`] ?? '',
          'overwrite-hand-edited'
        );
      }
      merged.configStatus = { matches: 'ok', matchesSettings: true };
      s.domains[index] = merged;
      const outcome = mockApplyOutcome(s, mockDomainWarnings(merged), [`/etc/nginx/conf.d/${name}.conf`]);
      persist();
      return { ...merged, ...outcome };
    }

    if (!suffix && method === 'DELETE') {
      if (!existing) fail(404, `Domain not found: ${name}`);
      const deleteCert = query?.deleteCert === true || query?.deleteCert === 'true';
      s.domains.splice(index, 1);
      if (deleteCert) s.certs = s.certs.filter((c) => c.domain !== name);
      const outcome = mockApplyOutcome(s, [], [existing.configFile ?? '']);
      persist();
      return { deleted: name, certDeleted: Boolean(deleteCert), ...outcome };
    }
  }

  // ── SSL ───────────────────────────────────────────────────────────────────
  if (path === '/ssl' && method === 'GET') return s.certs;

  if (path === '/ssl/failing-renewals' && method === 'GET') {
    return { failingRenewals: failingFromState(s) };
  }

  if (path === '/ssl/unmanaged' && method === 'GET') {
    return { certificates: s.unmanagedCerts };
  }

  if (path === '/ssl/unmanaged/take-over' && method === 'POST') {
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const file = typeof data.file === 'string' ? data.file : '';
    const entry = s.unmanagedCerts.find((cert) => cert.certFile === file);
    if (!file) fail(400, 'file is required');
    const domainName =
      typeof data.domain === 'string' && data.domain.trim()
        ? data.domain.trim()
        : entry?.names?.[0]?.replace(/^\*\./, '') ?? '';
    if (data.confirm !== true) {
      fail(409, 'needs_confirmation', {
        ok: false,
        code: 'needs_confirmation',
        message: 'Take over the unmanaged certificate with Easy DevOps? The domain config will be backed up, nginx tested and reloaded; an issuance failure changes nothing.',
        fix: 'Retry with confirm: true (issue a managed certificate and point the nginx file at it).',
        domain: domainName || null,
      });
    }
    if (!entry) fail(404, `Unmanaged certificate not found: ${file}`);
    if (!domainName) fail(400, 'No domain name was found for this certificate.');
    const previousPending = s.pendingNginxApply;
    const previousServicePending = s.service.pendingNginxApply;
    const outcome = mockApplyOutcome(s, [], [`/etc/nginx/conf.d/${domainName}.conf`]);
    if (
      outcome.code === 'reload_failed' ||
      outcome.applied !== true ||
      outcome.pendingApply
    ) {
      // Take-over restores the previous nginx file on any failure: no domain or
      // certificate state changes when the apply did not succeed.
      const errorText =
        (typeof outcome.error === 'string' && outcome.error) ||
        (typeof outcome.message === 'string' && outcome.message) ||
        'nginx did not accept the updated certificate config.';
      s.pendingNginxApply = previousPending;
      s.service.pendingNginxApply = previousServicePending;
      persist();
      return {
        ...outcome,
        ok: false,
        code: 'nginx_reload_failed',
        domain: domainName,
        certFile: file,
        restored: true,
        applied: false,
        saved: false,
        reloaded: false,
        pendingApply: null,
        error: errorText,
        fix: 'Fix the nginx error, then try the take-over again.',
      };
    }
    const domain = s.domains.find((d) => d.name === domainName);
    const base = mockSslBase(s);
    if (domain) {
      domain.ssl = {
        ...domain.ssl,
        enabled: true,
        certPath: `${base}/${domainName}/fullchain.pem`,
        keyPath: `${base}/${domainName}/privkey.pem`,
      };
      domain.configStatus = { matches: 'ok', matchesSettings: true };
    }
    s.unmanagedCerts = s.unmanagedCerts.filter((cert) => cert.certFile !== file);
    upsertCertificate(s, domainName, 90);
    persist();
    return {
      ok: true,
      domain: domainName,
      certFile: file,
      managedCertPath: `${base}/${domainName}/fullchain.pem`,
      keyPath: `${base}/${domainName}/privkey.pem`,
      backupId: '2026-12-16T12-00-00-000Z-ab12cd',
      ...outcome,
    };
  }

  if (path === '/ssl/create' && method === 'POST') {
    const input = data as unknown as SslCreateInput;
    const name = String(input.domain ?? '').trim();
    if (!name) fail(400, 'domain is required');
    const opId = mockOpId(input.opId);
    const startedAt = Date.now();

    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    if (name.startsWith('challenge.')) {
      return failMockChallengeFix(opId, name, startedAt);
    }
    if (
      (name.startsWith('standalone.') || name.includes('stopnginx')) &&
      input.allowStop !== true
    ) {
      mockNeedsStop(name, opId);
    }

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
    const cert = s.certs.find((c) => c.domain === name);
    if (!cert) fail(404, `Domain '${name}' not found`);
    const opId = mockOpId(data.opId);
    const startedAt = Date.now();
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const domain = s.domains.find((d) => d.name === name);
    if (cert.autoRenew === 'unused' || (domain && !domain.ssl.enabled)) {
      return {
        ok: true,
        skipped: 'unused',
        notUsed: true,
        domain: name,
        message: 'not used: SSL is off for this domain (or no file uses it)',
        opId,
      };
    }
    if (name === 'api.example.com' && data.allowStop !== true) {
      mockNeedsStop(name, opId);
    }
    if (name === 'legacy.example.com' && !s.challengeFixed.includes(name)) {
      return failMockChallengeFix(opId, name, startedAt);
    }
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
      const reloadFailed = s.scenario === 'nginx-pending';
      if (reloadFailed) {
        return {
          success: true,
          opId,
          certPath: `/etc/easy-devops/ssl/${name}/fullchain.pem`,
          keyPath: `/etc/easy-devops/ssl/${name}/privkey.pem`,
          mode: 'proxy',
          fellBack: false,
          nginxDownMs: 0,
          staging: false,
          nginxReloaded: false,
          applied: false,
          pendingApply: { reason: 'reload_failed' },
          code: 'reload_failed',
          error:
            'nginx reload failed: Access is denied (OpenEvent). nginx is owned by OPS\\deploy, not the Easy DevOps service (NT SERVICE\\EasyDevOps), so the service cannot signal it.',
          preflight: mockPreflight(name),
          summary: 'Renewed over HTTP-01 with nginx serving the challenge.',
        };
      }
      return {
        success: true,
        opId,
        certPath: `/etc/easy-devops/ssl/${name}/fullchain.pem`,
        keyPath: `/etc/easy-devops/ssl/${name}/privkey.pem`,
        mode: 'proxy',
        fellBack: false,
        nginxDownMs: 0,
        staging: false,
        nginxReloaded: true,
        applied: true,
        pendingApply: null,
        preflight: mockPreflight(name),
        summary: 'Renewed over HTTP-01 with nginx serving the challenge.',
      };
    });
  }

  if (path === '/ssl/renew-all' && method === 'POST') {
    const opId = mockOpId(data.opId);
    const startedAt = Date.now();
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const expiring = s.certs.filter((c) => c.daysLeft !== null && c.daysLeft < 30);
    if (
      data.allowStop !== true &&
      expiring.some((cert) => cert.domain === 'api.example.com')
    ) {
      const reason =
        'Standalone mode stops nginx for a few seconds to answer the ACME HTTP-01 challenge for api.example.com.';
      const fix =
        'Confirm the brief nginx stop (SSL page → Renew, confirm the brief stop; CLI: pass --allow-stop; API: allowStop: true), then retry.';
      fail(409, 'needs_stop_confirmation', {
        code: 'needs_stop_confirmation',
        reason,
        fix,
        opId,
        results: [
          {
            domain: 'api.example.com',
            opId,
            success: false,
            certPath: null,
            keyPath: null,
            error: 'needs_stop_confirmation',
            code: 'needs_stop_confirmation',
            reason,
            fix,
          },
        ],
      });
    }

    // One domain at a time, exactly like the server: every frame shares the
    // request's opId and is told apart by its domain.
    return (async () => {
      const results = [];
      for (const cert of expiring) {
        const certDomainRecord = s.domains.find((d) => d.name === cert.domain);
        if (cert.autoRenew === 'unused' || (certDomainRecord && !certDomainRecord.ssl.enabled)) {
          results.push({
            domain: cert.domain,
            opId,
            ok: true,
            success: true,
            skipped: 'unused',
            notUsed: true,
            message: 'not used: SSL is off for this domain (or no file uses it)',
            certPath: null,
            keyPath: null,
            preflight: mockPreflight(cert.domain),
            summary:
              'SSL is off for this domain (or no nginx file uses this certificate), so it was left unchanged.',
          });
          continue;
        }
        if (
          cert.domain === 'legacy.example.com' &&
          !s.challengeFixed.includes(cert.domain)
        ) {
          const check = challengeFixCheck(cert.domain);
          results.push({
            domain: cert.domain,
            opId,
            success: false,
            certPath: null,
            keyPath: null,
            error: {
              step: 'preflight',
              stage: 'preflight',
              cause: check.message,
              fix: check.fix,
              fixId: 'add-challenge-location',
              file: check.file,
              reason: check.reason,
            },
            detail: check.message,
            preflight: [check],
            summary: 'Preflight checks failed.',
          });
          continue;
        }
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
      persist();
      return results;
    })();
  }

  const fixChallengeMatch = /^\/ssl\/fix-challenge\/([^/]+)$/.exec(path);
  if (fixChallengeMatch && method === 'POST') {
    const name = decodeURIComponent(fixChallengeMatch[1]);
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const confirm = data.confirm === true;
    const file = `/etc/nginx/conf.d/${name}.conf`;
    const fixed = s.challengeFixed.includes(name);
    const diff = fixed ? '' : mockChallengeDiff(name);
    if (!confirm) {
      return { diff, file, mode: 'insert', changed: !fixed };
    }
    if (!fixed) {
      s.challengeFixed.push(name);
      persist();
    }
    return {
      ok: true,
      diff,
      file,
      backupId: fixed ? null : `2026-12-15T12-00-00-000Z-${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0')}`,
      error: null,
    };
  }

  const deleteSslMatch = /^\/ssl\/([^/]+)$/.exec(path);
  if (deleteSslMatch && method === 'DELETE') {
    const name = decodeURIComponent(deleteSslMatch[1]);
    if (!s.certs.some((c) => c.domain === name)) fail(404, `Certificate '${name}' not found`);
    if (s.scenario === 'nginx-elevation') mockElevationFailure();

    const base = mockSslBase(s);
    const directory = `${base}/${name}`;
    const references = certConfigReferences(s, name);
    const usedBy = domainsUsingCertMock(s, name);
    const inUse = usedBy.length > 0 || references.length > 0;
    const mode = String(data.inUse ?? query?.inUse ?? 'refuse');
    const replacement =
      typeof data.replacement === 'string'
        ? data.replacement
        : typeof query?.replacement === 'string'
          ? query.replacement
          : null;

    if (mode !== 'refuse' && mode !== 'replace' && mode !== 'remove-https') {
      fail(400, 'invalid_option', { code: 'invalid_option', message: `Unknown inUse option: ${mode}` });
    }

    if (inUse && mode === 'refuse') {
      fail(409, 'cert_in_use', {
        code: 'cert_in_use',
        directory,
        usedBy,
        domains: usedBy,
        choices: ['renew', 'replace', 'remove-https'],
        references,
        hint:
          'At least one nginx config still points at this certificate. ' +
          'Renew it, replace it with another certificate, or remove HTTPS from those domains; ' +
          'or pass inUse: "refuse" | "remove-https" | "replace" explicitly.',
      });
    }

    if (inUse && mode === 'replace') {
      const replacementEntry = replacement
        ? s.certs.find((cert) => cert.domain === replacement)
        : null;
      let detail: string | null = null;
      if (!replacement) detail = 'No replacement certificate was named.';
      else if (replacement === name)
        detail = 'The replacement must be a different certificate from the one being deleted.';
      else if (
        !replacementEntry ||
        replacementEntry.status === 'not_issued' ||
        replacementEntry.status === 'unreadable'
      )
        detail = `No usable certificate named ${replacement} exists on this server.`;
      if (detail) {
        fail(409, 'replacement_mismatch', {
          code: 'replacement_mismatch',
          domain: name,
          directory,
          replacement: replacement || null,
          uncovered: usedBy,
          mismatches: usedBy.map((domain) => ({ domain, uncovered: [domain] })),
          message: `${detail} Choose another certificate; nothing was changed and ${name} was kept.`,
        });
      }
      const covered = (domain: string) =>
        domain === replacement ||
        domain === `www.${replacement}` ||
        replacement === `www.${domain}`;
      const uncovered = usedBy.filter((domain) => !covered(domain));
      if (uncovered.length > 0) {
        fail(409, 'replacement_mismatch', {
          code: 'replacement_mismatch',
          domain: name,
          directory,
          replacement,
          uncovered,
          mismatches: uncovered.map((domain) => ({ domain, uncovered: [domain] })),
          message:
            `The replacement certificate ${replacement} does not cover: ${uncovered.join(', ')}. ` +
            `Choose a certificate that covers every name; nothing was changed and ${name} was kept.`,
        });
      }
      for (const domain of s.domains) {
        if (!usedBy.includes(domain.name)) continue;
        domain.ssl = {
          ...domain.ssl,
          enabled: true,
          certPath: `${base}/${replacement}/fullchain.pem`,
          keyPath: `${base}/${replacement}/privkey.pem`,
        };
        domain.updatedAt = new Date().toISOString();
      }
      s.certs = s.certs.filter((c) => c.domain !== name);
      persist();
      return { deleted: name, directory, action: 'replace', changedDomains: usedBy };
    }

    if (inUse && mode === 'remove-https') {
      const handEdited = usedBy
        .map((domain) => `${domain}.conf`)
        .filter((file) => (s.configs[file] ?? '').includes('# hand-edited'));
      if (handEdited.length > 0) {
        fail(409, 'hand_edited', {
          code: 'hand_edited',
          domain: name,
          directory,
          files: handEdited,
          details: handEdited.map((file) => ({ file, domain: file.replace(/\.conf$/, ''), reason: 'edited by hand' })),
          message:
            `These nginx config files were edited by hand or are not managed by Easy DevOps: ${handEdited.join(', ')}. ` +
            'Edit them by hand or restore a managed version, then try again; nothing was changed.',
        });
      }
      for (const domain of s.domains) {
        if (!usedBy.includes(domain.name)) continue;
        domain.ssl = { ...domain.ssl, enabled: false };
        domain.updatedAt = new Date().toISOString();
      }
      s.certs = s.certs.filter((c) => c.domain !== name);
      persist();
      return { deleted: name, directory, action: 'remove-https', changedDomains: usedBy };
    }

    s.certs = s.certs.filter((c) => c.domain !== name);
    persist();
    return { deleted: name, directory };
  }

  // ── Nginx ─────────────────────────────────────────────────────────────────
  if (path === '/nginx/status' && method === 'GET') {
    return { ...s.nginx, owner: s.nginxOwner, pendingApply: s.pendingNginxApply };
  }

  if (path === '/nginx/owner' && method === 'GET') return s.nginxOwner;

  if (path === '/nginx/owner-fix' && method === 'POST') {
    if (s.scenario === 'nginx-elevation') {
      fail(403, 'elevation_required', {
        code: 'elevation_required',
        message: 'Moving nginx under the Easy DevOps service needs an Administrator PowerShell. Run: ezz nginx owner-fix --confirm',
        command: 'ezz nginx owner-fix --confirm',
        shell: 'Administrator PowerShell',
        fix: 'Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ezz nginx owner-fix --confirm',
      });
    }
    if (data.confirm !== true) {
      fail(409, 'needs_confirmation', {
        ok: false,
        code: 'needs_confirmation',
        message: 'nginx will be stopped for a few seconds while it is moved under the Easy DevOps service.',
        fix: 'Retry with confirm: true (CLI: ezz nginx owner-fix --confirm).',
      });
    }
    s.nginxOwner = seedNginxOwner();
    s.service.nginxOwner = s.nginxOwner;
    s.settings.nginxManagedByService = true;
    s.settings.nginxStartWithService = true;
    persist();
    return {
      ok: true,
      enabled: true,
      owner: s.nginxOwner,
      message: 'nginx is now owned by the Easy DevOps service.',
    };
  }

  if (path === '/nginx/startup-cleanup' && method === 'POST') {
    if (s.scenario === 'nginx-elevation') {
      fail(403, 'elevation_required', {
        code: 'elevation_required',
        message: 'Cleaning up nginx startup entries needs an Administrator PowerShell. Run: ezz nginx startup-cleanup --confirm',
        command: 'ezz nginx startup-cleanup --confirm',
        shell: 'Administrator PowerShell',
        fix: 'Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ezz nginx startup-cleanup --confirm',
      });
    }
    if (data.confirm !== true) {
      fail(409, 'needs_confirmation', {
        ok: false,
        code: 'needs_confirmation',
        message: 'nginx startup entries will be moved to the Easy DevOps backup folder and disabled.',
        fix: 'Retry with confirm: true (CLI: ezz nginx startup-cleanup --confirm).',
      });
    }
    const entries = Array.isArray(data.entries)
      ? data.entries
      : (s.nginxOwner.startupEntries ?? []);
    const moved = entries.map(
      (entry, index) =>
        `C:\\ProgramData\\easy-devops\\nginx-backups\\startup\\2026-12-16\\${
          typeof entry === 'string'
            ? entry
            : (entry as { file?: string; name?: string })?.file ??
              (entry as { name?: string })?.name ??
              `entry-${index + 1}`
        }`
    );
    s.nginxOwner = { ...s.nginxOwner, startupEntries: [] };
    s.service.nginxOwner = s.nginxOwner;
    persist();
    return { ok: true, moved, restored: false, error: null, fix: null };
  }

  if (path === '/nginx/conflicts' && method === 'GET') {
    return { conflicts: s.conflicts };
  }

  if (path === '/nginx/conflicts/resolve' && method === 'POST') {
    const name = String(data.name ?? '');
    const file = String(data.file ?? '');
    if (!name || !file) fail(400, 'bad_request', { code: 'bad_request', error: 'name and file are required.' });
    if (data.confirm !== true) {
      fail(409, 'needs_confirmation', {
        code: 'needs_confirmation',
        message: `Move ${file} to the Easy DevOps backup folder?`,
      });
    }
    const conflict = s.conflicts.find(
      (entry) =>
        entry.name === name &&
        entry.definitions.some((definition) => definition.file === file && !definition.used && definition.legacy)
    );
    if (!conflict) {
      fail(404, 'not_found', {
        code: 'not_found',
        error: `${file} is not a non-winning legacy duplicate for ${name}.`,
      });
    }
    const target = conflict.definitions.find((definition) => definition.file === file);
    if (target && !target.legacy) {
      fail(400, 'not_legacy', {
        code: 'not_legacy',
        error: `${file} is a managed Easy DevOps config, not a legacy duplicate.`,
      });
    }
    s.conflicts = s.conflicts
      .map((entry) =>
        entry.name === name
          ? {
              ...entry,
              definitions: entry.definitions.filter((definition) => definition.file !== file),
              duplicates: entry.duplicates?.filter((definition) => definition.file !== file),
            }
          : entry
      )
      .filter((entry) => entry.definitions.length > 1);
    persist();
    return {
      ok: true,
      movedTo: `/etc/nginx/conf/easy-devops-backup/2026-12-16/${file.split('/').pop() ?? file}`,
      reloaded: true,
      restored: false,
    };
  }

  if (path === '/nginx/configs' && method === 'GET') return Object.keys(s.configs);

  if (path === '/nginx/logs' && method === 'GET') return { lines: s.errorLog };

  const previewMatch = /^\/nginx\/config\/([^/]+)\/preview$/.exec(path);
  if (previewMatch && method === 'POST') {
    const filename = decodeURIComponent(previewMatch[1]);
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const content = String(data.content ?? '');
    const exists = Object.prototype.hasOwnProperty.call(s.configs, filename);
    const oldText = exists ? s.configs[filename] : '';
    const domainName = filename.endsWith('.conf') ? filename.slice(0, -5) : null;
    const status = !exists || !domainName
      ? null
      : s.handEditedDomains.includes(domainName)
        ? 'hand-edited'
        : s.domains.some((domain) => domain.name === domainName)
          ? 'managed'
          : null;
    return { diff: mockConfigDiff(oldText, content, filename), exists, status };
  }

  const backupsMatch = /^\/nginx\/config\/([^/]+)\/backups$/.exec(path);
  if (backupsMatch && method === 'GET') {
    const filename = decodeURIComponent(backupsMatch[1]);
    return publicBackups(s, filename);
  }

  const restoreMatch = /^\/nginx\/config\/([^/]+)\/restore$/.exec(path);
  if (restoreMatch && method === 'POST') {
    const filename = decodeURIComponent(restoreMatch[1]);
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const id = typeof data.id === 'string' ? data.id.trim() : '';
    const backup = (s.nginxBackups[filename] ?? []).find((entry) => entry.id === id);
    if (!backup) {
      fail(400, `That backup no longer exists for ${filename}; choose another from the list.`);
    }
    const current = s.configs[filename];
    const replacementBackup =
      current === undefined ? null : pushMockBackup(s, filename, current, 'restore');
    s.configs[filename] = backup.content;
    const stoppedRestore = s.scenario === 'nginx-pending-stopped' || !s.nginx.running;
    persist();
    return {
      ok: true,
      success: true,
      output: nginxTestOutput(),
      backupId: replacementBackup?.id ?? null,
      applied: !stoppedRestore,
      saved: true,
      reloaded: !stoppedRestore,
      pendingApply: stoppedRestore ? { reason: 'nginx_stopped' } : null,
      ...(stoppedRestore
        ? { message: 'Saved; nginx is not running, it will use this when it starts' }
        : {}),
      warnings: [],
    };
  }

  if (path === '/nginx/reject-unknown' && method === 'GET') {
    const state = s.rejectUnknown;
    return {
      enabled: state.enabled,
      setting: state.setting,
      notice: state.notice,
      mode: state.mode,
      conflicts: state.conflicts,
      nginxVersion: s.nginx.version ? `nginx/${s.nginx.version}` : 'nginx/1.26.2',
      challengePath: state.challengePath !== false,
      unknownHostsSeen: { hosts: state.hosts, source: state.source, note: state.note },
      hosts: state.hosts,
      source: state.source,
      note: state.note,
    };
  }

  if (path === '/nginx/reject-unknown' && method === 'POST') {
    if (typeof data.enabled !== 'boolean') fail(400, 'enabled must be true or false');
    if (s.scenario === 'nginx-elevation') mockElevationFailure();
    const enabled = data.enabled === true;
    const state = s.rejectUnknown;
    const wasEnabled = state.enabled;

    if (enabled) {
      if (s.scenario === 'nginx-pending') {
        const detail =
          'nginx reload failed: Access is denied (OpenEvent). nginx is owned by OPS\\deploy, not the Easy DevOps service (NT SERVICE\\EasyDevOps), so the service cannot signal it. Fix: turn on "nginx is managed by the service" (Settings → Service) and use the one-click owner fix (ezz nginx owner-fix from an Administrator PowerShell).';
        const pending: PendingApply = {
          pending: true,
          reason: 'reload_failed',
          detail,
          files: ['/etc/nginx/conf.d/00-easy-devops-catchall.conf'],
          at: new Date().toISOString(),
        };
        s.pendingNginxApply = pending;
        s.service.pendingNginxApply = pending;
        persist();
        fail(500, 'nginx_reload_failed', {
          code: 'nginx_reload_failed',
          message: detail,
          output: detail,
          fix: 'Fix the nginx problem shown above, then run `ezz nginx reject-unknown on` again.',
          restored: false,
          pendingApply: { reason: 'reload_failed' },
          disabledDistroDefaults: [],
        });
      }
      const conflicts = state.conflicts ?? [];
      const nonDistro = conflicts.filter((entry) => !entry.distroDefault);
      if (nonDistro.length > 0) {
        const files = [...new Set(nonDistro.map((entry) => entry.file))];
        fail(409, 'default_server_conflict', {
          code: 'default_server_conflict',
          conflicts,
          message: 'Another default_server already exists in the nginx configuration.',
          fix: `Remove or change the other default_server blocks, then try again. Conflicting file(s): ${files.join(', ')}.`,
        });
      }
      const distroFiles = [
        ...new Set(
          conflicts.filter((entry) => entry.distroDefault).map((entry) => entry.file)
        ),
      ];
      if (distroFiles.length > 0 && data.confirmDisableDistroDefault !== true) {
        fail(409, 'needs_confirmation', {
          code: 'needs_confirmation',
          file: distroFiles[0],
          conflicts,
          message: 'The distribution default site also claims default_server.',
          fix: `${distroFiles[0]} is the distribution default site. Retry with confirmDisableDistroDefault: true to back it up and disable it; the original is never deleted.`,
        });
      }
      state.enabled = true;
      state.setting = true;
      state.notice = false;
      state.mode = 'reject_handshake';
      state.conflicts = [];
      state.source = '/etc/nginx/logs/easy-devops-unknown.log';
      state.challengePath = true;
      const stopped = s.scenario === 'nginx-pending-stopped' || !s.nginx.running;
      persist();
      return {
        ok: true,
        enabled: true,
        mode: 'reject_handshake',
        file: '/etc/nginx/conf.d/00-easy-devops-catchall.conf',
        logPath: '/etc/nginx/logs/easy-devops-unknown.log',
        saved: true,
        applied: !stopped,
        reloaded: !stopped,
        pendingApply: stopped ? { reason: 'nginx_stopped' } : null,
        ...(stopped
          ? { message: 'Saved; nginx is not running, it will use this when it starts' }
          : {}),
        warnings: ['nginx: [warn] protocol options redefined for 0.0.0.0:443'],
        disabledDistroDefaults:
          distroFiles.length > 0
            ? distroFiles.map((file) => ({ file, kind: 'symlink' }))
            : [],
      };
    }

    state.enabled = false;
    state.setting = false;
    state.mode = null;
    const stoppedOff = s.scenario === 'nginx-pending-stopped' || !s.nginx.running;
    persist();
    return {
      ok: true,
      enabled: false,
      removed: wasEnabled,
      distroDefault: null,
      note: '',
      saved: true,
      applied: wasEnabled && !stoppedOff,
      reloaded: wasEnabled && !stoppedOff,
      pendingApply:
        wasEnabled && stoppedOff ? { reason: 'nginx_stopped' } : null,
      ...(wasEnabled && stoppedOff
        ? { message: 'Saved; nginx is not running, it will use this when it starts' }
        : {}),
      warnings: wasEnabled
        ? ['nginx: [warn] protocol options redefined for 0.0.0.0:443']
        : [],
    };
  }

  const configMatch = /^\/nginx\/config\/([^/]+)$/.exec(path);
  if (configMatch) {
    const filename = decodeURIComponent(configMatch[1]);
    if (method === 'GET') {
      const content = s.configs[filename];
      if (content === undefined) throw new ApiError(404, { error: 'Config file not found' });
      return { content };
    }
    if (method === 'POST') {
      if (s.scenario === 'nginx-elevation') mockElevationFailure();
      const content = String(data.content ?? '');
      const backup = Object.prototype.hasOwnProperty.call(s.configs, filename)
        ? pushMockBackup(s, filename, s.configs[filename] ?? '', 'editor')
        : null;
      if (content.includes('definitely-broken')) {
        persist();
        fail(422, 'nginx -t failed', {
          ok: false,
          success: false,
          error: 'nginx -t failed',
          code: 'nginx_test_failed',
          restored: true,
          details:
            `nginx: [emerg] unknown directive "definitely-broken" in /etc/nginx/conf.d/` +
            filename +
            ':1\nnginx: configuration file /etc/nginx/nginx.conf test failed',
          output:
            `nginx: [emerg] unknown directive "definitely-broken" in /etc/nginx/conf.d/` +
            filename +
            ':1\nnginx: configuration file /etc/nginx/nginx.conf test failed',
          warnings: [],
        });
      }
      if (content.includes('reload-fail')) {
        const detail =
          'nginx reload failed: Access is denied (OpenEvent). nginx is owned by OPS\\deploy, not the Easy DevOps service (NT SERVICE\\EasyDevOps), so the service cannot signal it.';
        const pending: PendingApply = {
          pending: true,
          reason: 'reload_failed',
          detail,
          files: [`/etc/nginx/conf.d/${filename}`],
          at: new Date().toISOString(),
        };
        s.pendingNginxApply = pending;
        s.service.pendingNginxApply = pending;
        s.configs[filename] = content;
        persist();
        return {
          ok: false,
          success: false,
          code: 'reload_failed',
          saved: true,
          applied: false,
          reloaded: false,
          pendingApply: true,
          error: detail,
          output: null,
          backupId: backup?.id ?? null,
          warnings: [],
        };
      }
      const stopped = s.scenario === 'nginx-pending-stopped' || !s.nginx.running;
      s.configs[filename] = content;
      if (stopped) {
        const pending: PendingApply = {
          pending: true,
          reason: 'nginx_stopped',
          detail: null,
          files: [`/etc/nginx/conf.d/${filename}`],
          at: new Date().toISOString(),
        };
        s.pendingNginxApply = pending;
        s.service.pendingNginxApply = pending;
      } else {
        s.pendingNginxApply = null;
        s.service.pendingNginxApply = null;
      }
      persist();
      return {
        ok: true,
        success: true,
        output: nginxTestOutput(),
        backupId: backup?.id ?? null,
        applied: !stopped,
        saved: true,
        reloaded: !stopped,
        pendingApply: stopped ? { reason: 'nginx_stopped' } : null,
        ...(stopped
          ? { message: 'Saved; nginx is not running, it will use this when it starts' }
          : {}),
        warnings: [],
      };
    }
  }

  const nginxAction = /^\/nginx\/(start|stop|restart|reload|test)$/.exec(path);
  if (nginxAction && method === 'POST') {
    const action = nginxAction[1];
    if (action === 'start') {
      s.nginx = { ...s.nginx, running: true, pid: s.nginx.pid ?? 1421 };
      s.nginxOwner = { ...s.nginxOwner, running: true, pids: [1421] };
      s.service.nginxOwner = s.nginxOwner;
    }
    if (action === 'stop') {
      s.nginx = { ...s.nginx, running: false, pid: null };
      s.nginxOwner = { ...s.nginxOwner, running: false, pids: [] };
      s.service.nginxOwner = s.nginxOwner;
    }
    if (action === 'reload') {
      if (s.scenario === 'nginx-pending-stopped' && !s.nginx.running) {
        fail(500, 'reload_failed', {
          ok: false,
          success: false,
          code: 'reload_failed',
          error: 'nginx is not running.',
          output: 'nginx is not running.',
        });
      }
      s.pendingNginxApply = null;
      s.service.pendingNginxApply = null;
    }
    if (action === 'test') persist();
    if (action !== 'test') persist();
    if (action === 'reload') {
      return {
        ok: true,
        success: true,
        output: 'nginx: reloaded',
        applied: true,
        pendingApply: null,
      };
    }
    if (action === 'test') {
      return {
        success: true,
        output: nginxTestOutput(),
        warnings: [
          'nginx: [warn] conflicting server name "blog.example.com" on 0.0.0.0:443, ignored',
          'nginx: [warn] protocol options redefined for 0.0.0.0:443',
        ],
      };
    }
    return { ok: true, success: true, output: `nginx ${action}: ok` };
  }

  // ── Processes & service ───────────────────────────────────────────────────
  if (path === '/processes' && method === 'GET') return s.processes;

  if (path === '/service' && method === 'GET') {
    if (s.scenario === 'service-pending' && s.service.probes?.pending) {
      if (s.pendingUntil !== null && Date.now() < s.pendingUntil) {
        return {
          ...s.service,
          nginxOwner: s.nginxOwner,
          pendingNginxApply: s.pendingNginxApply,
        };
      }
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
    return {
      ...s.service,
      nginxOwner: s.nginxOwner,
      pendingNginxApply: s.pendingNginxApply,
      failingRenewals: failingFromState(s),
    };
  }

  const operatorHelperMatch = /^\/service\/operator-helper\/([a-z]+)$/.exec(path);
  if (operatorHelperMatch && method === 'POST') {
    const action = operatorHelperMatch[1];
    if (!['install', 'start', 'stop', 'restart', 'uninstall'].includes(action)) {
      fail(400, 'unknown_action', {
        error: `Unknown operator helper action: ${action}`,
        fix: 'Use one of: install, start, stop, restart, uninstall.',
      });
    }
    if (s.scenario === 'nginx-elevation' || s.scenario === 'service-elevation') {
      fail(403, 'elevation_required', {
        code: 'elevation_required',
        action,
        message: `The operator helper '${action}' action needs an Administrator PowerShell. Run: ezz operator ${action}`,
        command: `ezz operator ${action}`,
        shell: 'Administrator PowerShell',
        fix: `Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ezz operator ${action}`,
      });
    }
    const previous = s.service.operatorHelper ?? unsupportedOperatorHelper();
    let helper: ServiceOperatorHelper = previous;
    if (action === 'install') helper = runningOperatorHelper();
    else if (action === 'start' || action === 'restart') {
      helper = runningOperatorHelper();
    } else if (action === 'stop') {
      helper = {
        ...previous,
        supported: true,
        installed: true,
        running: false,
        state: 'stopped',
        serviceConnected: false,
        fix: 'run ezz operator start from an Administrator PowerShell.',
        text: 'Operator helper: stopped — run ezz operator start from an Administrator PowerShell.',
      };
    } else if (action === 'uninstall') {
      helper = { ...notInstalledOperatorHelper() };
    }
    s.service.operatorHelper = helper;
    persist();
    return { ok: true, action, status: helper, text: helper.text };
  }

  if (path === '/service/operator-helper/logs' && method === 'GET') {
    const helper = s.service.operatorHelper ?? unsupportedOperatorHelper();
    if (!helper.installed) {
      return {
        lines: [],
        text: '',
        note: helper.text || 'The operator helper is not installed.',
      };
    }
    const lines = [
      '2026-12-16 09:00:01 [operator-helper] pipe host ready',
      '2026-12-16 09:00:02 [operator-helper] service channel authenticated',
      '2026-12-16 09:01:12 [operator-helper] exec pm2 jlist ok',
      '2026-12-16 09:02:30 [operator-helper] heartbeat ok',
    ];
    return { lines, text: lines.join('\n') };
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

  // ── Windows Server features (1.4.12 Part C) ─────────────────────────────
  if (path === '/server/features' && method === 'GET') return s.serverFeatures;

  const serverFeatureAction = /^\/server\/features\/(enable-all|undo)$/.exec(path);
  if (serverFeatureAction && method === 'POST') {
    const undo = serverFeatureAction[1] === 'undo';
    const action = undo ? 'undo' : 'enableAll';
    const plan = undo ? s.serverFeatures.plans.undo : s.serverFeatures.plans.enableAll;

    if (data.confirm !== undefined && typeof data.confirm !== 'boolean') {
      fail(400, 'bad_request', {
        ok: false,
        code: 'bad_request',
        action,
        error: 'confirm must be true or false.',
        fix: 'Send { "confirm": true } after showing the summary.',
      });
    }
    if (data.confirm !== true) {
      fail(400, 'needs_confirmation', {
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
        status: clone(s.serverFeatures),
      });
    }

    const steps = plan.steps.map((entry) => {
      if (!entry.willRun) {
        return {
          id: entry.id,
          title: entry.title,
          status: 'skipped' as const,
          message: entry.detail || 'Already in the requested state.',
          fix: null,
        };
      }
      let message = 'Done.';
      if (!undo && entry.id === 'operator-helper') {
        message = 'Installed and running (v1.4.12).';
      } else if (!undo && entry.id === 'nginx-settings') {
        message = 'Both settings are on.';
      } else if (!undo && entry.id === 'nginx-owner') {
        message = 'nginx is now owned by the service (NT SERVICE\\EasyDevOps).';
      } else if (undo && entry.id === 'nginx-owner-restore') {
        message = 'nginx was handed back to your account and is running.';
      } else if (undo && entry.id === 'nginx-settings') {
        message = 'Both settings are off.';
      } else if (undo && entry.id === 'operator-helper') {
        message = 'The operator helper was uninstalled.';
      }
      return {
        id: entry.id,
        title: entry.title,
        status: 'ok' as const,
        message,
        fix: null,
      };
    });

    const nextOn = !undo;
    s.settings.nginxManagedByService = nextOn;
    s.settings.nginxStartWithService = nextOn;
    s.service.operatorHelper = nextOn ? runningOperatorHelper('1.4.12') : notInstalledOperatorHelper();
    s.serverFeatures = createServerFeaturesSnapshot(nextOn);
    const { plans: _plans, ...status } = s.serverFeatures;
    persist();
    return {
      ok: true,
      supported: true,
      needed: true,
      action,
      steps,
      failed: 0,
      summary: plan.summary,
      status,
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
    if (data.pm2RestoreAfterReboot !== undefined) {
      if (typeof data.pm2RestoreAfterReboot !== 'boolean') {
        fail(400, 'pm2RestoreAfterReboot must be true or false');
      }
      next.pm2RestoreAfterReboot = data.pm2RestoreAfterReboot;
    }
    if (data.nginxManagedByService !== undefined) {
      if (typeof data.nginxManagedByService !== 'boolean') {
        fail(400, 'nginxManagedByService must be true or false');
      }
      next.nginxManagedByService = data.nginxManagedByService;
    }
    if (data.nginxStartWithService !== undefined) {
      if (typeof data.nginxStartWithService !== 'boolean') {
        fail(400, 'nginxStartWithService must be true or false');
      }
      next.nginxStartWithService = data.nginxStartWithService;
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
