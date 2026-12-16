/**
 * PM2 boot restore at daemon start, and the CLI's Linux-root PM2 boot-hook
 * offer (docs-rev/operator-contract.md, Part A items 1-2).
 *
 * Run with:  node e2e/run.mjs pm2-boot-restore
 *
 * No real PM2, systemctl or service install is touched: `run`, the daemon,
 * the PID check, PM2_HOME, the prompt and runner.startup/save are all faked.
 * The stub records every command so a refusal can prove nothing was spawned.
 */

import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { createFakePm2 } from './fixtures/fake-pm2/index.mjs';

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

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeHome(name, dump = '[{"name":"app","pm2_env":{"status":"online"}}]') {
  const dir = scratch(name);
  const file = path.join(dir, 'dump.pm2');
  try { fs.rmSync(file, { force: true }); } catch { /* nothing to remove */ }
  if (dump !== null) fs.writeFileSync(file, dump, 'utf8');
  return dir;
}

const LINUX_ROOT = Object.freeze({
  isWindows: false,
  serverMode: true,
  account: { user: 'root', home: '/root', serviceAccount: false },
  operator: null,
});

const WINDOWS_PERSONAL = Object.freeze({
  isWindows: true,
  serverMode: false,
  account: { user: 'admin', home: 'C:\\Users\\admin', serviceAccount: false },
  operator: null,
});

const WINDOWS_SERVICE = Object.freeze({
  isWindows: true,
  serverMode: true,
  account: {
    user: 'EasyDevOps',
    home: 'C:\\Windows\\ServiceProfiles\\EasyDevOps',
    serviceAccount: true,
  },
  operator: null,
});

/**
 * A run() that records every command, lets the fake PM2 answer detection, and
 * answers systemctl is-enabled and pm2 resurrect as configured.
 */
function makeRun(fake, { resurrect = 'ok', systemctl = 'disabled' } = {}) {
  const calls = [];
  const run = async (command, options) => {
    const cmd = String(command ?? '');
    calls.push(cmd);

    if (/^systemctl is-enabled\s+/.test(cmd.trim())) {
      if (systemctl === 'missing') {
        return {
          success: false, stdout: '', stderr: 'Failed to get unit file state for pm2-root.service',
          exitCode: 1, truncated: { stdout: 0, stderr: 0 },
        };
      }
      return {
        success: true, stdout: `${systemctl}\n`, stderr: '',
        exitCode: 0, truncated: { stdout: 0, stderr: 0 },
      };
    }

    if (/\sresurrect$/.test(cmd.trim())) {
      if (resurrect === 'fail') {
        return {
          success: false, stdout: '', stderr: '[PM2][ERROR] boom resurrect failed',
          exitCode: 1, truncated: { stdout: 0, stderr: 0 },
        };
      }
      return {
        success: true, stdout: '[PM2] Resurrecting\n', stderr: '',
        exitCode: 0, truncated: { stdout: 0, stderr: 0 },
      };
    }

    return fake.run(command, options);
  };
  return { run, calls };
}

// Groups 1-7 test what happens AFTER the boot gate and the setting, so they
// pass a first start with the setting on; group 8 drives the real gate.
const FIRST_START = Object.freeze({ bootStartGate: () => ({ firstStart: true, reason: 'test: first start' }), bootRestoreEnabled: true });
const withDeps = (base, extra) => ({ ...FIRST_START, ...base, ...extra });
const resurrectCalls = (calls) => calls.filter((c) => /\sresurrect$/.test(c.trim()));

// ─── 1. Linux root and Windows Personal restore once ─────────────────────────

