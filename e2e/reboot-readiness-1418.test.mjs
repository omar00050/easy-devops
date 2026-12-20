/**
 * e2e/reboot-readiness-1418.test.mjs
 *
 * Run with:  node e2e/run.mjs reboot-readiness-1418
 *
 * 1.4.18 reboot readiness warnings: the pure evaluation, every code on/off
 * with injected deps, Linux/Personal filtering, CLI text, service.status()
 * fields, and the Hub service:state payload. Nothing touches real PM2, real
 * nginx, real services or real data.
 */

import './lib/guard.mjs';
import { TEST_DATA_DIR } from './lib/guard.mjs';

import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const FIX = {
  helperMissing: 'Run ezz operator install in an Administrator PowerShell.',
  helperNotConnected: 'Run ezz operator restart in an Administrator PowerShell, then check ezz operator status.',
  dumpStale: 'Run pm2 save (as the operator) after starting or changing apps.',
  pm2Elevated: 'In that elevated window run pm2 save and then pm2 kill; then run pm2 resurrect from a normal (not elevated) window. The helper starts PM2 non-elevated itself after a reboot.',
  nginxFix: 'Turn on Start nginx with the service: ezz server enable-all (Administrator PowerShell) or Settings → Service.',
  serviceUnmanagedFix: 'Run ezz operator install, then ezz server enable-all (Administrator PowerShell).',
  bootCheckFix: 'Check ezz operator logs and the service log; fix the cause, then run pm2 resurrect / start nginx.',
};

const CLEAN = Object.freeze({
  isWindows: true,
  serverMode: true,
  config: {
    nginxStartWithService: true,
    nginxManagedByService: true,
    nginxDir: 'C:\\nginx',
  },
  serviceState: {},
  helperStatus: { pm2: { elevated: false, nodeSource: 'operator' } },
  helperInstalled: true,
  helperRunning: true,
  serviceConnected: true,
  bootChecks: null,
  pm2List: [],
  pm2DaemonPipeExists: false,
  dumpNames: ['api'],
  dumpExists: true,
  runtimeDir: 'C:\\ProgramData\\easy-devops\\runtime',
  nginx: { installed: true, running: true, owner: 'service', startupEntries: [] },
  domainsCount: 1,
  wmicExists: true,
  pm2Installed: false,
});

function depsWith(overrides = {}) {
  return { ...CLEAN, ...overrides };
}

const codesOf = (list) => list.map((w) => w.code);

