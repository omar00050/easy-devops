/**
 * Tests for "Reject unknown domains" (1.4.10 Part B): core/nginx-catchall.js
 * and the config migration in core/config.js.
 *
 * Run with:  npm run test:e2e -- nginx-catchall
 *
 * Plain Node, no framework. nginx test/reload/version are injected fakes; no
 * real nginx process is started or stopped. nginxDir/sslDir live under the
 * runner's temporary data directory.
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
let skipped = 0;
function setGroup(name) {
  group = name;
  process.stdout.write(`\n── ${name}\n`);
}
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}
function skip(label, why) {
  skipped += 1;
  process.stdout.write(`   SKIP  ${label}  (${why})\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ─── Fake nginx (test / reload / version) ────────────────────────────────────

function fakeNginx({ version = 'nginx/1.20.0', tests = null, reloads = null } = {}) {
  const calls = { test: 0, reload: 0, version: 0 };
  const testQueue = tests ? [...tests] : null;
  const reloadQueue = reloads ? [...reloads] : null;
  const deps = {
    version: async () => { calls.version += 1; return version; },
    test: async () => {
      calls.test += 1;
      if (testQueue) return testQueue.length ? testQueue.shift() : { success: true, output: 'syntax is ok' };
      return { success: true, output: 'syntax is ok' };
    },
    reload: async () => {
      calls.reload += 1;
      if (reloadQueue) return reloadQueue.length ? reloadQueue.shift() : { success: true, output: '' };
      return { success: true, output: '' };
    },
  };
  return { deps, calls };
}

// ─── Temporary nginx tree ────────────────────────────────────────────────────

function makeLayout(name, gen, platform) {
  const root = scratch(name);
  const nginxDir = path.join(root, 'nginx');
  const sslDir = path.join(root, 'ssl');
  const confDDir = gen.getConfDDir(nginxDir);
  const confParent = path.dirname(confDDir);
  const nginxConf = path.join(confParent, 'nginx.conf');
  const sitesEnabled = path.join(nginxDir, 'sites-enabled');
  const sitesAvailable = path.join(nginxDir, 'sites-available');
  for (const dir of [nginxDir, sslDir, confParent, confDDir, sitesEnabled, sitesAvailable]) {
    assertInsideTestDataDir(dir, `create ${dir}`);
    fs.mkdirSync(dir, { recursive: true });
  }
  const includePath = path.join(confDDir, '*.conf').replace(/\\/g, '/');
  const originalNginxConf = [
    'worker_processes 1;',
    'events { worker_connections 64; }',
    'http {',
    ` include "${includePath}";`,
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(nginxConf, originalNginxConf, 'utf8');
  return {
    root, nginxDir, sslDir, confDDir, nginxConf, sitesEnabled, sitesAvailable,
    originalNginxConf,
    catchAllPath: path.join(confDDir, gen.CATCHALL_FILENAME),
  };
}

async function setTestConfig(configMod, layout, extra = {}) {
  const current = configMod.loadConfig();
  configMod.saveConfig({
    ...current,
    nginxDir: layout.nginxDir,
    sslDir: layout.sslDir,
    rejectUnknownDomains: false,
    rejectUnknownNotice: false,
    rejectUnknownMigrated: true,
    ...extra,
  });
}

// ─── Server-selection model (Host/server_name before default server) ─────────

function serverBlocks(conf) {
  return conf.split(/\r?\n(?=server \{)/).filter((b) => b.trim().startsWith('server {'));
}

function modelBlocks(conf) {
  return serverBlocks(conf).map((block) => {
    const serverNames = [];
    for (const match of block.matchAll(/^\s*server_name\s+([^;]+);/gm)) {
      serverNames.push(...match[1].trim().split(/\s+/).filter(Boolean));
    }
    const ports = new Set();
    let isDefault = false;
    for (const match of block.matchAll(/^\s*listen\s+([^;]+);/gm)) {
      const tokens = match[1].trim().split(/\s+/).filter(Boolean);
      const spec = tokens[0] ?? '';
      let port = null;
      const v6 = spec.match(/^\[[^\]]+\](?::(\d+))?$/);
      if (v6) port = v6[1] ? Number(v6[1]) : 80;
      else if (/^\d+$/.test(spec)) port = Number(spec);
      else if (/:\d+$/.test(spec)) port = Number(spec.split(':').pop());
      else if (spec && !/^unix:/i.test(spec)) port = 80;
      if (port !== null) ports.add(port);
      if (tokens.slice(1).some((t) => t === 'default_server' || t === 'default')) isDefault = true;
    }
    return { block, serverNames, ports, isDefault };
  });
}

function selectServer(blocks, host, port) {
  const candidates = blocks.filter((b) => b.ports.has(port));
  const lowerHost = String(host).toLowerCase();
  const exact = candidates.find((b) => b.serverNames.some((n) => n.toLowerCase() === lowerHost));
  if (exact) return exact;
  const wildcard = candidates.find((b) => b.serverNames.some((n) => {
    const name = n.toLowerCase();
    return name.startsWith('*.') && lowerHost.endsWith(name.slice(1));
  }));
  if (wildcard) return wildcard;
  return candidates.find((b) => b.isDefault) ?? candidates[0] ?? null;
}

function nginxTime(date) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}/${months[date.getUTCMonth()]}/${date.getUTCFullYear()}`
    + `:${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const platform = await import(srcUrl('core/platform.js'));
  const configMod = await import(srcUrl('core/config.js'));
  const { dbDelete, dbSet, dbGet } = await import(srcUrl('core/db.js'));
  const catchAll = await import(srcUrl('core/nginx-catchall.js'));
  const backups = await import(srcUrl('core/nginxBackups.js'));
  const { saveDomains, createDomain } = await import(srcUrl('core/domains-db.js'));

  // ── 1. Config defaults and the once-only migration ────────────────────────
  setGroup('1. Config defaults and one-time migration');
  {
    dbDelete('config');
    const fresh = configMod.loadConfig();
    check('a new install defaults rejectUnknownDomains to true',
      fresh.rejectUnknownDomains === true, String(fresh.rejectUnknownDomains));
    check('a new install defaults rejectUnknownNotice to false',
      fresh.rejectUnknownNotice === false, String(fresh.rejectUnknownNotice));
    check('a new install records rejectUnknownMigrated true',
      fresh.rejectUnknownMigrated === true);
    const freshAgain = configMod.loadConfig();
    check('a new install keeps rejecting unknown domains after reload',
      freshAgain.rejectUnknownDomains === true && freshAgain.rejectUnknownNotice === false);

    // Existing database: old config key without the new fields.
    dbDelete('config');
    dbSet('config', {
      nginxDir: '/etc/nginx',
      sslDir: '/etc/easy-devops/ssl',
      dashboardPort: 6443,
      dashboardUi: 'new',
      dashboardUiMigrated: true,
    });
    const migrated = configMod.loadConfig();
    check('an existing database is migrated to rejectUnknownDomains false',
      migrated.rejectUnknownDomains === false, String(migrated.rejectUnknownDomains));
    check('an existing database gets rejectUnknownNotice true',
      migrated.rejectUnknownNotice === true, String(migrated.rejectUnknownNotice));
    check('the migration is recorded by rejectUnknownMigrated true',
      migrated.rejectUnknownMigrated === true);
    const secondLoad = configMod.loadConfig();
    check('a second load does not turn it on',
      secondLoad.rejectUnknownDomains === false && secondLoad.rejectUnknownNotice === true);
    configMod.saveConfig({ ...secondLoad, rejectUnknownDomains: true });
    const explicit = configMod.loadConfig();
    check('a later explicit true survives reload and is not overridden by the migration',
      explicit.rejectUnknownDomains === true && explicit.rejectUnknownMigrated === true);
    const stored = dbGet('config');
    check('the explicit value is stored with the migration marker',
      stored.rejectUnknownDomains === true && stored.rejectUnknownMigrated === true);

    // Existing database with setting off: ensureCatchAllForNewInstall does nothing.
    const existingLayout = makeLayout('config-existing', gen, platform);
    await setTestConfig(configMod, existingLayout, { rejectUnknownDomains: false });
    const fakeExisting = fakeNginx();
    const skipped = await catchAll.ensureCatchAllForNewInstall({ deps: fakeExisting.deps });
    check('ensureCatchAllForNewInstall does nothing when the existing DB setting is off',
      skipped.skipped === true && !fs.existsSync(existingLayout.catchAllPath)
      && fakeExisting.calls.test === 0 && fakeExisting.calls.reload === 0);

    // New install (true): first domain write enables the catch-all; a conflict
    // only leaves it off and sets the notice.
    const freshLayout = makeLayout('config-fresh', gen, platform);
    await setTestConfig(configMod, freshLayout, {
      rejectUnknownDomains: true, rejectUnknownNotice: false, rejectUnknownMigrated: true,
    });
    const conflictFile = path.join(freshLayout.confDDir, 'custom.conf');
    fs.writeFileSync(conflictFile, 'server {\n listen 80 default_server;\n}\n', 'utf8');
    const fakeConflict = fakeNginx();
    const conflicted = await catchAll.ensureCatchAllForNewInstall({ deps: fakeConflict.deps });
    const afterConflict = configMod.loadConfig();
    check('a new install with a conflict leaves the catch-all off and sets the notice',
      conflicted.ok === false && conflicted.code === 'default_server_conflict'
      && !fs.existsSync(freshLayout.catchAllPath)
      && afterConflict.rejectUnknownNotice === true
      && afterConflict.rejectUnknownDomains === true);
    check('the conflict refusal changed no nginx config',
      fs.readFileSync(freshLayout.nginxConf, 'utf8') === freshLayout.originalNginxConf
      && fakeConflict.calls.test === 0 && fakeConflict.calls.reload === 0);
    fs.rmSync(conflictFile);
    const fakeFresh = fakeNginx();
    const enabledForFresh = await catchAll.ensureCatchAllForNewInstall({ deps: fakeFresh.deps });
    const afterEnable = configMod.loadConfig();
    check('without a conflict, the first domain conf enables the catch-all on a new install',
      enabledForFresh.ok === true && fs.existsSync(freshLayout.catchAllPath)
      && afterEnable.rejectUnknownDomains === true && afterEnable.rejectUnknownNotice === false);
  }

  // ── 2. Never two default_server ───────────────────────────────────────────
  setGroup('2. Existing default_server in conf.d is refused, nothing written');
  {
    const layout = makeLayout('conflict-confd', gen, platform);
    await setTestConfig(configMod, layout);
    const other = path.join(layout.confDDir, 'mine.conf');
    const otherText = 'server {\n listen 80 default_server;\n server_name other.example.com;\n}\n';
    fs.writeFileSync(other, otherText, 'utf8');

    const fake = fakeNginx({ version: 'nginx/1.20.0' });
    const result = await catchAll.enableCatchAll({ deps: fake.deps });
    check('a non-distro default_server is refused with default_server_conflict',
      result.ok === false && result.code === 'default_server_conflict');
    check('the refusal names the conflicting file, port and line',
      Array.isArray(result.conflicts)
      && result.conflicts.some((c) => c.file === other && c.port === 80 && c.line === 2
        && c.distroDefault === false)
      && typeof result.fix === 'string' && result.fix.length > 0);
    check('nothing was written or run',
      !fs.existsSync(layout.catchAllPath)
      && fs.readFileSync(layout.nginxConf, 'utf8') === layout.originalNginxConf
      && fs.readFileSync(other, 'utf8') === otherText
      && fake.calls.test === 0 && fake.calls.reload === 0);

    const status = await catchAll.catchAllStatus({ deps: fake.deps });
    check('catchAllStatus reports the conflict and the fake version',
      status.enabled === false && status.setting === false
      && status.conflicts.some((c) => c.file === other && c.distroDefault === false)
      && status.nginxVersion === 'nginx/1.20.0'
      && status.mode === null);
  }

  // ── 3. Distribution default site: confirmation, backup, never deleted ─────
  setGroup('3. Distribution default: symlink and regular file');
  {
    // Symlink case.
    const layout = makeLayout('distro-symlink', gen, platform);
    await setTestConfig(configMod, layout);
    const target = path.join(layout.sitesAvailable, 'default');
    const link = path.join(layout.sitesEnabled, 'default');
    const original = 'server {\n listen 80 default_server;\n listen [::]:80 default_server;\n server_name _;\n return 444;\n}\n';
    fs.writeFileSync(target, original, 'utf8');
    let symlinkOk = true;
    try { fs.symlinkSync(target, link); } catch (error) { symlinkOk = false; }

    if (!symlinkOk) {
      skip('distribution default symlink case', 'this filesystem cannot create symlinks');
    } else {
      const fakeRefuse = fakeNginx();
      const refused = await catchAll.enableCatchAll({ deps: fakeRefuse.deps });
      check('the distro default is refused without confirmation, naming the file',
        refused.ok === false && refused.code === 'needs_confirmation' && refused.file === link);
      check('refusing without confirmation leaves the symlink and configs untouched',
        fs.lstatSync(link).isSymbolicLink()
        && fs.readFileSync(target, 'utf8') === original
        && !fs.existsSync(layout.catchAllPath)
        && fs.readFileSync(layout.nginxConf, 'utf8') === layout.originalNginxConf
        && fakeRefuse.calls.test === 0 && fakeRefuse.calls.reload === 0);

      const fake = fakeNginx({ version: 'nginx/1.20.0' });
      const enabled = await catchAll.enableCatchAll({ confirmDisableDistroDefault: true, deps: fake.deps });
      check('with confirmation the symlink is disabled and the catch-all is enabled',
        enabled.ok === true && fs.existsSync(layout.catchAllPath)
        && !fs.existsSync(link));
      check('the symlink target in sites-available is never deleted',
        fs.existsSync(target) && fs.readFileSync(target, 'utf8') === original);
      const storedBackups = backups.listBackups(link);
      check('the distro site was backed up before being disabled',
        storedBackups.length >= 1
        && fs.readFileSync(storedBackups[0].path, 'utf8') === original);
      check('success saves rejectUnknownDomains true and notice false',
        configMod.loadConfig().rejectUnknownDomains === true
        && configMod.loadConfig().rejectUnknownNotice === false);

      const status = await catchAll.catchAllStatus({ deps: fake.deps });
      check('catchAllStatus reports enabled, the setting and reject_handshake mode',
        status.enabled === true && status.setting === true && status.notice === false
        && status.mode === 'reject_handshake' && status.conflicts.length === 0);

      const fakeDisable = fakeNginx({ version: 'nginx/1.20.0' });
      const disabled = await catchAll.disableCatchAll({ deps: fakeDisable.deps });
      check('disableCatchAll removes the file and turns the setting off',
        disabled.ok === true && !fs.existsSync(layout.catchAllPath)
        && configMod.loadConfig().rejectUnknownDomains === false);
      check('disableCatchAll never re-enables the distro default and reports it with its backup',
        !fs.existsSync(link) && disabled.distroDefault?.stillDisabled === true
        && typeof disabled.note === 'string' && disabled.note.includes(link)
        && disabled.note.includes('backup'));
      check('the symlink backup is still in the backup store after disabling',
        backups.listBackups(link).length >= 1
        && fs.readFileSync(backups.listBackups(link)[0].path, 'utf8') === original);
    }

    // Regular file case, including failure restore.
    const fileLayout = makeLayout('distro-file', gen, platform);
    await setTestConfig(configMod, fileLayout);
    const distroFile = path.join(fileLayout.sitesEnabled, '000-default');
    const distroText = 'server {\n listen 80 default_server;\n server_name _;\n return 404;\n}\n';
    fs.writeFileSync(distroFile, distroText, 'utf8');

    const fakeFail = fakeNginx({
      version: 'nginx/1.20.0',
      tests: [{ success: false, output: 'nginx: configuration file test failed' }, { success: true, output: '' }],
    });
    const failed = await catchAll.enableCatchAll({ confirmDisableDistroDefault: true, deps: fakeFail.deps });
    check('nginx -t failure restores the distro file byte for byte',
      failed.ok === false && failed.code === 'nginx_test_failed'
      && fs.existsSync(distroFile) && fs.readFileSync(distroFile, 'utf8') === distroText);
    const disabledDir = path.join(backups.backupRoot(), 'disabled');
    check('the failed enable left no disabled copy, no catch-all and the old nginx.conf',
      !fs.existsSync(fileLayout.catchAllPath)
      && fs.readFileSync(fileLayout.nginxConf, 'utf8') === fileLayout.originalNginxConf
      && !fs.existsSync(path.join(disabledDir, '000-default'))
      && configMod.loadConfig().rejectUnknownDomains === false);
    check('after a failed nginx -t the restored config is not reloaded (D.9)',
      fakeFail.calls.test === 1 && fakeFail.calls.reload === 0,
      `test=${fakeFail.calls.test} reload=${fakeFail.calls.reload}`);
    check('the failure did not record the distro site as disabled',
      (failed.disabledDistroDefaults ?? []).length === 0);

    const fakeFile = fakeNginx({ version: 'nginx/1.20.0' });
    const enabled = await catchAll.enableCatchAll({ confirmDisableDistroDefault: true, deps: fakeFile.deps });
    const movedTo = path.join(backups.backupRoot(), 'disabled', '000-default');
    check('with confirmation the regular distro file is moved, not deleted',
      enabled.ok === true && !fs.existsSync(distroFile)
      && fs.existsSync(movedTo) && fs.readFileSync(movedTo, 'utf8') === distroText);
    const fileBackups = backups.listBackups(distroFile);
    check('the regular distro file has a verified backup in the backup store',
      fileBackups.length >= 1 && fs.readFileSync(fileBackups[0].path, 'utf8') === distroText);
    check('enable with a distro file saves the setting and clears the notice',
      configMod.loadConfig().rejectUnknownDomains === true
      && configMod.loadConfig().rejectUnknownNotice === false);

    const fakeFileDisable = fakeNginx({ version: 'nginx/1.20.0' });
    const disabledFile = await catchAll.disableCatchAll({ deps: fakeFileDisable.deps });
    check('disabling later does not put the distro file back and says where it is',
      disabledFile.ok === true && !fs.existsSync(distroFile) && fs.existsSync(movedTo)
      && disabledFile.distroDefault?.stillDisabled === true
      && disabledFile.note.includes(movedTo));
  }

  // ── 4. Version-dependent 443 mode ─────────────────────────────────────────
  setGroup('4. nginx 1.18 self-signed, 1.19.4 ssl_reject_handshake');
  {
    const oldLayout = makeLayout('version-118', gen, platform);
    await setTestConfig(configMod, oldLayout);
    const fakeOld = fakeNginx({ version: 'nginx/1.18.0' });
    const oldResult = await catchAll.enableCatchAll({ deps: fakeOld.deps });
    const oldConf = fs.readFileSync(oldLayout.catchAllPath, 'utf8');
    const certDir = path.join(oldLayout.sslDir, '_easy-devops-catchall');
    const certPath = path.join(certDir, 'cert.pem');
    const keyPath = path.join(certDir, 'key.pem');
    check('nginx 1.18 enables in self_signed mode',
      oldResult.ok === true && oldResult.mode === 'self_signed');
    check('self_signed mode writes the certificate paths and returns 444',
      oldConf.includes(`ssl_certificate ${certPath.replace(/\\/g, '/')}`)
      && oldConf.includes(`ssl_certificate_key ${keyPath.replace(/\\/g, '/')}`)
      && oldConf.includes('return 444;') && !oldConf.includes('ssl_reject_handshake'));
    check('the self-signed certificate and key are generated once under sslDir',
      fs.existsSync(certPath) && fs.existsSync(keyPath)
      && fs.statSync(keyPath).size > 0);
    let parsed = null;
    try { parsed = new crypto.X509Certificate(fs.readFileSync(certPath, 'utf8')); } catch { parsed = null; }
    check('the generated certificate is a valid X.509 certificate',
      parsed !== null && /easy-devops-catchall\.invalid/i.test(parsed.subject)
      && parsed.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'))) === true);

    const statusOld = await catchAll.catchAllStatus({ deps: fakeOld.deps });
    check('catchAllStatus reports self_signed mode',
      statusOld.mode === 'self_signed' && statusOld.enabled === true);

    // Disable and re-enable: the certificate must not be regenerated.
    const beforeCert = fs.readFileSync(certPath, 'utf8');
    const beforeKey = fs.readFileSync(keyPath, 'utf8');
    await catchAll.disableCatchAll({ deps: fakeNginx({ version: 'nginx/1.18.0' }).deps });
    const fakeAgain = fakeNginx({ version: 'nginx/1.18.0' });
    const again = await catchAll.enableCatchAll({ deps: fakeAgain.deps });
    check('re-enabling on 1.18 reuses the certificate instead of generating a new one',
      again.ok === true && fs.readFileSync(certPath, 'utf8') === beforeCert
      && fs.readFileSync(keyPath, 'utf8') === beforeKey);

    const newLayout = makeLayout('version-1194', gen, platform);
    await setTestConfig(configMod, newLayout);
    const fakeNew = fakeNginx({ version: 'nginx/1.19.4' });
    const newResult = await catchAll.enableCatchAll({ deps: fakeNew.deps });
    const newConf = fs.readFileSync(newLayout.catchAllPath, 'utf8');
    check('nginx 1.19.4 enables ssl_reject_handshake without a certificate',
      newResult.ok === true && newResult.mode === 'reject_handshake'
      && newConf.includes('ssl_reject_handshake on;')
      && !newConf.includes('ssl_certificate')
      && !fs.existsSync(path.join(newLayout.sslDir, '_easy-devops-catchall', 'cert.pem')));
    const statusNew = await catchAll.catchAllStatus({ deps: fakeNew.deps });
    check('catchAllStatus reports reject_handshake mode on 1.19.4',
      statusNew.mode === 'reject_handshake' && statusNew.nginxVersion === 'nginx/1.19.4');
    // The log_format sits at http level at the top of the catch-all file
    // (conf.d is included inside http); nginx.conf never carries it.
    const firstServer = newConf.indexOf('server {');
    const formatAt = newConf.indexOf('log_format easy_devops_unknown');
    check('the catch-all declares its $host log_format in its own file, before any server block',
      formatAt >= 0 && firstServer > formatAt && newConf.includes('$host') && newConf.includes('access_log'));
    check('nginx.conf is never edited for the log format',
      !fs.readFileSync(newLayout.nginxConf, 'utf8').includes('log_format easy_devops_unknown'));
  }

  // ── 5. nginx -t and reload failures restore everything ────────────────────
  setGroup('5. nginx -t / reload failure rollback');
  {
    const layout = makeLayout('rollback-test', gen, platform);
    await setTestConfig(configMod, layout);
    const fake = fakeNginx({
      version: 'nginx/1.20.0',
      tests: [{ success: false, output: 'nginx: [emerg] unknown directive' }, { success: true, output: '' }],
    });
    const result = await catchAll.enableCatchAll({ deps: fake.deps });
    check('a failed nginx -t removes the catch-all and restores nginx.conf',
      result.ok === false && result.code === 'nginx_test_failed'
      && !fs.existsSync(layout.catchAllPath)
      && fs.readFileSync(layout.nginxConf, 'utf8') === layout.originalNginxConf);
    check('a failed enable leaves the setting unchanged and reports it restored',
      configMod.loadConfig().rejectUnknownDomains === false && result.restored === true);
    check('after a failed test the restored config is not reloaded (D.9)',
      fake.calls.test === 1 && fake.calls.reload === 0,
      `test=${fake.calls.test} reload=${fake.calls.reload}`);

    const reloadLayout = makeLayout('rollback-reload', gen, platform);
    await setTestConfig(configMod, reloadLayout);
    const fakeReload = fakeNginx({
      version: 'nginx/1.20.0',
      reloads: [{ success: false, output: 'reload failed' }],
    });
    const reloadFailed = await catchAll.enableCatchAll({ deps: fakeReload.deps });
    check('a failed reload keeps the tested catch-all and reports it pending (D.9)',
      reloadFailed.ok === false && reloadFailed.code === 'nginx_reload_failed'
      && fs.existsSync(reloadLayout.catchAllPath)
      && fs.readFileSync(reloadLayout.nginxConf, 'utf8').includes('conf.d')
      && reloadFailed.restored === false && reloadFailed.pendingApply?.reason === 'reload_failed'
      && configMod.loadConfig().rejectUnknownDomains === false);
    check('the catch-all keeps the tested file and one test/reload ran',
      fakeReload.calls.test === 1 && fakeReload.calls.reload === 1,
      `test=${fakeReload.calls.test} reload=${fakeReload.calls.reload}`);

    // disableCatchAll failure restores the file and keeps the setting.
    const disableLayout = makeLayout('rollback-disable', gen, platform);
    await setTestConfig(configMod, disableLayout, { rejectUnknownDomains: true });
    const fakeEnable = fakeNginx({ version: 'nginx/1.20.0' });
    await catchAll.enableCatchAll({ deps: fakeEnable.deps });
    const before = fs.readFileSync(disableLayout.catchAllPath, 'utf8');
    const fakeDisableFail = fakeNginx({
      version: 'nginx/1.20.0',
      tests: [{ success: false, output: 'test failed' }, { success: true, output: '' }],
    });
    const disableFailed = await catchAll.disableCatchAll({ deps: fakeDisableFail.deps });
    check('a failed disable puts the catch-all back byte for byte and keeps the setting on',
      disableFailed.ok === false && fs.existsSync(disableLayout.catchAllPath)
      && fs.readFileSync(disableLayout.catchAllPath, 'utf8') === before
      && configMod.loadConfig().rejectUnknownDomains === true);
  }

  // ── 6. ACME safety and Host routing ───────────────────────────────────────
  setGroup('6. ACME safety: managed Host selects its own server block');
  {
    const layout = makeLayout('acme-safety', gen, platform);
    await setTestConfig(configMod, layout);
    const fake = fakeNginx({ version: 'nginx/1.20.0' });
    const enabled = await catchAll.enableCatchAll({ deps: fake.deps });
    check('catch-all is enabled for the routing model', enabled.ok === true);

    const domain = {
      ...gen.DOMAIN_DEFAULTS,
      name: 'managed.example.com',
      port: 3000,
      ssl: { ...gen.DOMAIN_DEFAULTS.ssl, enabled: true, redirect: true },
      performance: { ...gen.DOMAIN_DEFAULTS.performance },
      security: { ...gen.DOMAIN_DEFAULTS.security },
      advanced: { ...gen.DOMAIN_DEFAULTS.advanced },
    };
    const domainConf = gen.buildConf(domain, layout.nginxDir, layout.sslDir, { acmeChallengePort: 8089 });
    fs.writeFileSync(path.join(layout.confDDir, 'managed.example.com.conf'), domainConf, 'utf8');
    const catchAllConf = fs.readFileSync(layout.catchAllPath, 'utf8');
    const blocks = modelBlocks(`${catchAllConf}\n${domainConf}`);

    for (const port of [80, 443]) {
      const selected = selectServer(blocks, 'managed.example.com', port);
      check(`port ${port}: Host managed.example.com selects the domain block, not the catch-all`,
        selected !== null && selected.serverNames.includes('managed.example.com')
        && !selected.serverNames.includes('_'));
      check(`port ${port}: the selected block keeps the ACME challenge location`,
        selected !== null && gen.hasChallengeLocation(selected.block));
      const unknown = selectServer(blocks, 'unknown.invalid', port);
      check(`port ${port}: an unknown Host falls to the catch-all default server`,
        unknown !== null && unknown.isDefault && unknown.serverNames.includes('_'));
    }
  }

  // ── 7. unknownHostsSeen ───────────────────────────────────────────────────
  setGroup('7. unknownHostsSeen parses $host logs, excludes managed domains');
  {
    const layout = makeLayout('unknown-hosts', gen, platform);
    await setTestConfig(configMod, layout);
    saveDomains([
      createDomain({ name: 'managed.example.com' }),
      createDomain({ name: 'www.managed.example.com' }),
    ]);

    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const earlier = new Date(now.getTime() - 60_000);
    const old = new Date(now.getTime() - 30 * 86_400_000);
    const logFile = path.join(layout.nginxDir, 'logs', 'easy-devops-unknown.log');
    assertInsideTestDataDir(logFile, 'write the fake access log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const lines = [
      `127.0.0.1 - - [${nginxTime(earlier)}] "GET / HTTP/1.1" 444 0 "-" "curl/8" host="unknown.example.com"`,
      `127.0.0.1 - - [${nginxTime(now)}] "GET /x HTTP/1.1" 444 0 "-" "curl/8" host="unknown.example.com"`,
      `127.0.0.1 - - [${nginxTime(now)}] "GET / HTTP/1.1" 444 0 "-" "curl/8" host="managed.example.com"`,
      `127.0.0.1 - - [${nginxTime(now)}] "GET / HTTP/1.1" 444 0 "-" "curl/8" host="WWW.MANAGED.EXAMPLE.COM"`,
      `127.0.0.1 - - [${nginxTime(now)}] "GET / HTTP/1.1" 444 0 "-" "curl/8" host="second.example.net"`,
      `127.0.0.1 - - [${nginxTime(old)}] "GET / HTTP/1.1" 444 0 "-" "curl/8" host="old.example.org"`,
      '127.0.0.1 - - [15/Dec/2026:10:00:00 +0000] "GET / HTTP/1.1" 200 0 "-" "curl/8"',
    ];
    fs.writeFileSync(logFile, `${lines.join('\n')}\n`, 'utf8');

    const seen = await catchAll.unknownHostsSeen({ days: 7, deps: { logPaths: [logFile] } });
    const byHost = new Map(seen.hosts.map((entry) => [entry.host, entry]));
    check('unknown host is counted across lines',
      byHost.get('unknown.example.com')?.count === 2, JSON.stringify(seen.hosts));
    check('another unknown host is listed too', byHost.get('second.example.net')?.count === 1);
    check('managed domain names are excluded',
      !byHost.has('managed.example.com') && !byHost.has('www.managed.example.com'));
    check('lines older than the window are excluded', !byHost.has('old.example.org'));
    check('lastSeen is the newest timestamp for the host',
      byHost.get('unknown.example.com')?.lastSeen === now.toISOString(),
      byHost.get('unknown.example.com')?.lastSeen);
    check('source names the log that was read and note is empty when hosts were found',
      seen.source.includes(logFile) && seen.note === '');

    let unreadableResult = null;
    let threw = false;
    try {
      unreadableResult = await catchAll.unknownHostsSeen({
        days: 7,
        deps: { logPaths: [path.join(layout.root, 'does-not-exist.log')] },
      });
    } catch { threw = true; }
    check('unreadable logs do not throw and return a note explaining why',
      threw === false && Array.isArray(unreadableResult?.hosts)
      && unreadableResult.hosts.length === 0
      && typeof unreadableResult.note === 'string'
      && unreadableResult.note.includes('log format does not record host names')
      && unreadableResult.note.length > 20);

    // A readable log with no host field is also explained, not guessed.
    const noHostLog = path.join(layout.nginxDir, 'logs', 'combined.log');
    fs.writeFileSync(noHostLog, '127.0.0.1 - - [15/Dec/2026:10:00:00 +0000] "GET / HTTP/1.1" 200 0 "-" "curl"\n', 'utf8');
    const noHosts = await catchAll.unknownHostsSeen({ days: 7, deps: { logPaths: [noHostLog] } });
    check('a log without a host field yields no hosts and says so in the note',
      noHosts.hosts.length === 0 && noHosts.note.includes('log format does not record host names'));

    saveDomains([]);
  }

  // ─── Summary ──────────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}   SKIP ${skipped}\n`);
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