async function testResurrects(runner) {
  setGroup('1. Linux root and Windows Personal resurrect a dump once');

  const linuxFake = createFakePm2({ apps: [] });
  const linuxRun = makeRun(linuxFake, { systemctl: 'missing' });
  const linuxHome = makeHome('home-linux');
  const linux = await runner.bootRestore({
    deps: withDeps(LINUX_ROOT, {
      run: linuxRun.run,
      pm2HomeDir: linuxHome,
      isRunning: () => false,
      user: 'root',
    }),
  });
  check('Linux root with a dump and daemon down resurrects',
    linux.action === 'resurrected', JSON.stringify(linux));
  check('and calls pm2 resurrect exactly once',
    resurrectCalls(linuxRun.calls).length === 1,
    linuxRun.calls.join(' | '));
  check('Linux asks systemctl is-enabled pm2-root',
    linuxRun.calls.some((c) => c.trim() === 'systemctl is-enabled pm2-root'),
    linuxRun.calls.join(' | '));

  const personalFake = createFakePm2({ apps: [] });
  const personalRun = makeRun(personalFake);
  const personalHome = makeHome('home-personal');
  const personal = await runner.bootRestore({
    deps: withDeps(WINDOWS_PERSONAL, {
      run: personalRun.run,
      pm2HomeDir: personalHome,
      isRunning: () => false,
    }),
  });
  check('Windows Personal with a dump and daemon down resurrects',
    personal.action === 'resurrected', JSON.stringify(personal));
  check('and calls pm2 resurrect exactly once',
    resurrectCalls(personalRun.calls).length === 1,
    personalRun.calls.join(' | '));
  check('Windows does not ask systemctl is-enabled',
    !personalRun.calls.some((c) => /systemctl is-enabled/.test(c)),
    personalRun.calls.join(' | '));
}

// ─── 2. Windows Server service account: no spawn at all ─────────────────────

async function testServiceAccount(runner) {
  setGroup('2. the Windows Server service account spawns nothing');

  const fake = createFakePm2({ apps: [] });
  const run = makeRun(fake);
  const home = makeHome('home-service');
  const result = await runner.bootRestore({
    deps: withDeps(WINDOWS_SERVICE, {
      run: run.run,
      pm2HomeDir: home,
      isRunning: () => { throw new Error('isRunning must not run for a service account'); },
    }),
  });
  check('the service account is skipped with service_account',
    result.action === 'skipped' && result.reason === 'service_account',
    JSON.stringify(result));
  check('the stub proves NO command was spawned',
    run.calls.length === 0 && fake.calls.length === 0,
    run.calls.concat(fake.calls).join(' | '));
}

// ─── 3. Running daemon, missing/empty dump, PM2 missing ──────────────────────

async function testSkips(runner) {
  setGroup('3. running daemon, no dump and absent PM2 are skipped');

  const runningFake = createFakePm2({ apps: [] });
  const runningRun = makeRun(runningFake, { systemctl: 'missing' });
  const running = await runner.bootRestore({
    deps: withDeps(LINUX_ROOT, {
      run: runningRun.run,
      pm2HomeDir: makeHome('home-running'),
      isRunning: () => true,
      user: 'root',
    }),
  });
  check('a running PM2 daemon is skipped',
    running.action === 'skipped' && running.reason === 'already running',
    JSON.stringify(running));
  check('and no pm2 command is run (no resurrect, list or version)',
    !runningRun.calls.some((c) => /\sresurrect$/.test(c.trim()) || /--version|\sjlist$/.test(c.trim())),
    runningRun.calls.join(' | '));

  const missingFake = createFakePm2({ apps: [] });
  const missingRun = makeRun(missingFake);
  const missing = await runner.bootRestore({
    deps: withDeps(LINUX_ROOT, {
      run: missingRun.run,
      pm2HomeDir: makeHome('home-no-dump', null),
      isRunning: () => false,
      user: 'root',
    }),
  });
  check('a missing dump.pm2 is skipped',
    missing.action === 'skipped' && missing.reason === 'no dump',
    JSON.stringify(missing));
  check('and nothing is resurrected',
    resurrectCalls(missingRun.calls).length === 0,
    missingRun.calls.join(' | '));

  const emptyFake = createFakePm2({ apps: [] });
  const emptyRun = makeRun(emptyFake);
  const empty = await runner.bootRestore({
    deps: withDeps(LINUX_ROOT, {
      run: emptyRun.run,
      pm2HomeDir: makeHome('home-empty-dump', '   \n'),
      isRunning: () => false,
      user: 'root',
    }),
  });
  check('an empty dump.pm2 is skipped',
    empty.action === 'skipped' && empty.reason === 'no dump',
    JSON.stringify(empty));
  check('and nothing is resurrected',
    resurrectCalls(emptyRun.calls).length === 0,
    emptyRun.calls.join(' | '));

  const notInstalledFake = createFakePm2({ installed: false });
  const notInstalledRun = makeRun(notInstalledFake, { systemctl: 'missing' });
  const notInstalled = await runner.bootRestore({
    deps: withDeps(LINUX_ROOT, {
      run: notInstalledRun.run,
      pm2HomeDir: makeHome('home-not-installed'),
      isRunning: () => false,
      user: 'root',
    }),
  });
  check('PM2 not installed is skipped',
    notInstalled.action === 'skipped' && notInstalled.reason === 'pm2 not installed',
    JSON.stringify(notInstalled));
  check('with no resurrect',
    resurrectCalls(notInstalledRun.calls).length === 0,
    notInstalledRun.calls.join(' | '));
}