async function testCore() {
  setGroup('1. core evaluation: every code on/off with injected deps');
  const { rebootWarnings } = await import(srcUrl('core/rebootReadiness.js'));

  const clean = await rebootWarnings({ deps: depsWith() });
  check('a clean Windows Server returns no warnings', Array.isArray(clean) && clean.length === 0,
    JSON.stringify(codesOf(clean)));

  // helper_missing
  const hm = await rebootWarnings({ deps: depsWith({ helperInstalled: false, dumpNames: ['api'] }) });
  check('helper_missing: PM2 apps exist and helper not installed',
    hm.some((w) => w.code === 'helper_missing' && w.severity === 'danger'
      && w.message === 'PM2 apps will not come back after a reboot without sign-in: the operator helper is not installed.'
      && w.fix === FIX.helperMissing),
    JSON.stringify(hm));
  const hmp = await rebootWarnings({ deps: depsWith({ helperInstalled: false, dumpNames: [], pm2DaemonPipeExists: true }) });
  check('helper_missing: the daemon pipe alone counts as PM2 apps', hmp.some((w) => w.code === 'helper_missing'));
  const hmOff = await rebootWarnings({ deps: depsWith({ helperInstalled: true }) });
  check('helper_missing off when installed or no apps',
    !hmOff.some((w) => w.code === 'helper_missing')
    && !(await rebootWarnings({ deps: depsWith({ helperInstalled: false, dumpNames: [], pm2DaemonPipeExists: false }) }))
      .some((w) => w.code === 'helper_missing'));

  // helper_not_connected
  const hnc1 = await rebootWarnings({ deps: depsWith({ helperRunning: false }) });
  const hnc2 = await rebootWarnings({ deps: depsWith({ serviceConnected: false }) });
  check('helper_not_connected: installed but not running', hnc1.some((w) => w.code === 'helper_not_connected'
    && w.severity === 'danger' && w.fix === FIX.helperNotConnected), JSON.stringify(codesOf(hnc1)));
  check('helper_not_connected: installed but service not connected',
    hnc2.some((w) => w.code === 'helper_not_connected'));
  const hncOff = await rebootWarnings({ deps: depsWith({ helperInstalled: false, helperRunning: false, serviceConnected: false }) });
  check('helper_not_connected on only when installed (helper_missing instead)',
    !hncOff.some((w) => w.code === 'helper_not_connected') && hncOff.some((w) => w.code === 'helper_missing'),
    JSON.stringify(codesOf(hncOff)));

  // dump_stale
  const staleDeps = {
    pm2List: [
      { name: 'api', status: 'online', interpreter: 'C:\\Program Files\\nodejs\\node.exe' },
      { name: 'web', status: 'online', interpreter: 'C:\\Program Files\\nodejs\\node.exe' },
      { name: 'old', status: 'stopped', interpreter: 'C:\\Program Files\\nodejs\\node.exe' },
    ],
    dumpNames: ['api', 'old'],
  };
  const ds = await rebootWarnings({ deps: depsWith(staleDeps) });
  check('dump_stale: online app not in dump.pm2 with exact message/fix',
    ds.some((w) => w.code === 'dump_stale' && w.severity === 'warning'
      && w.message === '1 running PM2 apps are not in dump.pm2 and will not come back after a reboot: web.'
      && w.fix === FIX.dumpStale), JSON.stringify(ds));
  const dsOff = await rebootWarnings({ deps: depsWith({ ...staleDeps, dumpNames: ['api', 'web', 'old'] }) });
  check('dump_stale off when all online apps are saved', !dsOff.some((w) => w.code === 'dump_stale'));

  // pm2_elevated
  const pe = await rebootWarnings({ deps: depsWith({ helperStatus: { pm2: { elevated: true } } }) });
  check('pm2_elevated: exact contract message and fix',
    pe.some((w) => w.code === 'pm2_elevated' && w.severity === 'danger'
      && w.message === 'The PM2 daemon was started from an elevated (Administrator) window, so the operator helper cannot reach it.'
      && w.fix === FIX.pm2Elevated), JSON.stringify(pe));
  const peOff = await rebootWarnings({ deps: depsWith({ helperStatus: { pm2: { elevated: false } } }) });
  check('pm2_elevated off when false', !peOff.some((w) => w.code === 'pm2_elevated'));

  // pm2_runtime_node
  const rn = await rebootWarnings({ deps: depsWith({ helperStatus: { pm2: { nodeSource: 'runtime' } } }) });
  check('pm2_runtime_node: nodeSource runtime',
    rn.some((w) => w.code === 'pm2_runtime_node' && w.severity === 'warning'
      && w.message.includes('Easy DevOps service runtime') && /pm2 delete <name>/.test(w.fix)),
    JSON.stringify(rn));
  const rnAppDeps = depsWith({
    helperStatus: { pm2: { nodeSource: 'operator' } },
    runtimeDir: 'C:\\ProgramData\\Easy-DevOps\\Runtime',
    pm2List: [
      { name: 'api', status: 'online', interpreter: 'c:\\programdata\\easy-devops\\runtime\\node.exe' },
      { name: 'other', status: 'online', interpreter: 'C:\\Program Files\\nodejs\\node.exe' },
    ],
    dumpNames: ['api', 'other'],
  });
  const rnApp = await rebootWarnings({ deps: rnAppDeps });
  check('pm2_runtime_node: app interpreter under runtimeDir (case-insensitive)',
    rnApp.some((w) => w.code === 'pm2_runtime_node'
      && w.message.includes('(api)') && !w.message.includes('other')), JSON.stringify(rnApp));
  const rnOff = await rebootWarnings({ deps: depsWith({
    helperStatus: { pm2: { nodeSource: 'operator' } },
    pm2List: [{ name: 'api', status: 'online', interpreter: 'C:\\Program Files\\nodejs\\node.exe' }],
    dumpNames: ['api'],
  }) });
  check('pm2_runtime_node off for a normal Node interpreter', !rnOff.some((w) => w.code === 'pm2_runtime_node'));

  // nginx_not_at_boot
  const nginxOffCfg = { nginxStartWithService: false, nginxManagedByService: false, nginxDir: 'C:\\nginx' };
  const nb = await rebootWarnings({ deps: depsWith({
    config: nginxOffCfg,
    domainsCount: 2,
    nginx: { installed: true, running: true, owner: 'service', startupEntries: [] },
  }) });
  check('nginx_not_at_boot: domains + installed + off + no task/service entries',
    nb.some((w) => w.code === 'nginx_not_at_boot' && w.severity === 'danger' && w.fix === FIX.nginxFix),
    JSON.stringify(nb));
  const nbTask = await rebootWarnings({ deps: depsWith({
    config: nginxOffCfg,
    nginx: { installed: true, running: true, owner: 'service', startupEntries: [{ kind: 'task', name: 'nginx' }] },
  }) });
  const nbNone = await rebootWarnings({ deps: depsWith({ config: nginxOffCfg, domainsCount: 0 }) });
  const nbNotInstalled = await rebootWarnings({ deps: depsWith({
    config: nginxOffCfg,
    nginx: { installed: false, startupEntries: [] },
  }) });
  check('nginx_not_at_boot off with a task/service entry, no domains or not installed',
    !nbTask.some((w) => w.code === 'nginx_not_at_boot')
    && !nbNone.some((w) => w.code === 'nginx_not_at_boot')
    && !nbNotInstalled.some((w) => w.code === 'nginx_not_at_boot'));

  // nginx_startup_folder_only
  const sf = await rebootWarnings({ deps: depsWith({
    config: nginxOffCfg,
    nginx: { installed: true, running: true, owner: 'user', startupEntries: [
      { kind: 'shortcut', name: 'nginx.lnk' },
      { kind: 'script', name: 'start.cmd' },
    ] },
  }) });
  check('nginx_startup_folder_only: shortcut/script only, warning not danger',
    sf.some((w) => w.code === 'nginx_startup_folder_only' && w.severity === 'warning'
      && w.message === 'nginx starts only from a Startup-folder shortcut, which runs after someone signs in.'
      && w.fix === FIX.nginxFix)
    && !sf.some((w) => w.code === 'nginx_not_at_boot'), JSON.stringify(sf));
  const sfOff = await rebootWarnings({ deps: depsWith({
    config: nginxOffCfg,
    nginx: { installed: true, running: true, owner: 'service', startupEntries: [{ kind: 'service', name: 'nginx' }] },
  }) });
  const sfOnDeps = await rebootWarnings({ deps: depsWith({
    config: nginxOffCfg,
    nginx: { installed: true, running: true, owner: 'user', startupEntries: [{ kind: 'shortcut', name: 'nginx.lnk' }] },
    domainsCount: 0,
  }) });
  check('nginx_startup_folder_only off with a service entry, start-with-service on or no domains',
    !sfOff.some((w) => w.code === 'nginx_startup_folder_only')
    && !sfOnDeps.some((w) => w.code === 'nginx_startup_folder_only'));

  // nginx_service_unmanaged
  const su = await rebootWarnings({ deps: depsWith({
    config: { nginxStartWithService: true, nginxManagedByService: false, nginxDir: 'C:\\nginx' },
  }) });
  check('nginx_service_unmanaged: start with service on, managed off',
    su.some((w) => w.code === 'nginx_service_unmanaged' && w.severity === 'warning'
      && w.message === 'nginx is started by the service at boot, but the dashboard and CLI cannot control a service-owned nginx unless it is managed by the service.'
      && w.fix === FIX.serviceUnmanagedFix), JSON.stringify(su));
  const suOff = await rebootWarnings({ deps: depsWith({
    config: { nginxStartWithService: true, nginxManagedByService: true, nginxDir: 'C:\\nginx' },
  }) });
  check('nginx_service_unmanaged off when managed or start-with-service off',
    !suOff.some((w) => w.code === 'nginx_service_unmanaged')
    && !(await rebootWarnings({ deps: depsWith({ config: nginxOffCfg }) }))
      .some((w) => w.code === 'nginx_service_unmanaged'));

  // boot_check_failed
  const bc = await rebootWarnings({ deps: depsWith({
    bootChecks: {
      pm2: { ok: false, expected: 3, online: 1, missing: ['b', 'c'], reason: 'did not come back' },
      nginx: { ok: false, error: 'exit code 1' },
    },
  }) });
  const pm2Msg = 'PM2 apps did not come back after reboot: 1 of 3 online (missing: b, c) — did not come back';
  const ngMsg = 'nginx did not start at boot: exit code 1';
  check('boot_check_failed: pm2 wording, nginx wording and shared fix',
    bc.filter((w) => w.code === 'boot_check_failed').length === 2
    && bc.some((w) => w.code === 'boot_check_failed' && w.severity === 'danger'
      && w.message === pm2Msg && w.fix === FIX.bootCheckFix)
    && bc.some((w) => w.code === 'boot_check_failed' && w.severity === 'danger'
      && w.message === ngMsg && w.fix === FIX.bootCheckFix),
    JSON.stringify(bc));
  const bcOff = await rebootWarnings({ deps: depsWith({
    bootChecks: { pm2: { ok: true }, nginx: { ok: true } },
  }) });
  check('boot_check_failed off when records are ok',
    !bcOff.some((w) => w.code === 'boot_check_failed'));

  // wmic_missing (Windows any mode)
  const wm = await rebootWarnings({ deps: depsWith({
    serverMode: false,
    pm2Installed: true,
    wmicExists: false,
  }) });
  check('wmic_missing on Windows Personal: info with exact wording/fix',
    wm.some((w) => w.code === 'wmic_missing' && w.severity === 'info'
      && w.message.includes('PM2 shows 0b memory') && w.message.includes('spawn wmic ENOENT')
      && w.fix.includes('PM2 to 7.1.1 or later') && w.fix.includes('WMIC~~~~')),
    JSON.stringify(wm));
  const wmOff = await rebootWarnings({ deps: depsWith({ serverMode: false, pm2Installed: true, wmicExists: true }) });
  const wmLnx = await rebootWarnings({ deps: depsWith({
    isWindows: false, serverMode: false, pm2Installed: true, wmicExists: false,
  }) });
  check('wmic_missing off when WMIC exists, PM2 absent or on Linux',
    !wmOff.some((w) => w.code === 'wmic_missing')
    && !wmLnx.some((w) => w.code === 'wmic_missing'));

  // ordering danger -> warning -> info
  const combo = await rebootWarnings({ deps: depsWith({
    helperInstalled: false,
    dumpNames: [],
    dumpExists: false,
    pm2DaemonPipeExists: true,
    bootChecks: { pm2: { ok: false, expected: 1, online: 0, missing: ['api'], reason: 'none' } },
    pm2List: [{ name: 'api', status: 'online', interpreter: 'C:\\Program Files\\nodejs\\node.exe' }],
    pm2Installed: true,
    wmicExists: false,
  }) });
  const rank = { danger: 0, warning: 1, info: 2 };
  const ordered = combo.every((w, i) => i === 0 || rank[combo[i - 1].severity] <= rank[w.severity]);
  check('warnings are ordered danger -> warning -> info',
    ordered && codesOf(combo).includes('helper_missing')
      && codesOf(combo).includes('dump_stale')
      && combo.at(-1).code === 'wmic_missing',
    JSON.stringify(combo.map((w) => `${w.severity}:${w.code}`)));

  // never throws
  const weird = await rebootWarnings({ deps: {
    isWindows: () => { throw new Error('boom'); },
    helperStatus: 'not-an-object',
    config: null,
    nginx: 42,
    pm2List: null,
    bootChecks: 'bad',
  } });
  check('never throws on malformed injected deps', Array.isArray(weird), String(weird));

  const emptyNoDeps = await rebootWarnings({});
  const emptyBare = await rebootWarnings();
  check('under EZ_TEST with no injected deps it returns []',
    Array.isArray(emptyNoDeps) && emptyNoDeps.length === 0
    && Array.isArray(emptyBare) && emptyBare.length === 0);
}

