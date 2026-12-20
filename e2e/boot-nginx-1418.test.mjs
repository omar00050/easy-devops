/**
 * 1.4.18 lane L2 "daemon boot": boot checks + notifications, verifyBootRestore,
 * the helper status watch, the one-time nginx boot decision and every
 * startNginxAtBoot line. Fakes and a temporary data dir only.
 *
 * Run with:  node e2e/run.mjs boot-nginx-1418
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
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'boot-nginx-1418', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn, { timeoutMs = 3_000, everyMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(everyMs);
  }
  return false;
}

const NOTICE = 'nginx: "Start nginx with the service" was turned on by 1.4.18 so nginx starts at boot without a sign-in (turn it off in Settings -> Service if you start nginx another way).';

function makeStore() {
  let value = {};
  return {
    dbGet: () => value,
    dbSet: (_key, next) => { value = next; },
    get: () => value,
  };
}

function makeRun(fake, { resurrectOutput = '[PM2] Resurrecting\n', resurrectSuccess = true } = {}) {
  const calls = [];
  const run = async (command, options) => {
    const cmd = String(command ?? '');
    calls.push(cmd);
    if (/^systemctl is-enabled\s+/.test(cmd.trim())) {
      return {
        success: true, stdout: 'disabled\n', stderr: '',
        exitCode: 0, truncated: { stdout: 0, stderr: 0 },
      };
    }
    if (/\sresurrect$/.test(cmd.trim())) {
      return {
        success: resurrectSuccess, stdout: resurrectOutput, stderr: resurrectSuccess ? '' : 'resurrect failed',
        exitCode: resurrectSuccess ? 0 : 1, truncated: { stdout: 0, stderr: 0 },
      };
    }
    return fake.run(command, options);
  };
  return { run, calls };
}

async function isolateConfig(db, extra = {}) {
  db.dbSet('config', {
    nginxDir: path.join(TEST_DATA_DIR, 'no-such-nginx'),
    sslDir: path.join(TEST_DATA_DIR, 'no-such-ssl'),
    dashboardPort: 0,
    dashboardAuth: 'none',
    dashboardBindAddress: '127.0.0.1',
    dashboardUi: 'new',
    dashboardUiMigrated: true,
    acmeEmail: '',
    os: process.platform,
    nginxManagedByService: false,
    nginxStartWithService: false,
    nginxBootStartDecision: null,
    ...extra,
  });
  db.dbSet('domains', []);
  db.dbSet('boot-checks', null);
}

const daemonBaseDeps = (extra = {}) => ({
  helperChannel: { getServiceHelper: () => null },
  watchHelperBootRestore: () => () => {},
  bootRestore: async () => ({ action: 'skipped', reason: 'test' }),
  runVersionDriftCheck: async () => ({}),
  assessStartup: () => ({ ok: true, refused: false, warnings: [], applied: [], drift: null }),
  ...extra,
});

// ─── 1. bootChecks: record once per at, event shape, messages ────────────────

async function testBootChecks(bootChecks, events) {
  setGroup('1. bootChecks: recordBootCheck, event shape and messages');

  const store = makeStore();
  const published = [];
  const sent = [];
  const deps = {
    dbGet: store.dbGet,
    dbSet: store.dbSet,
    publish: (name, payload) => published.push({ name, payload }),
    sendNotification: (event) => { sent.push(event); return Promise.resolve({ ok: true }); },
    now: 1_900_000_000_000,
  };

  bootChecks.recordBootCheck('nginx', { at: 'at-1', ok: false, action: 'failed', error: 'boom' }, deps);
  check('a failed nginx check is stored under boot-checks.nginx with recordedAt',
    store.get().nginx?.at === 'at-1'
      && store.get().nginx?.ok === false
      && store.get().nginx?.recordedAt === new Date(1_900_000_000_000).toISOString(),
    JSON.stringify(store.get()));
  check('it publishes notification:new once with the boot_check event shape',
    published.length === 1
      && published[0].name === 'notification:new'
      && published[0].payload.type === 'boot_check'
      && published[0].payload.subtype === 'nginx'
      && published[0].payload.severity === 'danger'
      && /^boot-check-nginx-\d+$/.test(published[0].payload.id)
      && published[0].payload.message === 'nginx did not start at boot: boom'
      && typeof published[0].payload.timestamp === 'number',
    JSON.stringify(published[0]));
  check('it calls sendNotification once with the same event',
    sent.length === 1 && sent[0] === published[0].payload, JSON.stringify(sent));

  bootChecks.recordBootCheck('nginx', { at: 'at-1', ok: false, action: 'failed', error: 'boom again' }, deps);
  check('the same at is never notified twice', published.length === 1 && sent.length === 1,
    `${published.length}/${sent.length}`);

  bootChecks.recordBootCheck('nginx', { at: 'at-2', ok: false, action: 'failed', error: 'later' }, deps);
  check('a new at notifies again', published.length === 2 && sent.length === 2,
    `${published.length}/${sent.length}`);

  bootChecks.recordBootCheck('nginx', { at: 'at-3', ok: true, action: 'started' }, deps);
  check('a successful record is stored and never notified',
    store.get().nginx?.ok === true && published.length === 2 && sent.length === 2,
    `${published.length}/${sent.length}`);

  const pm2Message = bootChecks.pm2BootMessage({
    online: 1, expected: 3, missing: ['b', 'c'], reason: 'fewer apps online',
  });
  check('pm2BootMessage matches the exact notification text',
    pm2Message === 'PM2 apps did not come back after reboot: 1 of 3 online (missing: b, c) \u2014 fewer apps online',
    pm2Message);
  check('nginxBootMessage matches the exact notification text',
    bootChecks.nginxBootMessage({ error: 'boom' }) === 'nginx did not start at boot: boom');

  const shape = events.createBootCheckEvent({ kind: 'pm2', message: 'x' });
  check('createBootCheckEvent builds the contract event',
    shape.type === 'boot_check' && shape.subtype === 'pm2' && shape.severity === 'danger'
      && /^boot-check-pm2-\d+$/.test(shape.id) && typeof shape.timestamp === 'number'
      && shape.message === 'x',
    JSON.stringify(shape));

  // The real SQLite path too.
  const db = await import(srcUrl('core/db.js'));
  db.dbSet('boot-checks', null);
  bootChecks.recordBootCheck('pm2', { at: 'db-at', ok: true, action: 'resurrected' });
  const stored = bootChecks.readBootChecks();
  check('recordBootCheck/readBootChecks use the boot-checks key in SQLite',
    stored.pm2?.at === 'db-at' && stored.pm2?.ok === true && typeof stored.pm2?.recordedAt === 'string',
    JSON.stringify(stored));
  db.dbSet('boot-checks', null);
}

// ─── 2. decideNginxBootStart ──────────────────────────────────────────────────

async function testDecision(ownerMod) {
  setGroup('2. decideNginxBootStart: one-time decision, kept reasons and notice');

  const dir = scratch('decision-nginx');
  const makeDecisionCase = (config = {}, opts = {}) => {
    const saved = [];
    const calls = { detect: 0, exists: 0, save: 0 };
    const deps = {
      version: '1.4.18',
      now: 1_900_000_000_000,
      exists: async () => { calls.exists += 1; return opts.exists !== false; },
      detect: async () => {
        calls.detect += 1;
        return { supported: true, running: false, startupEntries: opts.entries ?? [] };
      },
      readServiceState: async () => opts.serviceState ?? { operatorHelper: { installed: false } },
      saveConfig: async (next) => { calls.save += 1; saved.push(next); },
      ...(opts.deps ?? {}),
    };
    const baseConfig = {
      nginxDir: dir,
      nginxStartWithService: false,
      nginxManagedByService: false,
      nginxBootStartDecision: null,
      ...config,
    };
    return ownerMod.decideNginxBootStart({ config: baseConfig, deps })
      .then((result) => ({ result, saved, calls, baseConfig }));
  };

  const withHelper = await makeDecisionCase({}, {
    entries: [{ kind: 'shortcut', name: 'nginx.lnk', file: 'C:\\Startup\\nginx.lnk' }],
    serviceState: { operatorHelper: { installed: true } },
  });
  check('helper installed, nginx.exe present, only a Startup shortcut: enabled with managed true',
    withHelper.result.action === 'enabled'
      && withHelper.result.managed === true
      && withHelper.result.notice === NOTICE,
    JSON.stringify(withHelper.result));
  check('a Startup-folder shortcut does not count as a task or service',
    withHelper.result.action === 'enabled', JSON.stringify(withHelper.result));
  check('notice is the exact contract line', withHelper.result.notice === NOTICE, withHelper.result.notice ?? '');
  check('the saved config turns nginxStartWithService and nginxManagedByService on and records the decision',
    withHelper.saved.length === 1
      && withHelper.saved[0].nginxStartWithService === true
      && withHelper.saved[0].nginxManagedByService === true
      && withHelper.saved[0].nginxBootStartDecision?.action === 'enabled'
      && withHelper.saved[0].nginxBootStartDecision?.managed === true
      && withHelper.saved[0].nginxBootStartDecision?.version === '1.4.18'
      && typeof withHelper.saved[0].nginxBootStartDecision?.at === 'string',
    JSON.stringify(withHelper.saved[0]?.nginxBootStartDecision));

  const withoutHelper = await makeDecisionCase({}, {
    serviceState: { operatorHelper: { installed: false } },
  });
  check('helper not installed: enabled with managed false and nginxManagedByService left off',
    withoutHelper.result.action === 'enabled'
      && withoutHelper.result.managed === false
      && withoutHelper.saved[0].nginxStartWithService === true
      && withoutHelper.saved[0].nginxManagedByService === false
      && withoutHelper.saved[0].nginxBootStartDecision?.managed === false,
    JSON.stringify(withoutHelper.saved[0]?.nginxBootStartDecision));

  const taskBlocker = await makeDecisionCase({}, {
    entries: [{ kind: 'task', name: 'nginx-task' }],
  });
  check('kept when a scheduled task starts nginx, with the task reason and no notice',
    taskBlocker.result.action === 'kept'
      && taskBlocker.result.reason === 'nginx is started by scheduled task nginx-task'
      && taskBlocker.result.notice === null
      && taskBlocker.saved[0].nginxStartWithService === false
      && taskBlocker.saved[0].nginxBootStartDecision?.action === 'kept',
    JSON.stringify(taskBlocker.result));

  const serviceBlocker = await makeDecisionCase({}, {
    entries: [{ kind: 'service', name: 'nginx-svc' }],
  });
  check('kept when a Windows service starts nginx, with the service reason',
    serviceBlocker.result.action === 'kept'
      && serviceBlocker.result.reason === 'nginx is started by Windows service nginx-svc',
    JSON.stringify(serviceBlocker.result));

  const missingExe = await makeDecisionCase({}, { exists: false });
  check('undecided (not recorded) when nginx.exe is missing, with the directory in the reason',
    missingExe.result.action === 'none'
      && missingExe.saved.length === 0
      && missingExe.result.reason === `nginx.exe not found in ${dir}`
      && missingExe.calls.detect === 0,
    JSON.stringify(missingExe.result));

  const alreadyOn = await makeDecisionCase({ nginxStartWithService: true, nginxManagedByService: true });
  check('kept when nginxStartWithService is already on',
    alreadyOn.result.action === 'kept'
      && alreadyOn.result.managed === true
      && alreadyOn.result.notice === null
      && alreadyOn.saved.length === 1,
    JSON.stringify(alreadyOn.result));

  const decided = await makeDecisionCase({
    nginxStartWithService: false,
    nginxBootStartDecision: { at: 'earlier', version: '1.4.18', action: 'enabled', managed: true, reason: 'x' },
  });
  check('a recorded decision means action none; a later off is kept off',
    decided.result.action === 'none' && decided.calls.save === 0 && decided.calls.detect === 0,
    JSON.stringify(decided));

  const failing = await makeDecisionCase({}, {
    deps: { saveConfig: async () => { throw new Error('disk full'); } },
  });
  check('errors never throw: action none with the reason',
    failing.result.action === 'none' && /disk full/.test(failing.result.reason ?? ''),
    JSON.stringify(failing.result));

  // The default exists check reads the real (temp) nginxDir.
  const realDir = scratch('decision-real-exe');
  fs.writeFileSync(path.join(realDir, 'nginx.exe'), 'fake');
  const savedReal = [];
  const realExists = await ownerMod.decideNginxBootStart({
    config: {
      nginxDir: realDir,
      nginxStartWithService: false,
      nginxManagedByService: false,
      nginxBootStartDecision: null,
    },
    deps: {
      version: '1.4.18',
      detect: async () => ({ startupEntries: [] }),
      readServiceState: async () => ({}),
      saveConfig: async (next) => { savedReal.push(next); },
    },
  });
  check('the default exists check finds <nginxDir>/nginx.exe in the temp folder',
    realExists.action === 'enabled' && savedReal.length === 1, JSON.stringify(realExists));
}

// ─── 3. Every startNginxAtBoot line ──────────────────────────────────────────

async function testStartLines(ownerMod, platform) {
  setGroup('3. startNginxAtBoot: every log line');

  const dir = scratch('start-lines-nginx');
  fs.writeFileSync(path.join(dir, 'nginx.exe'), 'fake');
  const base = {
    isWindows: true,
    isServerMode: true,
    nginxRunning: false,
    domains: [{ name: 'a.example.com', port: 3000 }],
    sleep: async () => {},
    verifyTimeoutMs: 20,
    verifyIntervalMs: 5,
  };
  const config = {
    nginxDir: dir,
    nginxStartWithService: true,
    nginxManagedByService: false,
  };

  const off = await ownerMod.startNginxAtBoot({
    config: { ...config, nginxStartWithService: false },
    deps: base,
  });
  check('setting off line',
    off.line === 'nginx: not started at boot because "Start nginx with the service" is off (Settings -> Service)'
      && off.ok === false && off.action === 'setting-off',
    JSON.stringify(off));

  const runningNamed = await ownerMod.startNginxAtBoot({
    config,
    deps: {
      ...base,
      nginxRunning: true,
      detectNginxOwner: async () => ({ running: true, ownerName: 'DOMAIN\\admin', startupEntries: [] }),
    },
  });
  check('already running line names the owner',
    runningNamed.line === 'nginx: not started at boot because already running (owner DOMAIN\\admin)'
      && runningNamed.action === 'already-running',
    JSON.stringify(runningNamed));

  const runningUnknown = await ownerMod.startNginxAtBoot({ config, deps: { ...base, nginxRunning: true } });
  check('already running line with an unknown owner',
    runningUnknown.line === 'nginx: not started at boot because already running (owner unknown)',
    JSON.stringify(runningUnknown));

  const emptyDir = scratch('start-lines-empty');
  const missing = await ownerMod.startNginxAtBoot({
    config: { ...config, nginxDir: emptyDir },
    deps: { ...base },
  });
  check('nginx.exe missing line names the directory',
    missing.line === `nginx: not started at boot because nginx.exe not found in ${emptyDir}`
      && missing.action === 'exe-missing',
    JSON.stringify(missing));

  const noDomains = await ownerMod.startNginxAtBoot({
    config,
    deps: { ...base, domains: [] },
  });
  check('no domains line',
    noDomains.line === 'nginx: not started at boot because no domain needs it'
      && noDomains.action === 'no-domains',
    JSON.stringify(noDomains));

  const testMode = await ownerMod.startNginxAtBoot({
    config,
    deps: { isWindows: true, isServerMode: true, nginxRunning: false, domains: [{ name: 'a.example.com' }] },
  });
  check('EZ_TEST without an injected run says test mode',
    testMode.line === 'nginx: not started at boot because test mode'
      && testMode.action === 'test-mode',
    JSON.stringify(testMode));

  const startedState = { running: false };
  const startedCmds = [];
  const started = await ownerMod.startNginxAtBoot({
    config,
    deps: {
      ...base,
      nginxRunning: () => startedState.running,
      run: async (cmd) => {
        startedCmds.push(String(cmd));
        startedState.running = true;
        return { success: true, stdout: '', stderr: '', exitCode: 0 };
      },
    },
  });
  check('started at boot line and start command',
    started.line === 'nginx: started at boot' && started.ok === true && started.action === 'started'
      && startedCmds.includes(platform.nginxServiceStartCmd(dir)),
    JSON.stringify({ started, startedCmds }));

  const failedOut = await ownerMod.startNginxAtBoot({
    config,
    deps: {
      ...base,
      nginxRunning: () => false,
      run: async () => ({ success: false, stdout: '', stderr: 'nginx: [emerg] boom\nsecond line', exitCode: 1 }),
    },
  });
  check('failed line uses the first line of the start output',
    failedOut.line === 'nginx: failed to start at boot: nginx: [emerg] boom'
      && failedOut.ok === false && failedOut.action === 'failed'
      && failedOut.error === 'nginx: [emerg] boom',
    JSON.stringify(failedOut));

  const exited = await ownerMod.startNginxAtBoot({
    config,
    deps: {
      ...base,
      nginxRunning: () => false,
      run: async () => ({ success: true, stdout: '', stderr: '', exitCode: 0 }),
    },
  });
  check('failed line falls back to nginx exited right after starting',
    exited.line === 'nginx: failed to start at boot: nginx exited right after starting'
      && exited.error === 'nginx exited right after starting',
    JSON.stringify(exited));
}

// ─── 4. Daemon Server mode: success record, failure record + notification ────

async function testDaemonNginx(platform) {
  setGroup('4. daemon Server mode: decision notice, start record, failure notification');

  const { startDaemon } = await import(srcUrl('core/daemon/run.js'));
  const db = await import(srcUrl('core/db.js'));

  // Success path with the real one-time decision enabling nginx.
  const dirOk = scratch('daemon-server-nginx-ok');
  fs.writeFileSync(path.join(dirOk, 'nginx.exe'), 'fake');
  await isolateConfig(db, { nginxDir: dirOk });
  const okLines = [];
  const okState = { running: false };
  let okRuns = 0;
  const okDaemon = await startDaemon({
    dataDir: scratch('daemon-server-ok-data'),
    hub: false,
    intervals: { nginx: 600_000, domains: 600_000, certs: 600_000 },
    log: (line) => okLines.push(String(line)),
    deps: daemonBaseDeps({
      isWindows: true,
      isServerMode: true,
      getDomains: () => [{ name: 'a.example.com', port: 3000 }],
      nginxRunning: () => okState.running,
      sleep: async () => {},
      verifyTimeoutMs: 10,
      verifyIntervalMs: 5,
      run: async (cmd) => {
        if (String(cmd) === platform.nginxServiceStartCmd(dirOk)) {
          okRuns += 1;
          okState.running = true;
        }
        return { success: true, stdout: '', stderr: '', exitCode: 0 };
      },
    }),
  });
  check('daemon starts in Server mode with nginx decision enabled',
    okDaemon.ok === true, okDaemon.ok === false ? okDaemon.reason : '');
  const okNginxLines = okLines.filter((l) => /^nginx: /.test(l));
  check('daemon logs the exact notice and one start line',
    okNginxLines.filter((l) => l === NOTICE).length === 1
      && okNginxLines.filter((l) => l === 'nginx: started at boot').length === 1
      && okRuns === 1,
    JSON.stringify(okNginxLines));
  const savedConfig = db.dbGet('config');
  check('the one-time decision is saved in config with nginxStartWithService on',
    savedConfig?.nginxStartWithService === true
      && savedConfig?.nginxBootStartDecision?.action === 'enabled',
    JSON.stringify(savedConfig?.nginxBootStartDecision));
  const checksOk = db.dbGet('boot-checks');
  check('a started nginx is recorded as bootChecks.nginx ok:true action:started',
    checksOk?.nginx?.ok === true && checksOk?.nginx?.action === 'started'
      && typeof checksOk?.nginx?.at === 'string'
      && typeof checksOk?.nginx?.recordedAt === 'string',
    JSON.stringify(checksOk));
  if (okDaemon.ok) await okDaemon.stop();

  // Failure path: bootChecks nginx ok:false + exactly one notification for one at.
  const dirFail = scratch('daemon-server-nginx-fail');
  fs.writeFileSync(path.join(dirFail, 'nginx.exe'), 'fake');
  await isolateConfig(db, {
    nginxDir: dirFail,
    nginxStartWithService: true,
    nginxBootStartDecision: {
      at: '2026-12-20T00:00:00.000Z', version: '1.4.18', action: 'kept', managed: false, reason: 'test',
    },
  });
  const failLines = [];
  const published = [];
  const sent = [];
  const failStore = makeStore();
  const failDaemon = await startDaemon({
    dataDir: scratch('daemon-server-fail-data'),
    hub: false,
    intervals: { nginx: 600_000, domains: 600_000, certs: 600_000 },
    log: (line) => failLines.push(String(line)),
    deps: daemonBaseDeps({
      isWindows: true,
      isServerMode: true,
      getDomains: () => [{ name: 'a.example.com', port: 3000 }],
      nginxRunning: () => false,
      sleep: async () => {},
      verifyTimeoutMs: 10,
      verifyIntervalMs: 5,
      run: async () => ({ success: false, stdout: '', stderr: 'boom-start\nsecond line', exitCode: 1 }),
      bootCheckDeps: {
        dbGet: failStore.dbGet,
        dbSet: failStore.dbSet,
        publish: (name, payload) => published.push({ name, payload }),
        sendNotification: (event) => { sent.push(event); return Promise.resolve({ ok: true }); },
        now: 1_900_000_000_000,
      },
    }),
  });
  check('daemon starts even when nginx fails to start at boot', failDaemon.ok === true);
  check('daemon logs the exact failure line once',
    failLines.filter((l) => l === 'nginx: failed to start at boot: boom-start').length === 1,
    JSON.stringify(failLines.filter((l) => /^nginx: /.test(l))));
  const failStored = failStore.get();
  check('failure records bootChecks.nginx ok:false action:failed with the error',
    failStored.nginx?.ok === false && failStored.nginx?.action === 'failed'
      && failStored.nginx?.error === 'boom-start',
    JSON.stringify(failStored));
  check('failure sends exactly one boot_check notification for the one at',
    published.length === 1 && sent.length === 1
      && published[0].name === 'notification:new'
      && published[0].payload.type === 'boot_check'
      && published[0].payload.subtype === 'nginx'
      && published[0].payload.message === 'nginx did not start at boot: boom-start',
    `${published.length}/${sent.length}`);
  if (failDaemon.ok) await failDaemon.stop();

  // A repeated record for the same at stays one notification.
  const { recordBootCheck } = await import(srcUrl('core/bootChecks.js'));
  const repeatStore = makeStore();
  const repeatSent = [];
  const repeatDeps = {
    dbGet: repeatStore.dbGet,
    dbSet: repeatStore.dbSet,
    publish: () => {},
    sendNotification: (event) => { repeatSent.push(event); return Promise.resolve({ ok: true }); },
    now: 1_900_000_000_001,
  };
  recordBootCheck('nginx', { at: 'at-one', ok: false, action: 'failed', error: 'x' }, repeatDeps);
  recordBootCheck('nginx', { at: 'at-one', ok: false, action: 'failed', error: 'x' }, repeatDeps);
  check('the same at notifies only once through recordBootCheck', repeatSent.length === 1,
    String(repeatSent.length));
}

// ─── 5. Linux and Windows Personal: no nginx boot line, no decision ──────────

async function testLinuxPersonalUntouched() {
  setGroup('5. Linux and Windows Personal: no nginx boot line and no decision');

  const { startDaemon } = await import(srcUrl('core/daemon/run.js'));
  const db = await import(srcUrl('core/db.js'));
  const dir = scratch('linux-personal-nginx');
  fs.writeFileSync(path.join(dir, 'nginx.exe'), 'fake');

  for (const [label, isWindows] of [['Linux', false], ['Windows Personal', true]]) {
    await isolateConfig(db, { nginxDir: dir, nginxBootStartDecision: null });
    let decideCalls = 0;
    let startCalls = 0;
    const lines = [];
    const daemon = await startDaemon({
      dataDir: scratch(`daemon-${label.replace(/\s+/g, '-').toLowerCase()}`),
      hub: false,
      intervals: { nginx: 600_000, domains: 600_000, certs: 600_000 },
      log: (line) => lines.push(String(line)),
      deps: daemonBaseDeps({
        isWindows,
        isServerMode: false,
        decideNginxBootStart: async () => { decideCalls += 1; return { action: 'enabled' }; },
        startNginxAtBoot: async () => { startCalls += 1; return { line: 'nginx: started at boot', ok: true, action: 'started' }; },
      }),
    });
    check(`${label}: daemon starts`, daemon.ok === true, daemon.ok === false ? daemon.reason : '');
    check(`${label}: no nginx boot line and no notice`,
      !lines.some((l) => /^nginx: /.test(l)) && !lines.some((l) => l === NOTICE),
      JSON.stringify(lines.filter((l) => /nginx/i.test(l))));
    check(`${label}: neither decision nor start is called`,
      decideCalls === 0 && startCalls === 0, `${decideCalls}/${startCalls}`);
    check(`${label}: no decision is written to config`,
      db.dbGet('config')?.nginxBootStartDecision == null,
      JSON.stringify(db.dbGet('config')?.nginxBootStartDecision));
    if (daemon.ok) await daemon.stop();
  }
  db.dbSet('boot-checks', null);
}

// ─── 6. verifyBootRestore ─────────────────────────────────────────────────────

async function testVerifyBootRestore(runner) {
  setGroup('6. verifyBootRestore: retry once, failed record, partial to complete');

  const home = scratch('verify-home');
  fs.writeFileSync(path.join(home, 'dump.pm2'), JSON.stringify([
    { name: 'a', pm2_env: { status: 'online' } },
    { name: 'b', pm2_env: { status: 'online' } },
    { name: 'a', pm2_env: { status: 'online' } },
  ]), 'utf8');
  const now = 1_900_000_100_000;

  let listCalls = 0;
  let resurrectCalls = 0;
  const zero = await runner.verifyBootRestore({
    deps: {
      pm2HomeDir: home,
      now,
      retryDelayMs: 1,
      list: async () => { listCalls += 1; return { ok: true, apps: [] }; },
      resurrect: async () => { resurrectCalls += 1; return { ok: true, output: '' }; },
    },
  });
  check('0 of M retries once, then records failed',
    zero.final === true && zero.action === 'failed' && zero.ok === false
      && zero.expected === 2 && zero.online === 0 && zero.attempts === 2
      && zero.source === 'daemon' && zero.at === new Date(now).toISOString()
      && JSON.stringify(zero.missing) === JSON.stringify(['a', 'b'])
      && listCalls === 2 && resurrectCalls === 1,
    JSON.stringify({ zero, listCalls, resurrectCalls }));

  const bc = await import(srcUrl('core/bootChecks.js'));
  const message = bc.pm2BootMessage(zero);
  check('the failed record message matches the exact text',
    message === 'PM2 apps did not come back after reboot: 0 of 2 online (missing: a, b) \u2014 no apps came online',
    message);

  const store = makeStore();
  const notifications = [];
  bc.recordBootCheck('pm2', zero, {
    dbGet: store.dbGet,
    dbSet: store.dbSet,
    publish: (name, payload) => { if (name === 'notification:new') notifications.push(payload); },
    sendNotification: async () => {},
    now,
  });
  check('recording the failed pm2 check sends one notification with that message',
    notifications.length === 1
      && notifications[0].type === 'boot_check'
      && notifications[0].subtype === 'pm2'
      && notifications[0].severity === 'danger'
      && notifications[0].message === message,
    JSON.stringify(notifications));

  let partialList = 0;
  let partialResurrects = 0;
  const partial = await runner.verifyBootRestore({
    deps: {
      pm2HomeDir: home,
      now,
      retryDelayMs: 1,
      list: async () => {
        partialList += 1;
        if (partialList === 1) return { ok: true, apps: [{ name: 'a', status: 'online' }] };
        return {
          ok: true,
          apps: [
            { name: 'a', status: 'online' },
            { name: 'b', status: 'online' },
          ],
        };
      },
      resurrect: async () => { partialResurrects += 1; return { ok: true, output: '' }; },
    },
  });
  check('partial (1 of 2) retries once and becomes ok when complete',
    partial.ok === true && partial.action === 'resurrected'
      && partial.expected === 2 && partial.online === 2
      && partial.attempts === 2 && partial.missing.length === 0
      && partialList === 2 && partialResurrects === 1,
    JSON.stringify({ partial, partialList, partialResurrects }));

  let firstTryList = 0;
  let firstTryResurrects = 0;
  const complete = await runner.verifyBootRestore({
    deps: {
      pm2HomeDir: home,
      retryDelayMs: 1,
      list: async () => {
        firstTryList += 1;
        return {
          ok: true,
          apps: [
            { name: 'a', status: 'online' },
            { name: 'b', status: 'online' },
          ],
        };
      },
      resurrect: async () => { firstTryResurrects += 1; return { ok: true, output: '' }; },
    },
  });
  check('complete on the first list means no retry',
    complete.ok === true && complete.attempts === 1
      && firstTryList === 1 && firstTryResurrects === 0,
    JSON.stringify({ complete, firstTryList, firstTryResurrects }));

  const guarded = await runner.verifyBootRestore({ deps: {} });
  check('under EZ_TEST without injected deps it never touches real PM2',
    guarded.ok === false && guarded.reason === 'test mode', JSON.stringify(guarded));
}

// ─── 7. resurrect "No processes saved" is skipped ────────────────────────────

async function testMissingDumpResurrect(runner) {
  setGroup('7. resurrect with "No processes saved" is a skipped failure');

  const fake = createFakePm2({ apps: [] });
  const run = makeRun(fake, { resurrectOutput: "No processes saved; DUMP file doesn't exist\n" });
  const home = scratch('resurrect-no-dump');
  fs.writeFileSync(path.join(home, 'dump.pm2'), JSON.stringify([{ name: 'app' }]), 'utf8');
  const result = await runner.bootRestore({
    deps: {
      isWindows: false,
      serverMode: false,
      account: { user: 'root', home: '/root', serviceAccount: false },
      operator: null,
      run: run.run,
      pm2HomeDir: home,
      isRunning: () => false,
      user: 'root',
      bootStartGate: () => ({ firstStart: true, reason: 'test' }),
      bootRestoreEnabled: true,
    },
  });
  check('resurrect output with no dump is reported as resurrect failed: no dump.pm2 found',
    result.action === 'skipped' && result.reason === 'resurrect failed: no dump.pm2 found',
    JSON.stringify(result));
}

// ─── 8. watchHelperBootRestore ────────────────────────────────────────────────

async function testWatchHelper(bootChecks) {
  setGroup('8. watchHelperBootRestore records a final helper record once');

  const dataDir = scratch('helper-status');
  fs.mkdirSync(path.join(dataDir, 'operator-helper'), { recursive: true });
  const statusFile = path.join(dataDir, 'operator-helper', 'status.json');
  const helperRecord = {
    at: '2026-12-20T01:02:03.000Z',
    final: true,
    action: 'failed',
    ok: false,
    reason: 'fewer apps online after retry',
    expected: 3,
    online: 2,
    missing: ['c'],
    attempts: 2,
    source: 'helper',
  };
  fs.writeFileSync(statusFile, JSON.stringify({ bootRestore: helperRecord }), 'utf8');

  const store = makeStore();
  const published = [];
  const sent = [];
  const deps = {
    dbGet: store.dbGet,
    dbSet: store.dbSet,
    publish: (name, payload) => { if (name === 'notification:new') published.push(payload); },
    sendNotification: (event) => { sent.push(event); return Promise.resolve({ ok: true }); },
    now: 1_900_000_200_000,
    intervalMs: 5_000,
    windowMs: 60_000,
  };
  const stop = bootChecks.watchHelperBootRestore({ dataDir, deps });
  check('call time reads status.json and records the final helper record',
    store.get().pm2?.at === helperRecord.at
      && store.get().pm2?.source === 'helper'
      && store.get().pm2?.final === true
      && store.get().pm2?.ok === false,
    JSON.stringify(store.get()));
  check('a failed helper record notifies once',
    published.length === 1 && sent.length === 1
      && published[0].type === 'boot_check' && published[0].subtype === 'pm2'
      && published[0].message === bootChecks.pm2BootMessage(store.get().pm2),
    JSON.stringify(published));
  stop();

  const secondStop = bootChecks.watchHelperBootRestore({ dataDir, deps });
  check('a second watch with the same at records/notifies nothing new',
    published.length === 1 && sent.length === 1 && store.get().pm2?.at === helperRecord.at,
    `${published.length}/${sent.length}`);
  secondStop();

  const nonFinalDir = scratch('helper-status-nonfinal');
  fs.mkdirSync(path.join(nonFinalDir, 'operator-helper'), { recursive: true });
  fs.writeFileSync(path.join(nonFinalDir, 'operator-helper', 'status.json'), JSON.stringify({
    bootRestore: { ...helperRecord, at: 'intermediate', final: false },
  }), 'utf8');
  const nonFinalStore = makeStore();
  const nonFinalStop = bootChecks.watchHelperBootRestore({
    dataDir: nonFinalDir,
    deps: { ...deps, dbGet: nonFinalStore.dbGet, dbSet: nonFinalStore.dbSet, publish: () => {}, sendNotification: () => {} },
  });
  check('a non-final helper record is not recorded', nonFinalStore.get().pm2 === undefined,
    JSON.stringify(nonFinalStore.get()));
  nonFinalStop();

  let threw = null;
  try {
    const missingStop = bootChecks.watchHelperBootRestore({
      dataDir: scratch('helper-status-missing'),
      deps: {
        ...deps,
        dbGet: () => { throw new Error('no db'); },
        dbSet: () => { throw new Error('no db'); },
      },
    });
    missingStop();
  } catch (error) {
    threw = error;
  }
  check('an unreadable status file is ignored silently', threw === null, threw?.message ?? '');

  // A later poll picks up a record written after start.
  const pollDir = scratch('helper-status-poll');
  fs.mkdirSync(path.join(pollDir, 'operator-helper'), { recursive: true });
  const pollFile = path.join(pollDir, 'operator-helper', 'status.json');
  const pollStore = makeStore();
  const pollStop = bootChecks.watchHelperBootRestore({
    dataDir: pollDir,
    deps: {
      ...deps,
      dbGet: pollStore.dbGet,
      dbSet: pollStore.dbSet,
      publish: () => {},
      sendNotification: () => {},
      intervalMs: 15,
      windowMs: 500,
    },
  });
  fs.writeFileSync(pollFile, JSON.stringify({
    bootRestore: { ...helperRecord, at: 'polled-at', ok: true },
  }), 'utf8');
  const polled = await waitUntil(() => pollStore.get().pm2?.at === 'polled-at', { timeoutMs: 1_000 });
  pollStop();
  check('polling reads status.json every interval and records a later final record', polled,
    JSON.stringify(pollStore.get()));
}

// ─── 9. normalizeApp interpreter ─────────────────────────────────────────────

async function testNormalizeApp(runner) {
  setGroup('9. normalizeApp exposes interpreter');

  const withInterp = runner.normalizeApp({
    name: 'a',
    pm2_env: { status: 'online', exec_interpreter: '/usr/bin/node' },
  });
  const without = runner.normalizeApp({
    name: 'b',
    pm2_env: { status: 'online' },
  });
  check('interpreter is exec_interpreter when present', withInterp.interpreter === '/usr/bin/node',
    JSON.stringify(withInterp));
  check('interpreter is null when absent', without.interpreter === null,
    JSON.stringify(without));
}

async function main() {
  process.stdout.write('\n1.4.18 boot checks and nginx at boot (daemon half)\n');
  process.stdout.write(`data dir: ${TEST_DATA_DIR}\n`);

  const bootChecks = await import(srcUrl('core/bootChecks.js'));
  const events = await import(srcUrl('core/events.js'));
  const ownerMod = await import(srcUrl('core/nginx-owner.js'));
  const platform = await import(srcUrl('core/platform.js'));
  const runner = await import(srcUrl('core/runner.js'));

  await testBootChecks(bootChecks, events);
  await testDecision(ownerMod);
  await testStartLines(ownerMod, platform);
  await testDaemonNginx(platform);
  await testLinuxPersonalUntouched();
  await testVerifyBootRestore(runner);
  await testMissingDumpResurrect(runner);
  await testWatchHelper(bootChecks);
  await testNormalizeApp(runner);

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