// ─── 4. PM2's own systemd unit already enabled ───────────────────────────────

async function testEnabledSystemd(runner) {
  setGroup('4. an enabled pm2-<user> unit skips the resurrect');

  const fake = createFakePm2({ apps: [] });
  const run = makeRun(fake, { systemctl: 'enabled' });
  const result = await runner.bootRestore({
    deps: withDeps(LINUX_ROOT, {
      run: run.run,
      pm2HomeDir: makeHome('home-enabled'),
      isRunning: () => false,
      user: 'root',
    }),
  });
  check('the enabled unit is skipped with the reason',
    result.action === 'skipped' && result.reason === 'pm2-startup handles boot',
    JSON.stringify(result));
  check('and pm2 resurrect is never called',
    resurrectCalls(run.calls).length === 0,
    run.calls.join(' | '));

  const userFake = createFakePm2({ apps: [] });
  const userRun = makeRun(userFake, { systemctl: 'enabled' });
  const otherUser = await runner.bootRestore({
    deps: withDeps(LINUX_ROOT, {
      run: userRun.run,
      pm2HomeDir: makeHome('home-enabled-other'),
      isRunning: () => false,
      user: 'deploy',
    }),
  });
  check('the unit name uses the running user (pm2-deploy)',
    otherUser.action === 'skipped'
      && userRun.calls.some((c) => c.trim() === 'systemctl is-enabled pm2-deploy'),
    userRun.calls.join(' | '));
}

// ─── 5. Resurrect failure is reported, never thrown ──────────────────────────

async function testFailure(runner) {
  setGroup('5. a failed resurrect is reported and never throws');

  const fake = createFakePm2({ apps: [] });
  const run = makeRun(fake, { resurrect: 'fail', systemctl: 'missing' });
  let result;
  let threw = null;
  try {
    result = await runner.bootRestore({
      deps: withDeps(LINUX_ROOT, {
        run: run.run,
        pm2HomeDir: makeHome('home-fail'),
        isRunning: () => false,
        user: 'root',
      }),
    });
  } catch (error) {
    threw = error;
  }
  check('bootRestore does not throw on a failed resurrect', threw === null, threw?.message ?? '');
  check('the failure is action skipped with the error as the reason',
    result?.action === 'skipped'
      && /resurrect failed/i.test(result.reason)
      && /boom resurrect failed/.test(result.reason),
    JSON.stringify(result));
  check('and resurrect was attempted exactly once',
    resurrectCalls(run.calls).length === 1,
    run.calls.join(' | '));
}

// ─── 6. Daemon integration: called once, logged, bounded ─────────────────────

