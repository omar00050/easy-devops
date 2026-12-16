/**
 * Part D.10 — backslash certificate paths: detection from the real nginx file,
 * stored-settings normalisation, and conversion of active managed files through
 * the shared apply pipeline (backup, one test, one reload, restore on failure,
 * pending marker on a failed reload).
 *
 * No real nginx or real data directory is touched; nginx test/reload/running
 * are injected fakes.
 *
 * Run with:  node e2e/run.mjs cert-paths-d10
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
  const certPaths = await import(srcUrl('core/cert-paths.js'));
  const pending = await import(srcUrl('core/nginx-pending.js'));
  const backupsMod = await import(srcUrl('core/nginxBackups.js'));

  const base = path.join(TEST_DATA_DIR, 'scratch', 'cert-paths-d10');
  assertInsideTestDataDir(base, 'create the cert-paths-d10 scratch area');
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
    return { root, nginxDir, sslDir, dataDir, confDir: gen.getConfDDir(nginxDir) };
  };

  const makeFakeNginx = ({ testOk = true, reloadOk = true, nginxRunning = true, reloadOutput = 'cert-paths reload marker' } = {}) => {
    const state = { testCalls: 0, reloadCalls: 0, testOk, reloadOk, nginxRunning, reloadOutput };
    const deps = {
      nginxRunning: () => state.nginxRunning,
      test: async () => ({ ok: Boolean(state.testOk), output: state.testOk ? 'syntax is ok' : 'nginx: [emerg] test failure marker' }),
      reload: async () => {
        state.reloadCalls += 1;
        return { ok: Boolean(state.reloadOk), output: state.reloadOk ? '' : state.reloadOutput };
      },
    };
    // Wrap test to count too.
    const testImpl = deps.test;
    deps.test = async () => { state.testCalls += 1; return testImpl(); };
    return { state, deps };
  };

  const backslashFixture = (area, domain, { crlf = false, extra = '' } = {}) => {
    const normalized = certPaths.normalizeDomainCertPaths(domain);
    const forwardBody = gen.buildConf(normalized, area.nginxDir, area.sslDir, { acmeChallengePort: 8089 });
    let body = forwardBody
      .replace(/^( ssl_certificate )[^;]+;/m, '$1C:\\ssl\\back\\fullchain.pem;')
      .replace(/^( ssl_certificate_key )[^;]+;/m, '$1C:\\ssl\\back\\privkey.pem;');
    if (crlf) body = body.replace(/\n/g, '\r\n');
    if (extra) body += extra;
    return gen.withManagedHeader(body);
  };

  // ── 1. confHasBackslashCertPaths ────────────────────────────────────────────
  setGroup('1. confHasBackslashCertPaths checks only real certificate directives');
  {
    check('forward-slash certificate directives are false',
      certPaths.confHasBackslashCertPaths(
        'server {\n ssl_certificate C:/nginx/a.pem;\n ssl_certificate_key C:/nginx/a.key;\n}\n',
      ) === false);
    check('an unquoted backslash certificate path is true',
      certPaths.confHasBackslashCertPaths('server {\n ssl_certificate C:\\nginx\\a.pem;\n}\n') === true);
    check('the escaped quoted form "C:\\\\nginx\\\\a.pem" is true',
      certPaths.confHasBackslashCertPaths('server {\n ssl_certificate "C:\\\\nginx\\\\a.pem";\n}\n') === true);
    check('a backslash ssl_certificate_key is true',
      certPaths.confHasBackslashCertPaths('server {\n ssl_certificate_key C:\\nginx\\a.key;\n}\n') === true);
    check('commented-out certificate directives are ignored',
      certPaths.confHasBackslashCertPaths(
        '# ssl_certificate C:\\nginx\\a.pem;\nserver {\n # ssl_certificate_key C:\\nginx\\a.key;\n listen 80;\n}\n',
      ) === false);
    check('non-certificate lines with backslashes are ignored',
      certPaths.confHasBackslashCertPaths(
        'server {\n add_header X-Test "C:\\\\nginx\\\\x";\n ssl_certificate C:/nginx/a.pem;\n}\n',
      ) === false);
  }

  // ── 2. normalisation helpers ────────────────────────────────────────────────
  setGroup('2. normalizeCertPathValue and normalizeDomainCertPaths');
  {
    check('normalizeCertPathValue turns backslashes into forward slashes',
      certPaths.normalizeCertPathValue('C:\\ssl\\a\\fullchain.pem') === 'C:/ssl/a/fullchain.pem'
        && certPaths.normalizeCertPathValue('') === '');
    const original = makeDomain('norm.example', {
      ssl: {
        enabled: true,
        certPath: 'C:\\ssl\\norm\\fullchain.pem',
        keyPath: 'C:\\ssl\\norm\\privkey.pem',
      },
    });
    const snapshot = JSON.stringify(original);
    const normalized = certPaths.normalizeDomainCertPaths(original);
    check('normalizeDomainCertPaths returns a forward-slash copy and never mutates the input',
      normalized.ssl.certPath === 'C:/ssl/norm/fullchain.pem'
        && normalized.ssl.keyPath === 'C:/ssl/norm/privkey.pem'
        && normalized.ssl.enabled === true
        && JSON.stringify(original) === snapshot
        && normalized !== original && normalized.ssl !== original.ssl);
  }

  // ── 3. domainConfHasBackslashPaths uses the file, not the settings ──────────
  setGroup('3. domainConfHasBackslashPaths: settings backslashes + forward file -> false');
  {
    const area = makeArea('domain-check');
    const name = 'fileforward.example';
    const domain = makeDomain(name, {
      ssl: {
        enabled: true,
        certPath: 'C:\\ssl\\fileforward\\fullchain.pem',
        keyPath: 'C:\\ssl\\fileforward\\privkey.pem',
      },
    });
    const file = path.join(area.confDir, `${name}.conf`);
    fs.writeFileSync(
      file,
      'server {\n listen 443 ssl;\n ssl_certificate C:/ssl/fileforward/fullchain.pem;\n ssl_certificate_key C:/ssl/fileforward/privkey.pem;\n}\n',
      'utf8',
    );
    const forwardFile = await certPaths.domainConfHasBackslashPaths(domain, { deps: { nginxDir: area.nginxDir } });
    check('stored settings with C:\\... and file with C:/... reports false (no warning)',
      forwardFile === false, String(forwardFile));

    fs.writeFileSync(
      file,
      'server {\n listen 443 ssl;\n ssl_certificate C:\\ssl\\fileforward\\fullchain.pem;\n ssl_certificate_key C:\\ssl\\fileforward\\privkey.pem;\n}\n',
      'utf8',
    );
    const backslashFile = await certPaths.domainConfHasBackslashPaths(domain, { deps: { nginxDir: area.nginxDir } });
    check('a file that really has backslash cert paths reports true',
      backslashFile === true, String(backslashFile));
    check('a missing file reports false',
      (await certPaths.domainConfHasBackslashPaths(makeDomain('absent.example'), { deps: { nginxDir: area.nginxDir } })) === false);
  }

  // ── 4. normalizeStoredDomainCertPaths: settings only ────────────────────────
  setGroup('4. normalizeStoredDomainCertPaths converts stored settings only, once');
  {
    const area = makeArea('normalize-stored');
    const untouchedFile = path.join(area.confDir, 'stored.example.conf');
    const untouchedBytes = Buffer.from('server {\n ssl_certificate C:/ssl/x/fullchain.pem;\n}\n', 'utf8');
    fs.writeFileSync(untouchedFile, untouchedBytes);

    const updatedAt = '2020-01-02T03:04:05.000Z';
    const domains = [
      makeDomain('stored.example', {
        updatedAt,
        ssl: { enabled: true, certPath: 'C:\\ssl\\stored\\fullchain.pem', keyPath: 'C:\\ssl\\stored\\privkey.pem' },
      }),
      makeDomain('clean.example', {
        ssl: { enabled: true, certPath: 'C:/ssl/clean/fullchain.pem', keyPath: 'C:/ssl/clean/privkey.pem' },
      }),
      makeDomain('nossl.example'),
    ];
    let saves = 0;
    let savedArray = null;
    let current = domains;
    const deps = {
      getDomains: async () => current,
      saveDomains: async (next) => { saves += 1; savedArray = next; current = next; },
    };
    const first = await certPaths.normalizeStoredDomainCertPaths({ deps });
    check('first pass scans all domains and reports changed 1',
      first.ok === true && first.scanned === 3 && first.changed === 1 && saves === 1,
      JSON.stringify(first));
    check('saveDomains receives forward slashes and updatedAt is unchanged',
      savedArray?.[0]?.ssl?.certPath === 'C:/ssl/stored/fullchain.pem'
        && savedArray?.[0]?.ssl?.keyPath === 'C:/ssl/stored/privkey.pem'
        && savedArray?.[0]?.updatedAt === updatedAt
        && savedArray?.[1]?.ssl?.certPath === 'C:/ssl/clean/fullchain.pem',
      JSON.stringify(savedArray?.[0]?.ssl));
    check('no nginx file bytes were touched by the settings normalisation',
      sameBytes(fs.readFileSync(untouchedFile), untouchedBytes));
    const second = await certPaths.normalizeStoredDomainCertPaths({ deps });
    check('second pass reports changed 0 and does not save again',
      second.ok === true && second.changed === 0 && saves === 1,
      JSON.stringify(second));
  }

  // ── 5. convertBackslashCertFiles: managed file converted + applied ──────────
  setGroup('5. convertBackslashCertFiles converts a managed backslash file');
  {
    const area = makeArea('convert-ok');
    const name = 'back.example';
    const domain = makeDomain(name, {
      ssl: {
        enabled: true,
        redirect: true,
        certPath: 'C:\\ssl\\back\\fullchain.pem',
        keyPath: 'C:\\ssl\\back\\privkey.pem',
      },
    });
    const file = path.join(area.confDir, `${name}.conf`);
    const fixture = backslashFixture(area, domain);
    fs.writeFileSync(file, fixture, 'utf8');
    check('fixture has a real backslash cert path and is managed-unmodified',
      certPaths.confHasBackslashCertPaths(fixture) === true
        && (await import(srcUrl('core/nginx-apply.js'))).confStatusForDomain(domain).status === 'managed');

    const fake = makeFakeNginx();
    const result = await certPaths.convertBackslashCertFiles({
      deps: { ...fake.deps, dataDir: area.dataDir, getDomains: async () => [domain] },
    });
    const after = fs.readFileSync(file, 'utf8');
    const expected = gen.withManagedHeader(gen.buildConf(
      certPaths.normalizeDomainCertPaths(domain),
      area.nginxDir,
      area.sslDir,
      { acmeChallengePort: 8089, certPathStyle: gen.CERT_PATH_STYLES.FORWARD },
    ));
    check('the managed file is converted to forward slashes and applied with one test + one reload',
      result.ok === true && result.applied === true && result.reloaded === true
        && result.saved === true && result.converted.length === 1 && result.converted[0] === file
        && certPaths.confHasBackslashCertPaths(after) === false
        && after === expected && fake.state.testCalls === 1 && fake.state.reloadCalls === 1
        && pending.readPendingApply({ dataDir: area.dataDir }).pending === false,
      JSON.stringify({ ok: result.ok, applied: result.applied, converted: result.converted }));
    const backupList = backupsMod.listBackups(file, { dataDir: area.dataDir });
    check('the original backslash file was backed up before conversion',
      backupList.length === 1 && backupList[0].reason === 'cert-path-backslash'
        && sameBytes(fs.readFileSync(backupList[0].path), Buffer.from(fixture, 'utf8')));
  }

  // ── 6. hand-edited skipped, disabled listed ─────────────────────────────────
  setGroup('6. convertBackslashCertFiles: hand-edited skipped, disabled listed');
  {
    const area = makeArea('convert-skip');
    const handName = 'handback.example';
    const handDomain = makeDomain(handName, {
      ssl: { enabled: true, certPath: 'C:\\ssl\\hand\\fullchain.pem', keyPath: 'C:\\ssl\\hand\\privkey.pem' },
    });
    const handFile = path.join(area.confDir, `${handName}.conf`);
    const manual = '# hand edited\nserver {\n listen 443 ssl;\n server_name handback.example;\n ssl_certificate C:\\ssl\\hand\\fullchain.pem;\n ssl_certificate_key C:\\ssl\\hand\\privkey.pem;\n}\n';
    fs.writeFileSync(handFile, manual, 'utf8');

    const disabledName = 'disabledback.example';
    const disabledDomain = makeDomain(disabledName, {
      enabled: false,
      ssl: { enabled: true, certPath: 'C:\\ssl\\disabled\\fullchain.pem', keyPath: 'C:\\ssl\\disabled\\privkey.pem' },
    });
    const disabledFile = path.join(area.confDir, `${disabledName}.conf.disabled`);
    fs.writeFileSync(disabledFile, 'server { ssl_certificate C:\\ssl\\disabled\\fullchain.pem; }\n', 'utf8');

    const fake = makeFakeNginx();
    const result = await certPaths.convertBackslashCertFiles({
      deps: { ...fake.deps, dataDir: area.dataDir, getDomains: async () => [handDomain, disabledDomain] },
    });
    check('hand-edited file is skipped and reported, never rewritten',
      result.ok === true && result.converted.length === 0
        && result.skippedHandEdited.length === 1
        && result.skippedHandEdited[0].domain === handName
        && result.skippedHandEdited[0].file === handFile
        && fs.readFileSync(handFile, 'utf8') === manual
        && fake.state.testCalls === 0 && fake.state.reloadCalls === 0,
      JSON.stringify(result.skippedHandEdited));
    check('the disabled .conf.disabled file is listed as skippedDisabled, not converted',
      result.skippedDisabled.some((entry) => entry.domain === disabledName && entry.file === disabledFile)
        && fs.readFileSync(disabledFile, 'utf8').includes('C:\\ssl\\disabled\\fullchain.pem'));
  }

  // ── 7. test failure restores byte-exact ─────────────────────────────────────
  setGroup('7. convertBackslashCertFiles test failure restores byte-exact');
  {
    const area = makeArea('convert-testfail');
    const name = 'restore.example';
    const domain = makeDomain(name, {
      ssl: {
        enabled: true,
        redirect: true,
        certPath: 'C:\\ssl\\restore\\fullchain.pem',
        keyPath: 'C:\\ssl\\restore\\privkey.pem',
      },
    });
    const file = path.join(area.confDir, `${name}.conf`);
    const fixture = backslashFixture(area, domain, { crlf: true, extra: '# café\r\n' });
    fs.writeFileSync(file, Buffer.from(fixture, 'utf8'));
    const before = fs.readFileSync(file);
    const fake = makeFakeNginx({ testOk: false });
    const result = await certPaths.convertBackslashCertFiles({
      deps: { ...fake.deps, dataDir: area.dataDir, getDomains: async () => [domain] },
    });
    check('failed test reports restored:true and error starts with nginx -t failed:',
      result.ok === false && result.restored === true && result.converted.length === 0
        && result.saved === false && result.applied === false && result.reloaded === false
        && result.error.startsWith('nginx -t failed: '),
      result.error?.slice(0, 100));
    check('the original bytes are restored exactly (CRLF + non-ASCII) and no reload ran',
      sameBytes(fs.readFileSync(file), before) && fake.state.reloadCalls === 0
        && pending.readPendingApply({ dataDir: area.dataDir }).pending === false);
  }

  // ── 8. reload failure keeps converted file + pending ────────────────────────
  setGroup('8. convertBackslashCertFiles reload failure keeps the file + pending marker');
  {
    const area = makeArea('convert-reloadfail');
    const name = 'reloadfail.example';
    const domain = makeDomain(name, {
      ssl: {
        enabled: true,
        redirect: true,
        certPath: 'C:\\ssl\\reloadfail\\fullchain.pem',
        keyPath: 'C:\\ssl\\reloadfail\\privkey.pem',
      },
    });
    const file = path.join(area.confDir, `${name}.conf`);
    fs.writeFileSync(file, backslashFixture(area, domain), 'utf8');
    const fake = makeFakeNginx({ reloadOk: false, reloadOutput: 'cert reload failure output' });
    const result = await certPaths.convertBackslashCertFiles({
      deps: { ...fake.deps, dataDir: area.dataDir, getDomains: async () => [domain] },
    });
    const marker = pending.readPendingApply({ dataDir: area.dataDir });
    check('reload failure keeps the converted file, reports reload_failed and marks pending',
      result.ok === false && result.code === 'reload_failed' && result.saved === true
        && result.applied === false && result.reloaded === false
        && result.converted.length === 1 && result.converted[0] === file
        && result.error.startsWith('Saved, but nginx did not take it — reload failed: ')
        && certPaths.confHasBackslashCertPaths(fs.readFileSync(file, 'utf8')) === false
        && marker.pending === true && marker.reason === 'reload_failed'
        && marker.detail.includes('cert reload failure output')
        && marker.files.includes(file),
      JSON.stringify({ ok: result.ok, code: result.code, converted: result.converted }));
  }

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
