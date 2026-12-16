/**
 * Part D.3 — conflicting server names: warning parsing, load-order listing and
 * safe moving of a non-winning legacy duplicate to the backup folder.
 *
 * No real nginx is run: nginx -t and reload are injected fakes and every file
 * lives in the runner's temporary data directory.
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(name) {
  group = name;
  process.stdout.write(`\n── ${name}\n`);
}
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeDomain(gen, name) {
  return {
    ...gen.DOMAIN_DEFAULTS,
    name,
    port: 3000,
    ssl: { ...gen.DOMAIN_DEFAULTS.ssl, enabled: true, redirect: true },
    performance: { ...gen.DOMAIN_DEFAULTS.performance },
    security: { ...gen.DOMAIN_DEFAULTS.security },
    advanced: { ...gen.DOMAIN_DEFAULTS.advanced },
  };
}

function legacyConf(name, port = 443) {
  return [
    'server {',
    ` listen ${port}${port === 443 ? ' ssl' : ''};`,
    ` server_name ${name};`,
    ...(port === 443 ? [
      ' ssl_certificate /legacy/cert.pem;',
      ' ssl_certificate_key /legacy/key.pem;',
    ] : []),
    ' location / { return 200; }',
    '}',
    '',
  ].join('\n');
}

function fakeNginx({ testQueue = null, reloadQueue = null, now = new Date('2026-12-16T12:00:00Z') } = {}) {
  const calls = { test: 0, reload: 0 };
  const tests = testQueue ? [...testQueue] : null;
  const reloads = reloadQueue ? [...reloadQueue] : null;
  const deps = {
    domains: [],
    now,
    test: async () => {
      calls.test += 1;
      if (tests) return tests.length ? tests.shift() : { ok: true, output: 'syntax is ok' };
      return { ok: true, output: 'syntax is ok' };
    },
    reload: async () => {
      calls.reload += 1;
      if (reloads) return reloads.length ? reloads.shift() : { ok: true, output: '' };
      return { ok: true, output: '' };
    },
  };
  return { deps, calls };
}

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const conflicts = await import(srcUrl('core/nginx-conflicts.js'));

  // ── 1. parseServerNameConflicts ───────────────────────────────────────────
  setGroup('1. parseServerNameConflicts variants and dedupe');
  {
    const output = [
      'nginx: [warn] conflicting server name "example.com" on 0.0.0.0:443, ignored',
      'nginx: [warn] conflicting server name "example.com" on 0.0.0.0:443, ignored',
      'nginx: [warn] conflicting server name "www.example.com" on [::]:443, ignored',
      'nginx: [warn] conflicting server name "api.example.com" on 0.0.0.0:80, ignored',
      'nginx: [warn] conflicting server name "star.example.com" on *:443, ignored',
      'nginx: [warn] some unrelated warning',
    ].join('\n');
    const parsed = conflicts.parseServerNameConflicts(output);
    const byName = new Map(parsed.map((entry) => [entry.name, entry]));
    check('duplicate warning lines are deduped', parsed.length === 4, `${parsed.length}`);
    check('0.0.0.0:443 parses port 443',
      byName.get('example.com')?.address === '0.0.0.0:443'
      && byName.get('example.com')?.port === 443);
    check('[::]:443 parses port 443',
      byName.get('www.example.com')?.address === '[::]:443'
      && byName.get('www.example.com')?.port === 443);
    check('0.0.0.0:80 parses port 80',
      byName.get('api.example.com')?.address === '0.0.0.0:80'
      && byName.get('api.example.com')?.port === 80);
    check('*:443 parses port 443',
      byName.get('star.example.com')?.address === '*:443'
      && byName.get('star.example.com')?.port === 443);
    check('garbage yields an empty list',
      Array.isArray(conflicts.parseServerNameConflicts(null))
      && conflicts.parseServerNameConflicts(null).length === 0);
  }

  const makeConflictLayout = (label) => {
    const root = scratch(label);
    const nginxDir = path.join(root, 'nginx');
    const sslDir = path.join(root, 'ssl');
    const confDir = gen.getConfDDir(nginxDir);
    assertInsideTestDataDir(confDir, 'create conf.d');
    fs.mkdirSync(confDir, { recursive: true });
    fs.mkdirSync(sslDir, { recursive: true });
    const nginxConf = path.join(path.dirname(confDir), 'nginx.conf');
    fs.writeFileSync(nginxConf, [
      'worker_processes 1;',
      'events { worker_connections 64; }',
      'http {',
      ` include "${path.join(confDir, '*.conf').replace(/\\/g, '/')}";`,
      '}',
      '',
    ].join('\n'), 'utf8');

    const domain = makeDomain(gen, 'example.com');
    const aBody = gen.withManagedHeader(
      gen.buildConf(domain, nginxDir, sslDir, { acmeChallengePort: 8089 }),
    );
    const bBody = legacyConf('example.com', 443);
    const aFile = path.join(confDir, 'a.conf');
    const bFile = path.join(confDir, 'b.conf');
    fs.writeFileSync(aFile, Buffer.from(aBody, 'utf8'));
    fs.writeFileSync(bFile, Buffer.from(bBody, 'utf8'));
    return {
      root,
      nginxDir,
      sslDir,
      confDir,
      nginxConf,
      aFile,
      bFile,
      aBytes: fs.readFileSync(aFile),
      bBytes: fs.readFileSync(bFile),
      config: { nginxDir, sslDir, acmeChallengePort: 8089 },
    };
  };

  // ── 2. listServerNameConflicts ────────────────────────────────────────────
  setGroup('2. listServerNameConflicts: load order, used/duplicate and managed/legacy');
  {
    const layout = makeConflictLayout('d3-list');
    const listed = await conflicts.listServerNameConflicts({
      nginxDir: layout.nginxDir,
      config: layout.config,
      names: ['example.com'],
      deps: { domains: [] },
    });
    const conflict = listed.conflicts.find((entry) => entry.name === 'example.com' && entry.port === 443);
    check('one conflict is found for example.com on 443',
      listed.conflicts.length === 1 && Boolean(conflict)
      && conflict.definitions.length === 2,
      JSON.stringify(listed.conflicts.map((entry) => ({ name: entry.name, port: entry.port }))));
    const [usedDef, dupDef] = conflict?.definitions ?? [];
    check('conf.d/a.conf is the used definition and is managed',
      usedDef?.file === layout.aFile && usedDef?.used === true
      && usedDef?.managed === true && usedDef?.legacy === false && usedDef?.line > 0,
      JSON.stringify(usedDef));
    check('conf.d/b.conf is the duplicate and is legacy',
      dupDef?.file === layout.bFile && dupDef?.used === false
      && dupDef?.managed === false && dupDef?.legacy === true && dupDef?.line > 0,
      JSON.stringify(dupDef));
    check('usedFile is a.conf and duplicates lists b.conf',
      conflict?.usedFile === layout.aFile
      && conflict?.duplicates?.length === 1
      && conflict.duplicates[0].file === layout.bFile);
  }

  {
    const root = scratch('d3-nginx-conf-order');
    const nginxDir = path.join(root, 'nginx');
    const confDir = gen.getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    const nginxConf = path.join(path.dirname(confDir), 'nginx.conf');
    fs.writeFileSync(nginxConf, [
      'worker_processes 1;',
      'events { worker_connections 64; }',
      'http {',
      ' server {',
      '  listen 80;',
      '  server_name order.example.com;',
      '  location / { return 200; }',
      ' }',
      '}',
      '',
    ].join('\n'), 'utf8');
    const confFile = path.join(confDir, 'order.conf');
    fs.writeFileSync(confFile, legacyConf('order.example.com', 80), 'utf8');
    const listed = await conflicts.listServerNameConflicts({
      nginxDir,
      config: { nginxDir, sslDir: path.join(root, 'ssl') },
      names: ['order.example.com'],
      deps: { domains: [] },
    });
    const conflict = listed.conflicts[0];
    check('nginx.conf server blocks are loaded before conf.d/*.conf',
      conflict?.port === 80 && conflict.usedFile === nginxConf
      && conflict.definitions[0].used === true
      && conflict.definitions[1].file === confFile
      && conflict.definitions[1].used === false,
      JSON.stringify(conflict?.definitions?.map((d) => ({ file: d.file, used: d.used }))));
  }

  {
    const root = scratch('d3-wildcard');
    const nginxDir = path.join(root, 'nginx');
    const confDir = gen.getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    const nginxConf = path.join(path.dirname(confDir), 'nginx.conf');
    fs.writeFileSync(nginxConf, 'worker_processes 1;\nevents {}\nhttp {}\n', 'utf8');
    const w1 = path.join(confDir, 'w1.conf');
    const w2 = path.join(confDir, 'w2.conf');
    fs.writeFileSync(w1, legacyConf('*.wild.example', 443), 'utf8');
    fs.writeFileSync(w2, legacyConf('*.wild.example', 443), 'utf8');
    const listed = await conflicts.listServerNameConflicts({
      nginxDir,
      config: { nginxDir, sslDir: path.join(root, 'ssl') },
      names: ['app.wild.example'],
      deps: { domains: [] },
    });
    const conflict = listed.conflicts.find((entry) => entry.name === 'app.wild.example' && entry.port === 443);
    check('a wildcard *.wild.example matches when asked by name app.wild.example',
      Boolean(conflict) && conflict.definitions.length === 2
      && conflict.definitions[0].file === w1
      && conflict.definitions[1].file === w2
      && conflict.definitions[0].used === true && conflict.definitions[1].used === false);
  }

  // ── 3. moveLegacyConflict refusals and preview ────────────────────────────
  setGroup('3. moveLegacyConflict: confirm:false, used definition, not legacy');
  {
    const layout = makeConflictLayout('d3-preview');
    const fake = fakeNginx();
    const preview = await conflicts.moveLegacyConflict({
      name: 'example.com',
      file: layout.bFile,
      confirm: false,
      nginxDir: layout.nginxDir,
      deps: fake.deps,
    });
    check('confirm:false returns needs_confirmation with the exact message and a fix',
      preview.ok === false && preview.code === 'needs_confirmation'
      && preview.message === `Move ${layout.bFile} to the Easy DevOps backup folder? nginx will be tested and reloaded.`
      && typeof preview.fix === 'string' && preview.fix.length > 0,
      JSON.stringify(preview));
    check('confirm:false writes nothing and does not test or reload',
      fs.existsSync(layout.bFile)
      && fs.readFileSync(layout.bFile).equals(layout.bBytes)
      && fs.readFileSync(layout.aFile).equals(layout.aBytes)
      && !fs.existsSync(path.join(layout.nginxDir, 'conf', 'easy-devops-backup'))
      && fake.calls.test === 0 && fake.calls.reload === 0);

    const usedRefusal = await conflicts.moveLegacyConflict({
      name: 'example.com',
      file: layout.aFile,
      confirm: true,
      nginxDir: layout.nginxDir,
      deps: fake.deps,
    });
    check('the used definition is refused with used_definition and nothing changes',
      usedRefusal.ok === false && usedRefusal.code === 'used_definition'
      && typeof usedRefusal.error === 'string'
      && fs.readFileSync(layout.aFile).equals(layout.aBytes)
      && fs.readFileSync(layout.bFile).equals(layout.bBytes)
      && fake.calls.test === 0 && fake.calls.reload === 0);

    const missing = await conflicts.moveLegacyConflict({
      name: 'absent.example.com',
      file: layout.bFile,
      confirm: true,
      nginxDir: layout.nginxDir,
      deps: fake.deps,
    });
    check('an unknown name/file is refused with not_found',
      missing.ok === false && missing.code === 'not_found');
  }

  {
    const root = scratch('d3-managed-dup');
    const nginxDir = path.join(root, 'nginx');
    const sslDir = path.join(root, 'ssl');
    const confDir = gen.getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    fs.writeFileSync(
      path.join(path.dirname(confDir), 'nginx.conf'),
      'worker_processes 1;\nevents {}\nhttp {}\n',
      'utf8',
    );
    const domain = makeDomain(gen, 'example.com');
    const managed = gen.withManagedHeader(gen.buildConf(domain, nginxDir, sslDir, { acmeChallengePort: 8089 }));
    const aFile = path.join(confDir, 'managed-a.conf');
    const bFile = path.join(confDir, 'managed-b.conf');
    fs.writeFileSync(aFile, managed, 'utf8');
    fs.writeFileSync(bFile, managed, 'utf8');
    const fake = fakeNginx();
    const refusal = await conflicts.moveLegacyConflict({
      name: 'example.com',
      file: bFile,
      confirm: true,
      nginxDir,
      deps: fake.deps,
    });
    check('a managed duplicate is refused with not_legacy and is not moved',
      refusal.ok === false && refusal.code === 'not_legacy'
      && fs.existsSync(bFile) && fake.calls.test === 0 && fake.calls.reload === 0,
      JSON.stringify(refusal));
  }

  // ── 4. confirm:true moves to backup, tests and reloads ────────────────────
  setGroup('4. moveLegacyConflict confirm:true moves, tests and reloads');
  {
    const layout = makeConflictLayout('d3-move');
    const fake = fakeNginx({
      testQueue: [{
        ok: true,
        output: 'nginx: [warn] leftover warning here\nnginx: the configuration file syntax is ok',
      }],
    });
    const moved = await conflicts.moveLegacyConflict({
      name: 'example.com',
      file: layout.bFile,
      confirm: true,
      nginxDir: layout.nginxDir,
      deps: fake.deps,
    });
    const expected = path.join(layout.nginxDir, 'conf', 'easy-devops-backup', '2026-12-16', 'b.conf');
    check('the legacy duplicate is moved to conf/easy-devops-backup/<date>/b.conf',
      moved.ok === true && moved.movedTo === expected && moved.reloaded === true,
      JSON.stringify(moved));
    check('the moved file is gone from conf.d and its bytes are kept in the backup',
      !fs.existsSync(layout.bFile) && fs.existsSync(expected)
      && fs.readFileSync(expected).equals(layout.bBytes));
    check('the winning managed config is untouched',
      fs.readFileSync(layout.aFile).equals(layout.aBytes));
    check('the test warning is returned in warnings',
      Array.isArray(moved.warnings) && moved.warnings.length === 1
      && /leftover warning/.test(moved.warnings[0])
      && fake.calls.test === 1 && fake.calls.reload === 1,
      JSON.stringify({ warnings: moved.warnings, calls: fake.calls }));
  }

  {
    const layout = makeConflictLayout('d3-collision');
    const backupDir = path.join(layout.nginxDir, 'conf', 'easy-devops-backup', '2026-12-16');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'b.conf'), 'older backup bytes\n', 'utf8');
    const fake = fakeNginx();
    const moved = await conflicts.moveLegacyConflict({
      name: 'example.com',
      file: layout.bFile,
      confirm: true,
      nginxDir: layout.nginxDir,
      deps: fake.deps,
    });
    const expected = path.join(backupDir, 'b-2.conf');
    check('a name collision writes b-2.conf and keeps the older backup',
      moved.ok === true && moved.movedTo === expected
      && fs.existsSync(expected) && fs.readFileSync(expected).equals(layout.bBytes)
      && fs.readFileSync(path.join(backupDir, 'b.conf'), 'utf8') === 'older backup bytes\n'
      && !fs.existsSync(layout.bFile),
      JSON.stringify({ ok: moved.ok, movedTo: moved.movedTo }));
  }

  // ── 5. Failure rollback ───────────────────────────────────────────────────
  setGroup('5. Failed test or reload restores the file byte for byte');
  {
    const layout = makeConflictLayout('d3-testfail');
    const fake = fakeNginx({
      testQueue: [
        { ok: false, output: 'nginx: [emerg] simulated test failure' },
        { ok: true, output: 'syntax is ok' },
      ],
    });
    const failed = await conflicts.moveLegacyConflict({
      name: 'example.com',
      file: layout.bFile,
      confirm: true,
      nginxDir: layout.nginxDir,
      deps: fake.deps,
    });
    check('a failed nginx -t returns ok:false, restored:true and the error',
      failed.ok === false && failed.restored === true
      && /simulated test failure/.test(failed.error ?? ''),
      JSON.stringify(failed));
    check('the duplicate is restored byte-exact and the managed file is untouched',
      fs.existsSync(layout.bFile) && fs.readFileSync(layout.bFile).equals(layout.bBytes)
      && fs.readFileSync(layout.aFile).equals(layout.aBytes));
    check('nginx -t was run again after restoring and nginx was not reloaded',
      fake.calls.test === 2 && fake.calls.reload === 0,
      JSON.stringify(fake.calls));
  }

  {
    const layout = makeConflictLayout('d3-reloadfail');
    const fake = fakeNginx({
      reloadQueue: [
        { ok: false, output: 'simulated reload failure' },
        { ok: true, output: '' },
      ],
    });
    const failed = await conflicts.moveLegacyConflict({
      name: 'example.com',
      file: layout.bFile,
      confirm: true,
      nginxDir: layout.nginxDir,
      deps: fake.deps,
    });
    check('a failed reload returns ok:false, restored:true and the reload error',
      failed.ok === false && failed.restored === true
      && /simulated reload failure/.test(failed.error ?? ''),
      JSON.stringify(failed));
    check('the duplicate is restored byte-exact after a failed reload',
      fs.existsSync(layout.bFile) && fs.readFileSync(layout.bFile).equals(layout.bBytes)
      && fs.readFileSync(layout.aFile).equals(layout.aBytes));
    check('nginx -t was run again after restoring following the failed reload',
      fake.calls.test === 2 && fake.calls.reload === 1,
      JSON.stringify(fake.calls));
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

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