async function isolateConfig(db) {
  const nowhere = path.join(TEST_DATA_DIR, 'no-such-nginx');
  db.dbSet('config', {
    nginxDir: nowhere,
    sslDir: path.join(TEST_DATA_DIR, 'no-such-ssl'),
    dashboardPort: 0,
    dashboardAuth: 'none',
    dashboardBindAddress: '127.0.0.1',
    dashboardUi: 'new',
    dashboardUiMigrated: true,
    acmeEmail: '',
    os: process.platform,
  });
  db.dbSet('domains', []);
}

async function testDaemonIntegration() {
  setGroup('6. the daemon calls bootRestore once, logs one line and continues');

  const { startDaemon } = await import(srcUrl('core/daemon/run.js'));
  const db = await import(srcUrl('core/db.js'));
  const bus = await import(srcUrl('core/jobs/bus.js'));
  await isolateConfig(db);
  bus.clearAll();

  const lines = [];
  let calls = 0;
  const daemon = await startDaemon({
    dataDir: scratch('daemon-boot-ok'),
    hub: false,
    intervals: { nginx: 60_000, domains: 60_000, certs: 60_000 },
    log: (line) => lines.push(line),
    deps: {
      bootRestore: async () => {
        calls += 1;
        return { action: 'skipped', reason: 'resurrect failed: boom' };
      },
    },
  });
  check('the daemon starts when boot restore reports a failure',
    daemon.ok === true, daemon.ok === false ? daemon.reason : '');
  check('bootRestore was called exactly once', calls === 1, String(calls));
  check('the daemon logged one boot-restore line with action and reason',
    lines.filter((l) => /^\[pm2\] boot restore: /.test(l)).length === 1
      && lines.some((l) => l === '[pm2] boot restore: skipped - resurrect failed: boom'),
    lines.filter((l) => /boot restore/.test(l)).join(' | '));
  check('the daemon owns the jobs and is ready',
    daemon.ok === true && daemon.state().running === true);
  await daemon.stop();
  bus.clearAll();

  // The real runner.bootRestore through injected runner deps: proves the wire.
  const fake = createFakePm2({ apps: [] });
  const run = makeRun(fake, { systemctl: 'missing' });
  const home = makeHome('home-daemon-wire');
  const wireLines = [];
  const wired = await startDaemon({
    dataDir: scratch('daemon-boot-wire'),
    hub: false,
    intervals: { nginx: 60_000, domains: 60_000, certs: 60_000 },
    log: (line) => wireLines.push(line),
    deps: {
      bootRestoreDeps: withDeps(LINUX_ROOT, {
        run: run.run,
        pm2HomeDir: home,
        isRunning: () => false,
        user: 'root',
      }),
    },
  });
  check('the daemon runs the real bootRestore with injected runner deps',
    wired.ok === true && resurrectCalls(run.calls).length === 1,
    run.calls.join(' | '));
  check('and logs the resurrected line',
    wireLines.some((l) => l === '[pm2] boot restore: resurrected - pm2 resurrect succeeded'),
    wireLines.filter((l) => /boot restore/.test(l)).join(' | '));
  if (wired.ok) await wired.stop();
  bus.clearAll();

  // Time-boxed: a bootRestore that never resolves must not hold the daemon.
  const timeoutLines = [];
  const started = Date.now();
  const bounded = await startDaemon({
    dataDir: scratch('daemon-boot-timeout'),
    hub: false,
    intervals: { nginx: 60_000, domains: 60_000, certs: 60_000 },
    log: (line) => timeoutLines.push(line),
    deps: {
      bootRestore: () => new Promise(() => {}),
      bootRestoreTimeoutMs: 40,
    },
  });
  check('a hung boot restore is time-boxed and the daemon still starts',
    bounded.ok === true && Date.now() - started < 5_000,
    `${Date.now() - started}ms`);
  check('and the timeout is logged as skipped',
    timeoutLines.some((l) => /^\[pm2\] boot restore: skipped - timed out after /.test(l)),
    timeoutLines.filter((l) => /boot restore/.test(l)).join(' | '));
  if (bounded.ok) await bounded.stop();
  bus.clearAll();

  // Under EZ_TEST without an injected runner the real bootRestore never probes PM2.
  const runner = await import(srcUrl('core/runner.js'));
  const guarded = await runner.bootRestore({ deps: withDeps(LINUX_ROOT, { pm2HomeDir: home }) });
  check('under EZ_TEST without an injected runner bootRestore is skipped',
    guarded.action === 'skipped' && /test mode/i.test(guarded.reason),
    JSON.stringify(guarded));
}

