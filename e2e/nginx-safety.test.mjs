/**
 * Tests for 1.4.10 nginx write safety: backup store, safe editing, safe
 * regeneration (G.4), the one-click challenge fix (G.5) and the renewal
 * preflight's 443-challenge requirement.
 *
 * No real nginx, PM2, ACL or ACME service is touched. nginx -t and reload are
 * injected through deps (or a fake shell runner) and record a simulated
 * "serving" configuration on every successful reload.
 *
 * Run with:  node e2e/run.mjs nginx-safety
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'nginx-1.4.9');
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
  const plat = await import(srcUrl('core/platform.js'));
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const cfgMod = await import(srcUrl('core/config.js'));
  const domainsDb = await import(srcUrl('core/domains-db.js'));
  const svc = await import(srcUrl('core/nginx-service.js'));
  const apply = await import(srcUrl('core/nginx-apply.js'));
  const backupsMod = await import(srcUrl('core/nginxBackups.js'));
  const issuer = await import(srcUrl('core/ssl-issuer.js'));

  const base = path.join(TEST_DATA_DIR, 'scratch', 'nginx-safety');
  assertInsideTestDataDir(base, 'create the nginx-safety scratch area');
  fs.mkdirSync(base, { recursive: true });

  const setConfig = (nginxDir, sslDir) => cfgMod.saveConfig({
    ...cfgMod.loadConfig(),
    nginxDir,
    sslDir,
    acmeChallengePort: 8089,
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

  const makeArea = (name) => {
    const root = path.join(base, name);
    const nginxDir = path.join(root, 'nginx');
    const sslDir = path.join(root, 'ssl');
    assertInsideTestDataDir(root, `create test area ${name}`);
    fs.mkdirSync(gen.getConfDDir(nginxDir), { recursive: true });
    fs.mkdirSync(sslDir, { recursive: true });
    setConfig(nginxDir, sslDir);
    domainsDb.saveDomains([]);
    return { root, nginxDir, sslDir, confDir: gen.getConfDDir(nginxDir) };
  };

  const confPathOf = (area, filename) => path.join(area.confDir, filename);

  const makeFakeNginx = ({
    testOk = true,
    reloadOk = true,
    testOutput = 'nginx: [emerg] test failure marker',
    reloadOutput = 'nginx reload failure marker',
  } = {}) => {
    const state = {
      testCalls: 0,
      reloadCalls: 0,
      testOk,
      reloadOk,
      testOutput,
      reloadOutput,
      serving: null,
      reloadSequence: [],
      onTest: null,
    };
    const snapshotDir = () => {
      const dir = gen.getConfDDir(cfgMod.loadConfig().nginxDir);
      const snapshot = {};
      try {
        for (const entry of fs.readdirSync(dir)) {
          if (entry.endsWith('.conf')) {
            snapshot[entry] = fs.readFileSync(path.join(dir, entry));
          }
        }
      } catch { /* empty */ }
      return snapshot;
    };
    const deps = {
      nginxRunning: true,
      test: async () => {
        state.testCalls += 1;
        if (typeof state.onTest === 'function') await state.onTest(state);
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
        if (ok) state.serving = snapshotDir();
        state.reloadSequence.push({ ok, output });
        return { ok, output };
      },
    };
    return { state, deps, snapshotDir };
  };

  // ── 1. Fail-safe proof for regenerateManagedConfs ───────────────────────────
  setGroup('1. FAIL-SAFE: regeneration failure restores every byte, never reloads');
  {
    const area = makeArea('regen-fail');
    const a = makeDomain('fail-a.example', { ssl: { enabled: true, redirect: true } });
    const b = makeDomain('fail-b.example');
    const c = makeDomain('fail-c.example', { ssl: { enabled: true, redirect: true } });

    const aLegacy = gen.buildConf(a, area.nginxDir, area.sslDir, { acmeChallengePort: 8089, legacy149: true });
    const bBody = `${gen.buildConf(b, area.nginxDir, area.sslDir, { acmeChallengePort: 8089 }).replace(/\n/g, '\r\n')}# café — λ comment\r\n`;
    const bManaged = gen.withManagedHeader(bBody);
    const cLegacy = gen.buildConf(c, area.nginxDir, area.sslDir, { acmeChallengePort: 8089, legacy149: true });

    fs.writeFileSync(confPathOf(area, 'fail-a.example.conf'), aLegacy, 'utf8');
    fs.writeFileSync(confPathOf(area, 'fail-b.example.conf'), Buffer.from(bManaged, 'utf8'));
    fs.writeFileSync(confPathOf(area, 'fail-c.example.conf'), cLegacy, 'utf8');

    const before = new Map();
    for (const name of ['fail-a.example.conf', 'fail-b.example.conf', 'fail-c.example.conf']) {
      before.set(name, fs.readFileSync(confPathOf(area, name)));
    }
    check('fixture includes a CRLF file with a non-ASCII byte',
      before.get('fail-b.example.conf').includes(Buffer.from('\r\n')) &&
      before.get('fail-b.example.conf').includes(Buffer.from('é', 'utf8')));

    const fake = makeFakeNginx({ testOk: false });
    fake.state.serving = fake.snapshotDir();

    const outcome = await apply.regenerateManagedConfs({
      reason: 'fail-safe-proof',
      domains: [a, b, c],
      deps: fake.deps,
    });

    check('regeneration reports failure and byte-exact restore',
      outcome.ok === false && outcome.restored === true,
      JSON.stringify({ ok: outcome.ok, restored: outcome.restored }));
    check('the nginx -t failure output is returned', /test failure marker/.test(outcome.error ?? ''));
    check('nginx was never reloaded on a failed test', fake.state.reloadCalls === 0, `reloads=${fake.state.reloadCalls}`);

    let allSame = true;
    for (const [name, oldBytes] of before) {
      const nowBytes = fs.readFileSync(confPathOf(area, name));
      if (!sameBytes(oldBytes, nowBytes)) allSame = false;
    }
    check('all 3 files are byte-identical after the failed regeneration', allSame);

    const serving = fake.state.serving;
    const servingSame = serving
      && sameBytes(serving['fail-a.example.conf'], before.get('fail-a.example.conf'))
      && sameBytes(serving['fail-b.example.conf'], before.get('fail-b.example.conf'))
      && sameBytes(serving['fail-c.example.conf'], before.get('fail-c.example.conf'));
    check('fake nginx is still serving the old configuration', Boolean(servingSame));

    let backedUp = 0;
    for (const name of ['fail-a.example.conf', 'fail-b.example.conf', 'fail-c.example.conf']) {
      const list = backupsMod.listBackups(confPathOf(area, name));
      if (list.length === 1 && list[0].reason === 'fail-safe-proof') backedUp += 1;
    }
    check('all touched files were backed up before being written', backedUp === 3, `${backedUp}/3`);
  }

  // ── 2. saveConfig ───────────────────────────────────────────────────────────
  setGroup('2. saveConfig: backup before write, test, reload, exact restore');
  {
    const area = makeArea('save');
    const oldBytes = Buffer.from('server {\r\n # café\r\n listen 8080;\r\n}\r\n', 'utf8');

    // Backup exists before write, then success reloads.
    {
      const filename = 'basic.conf';
      const file = confPathOf(area, filename);
      fs.writeFileSync(file, oldBytes);
      let backupSeenAtTest = null;
      let backupBytesAtTest = null;
      const fake = makeFakeNginx();
      fake.state.onTest = () => {
        const list = backupsMod.listBackups(file);
        backupSeenAtTest = list.length;
        if (list.length > 0) backupBytesAtTest = fs.readFileSync(list[0].path);
      };
      const result = await svc.saveConfig(filename, 'server { listen 8081; }\n', { deps: fake.deps });
      check('saveConfig succeeds, returns the backup id and reloaded status',
        result.success === true && typeof result.backupId === 'string' && result.reloaded === true,
        JSON.stringify(result));
      check('the backup existed with the previous bytes before the write was tested',
        backupSeenAtTest === 1 && sameBytes(backupBytesAtTest, oldBytes));
      check('the saved file contains the new content',
        fs.readFileSync(file, 'utf8') === 'server { listen 8081; }\n');
      check('a successful save reloads nginx once', fake.state.reloadCalls === 1);
    }

    // nginx -t failure restores previous bytes exactly.
    {
      const filename = 'testfail.conf';
      const file = confPathOf(area, filename);
      const previous = Buffer.from('server {\r\n # naïve non-ascii: café\r\n listen 8090;\r\n}\r\n', 'utf8');
      fs.writeFileSync(file, previous);
      const fake = makeFakeNginx({ testOk: false });
      let thrown = null;
      try { await svc.saveConfig(filename, 'server { listen 8091; }\n', { deps: fake.deps }); } catch (err) { thrown = err; }
      check('a failed nginx -t throws NginxConfigError with the output',
        thrown instanceof svc.NginxConfigError && /test failure marker/.test(thrown.output ?? ''));
      check('the previous bytes are restored exactly after a failed test',
        sameBytes(fs.readFileSync(file), previous));
      check('a failed test does not reload nginx', fake.state.reloadCalls === 0);
    }

    // New file removed on a failed test.
    {
      const filename = 'newfile.conf';
      const file = confPathOf(area, filename);
      const fake = makeFakeNginx({ testOk: false });
      let threw = false;
      try { await svc.saveConfig(filename, 'server { listen 8092; }\n', { deps: fake.deps }); } catch { threw = true; }
      check('a new file whose test fails is removed', threw && !fs.existsSync(file));
    }

    // D.9: reload failure keeps the tested file and writes the pending marker.
    {
      const filename = 'reloadfail.conf';
      const file = confPathOf(area, filename);
      const previous = Buffer.from('server {\r\n # keep me ü\r\n listen 8093;\r\n}\r\n', 'utf8');
      fs.writeFileSync(file, previous);
      const fake = makeFakeNginx({
        testOk: true,
        reloadOk: false,
        reloadOutput: 'first reload failed XYZ',
      });
      let thrown = null;
      try { await svc.saveConfig(filename, 'server { listen 8094; }\n', { deps: fake.deps }); } catch (err) { thrown = err; }
      check('a reload failure throws NginxConfigError with saved-but-not-taken and the output',
        thrown instanceof svc.NginxConfigError
        && thrown.code === 'reload_failed' && thrown.saved === true && thrown.pendingApply === true
        && /Saved, but nginx did not take it/.test(thrown.output ?? '')
        && /first reload failed XYZ/.test(thrown.output ?? '') && /first reload failed XYZ/.test(thrown.reloadOutput ?? ''),
        thrown?.output?.slice(0, 120));
      check('a reload failure keeps the new tested bytes on disk',
        fs.readFileSync(file, 'utf8') === 'server { listen 8094; }\n');
      check('a reload failure does not re-test, reload again or restore',
        fake.state.testCalls === 1 && fake.state.reloadCalls === 1,
        `test=${fake.state.testCalls} reload=${fake.state.reloadCalls}`);
    }

    // A failing backup writes nothing.
    {
      const filename = 'backupfail.conf';
      const file = confPathOf(area, filename);
      const previous = Buffer.from('server { listen 8095; }\n', 'utf8');
      fs.writeFileSync(file, previous);
      const failingFs = {
        readFileSync: fs.readFileSync,
        mkdirSync: (dir, options) => {
          if (String(dir).includes('nginx-backups')) {
            const err = new Error('EACCES: backup directory is not writable');
            err.code = 'EACCES';
            throw err;
          }
          return fs.mkdirSync(dir, options);
        },
        writeFileSync: fs.writeFileSync,
        readdirSync: fs.readdirSync,
        rmSync: fs.rmSync,
      };
      const fake = makeFakeNginx();
      let thrown = null;
      try {
        await svc.saveConfig(filename, 'server { listen 8096; }\n', {
          deps: { ...fake.deps, fsApi: failingFs },
        });
      } catch (err) { thrown = err; }
      check('a failed backup throws and nothing is written',
        thrown !== null && /not writable/.test(thrown.message ?? '')
        && sameBytes(fs.readFileSync(file), previous) && fake.state.testCalls === 0,
        thrown?.message);
    }

    // reload: false skips the reload.
    {
      const fake = makeFakeNginx();
      const result = await svc.saveConfig('noreload.conf', 'server { listen 8097; }\n', {
        reload: false,
        deps: fake.deps,
      });
      check('reload: false saves and tests without reloading',
        result.success === true && result.reloaded === false && fake.state.reloadCalls === 0);
    }
  }

  // ── 3. previewSave, restoreConfigBackup, retention ──────────────────────────
  setGroup('3. previewSave, restoreConfigBackup and backup retention');
  {
    const area = makeArea('editor');
    const domain = makeDomain('preview.example');
    domainsDb.saveDomains([domain]);
    const managed = gen.withManagedHeader(
      gen.buildConf(domain, area.nginxDir, area.sslDir, { acmeChallengePort: 8089 }),
    );
    const filename = `${domain.name}.conf`;
    const file = confPathOf(area, filename);
    fs.writeFileSync(file, managed, 'utf8');
    const before = fs.readFileSync(file);

    const changed = `${managed}# manual tail\n`;
    const preview = await svc.previewSave(filename, changed);
    check('previewSave returns a unified diff for a changed file',
      typeof preview.diff === 'string' && preview.diff.includes('+# manual tail')
      && preview.exists === true);
    check('previewSave reports the managed status of a stored domain file',
      preview.status === 'managed', String(preview.status));
    check('previewSave writes nothing', sameBytes(fs.readFileSync(file), before));
    check('previewSave writes no backup', backupsMod.listBackups(file).length === 0);

    const missingPreview = await svc.previewSave('not-a-domain.conf', 'server { listen 1; }\n');
    check('previewSave of a missing non-domain file reports exists=false and status=null',
      missingPreview.exists === false && missingPreview.status === null
      && missingPreview.diff.includes('+server { listen 1; }'));

    // restoreConfigBackup round trip.
    {
      const name = 'roundtrip.conf';
      const target = confPathOf(area, name);
      const v1 = 'server { listen 8101; }\n';
      fs.writeFileSync(target, v1, 'utf8');
      const fake = makeFakeNginx();
      const saved = await svc.saveConfig(name, 'server { listen 8102; }\n', { deps: fake.deps });
      check('saveConfig created a backup id to restore', Boolean(saved.backupId));
      const restored = await svc.restoreConfigBackup(name, saved.backupId, { deps: fake.deps });
      check('restoreConfigBackup succeeds and reloads',
        restored.success === true && restored.reloaded === true);
      check('restoreConfigBackup wrote the backed-up bytes exactly',
        fs.readFileSync(target, 'utf8') === v1);
      const list = svc.listConfigBackups(name);
      check('restoreConfigBackup backs up the current file first',
        list.length === 2 && list.some((entry) => entry.reason === 'restore'));
    }

    // 20-backup retention.
    {
      const name = 'retention.conf';
      const target = confPathOf(area, name);
      fs.writeFileSync(target, '# initial\n', 'utf8');
      const fake = makeFakeNginx();
      const baseTime = Date.UTC(2026, 0, 1);
      for (let i = 0; i < 25; i += 1) {
        await svc.saveConfig(name, `# version ${i}\n`, {
          reload: false,
          deps: { ...fake.deps, now: baseTime + i * 1000 },
        });
      }
      const list = svc.listConfigBackups(name);
      check('the backup store keeps the newest 20 backups per file',
        list.length === 20, `${list.length}`);
      check('each retained backup carries metadata',
        list.every((entry) => entry.reason === 'editor' && typeof entry.sha256 === 'string'));
    }
  }

  // ── 4. Hand-edited refusal and overwrite backup ─────────────────────────────
  setGroup('4. Hand-edited config refusal and overwrite backup');
  {
    const area = makeArea('hand');
    const domain = makeDomain('manual.example');
    const file = confPathOf(area, `${domain.name}.conf`);
    const manual = '# my own config\nserver {\n listen 80;\n server_name manual.example;\n location / { return 200 "hi"; }\n}\n';
    fs.writeFileSync(file, manual, 'utf8');
    const fake = makeFakeNginx();

    let thrown = null;
    try { await apply.writeConfWithTest(domain, { deps: fake.deps }); } catch (err) { thrown = err; }
    check('writeConfWithTest refuses a hand-edited file with code hand_edited',
      thrown?.code === 'hand_edited');
    check('the refusal explains how to keep or overwrite the manual version',
      /edited by hand/.test(thrown?.message ?? '') && /overwrite/.test(thrown?.message ?? ''));
    check('the hand-edited file is untouched and nothing was tested/reloaded',
      fs.readFileSync(file, 'utf8') === manual && fake.state.testCalls === 0 && fake.state.reloadCalls === 0);

    const overwritten = await apply.writeConfWithTest(domain, { overwrite: true, deps: fake.deps });
    check('overwrite: true replaces the hand-edited file',
      overwritten.ok === true
      && fs.readFileSync(file, 'utf8').startsWith(gen.MANAGED_HEADER_PREFIX));
    const list = backupsMod.listBackups(file);
    check('the manual version was kept as a backup before overwriting',
      list.length === 1 && list[0].reason === 'overwrite-hand-edited'
      && fs.readFileSync(list[0].path, 'utf8') === manual);
  }

  // ── 5. regenerateManagedConfs: skip, upgrade 1.4.9, leave identical ─────────
  setGroup('5. regenerateManagedConfs: skip hand-edited, upgrade 1.4.9, skip identical');
  {
    const area = makeArea('regen-ok');
    const fixtures = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'cases.json'), 'utf8'));
    const fixtureCase = fixtures.cases.find((entry) => entry.id === 'ssl-redirect');
    const legacyDomain = structuredClone(fixtureCase.domain);

    let legacyText = fs.readFileSync(path.join(FIXTURE_DIR, `${fixtureCase.id}.conf`), 'utf8');
    const nginxFwd = plat.toNginxPath(area.nginxDir);
    const sslFwd = plat.toNginxPath(area.sslDir);
    legacyText = legacyText.replaceAll('/etc/easy-devops/ssl', sslFwd);
    legacyText = legacyText.replaceAll('/etc/nginx/logs', `${nginxFwd}/logs`);
    if (!plat.isWindows) legacyText = legacyText.replace(/^ # Windows:[^\n]*\n/m, '');

    const expectedLegacy = gen.buildConf(legacyDomain, area.nginxDir, area.sslDir, {
      acmeChallengePort: 8089,
      legacy149: true,
    });
    check('the 1.4.9 fixture was adapted to the temp prefix and matches legacy149',
      legacyText === expectedLegacy);

    const legacyFile = confPathOf(area, `${legacyDomain.name}.conf`);
    fs.writeFileSync(legacyFile, legacyText, 'utf8');

    const handDomain = makeDomain('handskip.example', { ssl: { enabled: true, redirect: true } });
    const handFile = confPathOf(area, `${handDomain.name}.conf`);
    const handText = '# hand edited\nserver {\n listen 80;\n server_name handskip.example;\n location / { return 200; }\n}\n';
    fs.writeFileSync(handFile, handText, 'utf8');

    const sameDomain = makeDomain('same.example', { ssl: { enabled: true, redirect: true } });
    const sameFile = confPathOf(area, `${sameDomain.name}.conf`);
    const sameText = gen.withManagedHeader(
      gen.buildConf(sameDomain, area.nginxDir, area.sslDir, { acmeChallengePort: 8089 }),
    );
    fs.writeFileSync(sameFile, sameText, 'utf8');
    const oldTime = new Date('2001-01-01T00:00:00Z');
    fs.utimesSync(sameFile, oldTime, oldTime);
    const sameMtime = fs.statSync(sameFile).mtimeMs;

    const fake = makeFakeNginx();
    const outcome = await apply.regenerateManagedConfs({
      reason: 'post-update',
      domains: [legacyDomain, handDomain, sameDomain],
      deps: fake.deps,
    });

    check('regeneration succeeds with one nginx -t and one reload',
      outcome.ok === true && fake.state.testCalls === 1 && fake.state.reloadCalls === 1,
      `test=${fake.state.testCalls} reload=${fake.state.reloadCalls}`);
    check('the 1.4.9 managed file was upgraded to the 443-challenge version',
      outcome.regenerated.length === 1 && outcome.regenerated[0] === legacyFile
      && fs.readFileSync(legacyFile, 'utf8').startsWith(gen.MANAGED_HEADER_PREFIX)
      && apply.confServes443Challenge(fs.readFileSync(legacyFile, 'utf8'), { require443: true }),
      outcome.regenerated.join(','));
    check('the hand-edited file was skipped and listed',
      outcome.skippedHandEdited.length === 1
      && outcome.skippedHandEdited[0].domain === handDomain.name
      && outcome.skippedHandEdited[0].file === handFile
      && fs.readFileSync(handFile, 'utf8') === handText);
    check('an identical file is reported unchanged and not written',
      outcome.unchanged.length === 1 && outcome.unchanged[0] === sameFile
      && fs.statSync(sameFile).mtimeMs === sameMtime
      && fs.readFileSync(sameFile, 'utf8') === sameText
      && backupsMod.listBackups(sameFile).length === 0);
    check('the upgraded file was backed up and the hand-edited one was not',
      backupsMod.listBackups(legacyFile).length === 1
      && backupsMod.listBackups(handFile).length === 0);
  }

  // ── 6. addChallengeLocation ─────────────────────────────────────────────────
  setGroup('6. addChallengeLocation: preview, insert, restore and regenerate');
  {
    const area = makeArea('challenge');
    const eol = '\r\n';
    const name = 'fix.example';
    const original = [
      'server {',
      ' listen 80;',
      ' server_name fix.example www.fix.example;',
      ' # café note',
      ' location / {',
      '  return 301 https://fix.example$request_uri;',
      ' }',
      '}',
      '',
      'server {',
      ' listen 443 ssl;',
      ' server_name fix.example;',
      ' location / { return 200; }',
      '}',
      '',
      'server {',
      ' listen 80;',
      ' server_name other.example;',
      ' location / { return 200; }',
      '}',
      '',
    ].join(eol);
    const file = confPathOf(area, `${name}.conf`);
    fs.writeFileSync(file, Buffer.from(original, 'utf8'));

    const fake = makeFakeNginx();
    const preview = await apply.addChallengeLocation(name, { confirm: false, deps: fake.deps });
    check('preview reports insert mode, changed and a unified diff',
      preview.mode === 'insert' && preview.changed === true
      && preview.file === file
      && /location \^~ \/\.well-known\/acme-challenge\//.test(preview.diff));
    check('preview writes nothing and never tests/reloads',
      fs.readFileSync(file, 'utf8') === original
      && backupsMod.listBackups(file).length === 0
      && fake.state.testCalls === 0 && fake.state.reloadCalls === 0);

    const applied = await apply.addChallengeLocation(name, { confirm: true, deps: fake.deps });
    const updated = fs.readFileSync(file, 'utf8');
    const expected = gen.insertChallengeLocation(original, [name, `www.${name}`], 8089).text;
    check('confirm inserts the challenge into matching 80 and 443 blocks only',
      applied.ok === true && applied.error === null && Boolean(applied.backupId)
      && updated === expected
      && (updated.match(/location \^~ \/\.well-known\/acme-challenge\//g) ?? []).length === 2,
      String((updated.match(/location \^~ \/\.well-known\/acme-challenge\//g) ?? []).length));
    check('the rest of the file stays byte-identical (CRLF and non-ASCII preserved)',
      updated.includes(' # café note\r\n')
      && updated.includes(' server_name other.example;\r\n location / { return 200; }\r\n')
      && !/[^\r]\n/.test(updated) && !/\r(?!\n)/.test(updated));
    const backupList = backupsMod.listBackups(file);
    check('confirm backed up the original bytes and reloaded',
      backupList.length === 1 && backupList[0].reason === 'add-challenge-location'
      && sameBytes(fs.readFileSync(backupList[0].path), Buffer.from(original, 'utf8'))
      && fake.state.reloadCalls === 1);

    // nginx -t failure restores.
    const failName = 'failfix.example';
    const failOriginal = original.replaceAll('fix.example', failName);
    const failFile = confPathOf(area, `${failName}.conf`);
    fs.writeFileSync(failFile, Buffer.from(failOriginal, 'utf8'));
    const failFake = makeFakeNginx({ testOk: false });
    const failed = await apply.addChallengeLocation(failName, { confirm: true, deps: failFake.deps });
    check('a failed nginx -t returns ok:false with the output',
      failed.ok === false && /test failure marker/.test(failed.error ?? ''));
    check('the previous file bytes are restored exactly after a failed insert',
      sameBytes(fs.readFileSync(failFile), Buffer.from(failOriginal, 'utf8')));
    check('the failed attempt was backed up and nginx was not reloaded (a failed test only restores)',
      backupsMod.listBackups(failFile).length === 1 && failFake.state.reloadCalls === 0);

    // Managed file: regenerate mode.
    const managedName = 'managedfix.example';
    const managedDomain = makeDomain(managedName, { ssl: { enabled: true, redirect: true } });
    domainsDb.saveDomains([managedDomain]);
    const managedFile = confPathOf(area, `${managedName}.conf`);
    fs.writeFileSync(managedFile, gen.buildConf(managedDomain, area.nginxDir, area.sslDir, {
      acmeChallengePort: 8089,
      legacy149: true,
    }), 'utf8');
    const managedFake = makeFakeNginx();
    const managedPreview = await apply.addChallengeLocation(managedName, { confirm: false, deps: managedFake.deps });
    check('a managed file previews as regenerate mode without writing',
      managedPreview.mode === 'regenerate' && managedPreview.changed === true
      && fs.readFileSync(managedFile, 'utf8') === gen.buildConf(managedDomain, area.nginxDir, area.sslDir, {
        acmeChallengePort: 8089,
        legacy149: true,
      }));
    const managedApply = await apply.addChallengeLocation(managedName, { confirm: true, deps: managedFake.deps });
    check('confirm regenerates a managed file with the managed header and 443 challenge',
      managedApply.ok === true
      && fs.readFileSync(managedFile, 'utf8').startsWith(gen.MANAGED_HEADER_PREFIX)
      && apply.confServes443Challenge(fs.readFileSync(managedFile, 'utf8'), { require443: true }));
  }

  // ── 7. prepareDomainForHttpChallenge and 443 blocks ─────────────────────────
  setGroup('7. prepareDomainForHttpChallenge requires the 443 challenge and spares hand edits');
  {
    const area = makeArea('prepare');
    let commands = [];
    const runFake = async (cmd) => {
      commands.push(cmd);
      if (cmd === plat.nginxIsRunningCmd()) {
        return { success: true, stdout: plat.isWindows ? 'nginx.exe 1234' : '1234', stderr: '' };
      }
      if (/reload/i.test(cmd)) return { success: true, stdout: 'reloaded', stderr: '' };
      return { success: true, stdout: 'nginx configuration file test syntax is ok', stderr: '' };
    };
    const prep = (domain) => issuer.prepareDomainForHttpChallenge(domain, runFake);

    const handDomain = makeDomain('prephand.example', { ssl: { enabled: true, redirect: true } });
    const handFile = confPathOf(area, `${handDomain.name}.conf`);
    const handText = [
      'server {',
      ' listen 80;',
      ` server_name ${handDomain.name};`,
      ' location / { return 200; }',
      '}',
      'server {',
      ' listen 443 ssl;',
      ` server_name ${handDomain.name};`,
      ' ssl_certificate /none; ssl_certificate_key /none;',
      ' location / { return 200; }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(handFile, handText, 'utf8');
    commands = [];
    const handResult = await prep(handDomain);
    check('a hand-edited file without the challenge is never touched and returns the fix id',
      handResult.ok === false && handResult.reason === 'hand-edited'
      && handResult.fixId === 'add-challenge-location'
      && fs.readFileSync(handFile, 'utf8') === handText
      && commands.length === 0,
      JSON.stringify({ ok: handResult.ok, reason: handResult.reason, fixId: handResult.fixId }));

    const managedDomain = makeDomain('prepmanaged.example', { ssl: { enabled: true, redirect: true } });
    const managedFile = confPathOf(area, `${managedDomain.name}.conf`);
    const legacy = gen.buildConf(managedDomain, area.nginxDir, area.sslDir, {
      acmeChallengePort: 8089,
      legacy149: true,
    });
    fs.writeFileSync(managedFile, legacy, 'utf8');
    commands = [];
    const upgraded = await prep(managedDomain);
    const newText = fs.readFileSync(managedFile, 'utf8');
    check('a managed 1.4.9 file (challenge on 80 only) is regenerated for 443',
      upgraded.ok === true && upgraded.regenerated === true
      && newText.startsWith(gen.MANAGED_HEADER_PREFIX)
      && apply.confServes443Challenge(newText, { require443: true }),
      JSON.stringify(upgraded));
    check('the regeneration used one config test and one reload',
      commands.filter((cmd) => /-t\b/.test(cmd)).length === 1
      && commands.filter((cmd) => /reload/i.test(cmd)).length === 1,
      commands.join(' | '));

    commands = [];
    const already = await prep(managedDomain);
    check('a config already serving the challenge needs no test, reload or write',
      already.ok === true && already.regenerated === false && commands.length === 0);

    // Orchestrator review: a renewal 1.4.9 would attempt is never blocked.
    const hand80 = makeDomain('prephand80.example', { ssl: { enabled: true, redirect: true } });
    const hand80File = confPathOf(area, `${hand80.name}.conf`);
    const hand80Text = [
      'server {',
      ' listen 80;',
      ` server_name ${hand80.name};`,
      gen.buildChallengeLocation(8089),
      ' location / { return 301 https://$host$request_uri; }',
      '}',
      'server {',
      ' listen 443 ssl;',
      ` server_name ${hand80.name};`,
      ' ssl_certificate /none; ssl_certificate_key /none;',
      ' # hand-edited: no challenge on 443',
      ' location / { return 200; }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(hand80File, hand80Text, 'utf8');
    commands = [];
    const hand80Result = await prep(hand80);
    check('a hand-edited file that serves the challenge on 80 still renews (as 1.4.9), untouched, with the 443 note',
      hand80Result.ok === true && fs.readFileSync(hand80File, 'utf8') === hand80Text
      && commands.length === 0 && hand80Result.fixId === 'add-challenge-location'
      && /443/.test(hand80Result.note443 ?? ''),
      JSON.stringify(hand80Result));

    const failing = makeDomain('prepfail80.example', { ssl: { enabled: true, redirect: true } });
    const failingFile = confPathOf(area, `${failing.name}.conf`);
    const failingLegacy = gen.buildConf(failing, area.nginxDir, area.sslDir, { acmeChallengePort: 8089, legacy149: true });
    fs.writeFileSync(failingFile, failingLegacy, 'utf8');
    const runFailingTest = async (cmd) => (/reload/i.test(cmd)
      ? { success: true, stdout: 'reloaded', stderr: '' }
      : { success: false, stdout: '', stderr: 'nginx: [emerg] something unrelated' });
    const failingResult = await issuer.prepareDomainForHttpChallenge(failing, runFailingTest);
    check('a managed 1.4.9 file whose regeneration fails nginx -t is restored and the renewal still proceeds on 80',
      failingResult.ok === true && fs.readFileSync(failingFile, 'utf8') === failingLegacy,
      JSON.stringify(failingResult));
  }

  setGroup('8. regeneration keeps the certificate path style the file uses');
  {
    const area = makeArea('style');
    const domain = makeDomain('style.example', { ssl: { enabled: true, redirect: true } });
    const file = confPathOf(area, `${domain.name}.conf`);
    const escaped = gen.buildConf(domain, area.nginxDir, area.sslDir, {
      acmeChallengePort: 8089, legacy149: true, certPathStyle: gen.CERT_PATH_STYLES.ESCAPED,
    });
    const forward = gen.buildConf(domain, area.nginxDir, area.sslDir, {
      acmeChallengePort: 8089, legacy149: true, certPathStyle: gen.CERT_PATH_STYLES.FORWARD,
    });
    fs.writeFileSync(file, escaped, 'utf8');
    const fake = makeFakeNginx();
    const out = await apply.regenerateManagedConfs({ reason: 'style', domains: [domain], deps: fake.deps });
    const after = fs.readFileSync(file, 'utf8');
    const want = gen.withManagedHeader(gen.buildConf(domain, area.nginxDir, area.sslDir, {
      acmeChallengePort: 8089, certPathStyle: escaped === forward ? gen.CERT_PATH_STYLES.FORWARD : gen.CERT_PATH_STYLES.ESCAPED,
    }));
    check('an escaped-style 1.4.9 file is regenerated in the escaped style',
      out.ok === true && after === want, JSON.stringify({ ok: out.ok, error: out.error }));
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
