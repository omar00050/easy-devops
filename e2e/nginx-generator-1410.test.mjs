/**
 * Tests for the 1.4.10 nginx config generator changes (contract Parts B, C, G.4):
 *  - legacy149 reproduces the pinned 1.4.9 fixtures exactly;
 *  - every port-443 block gains the ACME challenge location, port-80 unchanged;
 *  - managed header/hash, confStatus, insertChallengeLocation, catch-all config,
 *    default_server detection, server selection model and textDiff.
 *
 * Run with:  npm run test:e2e -- nginx-generator-1410
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SELF = fileURLToPath(import.meta.url);
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'nginx-1.4.9');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const MARKER = '@@NGINX1410@@';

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

function makeDomain(gen, overrides = {}) {
  return {
    ...gen.DOMAIN_DEFAULTS,
    name: 'example.com',
    port: 3000,
    ...overrides,
    ssl: { ...gen.DOMAIN_DEFAULTS.ssl, ...(overrides.ssl ?? {}) },
    performance: { ...gen.DOMAIN_DEFAULTS.performance, ...(overrides.performance ?? {}) },
    security: { ...gen.DOMAIN_DEFAULTS.security, ...(overrides.security ?? {}) },
    advanced: { ...gen.DOMAIN_DEFAULTS.advanced, ...(overrides.advanced ?? {}) },
  };
}

function serverBlocks(conf) {
  return conf.split(/\r?\n(?=server \{)/).filter((b) => b.trim().startsWith('server {'));
}

function blockListensPort(block, port) {
  return new RegExp(`^\\s*listen\\s+${port}(?:\\s|;)`, 'm').test(block);
}

// ─── Fixture checks (run under the fixture's platform) ───────────────────────

async function runFixtureChecks(gen) {
  const fixtures = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'cases.json'), 'utf8'));
  const out = [];
  const add = (label, passed, detail = '') => out.push({ label, passed: Boolean(passed), detail });

  for (const c of fixtures.cases) {
    const fixture = fs.readFileSync(path.join(FIXTURE_DIR, `${c.id}.conf`), 'utf8');
    const legacy = gen.buildConf(c.domain, c.nginxDir, c.sslDir, { ...c.options, legacy149: true });
    add(`${c.id}: legacy149 equals the 1.4.9 fixture`, legacy === fixture);

    const neu = gen.buildConf(c.domain, c.nginxDir, c.sslDir, c.options);
    const newBlocks = serverBlocks(neu);
    const oldBlocks = serverBlocks(fixture);
    const new80 = newBlocks.filter((b) => blockListensPort(b, 80));
    const old80 = oldBlocks.filter((b) => blockListensPort(b, 80));
    add(`${c.id}: port-80 blocks unchanged`,
      new80.length === old80.length && new80.every((b, i) => b === old80[i]),
      `${new80.length}/${old80.length}`);
    add(`${c.id}: every port-80 block keeps the challenge location`,
      new80.length === 0 || new80.every((b) => gen.hasChallengeLocation(b)),
      `${new80.length} block(s)`);

    const new443 = newBlocks.filter((b) => blockListensPort(b, 443));
    const sslOn = c.domain?.ssl?.enabled === true;
    add(`${c.id}: ${sslOn ? 'every port-443 block has the challenge location' : 'no port-443 block when SSL is off'}`,
      sslOn ? new443.length > 0 && new443.every((b) => gen.hasChallengeLocation(b)) : new443.length === 0,
      `${new443.length} block(s)`);
    if (sslOn) {
      add(`${c.id}: challenge location precedes the other 443 locations`,
        new443.every((b) => {
          const at = b.indexOf('location ^~ /.well-known/acme-challenge/');
          const socket = b.indexOf('location ^~ /socket.io/');
          const root = b.indexOf('location / {');
          return at >= 0 && (socket === -1 || at < socket) && (root === -1 || at < root);
        }));
    }
  }

  const legacyCase = fixtures.cases.find((c) => c.id === 'ssl-redirect');
  const legacyText = fs.readFileSync(path.join(FIXTURE_DIR, 'ssl-redirect.conf'), 'utf8');
  const statusOf = (text) => gen.confStatus(text, {
    domain: legacyCase.domain,
    nginxDir: legacyCase.nginxDir,
    sslDir: legacyCase.sslDir,
    options: legacyCase.options,
  });
  add('confStatus: unmodified 1.4.9 fixture is managed', statusOf(legacyText).status === 'managed');
  const handEdited = legacyText.replace('client_max_body_size 10m;', 'client_max_body_size 20m;');
  add('confStatus: a hand change to the legacy fixture is hand-edited',
    handEdited !== legacyText && statusOf(handEdited).status === 'hand-edited');
  return out;
}

async function fixtureChild(platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const checks = await runFixtureChecks(gen);
  process.stdout.write(MARKER + JSON.stringify(checks));
  process.exit(0);
}

function runFixtureChild(platform) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SELF], {
      cwd: ROOT,
      env: {
        ...process.env,
        EZ_NGINX_FIXTURE_CHILD: '1',
        EZ_NGINX_FIXTURE_PLATFORM: platform,
        EZ_TEST: '1',
        EASY_DEVOPS_DATA_DIR: process.env.EASY_DEVOPS_DATA_DIR,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      const at = stdout.indexOf(MARKER);
      if (at === -1) {
        reject(new Error(`fixture child produced no results (exit ${code})\n${stdout}\n${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.slice(at + MARKER.length)));
      } catch (err) {
        reject(new Error(`fixture child returned invalid JSON: ${err.message}\n${stdout}`));
      }
    });
  });
}

// ─── Server-selection model ──────────────────────────────────────────────────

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

function makeSelfSigned(certPath, keyPath) {
  const require = createRequire(import.meta.url);
  const forge = require('node-forge');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 30 * 86_400_000);
  const subject = [{ name: 'commonName', value: 'catchall.invalid' }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  fs.writeFileSync(certPath, forge.pki.certificateToPem(cert));
  fs.writeFileSync(keyPath, privateKey);
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const diff = await import(srcUrl('core/textDiff.js'));

  // ── 1. Fixtures pinned to 1.4.9 ───────────────────────────────────────────
  setGroup('1. 1.4.9 fixtures and legacy149');
  {
    const fixturesMeta = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'cases.json'), 'utf8'));
    const checks = process.platform === fixturesMeta.platform
      ? await runFixtureChecks(gen)
      : await runFixtureChild(fixturesMeta.platform);
    for (const c of checks) check(c.label, c.passed, c.detail);
  }

  // ── 2. Header and confStatus ──────────────────────────────────────────────
  setGroup('2. Managed header and confStatus');
  {
    const nginxDir = path.join(TEST_DATA_DIR, 'scratch', 'header-nginx');
    const sslDir = path.join(TEST_DATA_DIR, 'scratch', 'header-ssl');
    assertInsideTestDataDir(nginxDir, 'create the test nginx directory');
    assertInsideTestDataDir(sslDir, 'create the test ssl directory');
    fs.mkdirSync(nginxDir, { recursive: true });
    fs.mkdirSync(sslDir, { recursive: true });

    const domain = makeDomain(gen, {
      name: 'header.example.com',
      ssl: { enabled: true, redirect: true },
    });
    const options = { acmeChallengePort: 8089 };
    const body = gen.buildConf(domain, nginxDir, sslDir, options);
    const expectedHash = crypto.createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16);

    check('MANAGED_HEADER_PREFIX is the contract text',
      gen.MANAGED_HEADER_PREFIX === '# Managed by Easy DevOps. sha256:',
      gen.MANAGED_HEADER_PREFIX);
    const managed = gen.withManagedHeader(body);
    check('withManagedHeader adds the prefix and first 16 hex of sha256(body)',
      managed === `${gen.MANAGED_HEADER_PREFIX}${expectedHash}\n${body}`);
    check('buildConf returns the body without the header',
      !body.startsWith(gen.MANAGED_HEADER_PREFIX));

    const statusOf = (text) => gen.confStatus(text, { domain, nginxDir, sslDir, options });
    check('confStatus: matching managed header is managed', statusOf(managed).status === 'managed');
    const flipped = `${gen.MANAGED_HEADER_PREFIX}${expectedHash[0] === '0' ? '1' : '0'}${expectedHash.slice(1)}\n${body}`;
    check('confStatus: tampered header hash is hand-edited', statusOf(flipped).status === 'hand-edited');
    check('confStatus: changed body under a valid header is hand-edited',
      statusOf(managed + '\n# manual edit\n').status === 'hand-edited');
    check('confStatus: unmodified legacy149 body without a header is managed',
      statusOf(gen.buildConf(domain, nginxDir, sslDir, { ...options, legacy149: true })).status === 'managed');
    check('confStatus: unmodified current body without a header is managed',
      statusOf(body).status === 'managed');

    const garbageInputs = [null, undefined, '', 'not a config {{{', 42, {}, `${gen.MANAGED_HEADER_PREFIX}zzzz\nbody`];
    let neverThrows = true;
    let allHandEdited = true;
    for (const garbage of garbageInputs) {
      try {
        const result = gen.confStatus(garbage, { domain, nginxDir, sslDir, options });
        if (result.status !== 'hand-edited' || typeof result.reason !== 'string') allHandEdited = false;
      } catch {
        neverThrows = false;
      }
    }
    check('confStatus: garbage never throws and is hand-edited', neverThrows && allHandEdited);

    // generateConf writes the header into the file.
    const { loadConfig, saveConfig } = await import(srcUrl('core/config.js'));
    saveConfig({
      ...loadConfig(),
      nginxDir,
      sslDir,
      acmeChallengePort: 8089,
      deployHook: { enabled: false, port: 6445, bind: '127.0.0.1', domain: null },
    });
    const confPath = await gen.generateConf(structuredClone(domain));
    const written = fs.readFileSync(confPath, 'utf8');
    const expectedBody = gen.buildConf(domain, nginxDir, sslDir, options);
    check('generateConf writes withManagedHeader(buildConf(...))',
      written === gen.withManagedHeader(expectedBody));
    const legacyPath = await gen.generateConf({ ...structuredClone(domain), name: 'legacy.example.com' }, { legacy149: true });
    const legacyWritten = fs.readFileSync(legacyPath, 'utf8');
    check('generateConf with legacy149 writes the 1.4.9 text with no header',
      !legacyWritten.startsWith(gen.MANAGED_HEADER_PREFIX)
      && legacyWritten === gen.buildConf(
        { ...domain, name: 'legacy.example.com' }, nginxDir, sslDir, { ...options, legacy149: true },
      ));
  }

  // ── 3. Textual challenge insertion ────────────────────────────────────────
  setGroup('3. insertChallengeLocation on a hand-edited file');
  {
    const lines = [
      'http {',
      ' # server { server_name target.example.com; }',
      ' server {',
      '  listen 80;',
      '  server_name target.example.com www.target.example.com;',
      '  # location ^~ /.well-known/acme-challenge/ {',
      '  location / {',
      '   if ($host) {',
      '    return 301 https://target.example.com$request_uri;',
      '   }',
      '  }',
      ' }',
      '',
      ' server {',
      '  listen 443 ssl;',
      '  server_name target.example.com;',
      '  location ^~ /.well-known/acme-challenge/ {',
      '   proxy_pass http://127.0.0.1:8089;',
      '  }',
      '  location / { return 200; }',
      ' }',
      '',
      ' server {',
      '  server_name other.example.com;',
      '  location / { return 200; }',
      ' }',
      '}',
      '',
    ];

    for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
      const original = lines.join(eol);
      const res = gen.insertChallengeLocation(original, ['target.example.com'], 8089);
      const challenge = gen.buildChallengeLocation(8089).split('\n').join(eol);
      const marker = ` server {${eol}  listen 80;`;
      const at = original.indexOf(marker);
      const insertAt = at + ` server {${eol}`.length;
      const expected = original.slice(0, insertAt) + challenge + eol + original.slice(insertAt);
      check(`${label}: only the matching block without a challenge gets the location`,
        res.changed === true && res.blocks === 1 && res.text === expected);
      const actualLocations = res.text.split(/\r?\n/)
        .filter((l) => /^\s*location \^~ \/\.well-known\/acme-challenge\//.test(l)).length;
      check(`${label}: existing challenge location is not duplicated`, actualLocations === 2,
        `${actualLocations} location(s)`);
      check(`${label}: other blocks are byte-identical`,
        res.text.includes(` server_name other.example.com;${eol}  location / { return 200; }`));
      if (eol === '\r\n') {
        check('CRLF: no bare LF was introduced', !/[^\r]\n/.test(res.text));
        check('CRLF: no bare CR was introduced', !/\r(?!\n)/.test(res.text));
      }
      const again = gen.insertChallengeLocation(res.text, ['target.example.com'], 8089);
      check(`${label}: a second call changes nothing`,
        again.changed === false && again.blocks === 0 && again.text === res.text);
    }

    const original = lines.join('\n');
    const two = gen.insertChallengeLocation(original, ['target.example.com', 'other.example.com'], 8089);
    const otherAt = two.text.indexOf('server_name other.example.com;');
    const otherBlock = two.text.slice(two.text.lastIndexOf('server {', otherAt));
    check('a names array inserts into each matching block that lacks it',
      two.changed === true && two.blocks === 2
      && otherBlock.includes('location ^~ /.well-known/acme-challenge/ {'));
  }

  // ── 4. Catch-all config, version and default_server detection ─────────────
  setGroup('4. Catch-all config and helpers');
  {
    const logPath = '/var/log/nginx/easy-devops-unknown.log';
    check('CATCHALL_FILENAME is the contract name',
      gen.CATCHALL_FILENAME === '00-easy-devops-catchall.conf');

    const reject = gen.buildCatchAllConf({ rejectHandshake: true, logPath });
    check('catch-all (rejectHandshake): port 80 default server returns 444',
      reject.conf.includes('listen 80 default_server;')
      && reject.conf.includes('listen [::]:80 default_server;')
      && reject.conf.includes('server_name _;')
      && reject.conf.includes('return 444;'));
    check('catch-all (rejectHandshake): port 443 has ssl_reject_handshake and no certificate',
      reject.conf.includes('listen 443 ssl default_server;')
      && reject.conf.includes('listen [::]:443 ssl default_server;')
      && reject.conf.includes('ssl_reject_handshake on;')
      && !reject.conf.includes('ssl_certificate'));
    check('catch-all logs with the format name and declares log_format at http level',
      reject.conf.includes(`access_log ${logPath} easy_devops_unknown;`)
      && reject.httpLevel.includes('log_format easy_devops_unknown')
      && reject.httpLevel.includes('$host')
      && !reject.conf.includes('log_format '));

    const certPath = '/etc/easy-devops/ssl/_easy-devops-catchall/cert.pem';
    const keyPath = '/etc/easy-devops/ssl/_easy-devops-catchall/key.pem';
    const certs = gen.buildCatchAllConf({ rejectHandshake: false, certPath, keyPath, logPath, ipv6: false });
    check('catch-all (certificate mode): serves a certificate and returns 444',
      certs.conf.includes(`ssl_certificate ${certPath};`)
      && certs.conf.includes(`ssl_certificate_key ${keyPath};`)
      && certs.conf.includes('return 444;')
      && !certs.conf.includes('ssl_reject_handshake'));
    check('catch-all ipv6=false omits IPv6 listens', !certs.conf.includes('[::]'));
    let missingCertThrows = false;
    try {
      gen.buildCatchAllConf({ rejectHandshake: false, logPath });
    } catch (err) {
      missingCertThrows = /certPath and keyPath/.test(err.message);
    }
    check('catch-all without a cert fails with what to do next', missingCertThrows);

    const versions = [
      ['1.19.3', false], ['1.19.4', true], ['1.25.0', true], ['1.19.10', true],
      ['nginx version: nginx/1.18.0', false], ['nginx/1.20.1', true],
      ['garbage', false], ['', false], [null, false], [undefined, false],
    ];
    check('nginxSupportsRejectHandshake compares >= 1.19.4 and refuses garbage',
      versions.every(([v, wanted]) => gen.nginxSupportsRejectHandshake(v) === wanted));
  }

  // ── 5. findDefaultServers ─────────────────────────────────────────────────
  setGroup('5. findDefaultServers ignores comments');
  {
    const text = [
      '# listen 80 default_server;',
      'http {',
      '  server {',
      '    listen 80;',
      '    # listen 443 ssl default_server;',
      '    listen 127.0.0.1:8080 default_server;',
      '    listen [::]:443 ssl default_server;',
      '  }',
      '}',
      '',
    ].join('\n');
    const found = gen.findDefaultServers(text);
    check('finds only uncommented default_server directives with port and line',
      found.length === 2 && found[0].port === 8080 && found[0].line === 6
      && found[1].port === 443 && found[1].line === 7,
      JSON.stringify(found));
    check('findDefaultServers tolerates garbage', gen.findDefaultServers(null).length === 0);
  }

  // ── 6. Server selection model ─────────────────────────────────────────────
  setGroup('6. ACME request routing model: domain block wins, not catch-all');
  {
    const domain = makeDomain(gen, {
      name: 'managed.example.com',
      ssl: { enabled: true, redirect: true },
    });
    const domainConf = gen.buildConf(domain, '/etc/nginx', '/etc/easy-devops/ssl', { acmeChallengePort: 8089 });
    const catchAll = gen.buildCatchAllConf({ rejectHandshake: true, logPath: '/var/log/nginx/unknown.log' });
    const blocks = modelBlocks(`${catchAll.conf}\n${domainConf}`);
    const catchAllBlocks = modelBlocks(catchAll.conf);

    for (const port of [80, 443]) {
      const selected = selectServer(blocks, 'managed.example.com', port);
      check(`port ${port}: Host managed.example.com selects that domain's block`,
        selected !== null
        && selected.serverNames.includes('managed.example.com')
        && !selected.serverNames.includes('_')
        && selected.block !== catchAllBlocks[0]?.block
        && selected.block !== catchAllBlocks[1]?.block);
      check(`port ${port}: selected domain block routes the ACME challenge`,
        selected !== null && gen.hasChallengeLocation(selected.block));
    }
    for (const port of [80, 443]) {
      const unknown = selectServer(blocks, 'unknown.invalid', port);
      check(`port ${port}: an unknown Host falls to the catch-all default server`,
        unknown !== null && unknown.isDefault && unknown.serverNames.includes('_'));
    }
  }

  // ── 7. unifiedDiff ────────────────────────────────────────────────────────
  setGroup('7. unifiedDiff basics');
  {
    check('identical texts produce an empty diff', diff.unifiedDiff('a\nb\n', 'a\nb\n') === '');
    const changed = diff.unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', { oldName: 'old.conf', newName: 'new.conf' });
    check('a changed line has headers, hunk header, -old and +new',
      changed.includes('--- old.conf') && changed.includes('+++ new.conf')
      && /@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(changed)
      && changed.includes('\n-b\n') && changed.includes('\n+B\n') && changed.includes('\n a\n'));

    const added = diff.unifiedDiff('', 'x\ny\n', { oldName: 'empty', newName: 'file' });
    check('empty old file shows only additions',
      added.includes('@@ -0,0 +1,2 @@') && added.includes('\n+x\n+y\n') && !added.includes('\n-'));
    const removed = diff.unifiedDiff('x\ny\n', '', { oldName: 'file', newName: 'empty' });
    const removedContent = removed.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    check('empty new file shows only deletions',
      removed.includes('@@ -1,2 +0,0 @@') && removed.includes('\n-x\n-y\n') && removedContent.length === 0);

    const crlfSame = diff.unifiedDiff('a\r\nb\r\n', 'a\r\nb\r\n');
    const crlfChanged = diff.unifiedDiff('a\r\nb\r\n', 'a\r\nc\r\n');
    check('CRLF files diff cleanly without carrying \\r into lines',
      crlfSame === '' && crlfChanged.includes('-b') && crlfChanged.includes('+c') && !crlfChanged.includes('\r'));

    let tooBigMessage = '';
    try {
      diff.unifiedDiff('a'.repeat(1024 * 1024 + 1), 'b', { oldName: 'big' });
    } catch (err) {
      tooBigMessage = err.message;
    }
    check('input above 1 MB throws a clear error',
      /1 MB/.test(tooBigMessage) && /oldText/.test(tooBigMessage), tooBigMessage.slice(0, 80));
  }

  // ── 8. nginx -t when an nginx binary exists ───────────────────────────────
  setGroup('8. nginx -t on a generated tree');
  {
    const probe = spawnSync('nginx', ['-v'], { encoding: 'utf8', windowsHide: true });
    if (probe.error || (probe.status !== 0 && !probe.stderr && !probe.stdout)) {
      skip('nginx -t on a generated tree', 'no nginx binary on PATH');
    } else {
      const version = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
      const supportsReject = gen.nginxSupportsRejectHandshake(version);
      const prefix = path.join(TEST_DATA_DIR, 'scratch', `nginx-t-${Date.now()}`);
      assertInsideTestDataDir(prefix, 'create the nginx -t prefix');
      const confDir = path.join(prefix, 'conf');
      const confD = path.join(prefix, 'conf.d');
      const logsDir = path.join(prefix, 'logs');
      const sslDir = path.join(prefix, 'ssl');
      for (const dir of [confDir, confD, logsDir, sslDir, path.join(prefix, 'temp')]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const toNginx = (p) => p.replace(/\\/g, '/');

      let catchAll;
      if (supportsReject) {
        catchAll = gen.buildCatchAllConf({
          rejectHandshake: true,
          logPath: path.join(logsDir, 'easy-devops-unknown.log'),
        });
      } else {
        const certPath = path.join(sslDir, '_easy-devops-catchall', 'cert.pem');
        const keyPath = path.join(sslDir, '_easy-devops-catchall', 'key.pem');
        fs.mkdirSync(path.dirname(certPath), { recursive: true });
        makeSelfSigned(certPath, keyPath);
        catchAll = gen.buildCatchAllConf({
          rejectHandshake: false,
          certPath,
          keyPath,
          logPath: path.join(logsDir, 'easy-devops-unknown.log'),
        });
      }
      fs.writeFileSync(path.join(confD, gen.CATCHALL_FILENAME), catchAll.conf);
      fs.writeFileSync(path.join(confD, gen.WEBSOCKET_MAP_FILENAME), gen.buildWebsocketMapConf());

      const plain = makeDomain(gen, {
        name: 'plain.example.com',
        advanced: { accessLog: false },
      });
      fs.writeFileSync(
        path.join(confD, `${plain.name}.conf`),
        gen.withManagedHeader(gen.buildConf(plain, prefix, sslDir, { acmeChallengePort: 8089 })),
      );

      const sslDomain = makeDomain(gen, {
        name: 'ssl.example.com',
        ssl: { enabled: true, redirect: true },
        advanced: { accessLog: false },
      });
      const certPath = path.join(sslDir, 'ssl.example.com', 'fullchain.pem');
      const keyPath = path.join(sslDir, 'ssl.example.com', 'privkey.pem');
      fs.mkdirSync(path.dirname(certPath), { recursive: true });
      makeSelfSigned(certPath, keyPath);
      fs.writeFileSync(
        path.join(confD, `${sslDomain.name}.conf`),
        gen.withManagedHeader(gen.buildConf(sslDomain, prefix, sslDir, { acmeChallengePort: 8089 })),
      );

      const nginxConf = [
        'worker_processes 1;',
        `error_log ${toNginx(path.join(logsDir, 'error.log'))};`,
        `pid ${toNginx(path.join(logsDir, 'nginx.pid'))};`,
        'events { worker_connections 64; }',
        'http {',
        ' default_type application/octet-stream;',
        ` ${catchAll.httpLevel}`,
        ` include ${toNginx(path.join(confD, '*.conf'))};`,
        '}',
        '',
      ].join('\n');
      const nginxConfPath = path.join(confDir, 'nginx.conf');
      fs.writeFileSync(nginxConfPath, nginxConf);

      const run = spawnSync('nginx', ['-t', '-p', prefix, '-c', nginxConfPath], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const platformMod = await import(srcUrl('core/platform.js'));
      const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      check('nginx -t accepts the generated tree',
        platformMod.isNginxTestOk({
          success: run.status === 0,
          stdout: run.stdout ?? '',
          stderr: run.stderr ?? '',
          exitCode: run.status,
        }),
        output.trim().split('\n').slice(-2).join(' | '));
    }
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(
    `TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}   SKIP ${skipped}\n`,
  );
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) {
      process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` — ${f.detail}` : ''}\n`);
    }
  }
  process.exit(failed.length ? 1 : 0);
}

if (process.env.EZ_NGINX_FIXTURE_CHILD) {
  fixtureChild(process.env.EZ_NGINX_FIXTURE_PLATFORM).catch((err) => {
    process.stderr.write(String(err.stack || err) + '\n');
    process.exit(1);
  });
} else {
  main().catch((err) => {
    process.stderr.write(String(err.stack || err) + '\n');
    process.exit(1);
  });
}