// ─── 7. The CLI's Linux-root PM2 boot-hook offer ─────────────────────────────

async function testCliOffer() {
  setGroup('7. the CLI offer is hidden without TTY, root or without --yes');

  const menu = await import(srcUrl('cli/menus/service.js'));
  check('pm2StartupOfferPlan is exported', typeof menu.pm2StartupOfferPlan === 'function');
  check('offerPm2Startup is exported', typeof menu.offerPm2Startup === 'function');
  if (typeof menu.pm2StartupOfferPlan !== 'function' || typeof menu.offerPm2Startup !== 'function') return;

  const noTty = menu.pm2StartupOfferPlan({ windows: false, isRoot: true, interactive: false, assumeYes: false });
  check('no TTY: not asked', noTty.action === 'skip', JSON.stringify(noTty));

  const nonRoot = menu.pm2StartupOfferPlan({ windows: false, isRoot: false, interactive: true, assumeYes: false });
  check('non-root: not asked', nonRoot.action === 'skip', JSON.stringify(nonRoot));

  const yes = menu.pm2StartupOfferPlan({ windows: false, isRoot: true, interactive: true, assumeYes: true });
  check('--yes: not asked', yes.action === 'skip', JSON.stringify(yes));

  const windows = menu.pm2StartupOfferPlan({ windows: true, isRoot: true, interactive: true, assumeYes: false });
  check('Windows: not asked', windows.action === 'skip', JSON.stringify(windows));

  const ask = menu.pm2StartupOfferPlan({ windows: false, isRoot: true, interactive: true, assumeYes: false });
  check('Linux root at a terminal: asked', ask.action === 'ask', JSON.stringify(ask));

  // The offer helper itself must do nothing at all for every skip plan.
  for (const [label, plan] of [['no TTY', noTty], ['non-root', nonRoot], ['--yes', yes], ['Windows', windows]]) {
    let prompted = 0;
    let started = 0;
    let saved = 0;
    const result = await menu.offerPm2Startup({
      plan,
      prompt: async () => { prompted += 1; return { pm2Startup: true }; },
      startup: async () => { started += 1; return { ok: true }; },
      save: async () => { saved += 1; return { ok: true }; },
    });
    check(`${label}: no prompt and no runner call`,
      result.offered === false && prompted === 0 && started === 0 && saved === 0,
      `${prompted}/${started}/${saved}`);
  }

  // Default No: an empty answer does not install anything.
  const questions = [];
  let startupCalls = 0;
  let saveCalls = 0;
  const declined = await menu.offerPm2Startup({
    plan: ask,
    prompt: async (question) => {
      questions.push(question);
      return { pm2Startup: false };
    },
    startup: async () => { startupCalls += 1; return { ok: true }; },
    save: async () => { saveCalls += 1; return { ok: true }; },
  });
  check('the prompt defaults to No', questions.length === 1 && questions[0].default === false,
    JSON.stringify(questions[0] ?? null));
  check('the prompt asks the exact offer',
    questions[0]?.message === "Also install PM2's own boot hook (pm2 startup)? The Easy DevOps daemon already restores your PM2 apps at boot; choose one.",
    questions[0]?.message ?? '');
  check('answering No runs nothing',
    declined.accepted === false && startupCalls === 0 && saveCalls === 0,
    `${startupCalls}/${saveCalls}`);

  // Accepted: startup with the systemd root args, then pm2 save.
  const startupArgs = [];
  const logs = [];
  const accepted = await menu.offerPm2Startup({
    plan: ask,
    prompt: async () => ({ pm2Startup: true }),
    startup: async (opts) => {
      startupArgs.push(opts);
      return { ok: true };
    },
    save: async () => { saveCalls += 1; return { ok: true }; },
    log: (line) => logs.push(line),
  });
  check('answering Yes calls runner.startup with the systemd root args',
    startupArgs.length === 1
      && Array.isArray(startupArgs[0]?.args)
      && startupArgs[0].args.join(' ') === 'systemd -u root --hp /root',
    JSON.stringify(startupArgs));
  check('then pm2 save, and logs the result',
    accepted.ok === true && saveCalls === 1 && logs.some((l) => /boot hook/i.test(l)),
    `${saveCalls} ${logs.join(' | ')}`);

  // A failed startup says what to do next and does not save.
  let savedAfterFailure = 0;
  const failedLogs = [];
  const failed = await menu.offerPm2Startup({
    plan: ask,
    prompt: async () => ({ pm2Startup: true }),
    startup: async () => ({ ok: false, output: 'no systemd' }),
    save: async () => { savedAfterFailure += 1; return { ok: true }; },
    log: (line) => failedLogs.push(line),
  });
  check('a failed startup does not call pm2 save',
    failed.ok === false && savedAfterFailure === 0);
  check('and the failure names the next step',
    failedLogs.some((l) => /pm2 startup systemd -u root --hp \/root/.test(l) && /pm2 save/.test(l)),
    failedLogs.join(' | '));

  // Ctrl+C at the prompt is "no", not a crash.
  let crashed = null;
  let promptStartup = 0;
  let cancelled;
  try {
    cancelled = await menu.offerPm2Startup({
      plan: ask,
      prompt: async () => {
        const error = new Error('User force closed the prompt');
        error.name = 'ExitPromptError';
        throw error;
      },
      startup: async () => { promptStartup += 1; return { ok: true }; },
      save: async () => ({ ok: true }),
    });
  } catch (error) {
    crashed = error;
  }
  check('Ctrl+C at the offer is treated as No without throwing',
    crashed === null && cancelled?.accepted === false && promptStartup === 0,
    crashed?.message ?? '');
}

