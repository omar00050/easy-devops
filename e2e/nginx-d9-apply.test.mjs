/**
 * Part D.9 — every nginx write goes through one apply pipeline:
 * backup -> write -> nginx -t -> reload -> confirm, with a pending marker when
 * nginx is stopped or the reload fails. Plus domains-db using the shared apply.
 *
 * All nginx test/reload/running calls are injected fakes; no real nginx, PM2,
 * service or real data directory is touched.
 *
 * Run with:  node e2e/run.mjs nginx-d9-apply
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
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}
function sameBytes(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) && Buffer.compare(a, b) === 0;
}

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const cfgMod = await import(srcUrl('core/config.js'));
  const domainsDb = await import(srcUrl('core/domains-db.js'));
  const apply = await import(srcUrl('core/nginx-apply.js'));
  const pending = await import(srcUrl('core/nginx-pending.js'));
  const backupsMod = await import(srcUrl('core/nginxBackups.js'));

  const base = path.join(TEST_DATA_DIR, 'scratch', 'nginx-d9-apply');
  assertInsideTestDataDir(base, 'create the nginx-d9-apply scratch area');
  fs.mkdirSync(base, { recursive: true });

  const setConfig = (nginxDir, sslDir) => cfgMod.saveConfig({
    ...cfgMod.loadConfig(),
    nginxDir,
    sslDir,
    acmeChallengePort: 8089,
    rejectUnknownDomains: false,
    rejectUnknownMigrated: true,
    deployHook: { enabled: false, port: 6445, bind: '127.0.0.1', domain: null },
  });

  const makeDomain = (name, overrides = {}) => ({
    ...gen.DOMAIN_DEFAULTS,
    name,
    port: 3000,
    ...overrides,
    ssl: { ...gen.DOMAIN_DEFAULTS.ssl, ...(overrides.ssl ?? {}) },
    performance: { ...gen.DOMAIN_DEFAULTS.performance, ...(overrides.performance ?? {}) },
    security: { ...gen.DOMAIN_DEFAULTS.security, ...(overrides.security ?? {}) },
    advanced: { ...gen.DOMAIN_DEFAULTS.advanced, ...(overrides.advanced ?? {}) },
  });

  let areaCounter = 0;
  const makeArea = (name) => {
    areaCounter += 1;
    const root = path.join(base, `${areaCounter}-${name}`);
    const nginxDir = path.join(root, 'nginx');
    const sslDir = path.join(root, 'ssl');
    const dataDir = path.join(root, 'data');
    assertInsideTestDataDir(root, `create test area ${name}`);
    fs.mkdirSync(gen.getConfDDir(nginxDir), { recursive: true });
    fs.mkdirSync(sslDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    setConfig(nginxDir, sslDir);
    domainsDb.saveDomains([]);
    return { root, nginxDir, sslDir, dataDir, confDir: gen.getConfDDir(nginxDir) };
  };

  const confPathOf = (area, filename) => path.join(area.confDir, filename);
  const expectedText = (domain, area, options = {}) => gen.withManagedHeader(
    gen.buildConf(domain, area.nginxDir, area.sslDir, { acmeChallengePort: 8089, ...options }),
  );

  const makeFakeNginx = ({
    testOk = true,
    reloadOk = true,
    nginxRunning = true,
    testOutput = 'nginx: [emerg] test failure marker',
    reloadOutput = 'nginx reload failure marker',
  } = {}) => {
    const state = {
      testCalls: 0,
      reloadCalls: 0,
      testOk,
      reloadOk,
      nginxRunning,
      testOutput,
      reloadOutput,
    };
    const deps = {
      nginxRunning: () => state.nginxRunning,
      test: async () => {
        state.testCalls += 1;
        const ok = typeof state.testOk === 'function' ? Boolean(state.testOk(state)) : Boolean(state.testOk);
        const output = typeof state.testOutput === 'function'
          ? state.testOutput(state)
          : (ok ? 'syntax is ok' : state.testOutput);
        return { ok, output };
      },
      reload: async () => {
        state.reloadCalls += 1;
        const ok = typeof state.reloadOk === 'function' ? Boolean(state.reloadOk(state)) : Boolean(state.reloadOk);
        const output = typeof state.reloadOutput === 'function'
          ? state.reloadOutput(state)
          : (ok ? '' : state.reloadOutput);
        return { ok, output };
      },
    };
    return { state, deps };
  };

  const withArea = (fake, area) => ({ ...fake.deps, dataDir: area.dataDir });

  // ── 1. writeConfWithTest success path ───────────────────────────────────────
  setGroup('1. writeConfWithTest success: backup, 1 test, 1 reload, pending cleared');
  {
    const area = makeArea('success');
    const domain = makeDomain('success.example', { ssl: { enabled: true, redirect: true } });
    const file = confPathOf(area, `${domain.name}.conf`);
    fs.writeFileSync(file, expectedText(domain, area), 'utf8');
    pending.setPendingApply({ reason: 'reload_failed', detail: 'older failure', files: [file], dataDir: area.dataDir });
    const fake = makeFakeNginx();
    const next = { ...domain, port: 3100 };
    const result = await apply.writeConfWithTest(next, { deps: withArea(fake, area) });
    check('result reports ok/applied/reloaded/saved and no pending apply',
      result.ok === true && result.applied === true && result.reloaded === true && result.saved === true
        && result.pendingApply === null && result.nginxRunning === true,
      JSON.stringify(result));
    check('one test and one reload ran', fake.state.testCalls === 1 && fake.state.reloadCalls === 1,
      `test=${fake.state.testCalls} reload=${fake.state.reloadCalls}`);
    check('a backup of the previous managed file exists',
      backupsMod.listBackups(file, { dataDir: area.dataDir }).length === 1
        && backupsMod.listBackups(file, { dataDir: area.dataDir })[0].reason === 'domain-save');
    check('the new config is on disk with the new port',
      fs.readFileSync(file, 'utf8').includes(':3100;')
        && fs.readFileSync(file, 'utf8') === expectedText(next, area));
    check('the success cleared the pending marker',
      pending.readPendingApply({ dataDir: area.dataDir }).pending === false);
  }

  // ── 2. nginx -t failure restores byte-exact, no reload, no pending ──────────
  setGroup('2. writeConfWithTest test failure: byte-exact restore, no reload, no pending');
  {
    const area = makeArea('testfail');
    const domain = makeDomain('testfail.example');
    const file = confPathOf(area, `${domain.name}.conf`);
    const previous = Buffer.from('server {\r\n # café non-ascii\r\n listen 8080;\r\n}\r\n', 'utf8');
    fs.writeFileSync(file, previous);
    const fake = makeFakeNginx({ testOk: false });
    const result = await apply.writeConfWithTest(domain, {
      overwrite: true,
      deps: withArea(fake, area),
    });
    check('test failure reports testFailed and error starts with nginx -t failed:',
      result.ok === false && result.testFailed === true && result.saved === false
        && result.applied === false && result.reloaded === false
        && result.error.startsWith('nginx -t failed: '),
      result.error?.slice(0, 120));
    check('the previous bytes are restored exactly (CRLF + non-ASCII)',
      sameBytes(fs.readFileSync(file), previous));
    check('nginx was never reloaded and no pending marker was written',
      fake.state.reloadCalls === 0
        && pending.readPendingApply({ dataDir: area.dataDir }).pending === false);
  }

  // ── 3. reload failure keeps the tested file and writes the marker ───────────
  setGroup('3. reload failure keeps the tested file, reports exact error, marks pending');
  {
    const area = makeArea('reloadfail');
    const domain = makeDomain('reloadfail.example');
    const file = confPathOf(area, `${domain.name}.conf`);
    const fake = makeFakeNginx({ testOk: true, reloadOk: false, reloadOutput: 'reload exploded marker' });
    const result = await apply.writeConfWithTest(domain, { deps: withArea(fake, area) });
    check('reload failure returns ok:false code reload_failed with saved:true applied:false',
      result.ok === false && result.code === 'reload_failed' && result.saved === true
        && result.applied === false && result.reloaded === false
        && result.pendingApply?.reason === 'reload_failed',
      JSON.stringify({ ok: result.ok, code: result.code, saved: result.saved, pendingApply: result.pendingApply }));
    check('the error starts with the exact saved-but-not-taken text and includes the output',
      result.error.startsWith('Saved, but nginx did not take it — reload failed: ')
        && result.error.includes('reload exploded marker'),
      result.error);
    check('the NEW tested file stays on disk after the reload failure',
      fs.existsSync(file) && fs.readFileSync(file, 'utf8') === expectedText(domain, area));
    const markerFile = pending.pendingApplyPath(area.dataDir);
    const marker = pending.readPendingApply({ dataDir: area.dataDir });
    check('the pending marker file exists with reason reload_failed and detail',
      fs.existsSync(markerFile) && marker.pending === true && marker.reason === 'reload_failed'
        && marker.detail.includes('reload exploded marker') && marker.files.includes(file),
      JSON.stringify(marker));

    const accessArea = makeArea('access-denied');
    const accessDomain = makeDomain('access.example');
    const accessFake = makeFakeNginx({
      reloadOk: false,
      reloadOutput: 'OpenEvent() failed (5: Access is denied)',
    });
    const accessResult = await apply.writeConfWithTest(accessDomain, { deps: withArea(accessFake, accessArea) });
    check('an Access is denied reload names the cause and the owner fix',
      accessResult.ok === false && accessResult.code === 'reload_failed'
        && accessResult.error.includes('Access denied: nginx is running as another account than the Easy DevOps service')
        && accessResult.error.includes('ezz nginx owner-fix'),
      accessResult.error);
  }

  // ── 4. nginx stopped: no reload, pending nginx_stopped, next reload clears ──
  setGroup('4. nginx stopped: saved + pending nginx_stopped, next success clears it');
  {
    const area = makeArea('stopped');
    const domain = makeDomain('stopped.example');
    const file = confPathOf(area, `${domain.name}.conf`);
    const stoppedFake = makeFakeNginx({ nginxRunning: false });
    const stopped = await apply.writeConfWithTest(domain, { deps: withArea(stoppedFake, area) });
    check('stopped nginx reports ok:true applied:false with the saved message',
      stopped.ok === true && stopped.saved === true && stopped.applied === false
        && stopped.reloaded === false && stopped.nginxRunning === false
        && stopped.pendingApply?.reason === 'nginx_stopped'
        && stopped.message === 'Saved; nginx is not running, it will use this when it starts',
      JSON.stringify(stopped));
    check('no reload ran and the pending marker says nginx_stopped',
      stoppedFake.state.reloadCalls === 0
        && pending.readPendingApply({ dataDir: area.dataDir }).reason === 'nginx_stopped'
        && pending.readPendingApply({ dataDir: area.dataDir }).files.includes(file));

    const runningFake = makeFakeNginx({ nginxRunning: true });
    const applied = await apply.writeConfWithTest(domain, { deps: withArea(runningFake, area) });
    check('the next successful reload applies and clears the pending marker',
      applied.ok === true && applied.applied === true && applied.reloaded === true
        && applied.pendingApply === null && runningFake.state.reloadCalls === 1
        && pending.readPendingApply({ dataDir: area.dataDir }).pending === false);
  }

  // ── 5. regenerateManagedConfs: one test, one reload, all-or-nothing ─────────
  setGroup('5. regenerateManagedConfs: 2 files, one test/reload; test fail restores; reload fail keeps + pending');
  {
    const area = makeArea('regen');
    const a = makeDomain('regen-a.example', { ssl: { enabled: true, redirect: true } });
    const b = makeDomain('regen-b.example');
    const fileA = confPathOf(area, `${a.name}.conf`);
    const fileB = confPathOf(area, `${b.name}.conf`);
    const oldFilesFor = (target) => {
      const oldABytes = Buffer.from(gen.buildConf(a, target.nginxDir, target.sslDir, { acmeChallengePort: 8089, legacy149: true }), 'utf8');
      const oldBBody = `${gen.buildConf(b, target.nginxDir, target.sslDir, { acmeChallengePort: 8089 }).replace(/\n/g, '\r\n')}# café λ\r\n`;
      return { oldA: oldABytes, oldB: Buffer.from(gen.withManagedHeader(oldBBody), 'utf8') };
    };
    let { oldA, oldB } = oldFilesFor(area);
    fs.writeFileSync(fileA, oldA);
    fs.writeFileSync(fileB, oldB);
    const fake = makeFakeNginx();
    const ok = await apply.regenerateManagedConfs({
      reason: 'd9-test', domains: [a, b], deps: withArea(fake, area),
    });
    check('two changed managed files run one test and one reload',
      ok.ok === true && ok.regenerated.length === 2 && fake.state.testCalls === 1
        && fake.state.reloadCalls === 1 && ok.applied === true && ok.reloaded === true
        && ok.pendingApply === null && ok.restored === false,
      JSON.stringify({ ok: ok.ok, regenerated: ok.regenerated.length, test: fake.state.testCalls, reload: fake.state.reloadCalls }));
    check('both files were rewritten with the managed header',
      fs.readFileSync(fileA, 'utf8').startsWith(gen.MANAGED_HEADER_PREFIX)
        && fs.readFileSync(fileB, 'utf8').startsWith(gen.MANAGED_HEADER_PREFIX));

    // Test failure restores both byte-exact and never reloads.
    const failArea = makeArea('regen-fail');
    const failA = confPathOf(failArea, `${a.name}.conf`);
    const failB = confPathOf(failArea, `${b.name}.conf`);
    const failOld = oldFilesFor(failArea);
    fs.writeFileSync(failA, failOld.oldA);
    fs.writeFileSync(failB, failOld.oldB);
    const failFake = makeFakeNginx({ testOk: false });
    const failed = await apply.regenerateManagedConfs({
      reason: 'd9-fail', domains: [a, b], deps: withArea(failFake, failArea),
    });
    check('a failed regeneration restores every file byte-exact and never reloads',
      failed.ok === false && failed.restored === true && failed.saved === false
        && failed.applied === false && failed.reloaded === false && failed.testFailed === true
        && failed.error.startsWith('nginx -t failed: ') && failFake.state.reloadCalls === 0
        && sameBytes(fs.readFileSync(failA), failOld.oldA) && sameBytes(fs.readFileSync(failB), failOld.oldB)
        && pending.readPendingApply({ dataDir: failArea.dataDir }).pending === false,
      failed.error?.slice(0, 90));

    // Reload failure keeps the new bytes and writes the pending marker.
    const reloadArea = makeArea('regen-reloadfail');
    const reloadA = confPathOf(reloadArea, `${a.name}.conf`);
    const reloadB = confPathOf(reloadArea, `${b.name}.conf`);
    const reloadOld = oldFilesFor(reloadArea);
    fs.writeFileSync(reloadA, reloadOld.oldA);
    fs.writeFileSync(reloadB, reloadOld.oldB);
    const reloadFake = makeFakeNginx({ reloadOk: false, reloadOutput: 'regen reload fail output' });
    const reloadFailed = await apply.regenerateManagedConfs({
      reason: 'd9-reloadfail', domains: [a, b], deps: withArea(reloadFake, reloadArea),
    });
    check('a reload failure keeps the new bytes, writes pending and does not restore',
      reloadFailed.ok === false && reloadFailed.code === 'reload_failed'
        && reloadFailed.restored === false && reloadFailed.saved === true
        && reloadFailed.applied === false && reloadFailed.reloaded === false
        && reloadFailed.pendingApply?.reason === 'reload_failed'
        && reloadFailed.regenerated.length === 2
        && !sameBytes(fs.readFileSync(reloadA), reloadOld.oldA)
        && !sameBytes(fs.readFileSync(reloadB), reloadOld.oldB)
        && fs.readFileSync(reloadA, 'utf8').startsWith(gen.MANAGED_HEADER_PREFIX),
      JSON.stringify({ ok: reloadFailed.ok, code: reloadFailed.code, restored: reloadFailed.restored }));
    const marker = pending.readPendingApply({ dataDir: reloadArea.dataDir });
    check('the reload failure pending marker has detail and both files',
      marker.pending === true && marker.reason === 'reload_failed'
        && marker.detail.includes('regen reload fail output')
        && marker.files.includes(reloadA) && marker.files.includes(reloadB),
      JSON.stringify(marker));
  }

  // ── 6. addChallengeLocation: reload failure keeps the new file + pending ────
  setGroup('6. addChallengeLocation: reload failure keeps the inserted file + pending');
  {
    const area = makeArea('challenge');
    const name = 'challenge.example';
    const original = [
      'server {',
      ' listen 80;',
      ` server_name ${name};`,
      ' location / { return 301 https://challenge.example$request_uri; }',
      '}',
      'server {',
      ' listen 443 ssl;',
      ` server_name ${name};`,
      ' ssl_certificate C:/ssl/a.pem;',
      ' ssl_certificate_key C:/ssl/a.key;',
      ' location / { return 200; }',
      '}',
      '',
    ].join('\r\n');
    const file = confPathOf(area, `${name}.conf`);
    fs.writeFileSync(file, Buffer.from(original, 'utf8'));

    const preview = await apply.addChallengeLocation(name, { confirm: false });
    check('preview still returns the diff without writing',
      preview.changed === true && preview.mode === 'insert'
        && fs.readFileSync(file, 'utf8') === original);

    const fake = makeFakeNginx({ reloadOk: false, reloadOutput: 'challenge reload marker' });
    const result = await apply.addChallengeLocation(name, { confirm: true, deps: withArea(fake, area) });
    check('reload failure keeps the inserted file and reports pending reload_failed',
      result.ok === false && result.code === 'reload_failed' && result.saved === true
        && result.applied === false && result.pendingApply?.reason === 'reload_failed'
        && result.error.startsWith('Saved, but nginx did not take it — reload failed: ')
        && result.error.includes('challenge reload marker')
        && fs.readFileSync(file, 'utf8').includes('location ^~ /.well-known/acme-challenge/')
        && pending.readPendingApply({ dataDir: area.dataDir }).reason === 'reload_failed',
      JSON.stringify({ ok: result.ok, code: result.code, pending: result.pendingApply }));

    // A failed test restores the bytes and never reloads.
    const failArea = makeArea('challenge-testfail');
    const failFile = confPathOf(failArea, `${name}.conf`);
    fs.writeFileSync(failFile, Buffer.from(original, 'utf8'));
    const failFake = makeFakeNginx({ testOk: false });
    const failed = await apply.addChallengeLocation(name, { confirm: true, deps: withArea(failFake, failArea) });
    check('a failed challenge test restores byte-exact and never reloads',
      failed.ok === false && failed.error.startsWith('nginx -t failed: ')
        && failFake.state.reloadCalls === 0
        && sameBytes(fs.readFileSync(failFile), Buffer.from(original, 'utf8')));
  }

  // ── 7. removeConfWithApply: test failure restores, success reloads once ─────
  setGroup('7. removeConfWithApply: test failure restores; success reloads once');
  {
    const area = makeArea('remove');
    const file = confPathOf(area, 'remove.example.conf');
    const previous = Buffer.from('server {\r\n # naïve café\r\n listen 80;\r\n}\r\n', 'utf8');
    fs.writeFileSync(file, previous);
    const failing = makeFakeNginx({ testOk: false });
    const failed = await apply.removeConfWithApply(file, { deps: withArea(failing, area) });
    check('a failed removal test restores the file byte-exact and does not reload',
      failed.ok === false && failed.saved === false && failed.applied === false
        && failed.restored === true && failed.error.startsWith('nginx -t failed: ')
        && sameBytes(fs.readFileSync(file), previous) && failing.state.reloadCalls === 0,
      failed.error?.slice(0, 90));

    const okArea = makeArea('remove-ok');
    const okFile = confPathOf(okArea, 'remove.example.conf');
    fs.writeFileSync(okFile, previous);
    const okFake = makeFakeNginx();
    const removed = await apply.removeConfWithApply(okFile, { deps: withArea(okFake, okArea) });
    check('a successful removal reloads once and the file is gone',
      removed.ok === true && removed.applied === true && removed.reloaded === true
        && removed.saved === true && removed.pendingApply === null
        && !fs.existsSync(okFile) && okFake.state.reloadCalls === 1
        && backupsMod.listBackups(okFile, { dataDir: okArea.dataDir }).length === 1);
  }

  // ── 8. confStatusForDomain matches: ok / out-of-step + diff ─────────────────
  setGroup('8. confStatusForDomain reports matches ok / out-of-step with a diff');
  {
    const area = makeArea('status');
    const domain = makeDomain('status.example', { ssl: { enabled: true, redirect: true } });
    const file = confPathOf(area, `${domain.name}.conf`);
    fs.writeFileSync(file, expectedText(domain, area), 'utf8');
    const fresh = apply.confStatusForDomain(domain);
    check('a freshly generated managed conf matches its settings',
      fresh.status === 'managed' && fresh.matches === 'ok' && fresh.matchesSettings === true
        && fresh.diff === null,
      JSON.stringify({ status: fresh.status, matches: fresh.matches }));

    const changed = { ...domain, port: 3999 };
    const stale = apply.confStatusForDomain(changed);
    check('a managed file differing from settings is out-of-step with a non-empty diff',
      stale.status === 'managed' && stale.matches === 'out-of-step'
        && stale.matchesSettings === false && typeof stale.diff === 'string'
        && stale.diff.length > 0 && stale.diff.includes('3999'),
      JSON.stringify({ status: stale.status, matches: stale.matches }));
  }

  // ── 9. rewriteDomainConfig: diff before write, backup + reload, restore ─────
  setGroup('9. rewriteDomainConfig: diff, backup, reload and restore on test failure');
  {
    const area = makeArea('rewrite');
    const domain = makeDomain('rewrite.example', {
      ssl: {
        enabled: true,
        redirect: true,
        certPath: 'C:/ssl/rewrite/fullchain.pem',
        keyPath: 'C:/ssl/rewrite/privkey.pem',
      },
    });
    domainsDb.saveDomains([domain]);
    const file = confPathOf(area, `${domain.name}.conf`);
    const oldDomain = { ...domain, ssl: { ...domain.ssl, enabled: false, redirect: false } };
    const oldBody = gen.buildConf(oldDomain, area.nginxDir, area.sslDir, { acmeChallengePort: 8089 })
      .replace(/\n/g, '\r\n');
    const oldBytes = Buffer.from(gen.withManagedHeader(oldBody), 'utf8');
    fs.writeFileSync(file, oldBytes);

    const fake = makeFakeNginx();
    const rewritten = await apply.rewriteDomainConfig(domain.name, { deps: withArea(fake, area) });
    const after = fs.readFileSync(file, 'utf8');
    check('rewrite returns the out-of-step diff and applies through backup + reload',
      rewritten.ok === true && rewritten.applied === true && rewritten.reloaded === true
        && typeof rewritten.diff === 'string' && rewritten.diff.length > 0
        && fake.state.testCalls === 1 && fake.state.reloadCalls === 1
        && backupsMod.listBackups(file, { dataDir: area.dataDir }).length === 1
        && after.includes('listen 443 ssl;')
        && after.includes('ssl_certificate C:/ssl/rewrite/fullchain.pem;'),
      JSON.stringify({ ok: rewritten.ok, applied: rewritten.applied, hasDiff: Boolean(rewritten.diff) }));

    const missing = await apply.rewriteDomainConfig('no-such.example', { deps: withArea(makeFakeNginx(), area) });
    check('rewrite of an unknown domain reports code not_found',
      missing.ok === false && missing.code === 'not_found' && typeof missing.error === 'string');

    fs.writeFileSync(file, oldBytes);
    const failFake = makeFakeNginx({ testOk: false });
    const failed = await apply.rewriteDomainConfig(domain.name, { deps: withArea(failFake, area) });
    check('a failed rewrite test restores the previous file byte-exact and does not reload',
      failed.ok === false && failed.testFailed === true && failed.restored === true
        && failed.error.startsWith('nginx -t failed: ') && failFake.state.reloadCalls === 0
        && sameBytes(fs.readFileSync(file), oldBytes));
  }

  // ── 10. domains-db create/update/delete/toggle use the shared apply ─────────
  setGroup('10. domains-db create/update/delete/toggle produce applied results with one reload');
  {
    const area = makeArea('domains-db');
    const fake = makeFakeNginx();
    const deps = withArea(fake, area);
    const name = 'hubapply.example';
    const confPath = confPathOf(area, `${name}.conf`);

    const created = await domainsDb.handleHubDomainCommand(
      { action: 'create', domain: { name, port: 3000, backendHost: '127.0.0.1' } },
      { deps },
    );
    check('create saves and applies with one test + one reload',
      created.ok === true && created.action === 'create' && created.domain === name
        && created.applied === true && created.saved === true && created.reloaded === true
        && created.pendingApply === null && Array.isArray(created.warnings)
        && domainsDb.findDomain(name)?.name === name && fs.existsSync(confPath)
        && fake.state.testCalls === 1 && fake.state.reloadCalls === 1,
      JSON.stringify(created));

    const updated = await domainsDb.handleHubDomainCommand(
      { action: 'update', name, domain: { port: 3100 } },
      { deps },
    );
    check('update applies with one test + one reload and saves the new port',
      updated.ok === true && updated.action === 'update' && updated.applied === true
        && updated.saved === true && updated.reloaded === true
        && updated.pendingApply === null && fake.state.testCalls === 2 && fake.state.reloadCalls === 2
        && fs.readFileSync(confPath, 'utf8').includes(':3100;'),
      JSON.stringify(updated));

    const disabled = await domainsDb.handleHubDomainCommand({ action: 'toggle', name }, { deps });
    check('toggle disable renames, saves and reloads once',
      disabled.ok === true && disabled.action === 'toggle' && disabled.enabled === false
        && disabled.applied === true && disabled.saved === true && disabled.reloaded === true
        && disabled.pendingApply === null && fake.state.reloadCalls === 3
        && fs.existsSync(`${confPath}.disabled`) && !fs.existsSync(confPath),
      JSON.stringify(disabled));

    const enabled = await domainsDb.handleHubDomainCommand({ action: 'toggle', name }, { deps });
    check('toggle enable tests, saves and reloads once',
      enabled.ok === true && enabled.action === 'toggle' && enabled.enabled === true
        && enabled.applied === true && enabled.saved === true && enabled.reloaded === true
        && enabled.pendingApply === null && fake.state.reloadCalls === 4
        && fake.state.testCalls === 3 && fs.existsSync(confPath),
      JSON.stringify(enabled));

    const deleted = await domainsDb.handleHubDomainCommand({ action: 'delete', name }, { deps });
    check('delete removes the config through removeConfWithApply with one reload and no extra reload',
      deleted.ok === true && deleted.action === 'delete' && deleted.domain === name
        && deleted.applied === true && deleted.saved === true && deleted.reloaded === true
        && deleted.pendingApply === null && fake.state.reloadCalls === 5
        && !fs.existsSync(confPath) && domainsDb.findDomain(name) === undefined,
      JSON.stringify(deleted));

    // Reload failure on create: config saved + pending marker, domain NOT saved.
    const failArea = makeArea('domains-db-reloadfail');
    const failFake = makeFakeNginx({ reloadOk: false, reloadOutput: 'create reload marker' });
    const failedCreate = await domainsDb.handleHubDomainCommand(
      { action: 'create', domain: { name: 'hubfail.example', port: 3000, backendHost: '127.0.0.1' } },
      { deps: withArea(failFake, failArea) },
    );
    check('create reload failure returns reload_failed, does not save the domain, keeps config + pending',
      failedCreate.ok === false && failedCreate.code === 'reload_failed'
        && failedCreate.saved === true && failedCreate.applied === false
        && typeof failedCreate.fix === 'string' && failedCreate.fix.length > 0
        && failedCreate.pendingApply?.reason === 'reload_failed'
        && domainsDb.findDomain('hubfail.example') === undefined
        && fs.existsSync(confPathOf(failArea, 'hubfail.example.conf'))
        && pending.readPendingApply({ dataDir: failArea.dataDir }).reason === 'reload_failed',
      JSON.stringify({ ok: failedCreate.ok, code: failedCreate.code, saved: failedCreate.saved }));

    // nginx stopped on create: domain IS saved, applied:false + message.
    const stoppedArea = makeArea('domains-db-stopped');
    const stoppedFake = makeFakeNginx({ nginxRunning: false });
    const stoppedCreate = await domainsDb.handleHubDomainCommand(
      { action: 'create', domain: { name: 'hubstopped.example', port: 3000, backendHost: '127.0.0.1' } },
      { deps: withArea(stoppedFake, stoppedArea) },
    );
    check('create with nginx stopped saves the domain and returns ok + applied:false + message',
      stoppedCreate.ok === true && stoppedCreate.applied === false && stoppedCreate.saved === true
        && stoppedCreate.reloaded === false
        && stoppedCreate.pendingApply?.reason === 'nginx_stopped'
        && stoppedCreate.message === 'Saved; nginx is not running, it will use this when it starts'
        && domainsDb.findDomain('hubstopped.example') !== undefined
        && stoppedFake.state.reloadCalls === 0,
      JSON.stringify(stoppedCreate));
  }

  // ─── Summary ────────────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(String(err.stack || err) + '\n');
  process.exit(1);
});