async function testLinuxAndPersonal() {
  setGroup('2. Linux and Windows Personal emit none of the Server-only codes');
  const { rebootWarnings } = await import(srcUrl('core/rebootReadiness.js'));
  const triggerAll = {
    config: { nginxStartWithService: false, nginxManagedByService: false, nginxDir: 'C:\\nginx' },
    helperStatus: { pm2: { elevated: true, nodeSource: 'runtime' } },
    helperInstalled: false,
    helperRunning: false,
    serviceConnected: false,
    pm2DaemonPipeExists: true,
    dumpNames: [],
    dumpExists: false,
    runtimeDir: 'C:\\rt',
    pm2List: [{ name: 'api', status: 'online', interpreter: 'C:\\rt\\node.exe' }],
    nginx: { installed: true, running: true, owner: 'service', startupEntries: [] },
    domainsCount: 1,
    bootChecks: { pm2: { ok: false, expected: 1, online: 0, missing: ['api'], reason: 'none' } },
    pm2Installed: true,
    wmicExists: false,
  };
  const SERVER_CODES = new Set([
    'helper_missing', 'helper_not_connected', 'pm2_elevated', 'pm2_runtime_node',
    'nginx_not_at_boot', 'nginx_startup_folder_only', 'nginx_service_unmanaged',
  ]);
  const linux = await rebootWarnings({ deps: depsWith({ ...triggerAll, isWindows: false, serverMode: true }) });
  check('Linux emits only dump_stale and boot_check_failed (danger before warning)',
    JSON.stringify(codesOf(linux)) === JSON.stringify(['boot_check_failed', 'dump_stale'])
      && !linux.some((w) => SERVER_CODES.has(w.code)),
    JSON.stringify(codesOf(linux)));
  const personal = await rebootWarnings({ deps: depsWith({ ...triggerAll, isWindows: true, serverMode: false }) });
  check('Windows Personal adds only wmic_missing on top of dump_stale/boot_check_failed',
    JSON.stringify(codesOf(personal)) === JSON.stringify(['boot_check_failed', 'dump_stale', 'wmic_missing'])
      && !personal.some((w) => SERVER_CODES.has(w.code)),
    JSON.stringify(codesOf(personal)));
  check('Windows Server emits the Server codes when triggered',
    (await rebootWarnings({ deps: depsWith({ ...triggerAll, isWindows: true, serverMode: true }) }))
      .some((w) => w.code === 'helper_missing'));
}