// ─── main ────────────────────────────────────────────────────────────────────

// ─── 8. Only the first daemon start after an OS boot (owner change, 1.4.10) ──

async function testFirstStartAfterBoot(runner) {
  setGroup('8. only the first daemon start after an OS boot restores; the setting can turn it off');

  const MIN = 60 * 1000;
  const marker = path.join(scratch('boot-marker'), 'pm2-boot-marker.json');
  try { fs.rmSync(marker, { force: true }); } catch { /* fresh */ }

  // A full bootRestore through the REAL gate, at a given clock/uptime/boot id.
  const startDaemon = async ({ now, uptimeMs, bootId = null, enabled = true, home }) => {
    const fake = createFakePm2({ apps: [] });
    const run = makeRun(fake, { systemctl: 'missing' });
    const result = await runner.bootRestore({
      deps: {
        ...LINUX_ROOT,
        run: run.run,
        pm2HomeDir: home,
        isRunning: () => false,
        bootGate: { now, uptimeMs, bootId, markerFile: marker },
        bootRestoreEnabled: enabled,
      },
    });
    return { result, resurrects: resurrectCalls(run.calls).length, calls: run.calls.length };
  };
  const home = makeHome('home-boot');

  // Boot 1, the daemon starts 2 minutes after the OS.
  const t0 = 1_900_000_000_000;
  const first = await startDaemon({ now: t0, uptimeMs: 2 * MIN, bootId: 'boot-aaaaaaaaaaaaaaaa', home });
  check('first daemon start after a boot resurrects once',
    first.result.action === 'resurrected' && first.resurrects === 1, JSON.stringify(first.result));

  // Same boot, the daemon restarts (an update, ezz service restart) an hour later.
  const restart = await startDaemon({ now: t0 + 60 * MIN, uptimeMs: 62 * MIN, bootId: 'boot-aaaaaaaaaaaaaaaa', home });
  check('a second daemon start in the same boot does NOT resurrect and runs no PM2 command',
    restart.result.action === 'skipped' && restart.resurrects === 0 && restart.calls === 0
    && /not the first daemon start/.test(restart.result.reason), JSON.stringify(restart.result));

  // Same boot detected by boot time alone (no kernel boot id, e.g. Windows Personal).
  const noIdMarker = path.join(scratch('boot-marker-noid'), 'pm2-boot-marker.json');
  const g1 = runner.bootStartGate({ now: t0, uptimeMs: 3 * MIN, bootId: null, markerFile: noIdMarker });
  const g2 = runner.bootStartGate({ now: t0 + 90 * MIN, uptimeMs: 93 * MIN + 20_000, bootId: null, markerFile: noIdMarker });
  check('without a boot id, the boot time identifies the same boot (restart skipped)',
    g1.firstStart === true && g2.firstStart === false, JSON.stringify({ g1, g2 }));

  // A simulated reboot: a new boot id (Linux) ...
  const reboot = await startDaemon({ now: t0 + 600 * MIN, uptimeMs: 1 * MIN, bootId: 'boot-bbbbbbbbbbbbbbbb', home });
  check('after a simulated reboot (new boot id) the first start resurrects again',
    reboot.result.action === 'resurrected' && reboot.resurrects === 1, JSON.stringify(reboot.result));
  // ... and by boot time only.
  const g3 = runner.bootStartGate({ now: t0 + 900 * MIN, uptimeMs: 2 * MIN, bootId: null, markerFile: noIdMarker });
  check('after a simulated reboot (new boot time, no boot id) it is a first start again',
    g3.firstStart === true, JSON.stringify(g3));

  // Setting off: never, and the boot is still recorded so turning it on later
  // in the same boot cannot make a restart restore.
  const offMarker = path.join(scratch('boot-marker-off'), 'pm2-boot-marker.json');
  const startOff = async (opts) => {
    const fake = createFakePm2({ apps: [] });
    const run = makeRun(fake, { systemctl: 'missing' });
    const result = await runner.bootRestore({
      deps: {
        ...LINUX_ROOT,
        run: run.run,
        pm2HomeDir: home,
        isRunning: () => false,
        bootGate: { ...opts, markerFile: offMarker },
        bootRestoreEnabled: opts.enabled,
      },
    });
    return { result, calls: run.calls.length };
  };
  const off1 = await startOff({ now: t0, uptimeMs: 1 * MIN, bootId: 'boot-cccccccccccccccc', enabled: false });
  check('setting off: the first start after a boot does not resurrect and runs no PM2 command',
    off1.result.action === 'skipped' && off1.calls === 0 && /turned off in Settings/.test(off1.result.reason),
    JSON.stringify(off1.result));
  const off2 = await startOff({ now: t0 + 600 * MIN, uptimeMs: 1 * MIN, bootId: 'boot-dddddddddddddddd', enabled: false });
  check('setting off: never, not after another reboot either', off2.result.action === 'skipped' && off2.calls === 0,
    JSON.stringify(off2.result));
  const onLater = await startOff({ now: t0 + 610 * MIN, uptimeMs: 11 * MIN, bootId: 'boot-dddddddddddddddd', enabled: true });
  check('turning it on later in the same boot does not make a restart restore',
    onLater.result.action === 'skipped' && onLater.calls === 0, JSON.stringify(onLater.result));

  // The setting itself: default on, false turns it off.
  check('the setting defaults to on when absent',
    runner.bootRestoreEnabled(() => ({})) === true && runner.bootRestoreEnabled(() => null) === true);
  check('pm2RestoreAfterReboot: false turns it off',
    runner.bootRestoreEnabled(() => ({ pm2RestoreAfterReboot: false })) === false);

  // First start of this version (no marker ever) long after the boot, i.e. an
  // update on a running server: never restores, and records the boot.
  const upgradeMarker = path.join(scratch('boot-marker-upgrade'), 'pm2-boot-marker.json');
  const up = runner.bootStartGate({ now: t0, uptimeMs: 30 * 24 * 60 * MIN, bootId: 'boot-eeeeeeeeeeeeeeee', markerFile: upgradeMarker });
  check('no marker yet and the server has been up for days (an update): no restore, the boot is recorded',
    up.firstStart === false && /not just after a reboot/.test(up.reason) && fs.existsSync(upgradeMarker),
    JSON.stringify(up));
  const freshMarker = path.join(scratch('boot-marker-fresh'), 'pm2-boot-marker.json');
  const fresh = runner.bootStartGate({ now: t0, uptimeMs: 4 * MIN, bootId: 'boot-ffffffffffffffff', markerFile: freshMarker });
  check('no marker yet and the server booted minutes ago: a first start', fresh.firstStart === true, JSON.stringify(fresh));

  // A marker that cannot be written: never restore (every restart would look first).
  const failingFs = {
    readFileSync: () => { const e = new Error('nope'); e.code = 'ENOENT'; throw e; },
    writeFileSync: () => { const e = new Error('denied'); e.code = 'EACCES'; throw e; },
  };
  const unwritable = runner.bootStartGate({ now: t0, uptimeMs: 1 * MIN, bootId: 'boot-1111111111111111', markerFile: 'x', fsApi: failingFs });
  check('a boot that cannot be recorded never restores', unwritable.firstStart === false && /EACCES/.test(unwritable.reason),
    JSON.stringify(unwritable));
}

