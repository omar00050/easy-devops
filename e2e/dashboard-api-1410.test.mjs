/**
 * Tests for the 1.4.10 dashboard REST additions (Parts B, C, D-P1, G.2, G.5–G.10 HTTP side).
 *
 * Run with:  npm run test:e2e -- dashboard-api-1410
 *
 * The dashboard is started as a child process the same way dashboard-auth does,
 * with a throwaway data directory, a temporary nginx/SSL tree, fake ACME and a
 * fake shell injected through a preload loader hook. No real nginx, PM2, ACME
 * network request, ACL or service is ever touched.
 */

// MUST be the first import: ESM evaluates the static import graph before any
// line of this file runs, so only an import can act before the rest load.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import net from 'net';
import path from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PASSWORD = 'dashboard-api-1410-password';
const DAY = 86_400_000;

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

// ─── Scratch layout ──────────────────────────────────────────────────────────

const scratchRoot = path.join(TEST_DATA_DIR, 'scratch', 'dashboard-api-1410');
const nginxDir = path.join(scratchRoot, 'nginx');
const sslDir = path.join(scratchRoot, 'ssl');
const controlPath = path.join(scratchRoot, 'control');
const preloadPath = path.join(scratchRoot, 'preload.mjs');

function assertInsideScratch(file, what) {
  const resolved = path.resolve(file);
  const root = path.resolve(scratchRoot);
  const norm = (v) => (process.platform === 'win32' ? v.toLowerCase() : v);
  if (!(norm(resolved).startsWith(`${norm(root)}${path.sep}`) || norm(resolved) === norm(root))) {
    throw new Error(`Refusing to ${what}: ${file} is outside ${scratchRoot}`);
  }
}

