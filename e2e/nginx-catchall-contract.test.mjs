/**
 * Part D.11 — Hub "Reject unknown domains" agent contract, and the D.9
 * catch-all reload semantics / once-per-version catch-all upgrade.
 *
 * All nginx test/reload/version calls are injected fakes; only temporary
 * directories under the runner's test data dir are written. No real nginx,
 * task, service or data directory is touched.
 *
 * Run with:  node e2e/run.mjs nginx-catchall-contract
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'nginx-catchall-contract', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeLayout(name, gen) {
  const root = scratch(name);
  const nginxDir = path.join(root, 'nginx');
  const sslDir = path.join(root, 'ssl');
  const dataDir = path.join(root, 'data');
  const confDir = gen.getConfDDir(nginxDir);
  const confParent = path.dirname(confDir);
  for (const dir of [nginxDir, sslDir, dataDir, confParent, confDir]) {
    assertInsideTestDataDir(dir, `create ${dir}`);
    fs.mkdirSync(dir, { recursive: true });
  }
  const nginxConf = path.join(confParent, 'nginx.conf');
  fs.writeFileSync(nginxConf, [
    'worker_processes 1;',
    'events { worker_connections 64; }',
    'http {',
    ` include "${path.join(confDir, '*.conf').replace(/\\/g, '/')}";`,
    '}',
    '',
  ].join('\n'), 'utf8');
  return {
    root, nginxDir, sslDir, dataDir, confDir, nginxConf,
    catchAllPath: path.join(confDir, gen.CATCHALL_FILENAME),
  };
}

function fakeNginx({
  testOk = true,
  reloadOk = true,
  nginxRunning = true,
  testOutput = 'syntax is ok',
  reloadOutput = 'reload failure marker',
  version = 'nginx/1.20.0',
} = {}) {
  const calls = { test: 0, reload: 0, version: 0 };
  return {
    calls,
    deps: {
      nginxRunning,
      version: async () => { calls.version += 1; return version; },
      test: async () => {
        calls.test += 1;
        return { ok: testOk, output: testOk ? testOutput : 'nginx: [emerg] ' + testOutput, warnings: [] };
      },
      reload: async () => {
        calls.reload += 1;
        return { ok: reloadOk, output: reloadOk ? '' : reloadOutput, warnings: [] };
      },
    },
  };
}

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const cfg = await import(srcUrl('core/config.js'));
  const catchAll = await import(srcUrl('core/nginx-catchall.js'));
  const pending = await import(srcUrl('core/nginx-pending.js'));
  const backups = await import(srcUrl('core/nginxBackups.js'));
  const domainsDb = await import(srcUrl('core/domains-db.js'));
  const db = await import(srcUrl('core/db.js'));
  const daemon = await import(srcUrl('core/daemon/run.js'));

  const configure = (area, extra = {}) => {
    cfg.saveConfig({
      ...cfg.loadConfig(),
      nginxDir: area.nginxDir,
      sslDir: area.sslDir,
      acmeChallengePort: 8089,
      rejectUnknownDomains: false,
      rejectUnknownNotice: false,
      rejectUnknownMigrated: true,
      ...extra,
    });
    domainsDb.saveDomains([]);
  };

  // ── 1. catchAllStatus challengePath ──────────────────────────────────────
  setGroup('1. catchAllStatus.challengePath');
  {
    const area = makeLayout('status-challenge', gen);
    configure(area);
    const deps = { version: async () => 'nginx/1.20.0' };
    const absent = await catchAll.catchAllStatus({ deps });
    check('challengePath is true while the catch-all file is absent',
      absent.enabled === false && absent.challengePath === true,
      JSON.stringify(absent));

    fs.writeFileSync(area.catchAllPath, [
      '# old catch-all',
      'server {',
      ' listen 80 default_server;',
      ' server_name _;',
      ' location / { return 444; }',
      '}',
      '',
    ].join('\n'), 'utf8');
    const old = await catchAll.catchAllStatus({ deps });
    check('challengePath is false for an old-style catch-all without the challenge location',
      old.enabled === true && old.challengePath === false,
      JSON.stringify(old));

    fs.writeFileSync(area.catchAllPath, gen.buildCatchAllConf({
      rejectHandshake: true, logPath: path.join(area.nginxDir, 'logs', 'unknown.log'), challengePort: 8089,
    }).conf, 'utf8');
    const current = await catchAll.catchAllStatus({ deps });
    check('challengePath is true for the current generated catch-all text',
      current.enabled === true && current.challengePath === true && current.mode === 'reject_handshake',
      JSON.stringify({ enabled: current.enabled, challengePath: current.challengePath, mode: current.mode }));
  }

  // ── 2. Success result detail ─────────────────────────────────────────────
  setGroup('2. enable/disable success result output and reloaded; stopped semantics');
  {
    const area = makeLayout('success-output', gen);
    configure(area);
    const fake = fakeNginx({ testOutput: 'test output marker' });
    const enabled = await catchAll.enableCatchAll({
      deps: { ...fake.deps, dataDir: area.dataDir },
    });
    check('enable success has output (the nginx -t output), reloaded true and applied true',
      enabled.ok === true && enabled.enabled === true && enabled.output === 'test output marker'
      && enabled.reloaded === true && enabled.applied === true && enabled.saved === true
      && enabled.pendingApply === null && fake.calls.test === 1 && fake.calls.reload === 1,
      JSON.stringify({ output: enabled.output, reloaded: enabled.reloaded, applied: enabled.applied }));

    const disableFake = fakeNginx({ testOutput: 'disable test output' });
    const disabled = await catchAll.disableCatchAll({
      deps: { ...disableFake.deps, dataDir: area.dataDir },
    });
    check('disable success has output, reloaded true and applied true',
      disabled.ok === true && disabled.removed === true && disabled.enabled === false
      && disabled.output === 'disable test output' && disabled.reloaded === true
      && disabled.applied === true && disabled.saved === true && disabled.pendingApply === null,
      JSON.stringify({ output: disabled.output, reloaded: disabled.reloaded, applied: disabled.applied }));

    // nginx stopped: enable writes + tests only, pending nginx_stopped.
    const stopArea = makeLayout('stopped', gen);
    configure(stopArea);
    const stopFake = fakeNginx({ nginxRunning: false, testOutput: 'stopped test output' });
    const stoppedEnable = await catchAll.enableCatchAll({
      deps: { ...stopFake.deps, dataDir: stopArea.dataDir },
    });
    check('enable with nginx stopped is ok:true, reloaded:false, applied:false, pending nginx_stopped, exact message',
      stoppedEnable.ok === true && stoppedEnable.enabled === true
      && stoppedEnable.output === 'stopped test output'
      && stoppedEnable.reloaded === false && stoppedEnable.applied === false
      && stoppedEnable.pendingApply?.reason === 'nginx_stopped'
      && stoppedEnable.message === 'Saved; nginx is not running, it will use this when it starts'
      && stopFake.calls.reload === 0
      && pending.readPendingApply({ dataDir: stopArea.dataDir }).reason === 'nginx_stopped',
      JSON.stringify(stoppedEnable));

    const stopFakeDisable = fakeNginx({ nginxRunning: false, testOutput: 'stopped disable output' });
    const stoppedDisable = await catchAll.disableCatchAll({
      deps: { ...stopFakeDisable.deps, dataDir: stopArea.dataDir },
    });
    check('disable with nginx stopped is ok:true, removed:true, reloaded:false, applied:false, pending nginx_stopped',
      stoppedDisable.ok === true && stoppedDisable.removed === true && stoppedDisable.enabled === false
      && stoppedDisable.output === 'stopped disable output'
      && stoppedDisable.reloaded === false && stoppedDisable.applied === false
      && stoppedDisable.pendingApply?.reason === 'nginx_stopped'
      && stoppedDisable.message === 'Saved; nginx is not running, it will use this when it starts'
      && stopFakeDisable.calls.reload === 0,
      JSON.stringify(stoppedDisable));
  }

  // ── 3. Failure results restored boolean ──────────────────────────────────
  setGroup('3. Failure results carry restored boolean; D.9 semantics');
  {
    // Pre-write refusal: default_server conflict.
    const conflictArea = makeLayout('conflict', gen);
    configure(conflictArea);
    const conflictFile = path.join(conflictArea.confDir, 'other.conf');
    fs.writeFileSync(conflictFile, 'server {\n listen 80 default_server;\n server_name other.example;\n}\n', 'utf8');
    const conflictFake = fakeNginx();
    const refused = await catchAll.enableCatchAll({
      deps: { ...conflictFake.deps, dataDir: conflictArea.dataDir },
    });
    check('a pre-write default_server_conflict refusal carries restored:true and touches nothing',
      refused.ok === false && refused.code === 'default_server_conflict'
      && refused.restored === true && !fs.existsSync(conflictArea.catchAllPath)
      && conflictFake.calls.test === 0 && conflictFake.calls.reload === 0,
      JSON.stringify({ code: refused.code, restored: refused.restored }));

    // nginx -t failure: restores every file byte-for-byte, no reload, has output.
    const testArea = makeLayout('test-fail', gen);
    configure(testArea);
    const nginxConfBefore = fs.readFileSync(testArea.nginxConf);
    const testFake = fakeNginx({ testOk: false, testOutput: 'bad config marker' });
    const testFailed = await catchAll.enableCatchAll({
      deps: { ...testFake.deps, dataDir: testArea.dataDir },
    });
    check('a failed nginx -t restores byte-exact, never reloads, reports restored:true and output',
      testFailed.ok === false && testFailed.code === 'nginx_test_failed'
      && testFailed.restored === true && /bad config marker/.test(testFailed.output ?? '')
      && /bad config marker/.test(testFailed.error ?? '')
      && !fs.existsSync(testArea.catchAllPath)
      && fs.readFileSync(testArea.nginxConf).equals(nginxConfBefore)
      && testFake.calls.reload === 0,
      JSON.stringify({ code: testFailed.code, restored: testFailed.restored, output: testFailed.output }));

    // Reload failure: keeps tested file, pending reload_failed, restored:false, no restoreFailures.
    const reloadArea = makeLayout('reload-fail', gen);
    configure(reloadArea);
    const reloadFake = fakeNginx({ reloadOk: false, reloadOutput: 'reload failed marker' });
    const reloadFailed = await catchAll.enableCatchAll({
      deps: { ...reloadFake.deps, dataDir: reloadArea.dataDir },
    });
    check('a reload failure keeps the new file, marks pending reload_failed, restored:false and no restoreFailures',
      reloadFailed.ok === false && reloadFailed.code === 'nginx_reload_failed'
      && reloadFailed.restored === false && reloadFailed.pendingApply?.reason === 'reload_failed'
      && !('restoreFailures' in reloadFailed)
      && fs.existsSync(reloadArea.catchAllPath)
      && pending.readPendingApply({ dataDir: reloadArea.dataDir }).reason === 'reload_failed',
      JSON.stringify({ code: reloadFailed.code, restored: reloadFailed.restored, restoreFailures: reloadFailed.restoreFailures }));

    // Enable/disable failure shapes.
    const disableArea = makeLayout('disable-failures', gen);
    configure(disableArea);
    const makeCatchAll = () => fs.writeFileSync(disableArea.catchAllPath, gen.buildCatchAllConf({
      rejectHandshake: true, logPath: path.join(disableArea.nginxDir, 'logs', 'unknown.log'), challengePort: 8089,
    }).conf, 'utf8');

    makeCatchAll();
    const beforeBytes = fs.readFileSync(disableArea.catchAllPath);
    const backupFail = await catchAll.disableCatchAll({
      deps: {
        ...fakeNginx().deps,
        dataDir: disableArea.dataDir,
        backupFile: () => { throw new Error('backup write denied'); },
      },
    });
    check('disable backup failure is ok:false with restored:true and leaves the file',
      backupFail.ok === false && backupFail.code === 'backup_failed'
      && backupFail.restored === true
      && fs.readFileSync(disableArea.catchAllPath).equals(beforeBytes),
      JSON.stringify({ code: backupFail.code, restored: backupFail.restored }));

    const disableTestFake = fakeNginx({ testOk: false, testOutput: 'disable bad marker' });
    const disableTestFail = await catchAll.disableCatchAll({
      deps: { ...disableTestFake.deps, dataDir: disableArea.dataDir },
    });
    check('disable nginx -t failure restores the catch-all byte-exact with restored:true and output',
      disableTestFail.ok === false && disableTestFail.code === 'nginx_test_failed'
      && disableTestFail.restored === true
      && /disable bad marker/.test(disableTestFail.output ?? '')
      && fs.readFileSync(disableArea.catchAllPath).equals(beforeBytes)
      && disableTestFake.calls.reload === 0,
      JSON.stringify({ code: disableTestFail.code, restored: disableTestFail.restored }));

    const disableReloadFake = fakeNginx({ reloadOk: false, reloadOutput: 'disable reload marker' });
    const disableReloadFail = await catchAll.disableCatchAll({
      deps: { ...disableReloadFake.deps, dataDir: disableArea.dataDir },
    });
    check('disable reload failure keeps the removal, restored:false, pending reload_failed',
      disableReloadFail.ok === false && disableReloadFail.code === 'nginx_reload_failed'
      && disableReloadFail.restored === false
      && disableReloadFail.pendingApply?.reason === 'reload_failed'
      && !fs.existsSync(disableArea.catchAllPath)
      && pending.readPendingApply({ dataDir: disableArea.dataDir }).reason === 'reload_failed',
      JSON.stringify({ code: disableReloadFail.code, restored: disableReloadFail.restored }));
  }

  // ── 4. Once-per-version catch-all upgrade in runConfigUpgrade ────────────
  setGroup('4. runConfigUpgrade regenerates an old catch-all once per version');
  {
    const area = makeLayout('upgrade-catchall', gen);
    configure(area);
    const oldText = '# old catch-all\nserver {\n listen 80 default_server;\n server_name _;\n return 444;\n}\n';
    const oldBytes = Buffer.from(oldText, 'utf8');

    const runUpgrade = async ({ testOk = true, reloadOk = true, testOutput = 'syntax is ok', reloadOutput = 'reload boom', logs = [] } = {}) => {
      let testCalls = 0;
      let reloadCalls = 0;
      const result = await daemon.runConfigUpgrade({
        regenerateManagedConfs: async () => ({ ok: true, regenerated: [], skippedHandEdited: [] }),
        version: async () => 'nginx/1.20.0',
        ipv6: false,
        dataDir: area.dataDir,
        test: async () => {
          testCalls += 1;
          return testOk
            ? { ok: true, output: testOutput, warnings: [] }
            : { ok: false, output: testOutput, warnings: [] };
        },
        reload: async () => {
          reloadCalls += 1;
          return { ok: reloadOk, output: reloadOk ? '' : reloadOutput, warnings: [] };
        },
        log: (line) => logs.push(line),
      });
      return { result, testCalls, reloadCalls };
    };

    db.dbSet(daemon.CONFIG_UPGRADE_KEY, null);
    fs.writeFileSync(area.catchAllPath, oldBytes);
    const logs = [];
    const regenerated = await runUpgrade({ logs });
    const newText = fs.readFileSync(area.catchAllPath, 'utf8');
    const backupList = backups.listBackups(area.catchAllPath, { dataDir: area.dataDir });
    check('an old catch-all is backed up, replaced with the challenge location, one test and one reload',
      regenerated.result.startsWith('done - regenerated 0')
      && gen.hasChallengeLocation(newText)
      && regenerated.testCalls === 1 && regenerated.reloadCalls === 1
      && backupList.length === 1 && backupList[0].reason === 'upgrade-catchall'
      && fs.readFileSync(backupList[0].path).equals(oldBytes)
      && db.dbGet(daemon.CONFIG_UPGRADE_KEY)?.version,
      JSON.stringify({ result: regenerated.result, testCalls: regenerated.testCalls, reloadCalls: regenerated.reloadCalls, backups: backupList.length }));
    check('the catch-all upgrade logs one [nginx] catch-all upgrade line',
      logs.some((line) => line === '[nginx] catch-all upgrade: done - regenerated'),
      logs.join(' | '));

    // Already current: skipped without test/reload.
    db.dbSet(daemon.CONFIG_UPGRADE_KEY, null);
    const skipLogs = [];
    const skipped = await runUpgrade({ logs: skipLogs });
    check('an already-current catch-all is skipped with no test or reload and logged',
      skipped.result.startsWith('done - regenerated 0')
      && skipped.testCalls === 0 && skipped.reloadCalls === 0
      && fs.readFileSync(area.catchAllPath, 'utf8') === newText
      && skipLogs.some((line) => line === '[nginx] catch-all upgrade: skipped - already current')
      && db.dbGet(daemon.CONFIG_UPGRADE_KEY)?.version,
      JSON.stringify({ logs: skipLogs, testCalls: skipped.testCalls, reloadCalls: skipped.reloadCalls }));

    // Failed test restores old bytes byte-exact, does not reload, logs failed, not recorded.
    db.dbSet(daemon.CONFIG_UPGRADE_KEY, null);
    fs.writeFileSync(area.catchAllPath, oldBytes);
    const failLogs = [];
    const failedTest = await runUpgrade({ testOk: false, testOutput: 'boom', logs: failLogs });
    check('a failed upgrade test restores the old bytes byte-exact, never reloads and logs failed',
      failedTest.result.startsWith('failed - catch-all upgrade:')
      && failedTest.testCalls === 1 && failedTest.reloadCalls === 0
      && fs.readFileSync(area.catchAllPath).equals(oldBytes)
      && failLogs.some((line) => line === '[nginx] catch-all upgrade: failed - nginx -t failed: boom')
      && !db.dbGet(daemon.CONFIG_UPGRADE_KEY)?.version,
      JSON.stringify({ result: failedTest.result, logs: failLogs, key: db.dbGet(daemon.CONFIG_UPGRADE_KEY) }));

    // Failed reload keeps new file + pending marker (D.9).
    db.dbSet(daemon.CONFIG_UPGRADE_KEY, null);
    fs.writeFileSync(area.catchAllPath, oldBytes);
    pending.clearPendingApply({ dataDir: area.dataDir });
    const reloadLogs = [];
    const failedReload = await runUpgrade({ reloadOk: false, reloadOutput: 'reload boom', logs: reloadLogs });
    check('a failed upgrade reload keeps the new file and writes pending reload_failed',
      failedReload.result.startsWith('failed - catch-all upgrade:')
      && failedReload.testCalls === 1 && failedReload.reloadCalls === 1
      && gen.hasChallengeLocation(fs.readFileSync(area.catchAllPath, 'utf8'))
      && pending.readPendingApply({ dataDir: area.dataDir }).reason === 'reload_failed'
      && reloadLogs.some((line) => line.startsWith('[nginx] catch-all upgrade: failed - ')),
      JSON.stringify({ result: failedReload.result, logs: reloadLogs, pending: pending.readPendingApply({ dataDir: area.dataDir }) }));
  }

  // ── Summary ──────────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'='.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