// ─── 9. ezz processes boot-restore on|off|status ─────────────────────────────

async function testCliSetting() {
  setGroup('9. the CLI setting writes the same config key the daemon reads');
  const { processesCommand } = await import(srcUrl('cli/commands/processes.js'));
  const runner = await import(srcUrl('core/runner.js'));
  let stored = {};
  const out = [];
  const opts = (extra = {}) => ({
    flags: new Set(['json']),
    deps: {
      loadConfig: () => ({ ...stored }),
      saveConfig: (c) => { stored = { ...c }; },
      isServerMode: () => false,
      recordLocalAction: () => {},
      stdout: (t) => out.push(String(t)),
      stderr: (t) => out.push(String(t)),
    },
    ...extra,
  });
  const statusCode = await processesCommand('boot-restore', ['status'], opts());
  check('status reports on by default', statusCode === 0 && runner.bootRestoreEnabled(() => stored) === true);
  const offCode = await processesCommand('boot-restore', ['off'], opts());
  check('off stores pm2RestoreAfterReboot: false, and the daemon then never restores',
    offCode === 0 && stored.pm2RestoreAfterReboot === false && runner.bootRestoreEnabled(() => stored) === false,
    JSON.stringify(stored));
  const onCode = await processesCommand('boot-restore', ['on'], opts());
  check('on stores true', onCode === 0 && stored.pm2RestoreAfterReboot === true, JSON.stringify(stored));
  const badCode = await processesCommand('boot-restore', ['maybe'], opts());
  check('an unknown value is refused and changes nothing', badCode !== 0 && stored.pm2RestoreAfterReboot === true);
}

async function main() {
  process.stdout.write('\nPM2 boot restore (Part A items 1-2)\n');
  process.stdout.write(`data dir: ${TEST_DATA_DIR}\n`);

  const runner = await import(srcUrl('core/runner.js'));

  await testResurrects(runner);
  await testServiceAccount(runner);
  await testSkips(runner);
  await testEnabledSystemd(runner);
  await testFailure(runner);
  await testDaemonIntegration();
  await testCliOffer();
  await testFirstStartAfterBoot(runner);
  await testCliSetting();

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'-'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` - ${f.detail}` : ''}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  process.stderr.write(String(e.stack || e) + '\n');
  process.exit(1);
});