async function testCli() {
  setGroup('3. CLI reboot block text and --json');
  const menu = await import(srcUrl('cli/menus/service.js'));
  const warnings = [
    { code: 'helper_missing', severity: 'danger', message: 'Danger message.', fix: 'Danger fix.' },
    { code: 'dump_stale', severity: 'warning', message: 'Warning message.', fix: 'Warning fix.' },
    { code: 'wmic_missing', severity: 'info', message: 'Info message.', fix: 'Info fix.' },
  ];
  const lines = menu.rebootReadinessLines(warnings);
  check('exports the reboot renderer', typeof menu.rebootReadinessLines === 'function');
  check('block header is "After a reboot without sign-in:"', lines[0] === '  After a reboot without sign-in:', lines[0]);
  check('danger and warning use "  ! <message>" + "    Fix: <fix>"',
    lines.includes('  ! Danger message.') && lines.includes('    Fix: Danger fix.')
    && lines.includes('  ! Warning message.') && lines.includes('    Fix: Warning fix.'),
    lines.join('\n'));
  check('info uses "  i <message>" + "    Fix: <fix>"',
    lines.includes('  i Info message.') && lines.includes('    Fix: Info fix.'),
    lines.join('\n'));
  const empty = menu.rebootReadinessLines([]);
  check('empty warnings print the single nothing-found line',
    empty.length === 1
    && empty[0] === '  Reboot check: nothing found that would stay down after a reboot.',
    JSON.stringify(empty));

  let written = '';
  const code = await menu.showStatus({
    json: true,
    deps: {
      status: async () => ({
        rebootWarnings: warnings,
        bootChecks: null,
        pendingNginxApply: { pending: false },
        nginxOwner: { supported: true, text: '', startupEntries: [] },
      }),
      stdout: (text) => { written += text; },
    },
  });
  let parsed = null;
  try { parsed = JSON.parse(written); } catch { parsed = null; }
  check('--json output includes the rebootWarnings array',
    code === 0 && Array.isArray(parsed?.rebootWarnings)
      && parsed.rebootWarnings.length === 3 && parsed.rebootWarnings[0].code === 'helper_missing',
    written.trim());
}