function seed(file, contents) {
  assertInsideScratch(file, `write ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

function writeCert(domain, names, daysLeft) {
  const forge = require('node-forge');
  const dir = path.join(sslDir, domain);
  assertInsideScratch(dir, `write the test certificate for ${domain}`);
  fs.mkdirSync(dir, { recursive: true });

  const { privateKey, publicKey } = require('crypto').generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const expiry = new Date(Date.now() + daysLeft * DAY + DAY / 2);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(expiry.getTime() - 90 * DAY);
  cert.validity.notAfter = expiry;
  const subject = [{ name: 'commonName', value: names[0] }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  fs.writeFileSync(path.join(dir, 'fullchain.pem'), forge.pki.certificateToPem(cert));
  fs.writeFileSync(path.join(dir, 'privkey.pem'), privateKey);
  return dir;
}

// ─── Fake shell / fake ACME preload ──────────────────────────────────────────

function writePreload() {
  const source = `
import { registerHooks } from 'node:module';
import {
  appendFileSync as __ezPreloadAppend,
  existsSync as __ezPreloadExists,
} from 'node:fs';

function __ezLog(path, entry) {
  if (!path) return;
  try { __ezPreloadAppend(path + '.log', JSON.stringify(entry) + '\\n'); } catch { /* best effort */ }
}

function transformShell(source) {
  let out = "import { appendFileSync as __ezAppendFileSync, existsSync as __ezExistsSync } from 'node:fs';\\n" + source;
  out = out.replace('export function run(cmd, options = {}) {', 'function __ezRealRun(cmd, options = {}) {');
  out = out.replace('export function runFile(file, args, options = {}) {', 'function __ezRealRunFile(file, args, options = {}) {');
  out += \`
function __ezFakeResult(cmd, ok, stdout = '', stderr = '') {
  return { success: ok, stdout, stderr, exitCode: ok ? 0 : 1, command: cmd, truncated: { stdout: 0, stderr: 0 } };
}
function __ezLog(path, entry) {
  if (!path) return;
  try { __ezAppendFileSync(path + '.log', JSON.stringify(entry) + '\\\\n'); } catch { /* best effort */ }
}
export async function run(cmd, options = {}) {
  const ctl = process.env.EZ_FAKE_CONTROL;
  if (!ctl) return __ezRealRun(cmd, options);
  const text = String(cmd);
  __ezLog(ctl, { kind: 'run', cmd: text });
  if (__ezExistsSync(ctl + '.eacces') && /nginx/i.test(text)) {
    throw Object.assign(new Error('EACCES: permission denied, open ' + text), { code: 'EACCES' });
  }
  if (/pm2/i.test(text)) return __ezFakeResult(cmd, false, '', '');
  if (/nginx/i.test(text)) {
    if (/-v\\\\b/.test(text) && !/-t|-s/.test(text)) return __ezFakeResult(cmd, true, '', 'nginx/1.24.0');
    return __ezFakeResult(cmd, true, 'syntax is ok', 'nginx/1.24.0');
  }
  return __ezFakeResult(cmd, true, '', '');
}
export async function runFile(file, args = [], options = {}) {
  const ctl = process.env.EZ_FAKE_CONTROL;
  if (!ctl) return __ezRealRunFile(file, args, options);
  __ezLog(ctl, { kind: 'runFile', cmd: [file, ...args].join(' ') });
  return __ezFakeResult(file, false, '', '');
}
\`;
  return out;
}

function transformSslIssuer(source) {
  let out = "import { appendFileSync as __ezIssueAppend, existsSync as __ezIssueExists } from 'node:fs';\\n" + source;
  out = out.replace(
    'export async function issueCertificate(domainName, options = {}) {',
    'async function __ezRealIssueCertificate(domainName, options = {}) {',
  );
  out += \`
export async function issueCertificate(domainName, options = {}) {
  const ctl = process.env.EZ_FAKE_CONTROL;
  if (ctl) {
    try {
      __ezIssueAppend(ctl + '.log', JSON.stringify({
        kind: 'issue',
        domain: domainName,
        allowStop: options?.allowStop === true,
        validationMethod: options?.validationMethod ?? null,
      }) + '\\\\n');
    } catch { /* best effort */ }
    if (__ezIssueExists(ctl + '.needs-stop')) {
      const reason = 'Standalone mode stops nginx for a few seconds to answer the ACME HTTP-01 challenge for ' + domainName + '.';
      const fix = 'Confirm the brief nginx stop (SSL page → Renew, confirm the brief stop; CLI: pass --allow-stop; API: allowStop: true), then retry.';
      return {
        success: false,
        opId: options?.opId ?? null,
        domain: domainName,
        certPath: null,
        keyPath: null,
        mode: 'standalone',
        fellBack: false,
        nginxDownMs: 0,
        staging: false,
        preflight: null,
        configRegenerated: false,
        nginxReloaded: null,
        httpsVerified: null,
        code: 'needs_stop_confirmation',
        reason,
        error: {
          step: 'challenge mode',
          cause: reason,
          consequence: 'No certificate was issued. nginx was not stopped.',
          fix,
          code: 'needs_stop_confirmation',
          nginxRunning: true,
          configSaved: false,
        },
      };
    }
  }
  return __ezRealIssueCertificate(domainName, options);
}
\`;
  return out;
}

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/src/core/shell.js')) {
      const result = nextLoad(url, context);
      if (result.format !== 'module') return result;
      const source = typeof result.source === 'string'
        ? result.source
        : Buffer.from(result.source).toString('utf8');
      return { ...result, source: transformShell(source) };
    }
    if (url.endsWith('/src/core/ssl-issuer.js')) {
      const result = nextLoad(url, context);
      if (result.format !== 'module') return result;
      const source = typeof result.source === 'string'
        ? result.source
        : Buffer.from(result.source).toString('utf8');
      return { ...result, source: transformSslIssuer(source) };
    }
    return nextLoad(url, context);
  },
});
`;
  seed(preloadPath, source);
}

// ─── Dashboard process helpers ───────────────────────────────────────────────

const procs = [];
let DASH = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function start(label, args, env) {
  const p = spawn(process.execPath, args, {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  procs.push({ label, p });
  p.output = '';
  p.stdout.on('data', (d) => { p.output += d; });
  p.stderr.on('data', (d) => {
    const s = String(d).trim();
    if (s) process.stderr.write(`[${label}] ${s.slice(0, 300)}\n`);
  });
  return p;
}

async function stopAll() {
  for (const { p } of procs) {
    if (p.exitCode !== null) continue;
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        p.kill('SIGTERM');
      }
      await Promise.race([once(p, 'exit'), sleep(4_000)]);
    } catch { /* already gone */ }
  }
  procs.length = 0;
}

async function waitFor(url, label, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch { /* not up */ }
    await sleep(200);
  }
  throw new Error(`${label} did not come up at ${url}`);
}

async function req(method, pathname, { body, cookie } = {}) {
  const res = await fetch(`${DASH}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-EZ-Request': '1',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const setCookie = res.headers.get('set-cookie');
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return {
    status: res.status,
    body: json,
    cookie: setCookie ? setCookie.split(';')[0] : null,
  };
}

const actionLogFile = path.join(TEST_DATA_DIR, 'action-log.jsonl');
function readActions() {
  try {
    return fs.readFileSync(actionLogFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitForAction(predicate, timeoutMs = 2_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = readActions().find(predicate);
    if (hit) return hit;
    await sleep(50);
  }
  return null;
}

function controlLogEntries() {
  try {
    return fs.readFileSync(`${controlPath}.log`, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  assertInsideTestDataDir(TEST_DATA_DIR, 'create the scratch dir');
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  fs.mkdirSync(nginxDir, { recursive: true });
  fs.mkdirSync(sslDir, { recursive: true });
  fs.writeFileSync(controlPath, '{}');
  writePreload();

  const cfg = await import(srcUrl('core/config.js'));
  const db = await import(srcUrl('core/db.js'));
  const { hashPassword } = await import(srcUrl('core/passwords.js'));
  const { getConfDDir } = await import(srcUrl('core/nginx-conf-generator.js'));
  const domainsDb = await import(srcUrl('core/domains-db.js'));

  const confDir = getConfDDir(nginxDir);
  assertInsideScratch(confDir, 'create the conf.d dir');
  fs.mkdirSync(confDir, { recursive: true });
  fs.mkdirSync(path.join(nginxDir, 'sites-enabled'), { recursive: true });

  // Real certificate files (generated locally with node-forge), never issued.
  writeCert('used.example.com', ['used.example.com'], 5);
  writeCert('renew.example.com', ['renew.example.com'], 50);
  writeCert('old.example.com', ['old.example.com'], 5);

  const certPath = (name) => path.join(sslDir, name, 'fullchain.pem');
  const keyPath = (name) => path.join(sslDir, name, 'privkey.pem');

  const passwordHash = await hashPassword(PASSWORD);
  cfg.saveConfig({
    ...cfg.loadConfig(),
    nginxDir,
    sslDir,
    acmeEmail: 'ops@example.com',
    dashboardPassword: '',
    dashboardPasswordHash: passwordHash,
    dashboardAuth: 'password',
    dashboardBindAddress: '127.0.0.1',
    sslAutoRenew: true,
    rejectUnknownDomains: false,
    rejectUnknownNotice: false,
    rejectUnknownMigrated: true,
  });

  domainsDb.saveDomains([
    domainsDb.createDomain({
      name: 'used.example.com', port: 3001, enabled: true,
      ssl: { enabled: true, certPath: certPath('used.example.com'), keyPath: keyPath('used.example.com') },
    }),
    // 1.4.11 (D.8): renewal now treats a certificate with no enabled SSL
    // domain as unused and skips it, so the needs_stop_confirmation tests
    // below need these certificates to be in use.
    domainsDb.createDomain({
      name: 'renew.example.com', port: 3005, enabled: true,
      ssl: { enabled: true, certPath: certPath('renew.example.com'), keyPath: keyPath('renew.example.com') },
    }),
    domainsDb.createDomain({
      name: 'old.example.com', port: 3006, enabled: true,
      ssl: { enabled: true, certPath: certPath('old.example.com'), keyPath: keyPath('old.example.com') },
    }),
    domainsDb.createDomain({ name: 'demo.example.com', port: 3002, enabled: true }),
    domainsDb.createDomain({
      name: 'hand.example.com', port: 3003, enabled: true,
      configFile: path.join(confDir, 'hand.example.com.conf'),
    }),
    domainsDb.createDomain({
      name: 'fix.example.com', port: 3004, enabled: true,
      configFile: path.join(confDir, 'fix.example.com.conf'),
    }),
  ]);

  const usedAttemptAt = Date.now();
  db.dbSet('sslAutoRenewState', {
    'used.example.com': {
      lastAttemptAt: usedAttemptAt,
      lastResult: 'failed',
      lastError: 'ACME validation failed',
      failures: 2,
    },
    // Keep the background auto-renewal job from attempting old.example.com
    // (now in use since 1.4.11 D.8) while this suite runs.
    'old.example.com': {
      lastAttemptAt: Date.now(),
      lastResult: 'renewed',
      lastError: null,
      failures: 0,
    },
  });
  db.dbSet('service-state', {
    operatorConfigAccess: {
      ok: false,
      fix: 'Run ezz service repair from an Administrator PowerShell.',
      dirs: [{ dir: nginxDir, status: 'missing', reason: 'not granted' }],
    },
    pm2Boot: 'pm2-startup',
  });

  const originalConfigText = 'old line\n';
  const configFile = seed(path.join(confDir, 'config-test.conf'), originalConfigText);
  const handFile = seed(
    path.join(confDir, 'hand.example.com.conf'),
    'server { listen 80; server_name hand.example.com; } # hand edited\n',
  );
  const handBefore = fs.readFileSync(handFile, 'utf8');
  const fixFile = seed(
    path.join(confDir, 'fix.example.com.conf'),
    [
      'server {',
      '    listen 80;',
      '    server_name fix.example.com;',
      '    location / { proxy_pass http://127.0.0.1:3004; }',
      '}',
      'server {',
      '    listen 443 ssl;',
      '    server_name fix.example.com;',
      '    ssl_certificate /nonexistent/fullchain.pem;',
      '    ssl_certificate_key /nonexistent/privkey.pem;',
      '}',
      '',
    ].join('\n'),
  );
  const fixBefore = fs.readFileSync(fixFile, 'utf8');

  // The dashboard is a separate process opening the same SQLite file.
  db.closeDb();

  const port = await freePort();
  DASH = `http://127.0.0.1:${port}`;
  const preloadUrl = pathToFileURL(preloadPath).href;
  const server = start('dashboard', [
    '--import', preloadUrl,
    path.join('src', 'dashboard', 'server.js'),
  ], {
    ...process.env,
    EZ_TEST: '1',
    EASY_DEVOPS_DATA_DIR: TEST_DATA_DIR,
    EZ_FAKE_CONTROL: controlPath,
    DASHBOARD_PORT: String(port),
    DASHBOARD_BIND_ADDRESS: '127.0.0.1',
  });
  await waitFor(`${DASH}/api/health`, 'dashboard');
  if (server.exitCode !== null) {
    throw new Error(`dashboard exited early: ${String(server.output).slice(-500)}`);
  }

  // ── (1) every new route is behind the auth gate ───────────────────────────
  setGroup('(1) every new route is 401 without a session');
  const newRoutes = [
    ['GET', '/api/nginx/reject-unknown'],
    ['POST', '/api/nginx/reject-unknown', { enabled: false }],
    ['POST', '/api/nginx/config/config-test.conf/preview', { content: 'x' }],
    ['GET', '/api/nginx/config/config-test.conf/backups'],
    ['POST', '/api/nginx/config/config-test.conf/restore', { id: 'nope' }],
    ['POST', '/api/ssl/fix-challenge/fix.example.com', { confirm: false }],
  ];
  for (const [method, route, body] of newRoutes) {
    const r = await req(method, route, { body });
    check(`${method} ${route} is 401 without a session`, r.status === 401,
      `status ${r.status}`);
  }

  // ── (2) login and local action log ────────────────────────────────────────
  setGroup('(2) login, action log, target only, never a body');
  const login = await req('POST', '/api/login', { body: { password: PASSWORD } });
  check('login succeeds and issues a session cookie',
    login.status === 200 && Boolean(login.cookie), `status ${login.status}`);
  const cookie = login.cookie;
  check('login is not recorded in the action log', readActions().length === 0,
    JSON.stringify(readActions()));

  const statusBefore = await req('GET', '/api/nginx/status', { cookie });
  check('GET /api/nginx/status is 200 with the fake shell',
    statusBefore.status === 200 && typeof statusBefore.body?.running === 'boolean',
    `status ${statusBefore.status}`);

  const missingReload = await req('POST', '/api/domains/missing.example.com/reload', {
    cookie, body: { marker: 'never-log-this-body' },
  });
  check('a failed reload answers 404', missingReload.status === 404,
    `status ${missingReload.status}`);

  const marker = 'never-log-this-body';
  const reload = await req('POST', '/api/domains/demo.example.com/reload', {
    cookie, body: { marker },
  });
  check('a domain reload succeeds through the fake nginx',
    reload.status === 200, `status ${reload.status}`);
  const reloadEntry = await waitForAction((e) => e.action === 'domains.reload');
  check('the action log records domains.reload with the route target',
    reloadEntry?.source === 'dashboard'
      && reloadEntry?.action === 'domains.reload'
      && reloadEntry?.target === 'demo.example.com',
    JSON.stringify(reloadEntry));
  check('the action log entry has no body or extra payload fields',
    reloadEntry
      && Object.keys(reloadEntry).every((k) => ['id', 'at', 'source', 'actor', 'action', 'target'].includes(k))
      && !JSON.stringify(reloadEntry).includes(marker),
    JSON.stringify(reloadEntry));
  check('login, a GET and a failed request wrote no action log entries',
    readActions().filter((e) => e.action !== 'domains.reload').length === 0,
    JSON.stringify(readActions().map((e) => e.action)));
  check('the body marker never reached the action log file',
    !fs.existsSync(actionLogFile) || !fs.readFileSync(actionLogFile, 'utf8').includes(marker));

  const nginxReload = await req('POST', '/api/nginx/reload', { cookie });
  check('POST /api/nginx/reload succeeds', nginxReload.status === 200,
    `status ${nginxReload.status}`);
  const nginxReloadEntry = await waitForAction((e) => e.action === 'nginx.reload');
  check('nginx.reload is recorded with no target',
    nginxReloadEntry?.action === 'nginx.reload' && !nginxReloadEntry.target,
    JSON.stringify(nginxReloadEntry));

  // ── (3) G.2 elevation_required on an injected EACCES ─────────────────────
  setGroup('(3) G.2 permission errors answer 403 elevation_required');
  const eaccesFlag = `${controlPath}.eacces`;
  fs.writeFileSync(eaccesFlag, '1');
  const denied = await req('GET', '/api/nginx/status', { cookie });
  fs.rmSync(eaccesFlag, { force: true });
  check('an injected EACCES answers 403', denied.status === 403,
    `status ${denied.status}`);
  check('the refusal is elevation_required with command, shell and fix',
    denied.body?.code === 'elevation_required'
      && denied.body?.error === 'elevation_required'
      && typeof denied.body?.message === 'string'
      && typeof denied.body?.command === 'string'
      && typeof denied.body?.shell === 'string'
      && typeof denied.body?.fix === 'string',
    JSON.stringify(denied.body));
  check('the failed EACCES request is not recorded in the action log',
    !readActions().some((e) => e.action === 'nginx.status'));

  // ── (4) Part C: preview writes nothing, save/backups/restore ─────────────
  setGroup('(4) config preview writes nothing; save, backups, restore');
  const preview = await req('POST', '/api/nginx/config/config-test.conf/preview', {
    cookie, body: { content: 'preview line\n' },
  });
  check('preview answers diff/exists/status',
    preview.status === 200
      && typeof preview.body?.diff === 'string' && preview.body.diff.length > 0
      && preview.body?.exists === true
      && Object.prototype.hasOwnProperty.call(preview.body ?? {}, 'status'),
    JSON.stringify(preview.body));
  check('preview wrote nothing to the config file',
    fs.readFileSync(configFile, 'utf8') === originalConfigText);
  const backupsBefore = await req('GET', '/api/nginx/config/config-test.conf/backups', { cookie });
  check('preview created no backup',
    backupsBefore.status === 200 && Array.isArray(backupsBefore.body) && backupsBefore.body.length === 0,
    JSON.stringify(backupsBefore.body));
  check('a preview is not a recorded local action',
    !readActions().some((e) => e.action === 'nginx.config.preview'));

  const saved = await req('POST', '/api/nginx/config/config-test.conf', {
    cookie, body: { content: 'saved line\n' },
  });
  check('save answers backupId and reloaded',
    saved.status === 200
      && saved.body?.success === true
      && typeof saved.body?.backupId === 'string'
      && saved.body?.reloaded === true,
    JSON.stringify(saved.body));
  check('save wrote the new content', fs.readFileSync(configFile, 'utf8') === 'saved line\n');
  const savedAction = await waitForAction(
    (e) => e.action === 'nginx.config.save' && e.target === 'config-test.conf',
  );
  check('nginx.config.save is recorded with the filename as target',
    Boolean(savedAction), JSON.stringify(savedAction));

  const backups = await req('GET', '/api/nginx/config/config-test.conf/backups', { cookie });
  const backupId = backups.body?.[0]?.id;
  check('the saved file has a listed backup',
    backups.status === 200 && Array.isArray(backups.body) && typeof backupId === 'string',
    JSON.stringify(backups.body));

  const restored = await req('POST', '/api/nginx/config/config-test.conf/restore', {
    cookie, body: { id: backupId },
  });
  check('restore answers backupId and reloaded',
    restored.status === 200 && restored.body?.success === true
      && restored.body?.reloaded === true && typeof restored.body?.backupId === 'string',
    JSON.stringify(restored.body));
  check('restore put the old bytes back',
    fs.readFileSync(configFile, 'utf8') === originalConfigText);
  const restoreAction = await waitForAction(
    (e) => e.action === 'nginx.config.restore' && e.target === 'config-test.conf',
  );
  check('nginx.config.restore is recorded with the filename as target',
    Boolean(restoreAction), JSON.stringify(restoreAction));

  // ── (5) Part C: hand-edited domain save is 409 unless overwrite: true ────
  setGroup('(5) hand-edited domain save answers 409 hand_edited');
  const refusedSave = await req('PUT', '/api/domains/hand.example.com', {
    cookie, body: { port: 3100 },
  });
  check('a hand-edited save is refused with 409 hand_edited',
    refusedSave.status === 409
      && refusedSave.body?.error === 'hand_edited'
      && refusedSave.body?.code === 'hand_edited',
    JSON.stringify(refusedSave.body));
  check('the refused save left the hand-edited file untouched',
    fs.readFileSync(handFile, 'utf8') === handBefore);
  check('the refused save wrote no domains.edit action',
    !readActions().some((e) => e.action === 'domains.edit'));

  const overwriteSave = await req('PUT', '/api/domains/hand.example.com', {
    cookie, body: { port: 3100, overwrite: true, marker: 'never-log-this-body-2' },
  });
  check('overwrite: true replaces the hand-edited file',
    overwriteSave.status === 200 && overwriteSave.body?.port === 3100,
    `status ${overwriteSave.status} ${JSON.stringify(overwriteSave.body)}`);
  check('the overwrite changed the generated config file',
    fs.readFileSync(handFile, 'utf8') !== handBefore);
  const overwriteBackups = await req('GET', '/api/nginx/config/hand.example.com.conf/backups', { cookie });
  check('the manual version was backed up before the overwrite',
    overwriteBackups.status === 200
      && Array.isArray(overwriteBackups.body)
      && overwriteBackups.body.length >= 1,
    JSON.stringify(overwriteBackups.body));
  const editAction = await waitForAction(
    (e) => e.action === 'domains.edit' && e.target === 'hand.example.com',
  );
  check('domains.edit is recorded with the domain target and no body',
    Boolean(editAction) && !JSON.stringify(editAction).includes('never-log-this-body-2'),
    JSON.stringify(editAction));

  // ── (6) G.7 GET /api/ssl renewal/served and GET /api/service fields ──────
  setGroup('(6) SSL list renewal/served/failingRenewals and service fields');
  const sslList = await req('GET', '/api/ssl', { cookie });
  const certs = sslList.body;
  check('GET /api/ssl is still an array, as in 1.4.9 (compatibility)',
    sslList.status === 200 && Array.isArray(certs),
    JSON.stringify({ status: sslList.status, type: typeof sslList.body }));
  const usedCert = Array.isArray(certs) ? certs.find((c) => c.domain === 'used.example.com') : null;
  check('each certificate carries renewal and served fields',
    Boolean(usedCert)
      && usedCert.renewal?.lastResult === 'failed'
      && usedCert.renewal?.lastError === 'ACME validation failed'
      && usedCert.renewal?.failures === 2
      && usedCert.renewal?.lastAttemptAt === usedAttemptAt
      && Object.prototype.hasOwnProperty.call(usedCert, 'served'),
    JSON.stringify(usedCert));
  const failingRes = await req('GET', '/api/ssl/failing-renewals', { cookie });
  check('GET /api/ssl/failing-renewals names the failing certificate',
    failingRes.status === 200 && Array.isArray(failingRes.body?.failingRenewals)
      && failingRes.body.failingRenewals.some((e) => e.domain === 'used.example.com'),
    JSON.stringify(failingRes.body));
  const failingAnon = await req('GET', '/api/ssl/failing-renewals', {});
  check('GET /api/ssl/failing-renewals is behind the session gate', failingAnon.status === 401,
    String(failingAnon.status));

  // ── Restore PM2 apps after a server reboot (owner change, 1.4.10) ──────

  const service = await req('GET', '/api/service', { cookie });
  check('GET /api/service adds configDirAccess, operatorConfigAccess, failingRenewals, pm2Boot',
    service.status === 200
      && service.body?.configDirAccess?.ok === true
      && Array.isArray(service.body?.configDirAccess?.results)
      && service.body?.operatorConfigAccess?.ok === false
      && typeof service.body?.operatorConfigAccess?.fix === 'string'
      && Array.isArray(service.body?.failingRenewals)
      && service.body.failingRenewals.some((e) => e.domain === 'used.example.com')
      && service.body?.pm2Boot === 'pm2-startup',
    JSON.stringify({
      status: service.status,
      configDirAccess: service.body?.configDirAccess,
      operatorConfigAccess: service.body?.operatorConfigAccess,
      failingRenewals: service.body?.failingRenewals,
      pm2Boot: service.body?.pm2Boot,
    }));

  // ── (7) G.10 certificate-in-use refusal keeps cert_in_use and adds choices ─
  setGroup('(7) certificate in use answers 409 cert_in_use with choices');
  const inUse = await req('DELETE', '/api/ssl/used.example.com', { cookie });
  check('in-use delete is 409 cert_in_use',
    inUse.status === 409 && inUse.body?.error === 'cert_in_use'
      && inUse.body?.code === 'cert_in_use',
    JSON.stringify(inUse.body));
  check('the refusal carries usedBy, domains and choices',
    Array.isArray(inUse.body?.usedBy) && inUse.body.usedBy.includes('used.example.com')
      && Array.isArray(inUse.body?.domains) && inUse.body.domains.includes('used.example.com')
      && Array.isArray(inUse.body?.choices)
      && ['renew', 'replace', 'remove-https'].every((c) => inUse.body.choices.includes(c)),
    JSON.stringify(inUse.body));
  check('the refused in-use certificate is still on disk',
    fs.existsSync(path.join(sslDir, 'used.example.com', 'fullchain.pem')));
  check('a failed delete wrote no ssl.delete action',
    !readActions().some((e) => e.action === 'ssl.delete'));

  // ── (8) G.5 fix-challenge preview and apply ──────────────────────────────
  setGroup('(8) fix-challenge preview writes nothing; confirm applies');
  const fixPreview = await req('POST', '/api/ssl/fix-challenge/fix.example.com', {
    cookie, body: {},
  });
  check('fix-challenge without confirm returns a diff preview',
    fixPreview.status === 200
      && typeof fixPreview.body?.diff === 'string' && fixPreview.body.diff.length > 0
      && typeof fixPreview.body?.file === 'string',
    JSON.stringify(fixPreview.body));
  check('the preview wrote nothing to the config file',
    fs.readFileSync(fixFile, 'utf8') === fixBefore);

  const fixApplied = await req('POST', '/api/ssl/fix-challenge/fix.example.com', {
    cookie, body: { confirm: true },
  });
  check('confirm: true applies through the fake nginx',
    fixApplied.status === 200 && fixApplied.body?.ok === true,
    `status ${fixApplied.status} ${JSON.stringify(fixApplied.body)}`);
  check('the applied fix inserted the challenge location',
    fs.readFileSync(fixFile, 'utf8').includes('/.well-known/acme-challenge/'));
  const fixAction = await waitForAction(
    (e) => e.action === 'ssl.fix-challenge' && e.target === 'fix.example.com',
  );
  check('ssl.fix-challenge is recorded with the domain target',
    Boolean(fixAction), JSON.stringify(fixAction));

  // ── (9) G.8 needs_stop_confirmation and explicit allowStop ───────────────
  setGroup('(9) needs_stop_confirmation is 409; allowStop is explicit');
  const needsStopFlag = `${controlPath}.needs-stop`;
  fs.writeFileSync(needsStopFlag, '1');

  const createNoStop = await req('POST', '/api/ssl/create', {
    cookie, body: { domain: 'new.example.com', validationMethod: 'http' },
  });
  check('create without allowStop is 409 needs_stop_confirmation',
    createNoStop.status === 409
      && createNoStop.body?.error === 'needs_stop_confirmation'
      && createNoStop.body?.code === 'needs_stop_confirmation'
      && typeof createNoStop.body?.reason === 'string'
      && typeof createNoStop.body?.fix === 'string',
    `status ${createNoStop.status} ${JSON.stringify(createNoStop.body)}`);
  const lastIssueFor = (domain) => controlLogEntries().filter(
    (e) => e.kind === 'issue' && e.domain === domain,
  ).pop();
  check('the issuer received allowStop: false by default',
    lastIssueFor('new.example.com')?.allowStop === false,
    JSON.stringify(lastIssueFor('new.example.com')));

  const createAllowStop = await req('POST', '/api/ssl/create', {
    cookie, body: { domain: 'new.example.com', validationMethod: 'http', allowStop: true },
  });
  check('create with allowStop: true passes it explicitly to the issuer',
    createAllowStop.status === 409 && lastIssueFor('new.example.com')?.allowStop === true,
    JSON.stringify(lastIssueFor('new.example.com')));

  const renewNoStop = await req('POST', '/api/ssl/renew/renew.example.com', {
    cookie, body: { marker: 'never-log-this-body-3' },
  });
  check('renew without allowStop is 409 needs_stop_confirmation',
    renewNoStop.status === 409 && renewNoStop.body?.code === 'needs_stop_confirmation'
      && typeof renewNoStop.body?.reason === 'string'
      && typeof renewNoStop.body?.fix === 'string',
    `status ${renewNoStop.status} ${JSON.stringify(renewNoStop.body)}`);
  check('renew forwarded allowStop: false',
    lastIssueFor('renew.example.com')?.allowStop === false,
    JSON.stringify(lastIssueFor('renew.example.com')));
  const renewAllowStop = await req('POST', '/api/ssl/renew/renew.example.com', {
    cookie, body: { allowStop: true },
  });
  check('renew with allowStop: true forwards it explicitly',
    renewAllowStop.status === 409 && lastIssueFor('renew.example.com')?.allowStop === true,
    JSON.stringify(lastIssueFor('renew.example.com')));
  check('failed renew requests record no ssl.renew action',
    !readActions().some((e) => e.action === 'ssl.renew'));

  const renewAllNoStop = await req('POST', '/api/ssl/renew-all', { cookie, body: {} });
  check('renew-all without allowStop is 409 needs_stop_confirmation',
    renewAllNoStop.status === 409
      && renewAllNoStop.body?.code === 'needs_stop_confirmation'
      && typeof renewAllNoStop.body?.reason === 'string'
      && typeof renewAllNoStop.body?.fix === 'string',
    `status ${renewAllNoStop.status} ${JSON.stringify(renewAllNoStop.body)}`);
  check('renew-all forwarded allowStop: false',
    lastIssueFor('old.example.com')?.allowStop === false,
    JSON.stringify(lastIssueFor('old.example.com')));
  const renewAllAllowStop = await req('POST', '/api/ssl/renew-all', {
    cookie, body: { allowStop: true },
  });
  check('renew-all with allowStop: true forwards it explicitly',
    renewAllAllowStop.status === 409 && lastIssueFor('old.example.com')?.allowStop === true,
    JSON.stringify(lastIssueFor('old.example.com')));
  fs.rmSync(needsStopFlag, { force: true });

  // ── (10) Part B: reject unknown domains ──────────────────────────────────
  setGroup('(10) reject-unknown GET/POST and refusal codes');
  const rejectGet = await req('GET', '/api/nginx/reject-unknown', { cookie });
  check('GET reject-unknown returns catch-all status and unknown hosts',
    rejectGet.status === 200
      && rejectGet.body?.enabled === false
      && typeof rejectGet.body?.setting === 'boolean'
      && typeof rejectGet.body?.notice === 'boolean'
      && Array.isArray(rejectGet.body?.unknownHostsSeen?.hosts)
      && Array.isArray(rejectGet.body?.conflicts),
    JSON.stringify(rejectGet.body));

  const siteDefault = path.join(nginxDir, 'sites-enabled', 'default');
  seed(siteDefault, 'server {\n    listen 80 default_server;\n    server_name _;\n}\n');
  const needsConfirm = await req('POST', '/api/nginx/reject-unknown', {
    cookie, body: { enabled: true },
  });
  check('enabling with only the distro default answers 409 needs_confirmation',
    needsConfirm.status === 409
      && needsConfirm.body?.code === 'needs_confirmation'
      && typeof needsConfirm.body?.fix === 'string',
    `status ${needsConfirm.status} ${JSON.stringify(needsConfirm.body)}`);

  const conflictFile = seed(
    path.join(confDir, 'other-default.conf'),
    'server {\n    listen 80 default_server;\n    server_name _;\n}\n',
  );
  const conflict = await req('POST', '/api/nginx/reject-unknown', {
    cookie, body: { enabled: true, confirmDisableDistroDefault: true },
  });
  check('another default_server answers 409 default_server_conflict with fix',
    conflict.status === 409
      && conflict.body?.code === 'default_server_conflict'
      && typeof conflict.body?.fix === 'string',
    `status ${conflict.status} ${JSON.stringify(conflict.body)}`);
  fs.rmSync(conflictFile, { force: true });

  const enabled = await req('POST', '/api/nginx/reject-unknown', {
    cookie, body: { enabled: true, confirmDisableDistroDefault: true },
  });
  check('confirming the distro default enables the catch-all',
    enabled.status === 200 && enabled.body?.ok === true && enabled.body?.enabled === true,
    `status ${enabled.status} ${JSON.stringify(enabled.body)}`);
  check('the catch-all file exists in conf.d',
    fs.existsSync(path.join(confDir, '00-easy-devops-catchall.conf')));
  const rejectAction = await waitForAction((e) => e.action === 'nginx.reject-unknown');
  check('nginx.reject-unknown is recorded only for the successful call',
    Boolean(rejectAction), JSON.stringify(rejectAction));

  const rejectAfter = await req('GET', '/api/nginx/reject-unknown', { cookie });
  check('GET now reports the catch-all enabled',
    rejectAfter.status === 200 && rejectAfter.body?.enabled === true
      && rejectAfter.body?.setting === true,
    JSON.stringify(rejectAfter.body));

  const disabled = await req('POST', '/api/nginx/reject-unknown', {
    cookie, body: { enabled: false },
  });
  check('disabling removes the catch-all',
    disabled.status === 200 && disabled.body?.ok === true && disabled.body?.enabled === false,
    `status ${disabled.status} ${JSON.stringify(disabled.body)}`);
  check('the catch-all file is gone',
    !fs.existsSync(path.join(confDir, '00-easy-devops-catchall.conf')));

  const badEnabled = await req('POST', '/api/nginx/reject-unknown', {
    cookie, body: { enabled: 'yes' },
  });
  check('a non-boolean enabled is 400', badEnabled.status === 400,
    `status ${badEnabled.status}`);

  // ── Restore PM2 apps after a server reboot (owner change, 1.4.10) ──────
  // Last in the suite: every settings save validates the stored paths, and
  // this suite keeps sslDir inside the data directory, so the first save also
  // moves sslDir to a path outside it (a string only; nothing is created).
  const settingsBefore = await req('GET', '/api/settings', { cookie });
  check('GET /api/settings reports pm2RestoreAfterReboot, on by default',
    settingsBefore.status === 200 && settingsBefore.body?.pm2RestoreAfterReboot === true,
    JSON.stringify({ status: settingsBefore.status, value: settingsBefore.body?.pm2RestoreAfterReboot }));
  const outsideSsl = path.join(path.dirname(TEST_DATA_DIR), 'ez-settings-ssl-not-created');
  const turnOff = await req('POST', '/api/settings', { cookie, body: { sslDir: outsideSsl, pm2RestoreAfterReboot: false } });
  const settingsOff = await req('GET', '/api/settings', { cookie });
  check('POST /api/settings { pm2RestoreAfterReboot: false } is saved',
    turnOff.status === 200 && settingsOff.body?.pm2RestoreAfterReboot === false,
    JSON.stringify({ status: turnOff.status, body: turnOff.body, after: settingsOff.body?.pm2RestoreAfterReboot }));
  const badValue = await req('POST', '/api/settings', { cookie, body: { pm2RestoreAfterReboot: 'yes' } });
  const afterBad = await req('GET', '/api/settings', { cookie });
  check('a non-boolean pm2RestoreAfterReboot is a 400 and changes nothing',
    badValue.status === 400 && /pm2RestoreAfterReboot/.test(badValue.body?.error ?? '')
    && afterBad.body?.pm2RestoreAfterReboot === false,
    JSON.stringify({ status: badValue.status, body: badValue.body }));
  const turnOn = await req('POST', '/api/settings', { cookie, body: { pm2RestoreAfterReboot: true } });
  check('POST /api/settings { pm2RestoreAfterReboot: true } turns it back on',
    turnOn.status === 200 && (await req('GET', '/api/settings', { cookie })).body?.pm2RestoreAfterReboot === true);

  await stopAll();
}

main()
  .catch((err) => {
    check('suite completed without an unexpected error', false, err?.stack ?? String(err));
  })
  .finally(async () => {
    await stopAll().catch(() => {});
    const failed = results.filter((r) => !r.passed);
    process.stdout.write(`\n${'─'.repeat(62)}\n`);
    process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
    if (failed.length) {
      process.stdout.write('\nFailures:\n');
      for (const f of failed) {
        process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` — ${f.detail}` : ''}\n`);
      }
    }
    process.exit(failed.length ? 1 : 0);
  });