async function testStatus() {
  setGroup('4. service.status() carries rebootWarnings and bootChecks with injected deps');
  const service = await import(srcUrl('core/service/index.js'));
  const db = await import(srcUrl('core/db.js'));
  const cache = await import(srcUrl('core/probeCache.js'));

  db.dbSet('config', {
    nginxDir: path.join(TEST_DATA_DIR, 'no-such-nginx'),
    sslDir: path.join(TEST_DATA_DIR, 'no-such-ssl'),
    dashboardPort: 0,
    dashboardAuth: 'none',
    dashboardBindAddress: '127.0.0.1',
    dashboardUi: 'new',
    dashboardUiMigrated: true,
    acmeEmail: '',
    os: 'win32',
  });
  db.dbSet('domains', []);
  db.dbSet('service-state', {});
  const bootChecks = {
    pm2: { ok: false, expected: 2, online: 1, missing: ['b'], reason: 'b stayed down' },
    nginx: { ok: true },
  };
  db.dbSet('boot-checks', bootChecks);
  service.invalidateProbes();
  cache.resetStats();

  const managerStatus = async () => ({
    installed: true, registered: true, running: true, enabledOnBoot: true,
    state: 'running', restarts: 0, warnings: [], operatorControl: null,
    liveGrants: { checked: true, missing: [], errors: [] },
  });
  const statusDeps = {
    isWindows: true,
    isServerMode: () => true,
    windowsService: { status: managerStatus, isRegistered: async () => true },
    windowsPersonal: { status: async () => ({ installed: false, running: false, state: 'not installed', warnings: [] }) },
    systemd: { status: async () => ({ installed: false, running: false, state: 'inactive', enabledOnBoot: false, warnings: [] }) },
    inspectRuntime: async () => ({ systemNode: { path: null, version: null, abi: null }, pinned: null, warnings: [] }),
    detectLegacy: async () => ({ items: [], found: false }),
    operatorHelperStatus: async () => ({
      supported: true, installed: true, running: true, state: 'running',
      version: '1.4.18', expectedVersion: '1.4.18', serviceConnected: true,
      lastError: null, fix: null, text: '',
    }),
    nginxOwnerStatus: async () => ({
      running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true,
      startupEntries: [{ kind: 'task', name: 'nginx' }], managed: true, startWithService: true,
      text: '', fix: null,
    }),
    checkDrift: () => ({ serviceVersion: '1.4.18', cliVersion: '1.4.18', drift: false, mode: 'server', message: null }),
    rebootReadinessDeps: {
      isWindows: true,
      serverMode: true,
      config: { nginxStartWithService: true, nginxManagedByService: true, nginxDir: 'C:\\nginx' },
      helperStatus: { pm2: { elevated: false, nodeSource: 'operator' } },
      helperInstalled: true,
      helperRunning: true,
      serviceConnected: true,
      pm2List: [{ name: 'api', status: 'online', interpreter: 'C:\\Program Files\\nodejs\\node.exe' }],
      dumpNames: [],
      dumpExists: false,
      pm2DaemonPipeExists: false,
      runtimeDir: 'C:\\ProgramData\\easy-devops\\runtime',
      nginx: { installed: true, running: true, owner: 'service', startupEntries: [{ kind: 'task', name: 'nginx' }] },
      domainsCount: 1,
      wmicExists: true,
      pm2Installed: false,
    },
  };

  const cold = await service.status({ cache: true, deps: statusDeps });
  check('out.bootChecks is the SQLite boot-checks record',
    cold.bootChecks && cold.bootChecks.pm2 && cold.bootChecks.nginx
      && cold.bootChecks.pm2.ok === false,
    JSON.stringify(cold.bootChecks));
  check('out.rebootWarnings is an array with the injected dump_stale and boot_check_failed',
    Array.isArray(cold.rebootWarnings)
      && cold.rebootWarnings.some((w) => w.code === 'dump_stale')
      && cold.rebootWarnings.some((w) => w.code === 'boot_check_failed'),
    JSON.stringify(cold.rebootWarnings));
  check('the expensive reboot inputs went through probeCache under the service: prefix',
    cache.stats().keys >= 1,
    JSON.stringify(cache.stats()));
  await cache.settle();
  const warm = await service.status({ cache: true, deps: statusDeps });
  check('a warm cached status still carries the same fields',
    Array.isArray(warm.rebootWarnings)
      && warm.rebootWarnings.some((w) => w.code === 'dump_stale')
      && warm.bootChecks?.pm2?.ok === false,
    JSON.stringify(warm.rebootWarnings));

  db.dbDelete('boot-checks');
  db.dbSet('service-state', {});
  service.invalidateProbes();
}

async function testHubAgent() {
  setGroup('5. Hub agent service:state carries rebootWarnings and bootChecks');
  const agent = await import(srcUrl('core/hub/agent.js'));
  const db = await import(srcUrl('core/db.js'));

  const bootChecks = {
    pm2: { ok: false, expected: 2, online: 1, missing: ['b'], reason: 'b stayed down', at: '2026-12-20T00:00:00.000Z' },
    nginx: { ok: true },
  };
  db.dbSet('service-state', {});
  db.dbSet('boot-checks', bootChecks);

  const events = [];
  const target = { connected: true, emit: (event, payload) => events.push({ event, payload }) };
  const serviceState = {
    installed: true,
    running: true,
    runningAsService: false,
    startsAt: 'boot',
    mechanism: 'winsw',
    mode: 'server',
    serverMode: true,
    dataDir: TEST_DATA_DIR,
    version: '1.4.18',
    jobsRunningHere: true,
    stoppedByUser: false,
  };
  let spawned = 0;
  await agent.pushServiceState({
    target,
    deps: {
      serviceState: () => serviceState,
      serviceDeps: {},
      account: { user: 'operator', home: 'C:\\Users\\operator', serviceAccount: false },
      pm2State: async () => ({
        state: 'not_installed', reason: 'not_installed',
        message: 'PM2 is not installed.', fix: 'Run npm i -g pm2 on the server.',
        user: null, version: null,
      }),
      pm2Access: () => ({ ok: false, reason: 'disabled' }),
      run: async (command) => {
        spawned += 1;
        throw new Error(`a subprocess must not run: ${command}`);
      },
      checkDrift: () => null,
      helperStatus: {
        supported: true, installed: true, running: true, state: 'running',
        version: '1.4.18', expectedVersion: '1.4.18', serviceConnected: true,
        serviceReason: null, serviceAccount: null, serviceSid: null,
        lastError: null, fix: null, text: 'Operator helper: running',
      },
      nginxOwner: {
        managed: true, startWithService: true, running: true, owner: 'service',
        ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [], fix: null,
        text: 'Nginx owner: NT SERVICE\\EasyDevOps',
      },
      readPendingApply: async () => ({ pending: false }),
      serverFeatureStatus: async () => ({ supported: false, features: {}, text: '' }),
      readBootChecks: () => bootChecks,
      rebootReadinessDeps: {
        isWindows: true,
        serverMode: true,
        config: { nginxStartWithService: true, nginxManagedByService: true, nginxDir: 'C:\\nginx' },
        helperStatus: { pm2: { elevated: false, nodeSource: 'operator' } },
        helperInstalled: true,
        helperRunning: true,
        serviceConnected: true,
        pm2List: [{ name: 'api', status: 'online', interpreter: 'C:\\Program Files\\nodejs\\node.exe' }],
        dumpNames: [],
        dumpExists: false,
        pm2DaemonPipeExists: false,
        runtimeDir: 'C:\\ProgramData\\easy-devops\\runtime',
        nginx: { installed: true, running: true, owner: 'service', startupEntries: [{ kind: 'task', name: 'nginx' }] },
        domainsCount: 1,
        wmicExists: true,
        pm2Installed: false,
      },
    },
  });
  const state = events.filter((entry) => entry.event === 'service:state').at(-1)?.payload;
  check('service:state is emitted', Boolean(state));
  check('service:state.rebootWarnings is the computed array',
    Array.isArray(state?.rebootWarnings)
      && state.rebootWarnings.some((w) => w.code === 'dump_stale')
      && state.rebootWarnings.some((w) => w.code === 'boot_check_failed'),
    JSON.stringify(state?.rebootWarnings));
  check('service:state.bootChecks is the recorded record',
    state?.bootChecks?.pm2?.ok === false && state?.bootChecks?.nginx?.ok === true,
    JSON.stringify(state?.bootChecks));
  check('nothing spawned a subprocess', spawned === 0, `${spawned} call(s)`);

  db.dbDelete('boot-checks');
  db.dbSet('service-state', {});
}

async function main() {
  process.stdout.write('\nReboot readiness 1.4.18\n');
  process.stdout.write(`data dir: ${process.env.EASY_DEVOPS_DATA_DIR}\n`);

  setGroup('0. the test environment');
  check('the runner gave this suite a temporary data directory',
    Boolean(process.env.EASY_DEVOPS_DATA_DIR) && process.env.EASY_DEVOPS_DATA_DIR.startsWith(TEST_DATA_DIR),
    process.env.EASY_DEVOPS_DATA_DIR);

  await testCore();
  await testLinuxAndPersonal();
  await testCli();
  await testStatus();
  await testHubAgent();

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'='.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const failure of failed) {
      process.stdout.write(`  [${failure.group}] ${failure.label}${failure.detail ? ` — ${failure.detail}` : ''}\n`);
    }
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(String(error?.stack || error) + '\n');
  process.exit(1);
});
