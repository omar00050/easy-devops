/**
 * Tests for the 1.4.11 dashboard API surface (Parts A, B, D.3–D.6, D.9, D.10).
 *
 * Run with:  node e2e/run.mjs dashboard-api-1411
 *
 * The real routers and controllers are mounted in-process behind an Express
 * app with the real requireAuth gate. Every nginx test/reload/owner/elevation/
 * schtasks/operator-helper collaborator is an injected fake, and every path is
 * a throwaway directory under the runner's temporary data root — no real
 * nginx, service, scheduled task, certificate or data directory is touched.
 */

// MUST be the first import: ESM evaluates the static import graph before any
// line of this file runs, so only an import can act before the rest load.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import http from 'http';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

// ─── Scratch layout (siblings of the data dir, never inside it: Settings
// rejects an sslDir overlapping the data directory) ──────────────────────────

const dataRoot = path.dirname(TEST_DATA_DIR);
const scratchRoot = path.join(dataRoot, 'dashboard-api-1411');
const nginxDir = path.join(scratchRoot, 'nginx');
const sslDir = path.join(scratchRoot, 'ssl');

function assertInsideScratch(file, what = 'use it') {
  assertInsideTestDataDir(file, what);
}

function seed(file, contents) {
  assertInsideScratch(file, `write ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

function writeCertAt(dir, names, daysLeft = 60) {
  const forge = require('node-forge');
  assertInsideScratch(dir, `write the test certificate at ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  const { privateKey, publicKey } = require('crypto').generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const expiry = new Date(Date.now() + daysLeft * 86_400_000 + 43_200_000);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(expiry.getTime() - 90 * 86_400_000);
  cert.validity.notAfter = expiry;
  const subject = [{ name: 'commonName', value: names[0] }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  const certFile = path.join(dir, 'fullchain.pem');
  const keyFile = path.join(dir, 'privkey.pem');
  fs.writeFileSync(certFile, forge.pki.certificateToPem(cert));
  fs.writeFileSync(keyFile, privateKey);
  return { certFile, keyFile };
}

function writeCert(domain, names, daysLeft = 60) {
  return writeCertAt(path.join(sslDir, domain), names, daysLeft);
}

// ─── HTTP helper ─────────────────────────────────────────────────────────────

let server = null;
let BASE = '';

async function req(method, pathname, { body, authed = true, headers = {} } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(authed ? { 'x-test-session': '1' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, body: json };
}

async function main() {
  assertInsideScratch(scratchRoot, 'create the scratch dir');
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  fs.mkdirSync(nginxDir, { recursive: true });
  fs.mkdirSync(sslDir, { recursive: true });

  const expressMod = await import('express');
  const express = expressMod.default ?? expressMod;

  const cfg = await import(srcUrl('core/config.js'));
  const db = await import(srcUrl('core/db.js'));
  const domainsDb = await import(srcUrl('core/domains-db.js'));
  const pending = await import(srcUrl('core/nginx-pending.js'));
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const certPaths = await import(srcUrl('core/cert-paths.js'));
  const nginxService = await import(srcUrl('core/nginx-service.js'));

  const confDir = gen.getConfDDir(nginxDir);
  assertInsideScratch(confDir, 'create conf.d');
  fs.mkdirSync(confDir, { recursive: true });
  fs.mkdirSync(path.join(nginxDir, 'conf', 'easy-devops-backup'), { recursive: true });

  cfg.saveConfig({
    ...cfg.loadConfig(),
    nginxDir,
    sslDir,
    acmeEmail: 'ops@example.com',
    dashboardPassword: '',
    dashboardPasswordHash: '',
    dashboardAuth: 'password',
    dashboardBindAddress: '127.0.0.1',
    rejectUnknownDomains: false,
    rejectUnknownNotice: false,
    rejectUnknownMigrated: true,
    nginxManagedByService: false,
    nginxStartWithService: false,
    pm2RestoreAfterReboot: true,
  });
  db.dbSet('domains', []);

  // ─── Controllers with injected fakes ───────────────────────────────────────

  const { default: SettingsController } = await import(srcUrl('dashboard/controllers/settingsController.js'));
  const { default: DomainsController } = await import(srcUrl('dashboard/controllers/domainsController.js'));
  const { default: SslController } = await import(srcUrl('dashboard/controllers/sslController.js'));
  const { default: NginxController } = await import(srcUrl('dashboard/controllers/nginxController.js'));
  const { default: ProcessesController } = await import(srcUrl('dashboard/controllers/processesController.js'));
  const { createSettingsRouter } = await import(srcUrl('dashboard/routes/settings.js'));
  const { createDomainsRouter } = await import(srcUrl('dashboard/routes/domains.js'));
  const { createSslRouter } = await import(srcUrl('dashboard/routes/ssl.js'));
  const { createNginxRouter } = await import(srcUrl('dashboard/routes/nginx.js'));
  const { createProcessesRouter } = await import(srcUrl('dashboard/routes/processes.js'));

  // Shared nginx apply fake for the domains controller.
  const applyState = {
    running: true,
    testOk: true,
    reloadOk: true,
    testOutput: 'syntax is ok',
    reloadOutput: 'reloaded',
    warnings: [],
    testCalls: 0,
    reloadCalls: 0,
  };
  function resetApplyState() {
    applyState.running = true;
    applyState.testOk = true;
    applyState.reloadOk = true;
    applyState.testOutput = 'syntax is ok';
    applyState.reloadOutput = 'reloaded';
    applyState.warnings = [];
    applyState.testCalls = 0;
    applyState.reloadCalls = 0;
  }
  const domainApplyDeps = {
    dataDir: TEST_DATA_DIR,
    nginxRunning: async () => applyState.running,
    test: async () => {
      applyState.testCalls += 1;
      return { ok: applyState.testOk, output: applyState.testOutput, warnings: applyState.warnings };
    },
    reload: async () => {
      applyState.reloadCalls += 1;
      return { ok: applyState.reloadOk, output: applyState.reloadOutput, warnings: [] };
    },
  };

  // Nginx controller fakes (all nginx commands stay fake).
  const nginxDeps = {
    isWindows: true,
    isElevated: async () => true,
    loadConfig: () => cfg.loadConfig(),
    getStatus: async () => ({ running: true, version: 'nginx/1.26.2', pid: 4242 }),
    test: async () => ({ success: true, output: 'syntax is ok', warnings: ['nginx: [warn] test warning'] }),
    reload: async () => ({ success: true, output: 'reloaded' }),
    detectNginxOwner: async () => ({
      running: true,
      pids: [4242],
      owner: 'service',
      ownerName: 'NT SERVICE\\EasyDevOps',
      isService: true,
      startupEntries: [],
    }),
    serviceManagedNginx: () => false,
    nginxOwnerStatusText: null,
    readPendingApply: () => pending.readPendingApply({ dataDir: TEST_DATA_DIR }),
    clearPendingApply: () => pending.clearPendingApply({ dataDir: TEST_DATA_DIR }),
    fixNginxOwner: async () => ({ ok: true, fixed: true }),
    cleanupNginxStartup: async () => ({ ok: true, moved: [], restored: false }),
  };
  delete nginxDeps.nginxOwnerStatusText;

  const sslDeps = {
    loadConfig: () => cfg.loadConfig(),
    getDomains: () => domainsDb.getDomains(),
  };

  const helperStatusShape = () => ({
    supported: true,
    installed: true,
    running: true,
    state: 'running',
    version: '1.4.11',
    expectedVersion: '1.4.11',
    serviceConnected: true,
    lastError: null,
    fix: null,
    text: 'Operator helper: running (v1.4.11)',
  });
  const ops = { calls: [], logCalls: [], invalidated: 0 };
  const fakeOperatorHelper = {
    helperStatus: async () => helperStatusShape(),
    install: async (opts) => {
      ops.calls.push({ action: 'install', opts });
      return { ok: true, status: helperStatusShape(), version: '1.4.11' };
    },
    start: async (opts) => {
      ops.calls.push({ action: 'start', opts });
      return { ok: true, status: helperStatusShape() };
    },
    stop: async (opts) => {
      ops.calls.push({ action: 'stop', opts });
      return { ok: true, status: helperStatusShape() };
    },
    restart: async (opts) => {
      ops.calls.push({ action: 'restart', opts });
      return { ok: true, status: helperStatusShape() };
    },
    uninstall: async (opts) => {
      ops.calls.push({ action: 'uninstall', opts });
      return { ok: true, status: helperStatusShape() };
    },
    readOperatorHelperLog: async (opts) => {
      ops.logCalls.push(opts);
      return { ok: true, lines: ['line one', 'line two'], text: 'line one\nline two' };
    },
  };
  const processState = {
    operatorHelper: helperStatusShape(),
    nginxOwner: {
      managed: false,
      startWithService: false,
      running: true,
      owner: 'user',
      ownerName: 'DOMAIN\\me',
      isService: false,
      startupEntries: [],
      fix: null,
      text: 'nginx is running as DOMAIN\\me, not the Easy DevOps service.',
    },
    pending: { pending: false },
  };
  const processDeps = {
    windows: true,
    elevator: async () => true,
    dataDir: () => TEST_DATA_DIR,
    service: {
      status: async () => ({
        operatorHelper: processState.operatorHelper,
        nginxOwner: processState.nginxOwner,
        warnings: [],
        service: { state: 'running', enabledOnBoot: true },
        runtime: null,
        serviceVersion: '1.4.11',
        cliVersion: '1.4.11',
        versionDrift: false,
        probes: { ageMs: 0, fresh: true, pending: false, refreshing: false },
      }),
      invalidateProbes: () => { ops.invalidated += 1; },
      recordedState: () => ({}),
    },
    operatorHelper: fakeOperatorHelper,
    probePm2: async () => ({
      value: { installed: false, version: null, path: null },
      ageMs: 0,
      fresh: true,
      pending: false,
      refreshing: false,
    }),
    pendingApplyReader: () => pending.readPendingApply({ dataDir: TEST_DATA_DIR }),
  };

  const settingsController = new SettingsController();
  const domainsController = new DomainsController({ applyDeps: domainApplyDeps });
  const sslController = new SslController(sslDeps);
  const nginxController = new NginxController(nginxDeps);
  const processesController = new ProcessesController(processDeps);

  const app = express();
  app.use(express.json());
  app.use('/api', (req, _res, next) => {
    if (req.headers['x-test-session'] === '1') req.session = { authenticated: true };
    next();
  });
  app.use('/api', createSettingsRouter(settingsController));
  app.use('/api/domains', createDomainsRouter(domainsController));
  app.use('/api/ssl', createSslRouter(sslController));
  app.use('/api/nginx', createNginxRouter(nginxController));
  app.use('/api', createProcessesRouter(processesController));

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://127.0.0.1:${server.address().port}`;

  // ── 1. Auth gate on the new routes ────────────────────────────────────────
  setGroup('1. new routes stay behind the session gate');
  {
    const probes = [
      ['POST', '/api/service/operator-helper/install'],
      ['GET', '/api/service/operator-helper/logs'],
      ['GET', '/api/nginx/owner'],
      ['POST', '/api/nginx/owner-fix', { confirm: true }],
      ['POST', '/api/nginx/startup-cleanup', { confirm: true }],
      ['GET', '/api/nginx/conflicts'],
      ['POST', '/api/nginx/conflicts/resolve', { name: 'x', file: 'y' }],
      ['GET', '/api/ssl/unmanaged'],
      ['POST', '/api/ssl/unmanaged/take-over', { file: 'x' }],
      ['GET', '/api/domains/example.com/config-status'],
      ['POST', '/api/domains/example.com/rewrite-config', {}],
      ['GET', '/api/domains/example.com'],
    ];
    let all401 = true;
    for (const [method, route, body] of probes) {
      const res = await req(method, route, { body, authed: false });
      if (res.status !== 401) {
        all401 = false;
        check(`${method} ${route} is 401 without a session`, false, `status ${res.status}`);
      }
    }
    check('every new route is 401 without a session', all401);
  }

  // ── 2. Settings ───────────────────────────────────────────────────────────
  setGroup('2. settings: nginxManagedByService / nginxStartWithService');
  {
    const initial = await req('GET', '/api/settings');
    check('GET /api/settings includes both booleans, false by default',
      initial.status === 200
        && initial.body?.nginxManagedByService === false
        && initial.body?.nginxStartWithService === false,
      JSON.stringify({ status: initial.status, m: initial.body?.nginxManagedByService, s: initial.body?.nginxStartWithService }));

    const saved = await req('POST', '/api/settings', {
      body: { nginxManagedByService: true, nginxStartWithService: true },
    });
    const after = await req('GET', '/api/settings');
    check('POST /api/settings persists both true',
      saved.status === 200 && after.body?.nginxManagedByService === true
        && after.body?.nginxStartWithService === true,
      JSON.stringify({ status: saved.status, m: after.body?.nginxManagedByService, s: after.body?.nginxStartWithService }));

    const badString = await req('POST', '/api/settings', { body: { nginxManagedByService: 'yes' } });
    const badNumber = await req('POST', '/api/settings', { body: { nginxStartWithService: 1 } });
    const afterBad = await req('GET', '/api/settings');
    check('non-boolean values are 400 and change nothing',
      badString.status === 400 && /nginxManagedByService/.test(badString.body?.error ?? '')
        && badNumber.status === 400 && /nginxStartWithService/.test(badNumber.body?.error ?? '')
        && afterBad.body?.nginxManagedByService === true
        && afterBad.body?.nginxStartWithService === true,
      JSON.stringify({ a: badString.body, b: badNumber.body }));

    // Back to defaults for the remaining tests.
    await req('POST', '/api/settings', { body: { nginxManagedByService: false, nginxStartWithService: false } });
  }

  // ── 3. GET /api/service additive fields ───────────────────────────────────
  setGroup('3. GET /api/service adds operatorHelper, nginxOwner, pendingNginxApply');
  {
    pending.setPendingApply({ reason: 'nginx_stopped', files: [], dataDir: TEST_DATA_DIR });
    processState.operatorHelper = helperStatusShape();
    const cold = await req('GET', '/api/service');
    const warm = await req('GET', '/api/service');
    const okShape = (body) => body?.operatorHelper?.state === 'running'
      && body.operatorHelper.supported === true
      && body.operatorHelper.installed === true
      && body.operatorHelper.running === true
      && body.operatorHelper.version === '1.4.11'
      && body.operatorHelper.expectedVersion === '1.4.11'
      && body.operatorHelper.serviceConnected === true
      && typeof body.operatorHelper.text === 'string'
      && body.nginxOwner?.managed === false
      && body.nginxOwner?.startWithService === false
      && body.nginxOwner?.owner === 'user'
      && body.nginxOwner?.ownerName === 'DOMAIN\\me'
      && body.nginxOwner?.isService === false
      && Array.isArray(body.nginxOwner?.startupEntries)
      && typeof body.nginxOwner?.text === 'string'
      && body.pendingNginxApply?.pending === true
      && body.pendingNginxApply?.reason === 'nginx_stopped'
      && body.backgroundService && body.pm2;
    check('both cold and cached reads carry the 1.4.11 fields alongside existing ones',
      cold.status === 200 && warm.status === 200 && okShape(cold.body) && okShape(warm.body),
      JSON.stringify({ cold: cold.body?.operatorHelper, owner: cold.body?.nginxOwner, pending: cold.body?.pendingNginxApply }));
    pending.clearPendingApply({ dataDir: TEST_DATA_DIR });
  }

  // ── 4. Operator helper routes ─────────────────────────────────────────────
  setGroup('4. /api/service/operator-helper');
  {
    ops.calls.length = 0;
    processesController.elevator = async () => false;
    const denied = await req('POST', '/api/service/operator-helper/install', { body: {} });
    check('non-elevated install is 403 elevation_required with command and shell',
      denied.status === 403
        && denied.body?.error === 'elevation_required'
        && denied.body?.code === 'elevation_required'
        && denied.body?.command === 'ezz operator install'
        && denied.body?.shell === 'Administrator PowerShell'
        && /ezz operator install/.test(denied.body?.message ?? '')
        && /ezz operator install/.test(denied.body?.fix ?? ''),
      JSON.stringify(denied.body));
    check('nothing ran for the non-elevated request', ops.calls.length === 0);

    const unknown = await req('POST', '/api/service/operator-helper/frobnicate', { body: {} });
    check('an unknown action is 400', unknown.status === 400, JSON.stringify(unknown.body));

    processesController.elevator = async () => true;
    ops.invalidated = 0;
    const installed = await req('POST', '/api/service/operator-helper/install', { body: {} });
    check('elevated install answers 200 { ok, action, status, text } and calls the core action with dataDir',
      installed.status === 200 && installed.body?.ok === true
        && installed.body?.action === 'install'
        && installed.body?.status?.state === 'running'
        && typeof installed.body?.text === 'string'
        && ops.calls.length === 1
        && ops.calls[0].action === 'install'
        && ops.calls[0].opts?.dataDir === TEST_DATA_DIR,
      JSON.stringify({ body: installed.body, calls: ops.calls }));

    ops.logCalls.length = 0;
    const logs = await req('GET', '/api/service/operator-helper/logs?lines=9999');
    check('logs returns { lines, text } and clamps lines to 1..500',
      logs.status === 200 && Array.isArray(logs.body?.lines)
        && logs.body.lines.length === 2 && typeof logs.body?.text === 'string'
        && ops.logCalls[0]?.lines === 500
        && ops.logCalls[0]?.dataDir === TEST_DATA_DIR,
      JSON.stringify({ body: logs.body, call: ops.logCalls[0] }));

    const originalStatus = processesController.operatorHelper.helperStatus;
    processesController.operatorHelper.helperStatus = async () => ({
      ...helperStatusShape(),
      installed: false,
      state: 'not_installed',
      text: 'Operator helper: not installed (optional) — install with ezz operator install from an Administrator PowerShell (Settings → Service also offers it).',
    });
    const notInstalled = await req('GET', '/api/service/operator-helper/logs?lines=10');
    processesController.operatorHelper.helperStatus = originalStatus;
    check('a missing helper answers empty lines/text plus a note',
      notInstalled.status === 200 && Array.isArray(notInstalled.body?.lines)
        && notInstalled.body.lines.length === 0 && notInstalled.body.text === ''
        && typeof notInstalled.body.note === 'string' && notInstalled.body.note.length > 0,
      JSON.stringify(notInstalled.body));
  }

  // ── 5. nginx status/test/owner/owner-fix/startup-cleanup ──────────────────
  setGroup('5. nginx owner, owner-fix and startup-cleanup');
  {
    pending.setPendingApply({ reason: 'reload_failed', detail: 'x', files: [], dataDir: TEST_DATA_DIR });
    const status = await req('GET', '/api/nginx/status');
    check('GET /api/nginx/status adds owner and pendingApply',
      status.status === 200 && status.body?.running === true
        && status.body?.owner?.owner === 'service'
        && status.body?.owner?.isService === true
        && status.body?.pendingApply?.pending === true
        && status.body?.pendingApply?.reason === 'reload_failed',
      JSON.stringify({ owner: status.body?.owner, pending: status.body?.pendingApply }));
    pending.clearPendingApply({ dataDir: TEST_DATA_DIR });

    const tested = await req('POST', '/api/nginx/test', { body: {} });
    check('POST /api/nginx/test includes warnings',
      tested.status === 200 && Array.isArray(tested.body?.warnings)
        && tested.body.warnings.some((w) => /test warning/.test(w)),
      JSON.stringify(tested.body));

    nginxDeps.detectNginxOwner = async () => ({
      running: true,
      pids: [77],
      owner: 'user',
      ownerName: 'DOMAIN\\me',
      isService: false,
      startupEntries: [{ kind: 'shortcut', file: 'C:\\Startup\\nginx.lnk' }],
    });
    nginxDeps.serviceManagedNginx = () => false;
    await req('POST', '/api/settings', { body: { nginxStartWithService: true } });
    const owner = await req('GET', '/api/nginx/owner');
    check('GET /api/nginx/owner has detect fields plus managed, startWithService, text',
      owner.status === 200 && owner.body?.owner === 'user'
        && owner.body?.ownerName === 'DOMAIN\\me'
        && owner.body?.isService === false
        && Array.isArray(owner.body?.startupEntries) && owner.body.startupEntries.length === 1
        && owner.body?.managed === false
        && owner.body?.startWithService === true
        && typeof owner.body?.text === 'string' && owner.body.text.length > 0,
      JSON.stringify(owner.body));
    await req('POST', '/api/settings', { body: { nginxStartWithService: false } });

    let fixCalls = [];
    nginxDeps.fixNginxOwner = async (opts) => {
      fixCalls.push(opts);
      return { ok: true, fixed: true, message: 'moved' };
    };
    const noConfirm = await req('POST', '/api/nginx/owner-fix', { body: {} });
    check('owner-fix without confirm:true is needs_confirmation and changes nothing',
      noConfirm.status === 409
        && noConfirm.body?.error === 'needs_confirmation'
        && noConfirm.body?.code === 'needs_confirmation'
        && noConfirm.body?.message === 'nginx will be stopped for a few seconds while it is moved under the Easy DevOps service.'
        && noConfirm.body?.fix === 'Retry with confirm: true (CLI: ezz nginx owner-fix --confirm).'
        && fixCalls.length === 0,
      JSON.stringify(noConfirm.body));

    nginxDeps.isElevated = async () => false;
    const notElevated = await req('POST', '/api/nginx/owner-fix', { body: { confirm: true } });
    check('owner-fix non-elevated is 403 elevation_required before anything runs',
      notElevated.status === 403
        && notElevated.body?.error === 'elevation_required'
        && notElevated.body?.code === 'elevation_required'
        && notElevated.body?.command === 'ezz nginx owner-fix --confirm'
        && notElevated.body?.shell === 'Administrator PowerShell'
        && /ezz nginx owner-fix --confirm/.test(notElevated.body?.message ?? '')
        && /ezz nginx owner-fix --confirm/.test(notElevated.body?.fix ?? '')
        && fixCalls.length === 0,
      JSON.stringify(notElevated.body));
    nginxDeps.isElevated = async () => true;

    const fixed = await req('POST', '/api/nginx/owner-fix', { body: { confirm: true } });
    check('elevated owner-fix happy path is 200 { ok:true, ... } and passed confirm:true',
      fixed.status === 200 && fixed.body?.ok === true && fixed.body?.fixed === true
        && fixCalls.length === 1 && fixCalls[0]?.confirm === true,
      JSON.stringify({ body: fixed.body, calls: fixCalls }));

    nginxDeps.fixNginxOwner = async () => ({
      ok: false,
      code: 'owner_fix_failed',
      error: 'could not stop the foreign nginx',
      restored: true,
      fix: 'Try again from an Administrator PowerShell.',
    });
    const failedFix = await req('POST', '/api/nginx/owner-fix', { body: { confirm: true } });
    check('owner-fix failure answers ok:false with restored and fix',
      failedFix.status === 500 && failedFix.body?.ok === false
        && failedFix.body?.code === 'owner_fix_failed'
        && failedFix.body?.restored === true
        && /could not stop/.test(failedFix.body?.error ?? '')
        && /Try again/.test(failedFix.body?.fix ?? ''),
      JSON.stringify(failedFix.body));

    let cleanupCalls = [];
    nginxDeps.cleanupNginxStartup = async (opts) => {
      cleanupCalls.push(opts);
      return { ok: true, moved: ['C:\\Startup\\nginx.lnk'], restored: false };
    };
    const cleanupNoConfirm = await req('POST', '/api/nginx/startup-cleanup', { body: {} });
    check('startup-cleanup without confirm:true is needs_confirmation and changes nothing',
      cleanupNoConfirm.status === 409
        && cleanupNoConfirm.body?.error === 'needs_confirmation'
        && cleanupNoConfirm.body?.code === 'needs_confirmation'
        && cleanupCalls.length === 0,
      JSON.stringify(cleanupNoConfirm.body));

    nginxDeps.isElevated = async () => false;
    const cleanupDenied = await req('POST', '/api/nginx/startup-cleanup', { body: { confirm: true } });
    check('startup-cleanup non-elevated is 403 elevation_required with its command',
      cleanupDenied.status === 403
        && cleanupDenied.body?.error === 'elevation_required'
        && cleanupDenied.body?.command === 'ezz nginx startup-cleanup --confirm'
        && cleanupDenied.body?.shell === 'Administrator PowerShell'
        && cleanupCalls.length === 0,
      JSON.stringify(cleanupDenied.body));
    nginxDeps.isElevated = async () => true;

    const cleaned = await req('POST', '/api/nginx/startup-cleanup', {
      body: { confirm: true, entries: [{ kind: 'shortcut', file: 'C:\\Startup\\nginx.lnk' }] },
    });
    check('elevated startup-cleanup happy path answers moved/restored/error/fix and passes entries',
      cleaned.status === 200 && cleaned.body?.ok === true
        && Array.isArray(cleaned.body?.moved) && cleaned.body.moved.length === 1
        && cleaned.body?.restored === false
        && cleaned.body?.error === null && cleaned.body?.fix === null
        && cleanupCalls.length === 1 && cleanupCalls[0]?.confirm === true
        && Array.isArray(cleanupCalls[0]?.entries) && cleanupCalls[0].entries.length === 1,
      JSON.stringify({ body: cleaned.body, calls: cleanupCalls }));

    nginxDeps.cleanupNginxStartup = async () => ({
      ok: false,
      code: 'restore_failed',
      moved: ['C:\\Startup\\nginx.lnk'],
      restored: false,
      error: 'could not restore',
      fix: 'Restore it by hand.',
    });
    const cleanupFailed = await req('POST', '/api/nginx/startup-cleanup', { body: { confirm: true } });
    check('startup-cleanup failure keeps the normalized shape',
      cleanupFailed.status === 500 && cleanupFailed.body?.ok === false
        && cleanupFailed.body?.code === 'restore_failed'
        && Array.isArray(cleanupFailed.body?.moved)
        && cleanupFailed.body?.restored === false
        && /could not restore/.test(cleanupFailed.body?.error ?? '')
        && /Restore it by hand/.test(cleanupFailed.body?.fix ?? ''),
      JSON.stringify(cleanupFailed.body));
  }

  // ── 6. nginx conflicts ────────────────────────────────────────────────────
  setGroup('6. nginx conflicts list and resolve');
  {
    const conflictRoot = path.join(scratchRoot, 'conflicts');
    const conflictNginx = path.join(conflictRoot, 'nginx');
    const conflictConfDir = gen.getConfDDir(conflictNginx);
    const conflictSsl = path.join(conflictRoot, 'ssl');
    fs.mkdirSync(conflictConfDir, { recursive: true });
    fs.mkdirSync(conflictSsl, { recursive: true });
    fs.writeFileSync(
      path.join(path.dirname(conflictConfDir), 'nginx.conf'),
      [
        'worker_processes 1;',
        'events {}',
        'http {',
        ` include "${path.join(conflictConfDir, '*.conf').replace(/\\/g, '/')}";`,
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const conflictDomain = domainsDb.createDomain({
      name: 'conflict.example',
      port: 3000,
      ssl: {
        enabled: true,
        redirect: false,
        certPath: '/legacy/cert.pem',
        keyPath: '/legacy/key.pem',
      },
    });
    fs.writeFileSync(
      path.join(conflictConfDir, 'a.conf'),
      gen.withManagedHeader(gen.buildConf(conflictDomain, conflictNginx, conflictSsl, { acmeChallengePort: 8089 })),
      'utf8',
    );
    const legacyText = [
      'server {',
      ' listen 443 ssl;',
      ' server_name conflict.example;',
      ' ssl_certificate /legacy/cert.pem;',
      ' ssl_certificate_key /legacy/key.pem;',
      ' location / { return 200; }',
      '}',
      '',
    ].join('\n');
    const bFile = path.join(conflictConfDir, 'b.conf');
    fs.writeFileSync(bFile, legacyText, 'utf8');

    const conflictCalls = { test: 0, reload: 0 };
    const conflictDeps = {
      domains: [],
      test: async () => {
        conflictCalls.test += 1;
        return {
          ok: true,
          output: 'nginx: [warn] conflicting server name "conflict.example" on 0.0.0.0:443, ignored\nsyntax is ok',
        };
      },
      reload: async () => {
        conflictCalls.reload += 1;
        return { ok: true, output: '' };
      },
    };
    nginxDeps.loadConfig = () => ({ nginxDir: conflictNginx, sslDir: conflictSsl });
    nginxDeps.conflictDeps = conflictDeps;

    const listed = await req('GET', '/api/nginx/conflicts');
    check('GET /api/nginx/conflicts lists the duplicate with its definitions',
      listed.status === 200 && Array.isArray(listed.body?.conflicts)
        && listed.body.conflicts.length === 1
        && listed.body.conflicts[0]?.name === 'conflict.example'
        && listed.body.conflicts[0]?.definitions?.length === 2,
      JSON.stringify(listed.body));

    const preview = await req('POST', '/api/nginx/conflicts/resolve', {
      body: { name: 'conflict.example', file: bFile },
    });
    check('resolve confirm:false answers needs_confirmation and nothing moves',
      preview.status === 409 && preview.body?.ok === false
        && preview.body?.code === 'needs_confirmation'
        && typeof preview.body?.message === 'string'
        && typeof preview.body?.fix === 'string'
        && fs.existsSync(bFile),
      JSON.stringify(preview.body));

    const beforeReloads = conflictCalls.reload;
    const resolved = await req('POST', '/api/nginx/conflicts/resolve', {
      body: { name: 'conflict.example', file: bFile, confirm: true },
    });
    const movedTo = resolved.body?.movedTo ?? '';
    check('resolve confirm:true moves the legacy duplicate to the backup path, tests and reloads',
      resolved.status === 200 && resolved.body?.ok === true
        && resolved.body?.reloaded === true
        && Array.isArray(resolved.body?.warnings)
        && /easy-devops-backup/.test(movedTo)
        && fs.existsSync(movedTo)
        && fs.readFileSync(movedTo, 'utf8') === legacyText
        && !fs.existsSync(bFile)
        && conflictCalls.reload === beforeReloads + 1,
      JSON.stringify({ body: resolved.body, calls: conflictCalls }));

    nginxDeps.loadConfig = () => cfg.loadConfig();
    delete nginxDeps.conflictDeps;
  }

  // ── 7. nginx reload and config save/restore mapping ───────────────────────
  setGroup('7. nginx reload clears pending; save/restore map reload and test failures');
  {
    pending.setPendingApply({ reason: 'reload_failed', files: [], dataDir: TEST_DATA_DIR });
    nginxDeps.reload = async () => ({ success: true, output: 'reloaded ok' });
    const reloaded = await req('POST', '/api/nginx/reload', { body: {} });
    const afterReload = pending.readPendingApply({ dataDir: TEST_DATA_DIR });
    check('successful reload answers applied:true/pendingApply:null and clears the marker',
      reloaded.status === 200 && reloaded.body?.ok === true
        && reloaded.body?.applied === true
        && reloaded.body?.pendingApply === null
        && afterReload.pending === false,
      JSON.stringify({ body: reloaded.body, pending: afterReload }));

    nginxDeps.reload = async () => ({
      success: false,
      output: 'OpenEvent("Global\\nginx") failed (5: Access is denied)',
    });
    const reloadFailed = await req('POST', '/api/nginx/reload', { body: {} });
    check('failed reload includes the access-denied cause/fix and code',
      reloadFailed.status === 500 && reloadFailed.body?.ok === false
        && reloadFailed.body?.code === 'reload_failed'
        && /Access is denied/i.test(reloadFailed.body?.error ?? '')
        && /owner fix|Access denied/i.test(reloadFailed.body?.error ?? ''),
      JSON.stringify(reloadFailed.body));

    nginxDeps.saveConfig = async () => {
      const err = new nginxService.NginxConfigError('Saved, but nginx did not take it — reload failed: Access is denied');
      err.code = 'reload_failed';
      err.saved = true;
      err.pendingApply = true;
      err.reloadOutput = 'Access is denied';
      throw err;
    };
    const saveReloadFailed = await req('POST', '/api/nginx/config/test.conf', { body: { content: 'x' } });
    check('save reload failure is 200 ok:false reload_failed saved:true pendingApply:true with error/output',
      saveReloadFailed.status === 200
        && saveReloadFailed.body?.ok === false
        && saveReloadFailed.body?.code === 'reload_failed'
        && saveReloadFailed.body?.saved === true
        && saveReloadFailed.body?.applied === false
        && saveReloadFailed.body?.reloaded === false
        && saveReloadFailed.body?.pendingApply === true
        && /reload failed/.test(saveReloadFailed.body?.error ?? '')
        && saveReloadFailed.body?.output === 'Access is denied',
      JSON.stringify(saveReloadFailed.body));

    nginxDeps.saveConfig = async () => {
      const err = new nginxService.NginxConfigError('nginx -t failed: nginx: [emerg] boom in test.conf');
      err.code = 'nginx_test_failed';
      err.restored = true;
      err.output = 'nginx: [emerg] boom in test.conf';
      throw err;
    };
    const saveTestFailed = await req('POST', '/api/nginx/config/test.conf', { body: { content: 'x' } });
    check('save test failure is 422/500 with error nginx -t failed, code and restored:true',
      [422, 500].includes(saveTestFailed.status)
        && saveTestFailed.body?.error === 'nginx -t failed'
        && saveTestFailed.body?.code === 'nginx_test_failed'
        && saveTestFailed.body?.restored === true
        && /nginx -t failed/.test(saveTestFailed.body?.details ?? '')
        && /boom/.test(saveTestFailed.body?.output ?? ''),
      JSON.stringify({ status: saveTestFailed.status, body: saveTestFailed.body }));

    nginxDeps.saveConfig = async () => ({
      success: true,
      output: 'syntax is ok',
      backupId: 'backup-1',
      reloaded: true,
      warnings: ['nginx: [warn] save warning'],
    });
    const saveOk = await req('POST', '/api/nginx/config/test.conf', { body: { content: 'x' } });
    check('save success keeps existing fields and adds ok/applied/warnings/pendingApply',
      saveOk.status === 200 && saveOk.body?.success === true
        && saveOk.body?.ok === true
        && saveOk.body?.applied === true
        && saveOk.body?.reloaded === true
        && saveOk.body?.backupId === 'backup-1'
        && saveOk.body?.pendingApply === null
        && saveOk.body?.warnings?.includes('nginx: [warn] save warning'),
      JSON.stringify(saveOk.body));

    nginxDeps.restoreConfigBackup = async () => {
      const err = new nginxService.NginxConfigError('nginx -t failed: nginx: [emerg] restore boom');
      err.code = 'nginx_test_failed';
      err.restored = true;
      err.output = 'nginx: [emerg] restore boom';
      throw err;
    };
    const restoreTestFailed = await req('POST', '/api/nginx/config/test.conf/restore', {
      body: { id: 'backup-1' },
    });
    check('restore maps the same test failure shape',
      [422, 500].includes(restoreTestFailed.status)
        && restoreTestFailed.body?.error === 'nginx -t failed'
        && restoreTestFailed.body?.code === 'nginx_test_failed'
        && restoreTestFailed.body?.restored === true
        && /restore boom/.test(restoreTestFailed.body?.output ?? ''),
      JSON.stringify({ status: restoreTestFailed.status, body: restoreTestFailed.body }));

    delete nginxDeps.saveConfig;
    delete nginxDeps.restoreConfigBackup;
  }

  // ── 8. Domains create/update/list/delete/toggle/rewrite ───────────────────
  setGroup('8. domains: apply semantics, normalization, warnings and apply');
  {
    resetApplyState();
    const created = await req('POST', '/api/domains', {
      body: {
        name: 'create.example',
        port: 3000,
        ssl: {
          enabled: false,
          certPath: 'C:\\ssl\\create.example\\fullchain.pem',
          keyPath: 'C:\\ssl\\create.example\\privkey.pem',
        },
      },
    });
    const stored = domainsDb.findDomain('create.example');
    check('create answers 201 applied:true/reloaded:true and stores forward-slash cert paths',
      created.status === 201
        && created.body?.applied === true
        && created.body?.saved === true
        && created.body?.reloaded === true
        && created.body?.pendingApply === null
        && Array.isArray(created.body?.warnings)
        && !String(created.body?.ssl?.certPath ?? '').includes('\\')
        && created.body?.ssl?.certPath === 'C:/ssl/create.example/fullchain.pem'
        && stored?.ssl?.certPath === 'C:/ssl/create.example/fullchain.pem'
        && stored?.ssl?.keyPath === 'C:/ssl/create.example/privkey.pem',
      JSON.stringify({ status: created.status, ssl: created.body?.ssl, stored: stored?.ssl }));
    const createConf = path.join(confDir, 'create.example.conf');
    check('the generated file exists and one test/reload ran',
      fs.existsSync(createConf) && applyState.testCalls === 1 && applyState.reloadCalls === 1,
      JSON.stringify({ exists: fs.existsSync(createConf), ...applyState }));

    resetApplyState();
    const updated = await req('PUT', '/api/domains/create.example', {
      body: { port: 3001, ssl: { certPath: 'C:\\ssl\\create.example\\other.pem' } },
    });
    const storedAfterUpdate = domainsDb.findDomain('create.example');
    check('update answers 200 applied:true/reloaded:true and normalises the new path',
      updated.status === 200 && updated.body?.applied === true
        && updated.body?.reloaded === true
        && updated.body?.port === 3001
        && !String(updated.body?.ssl?.certPath ?? '').includes('\\')
        && storedAfterUpdate?.ssl?.certPath === 'C:/ssl/create.example/other.pem',
      JSON.stringify({ status: updated.status, ssl: updated.body?.ssl, stored: storedAfterUpdate?.ssl }));

    resetApplyState();
    const cloudflare = await req('PUT', '/api/domains/create.example', {
      body: { behindCloudflare: true, ssl: { redirect: true } },
    });
    const cfWarning = (cloudflare.body?.warnings ?? []).find((w) => w?.code === 'cloudflare_redirect_loop');
    check('behindCloudflare + ssl.redirect adds the cloudflare_redirect_loop warning without blocking',
      cloudflare.status === 200 && cloudflare.body?.applied === true
        && Boolean(cfWarning)
        && cfWarning.message === "This domain is behind Cloudflare with the HTTP → HTTPS redirect on. If Cloudflare's SSL/TLS mode is Flexible the redirect loops."
        && cfWarning.fix === 'Set Cloudflare SSL/TLS encryption mode to Full (strict).',
      JSON.stringify({ status: cloudflare.status, warnings: cloudflare.body?.warnings }));

    resetApplyState();
    applyState.running = false;
    const stopped = await req('POST', '/api/domains', {
      body: { name: 'stopped.example', port: 3002, ssl: { enabled: false } },
    });
    const stoppedPending = pending.readPendingApply({ dataDir: TEST_DATA_DIR });
    check('create with nginx stopped answers 201 applied:false pending nginx_stopped and saves the record',
      stopped.status === 201 && stopped.body?.applied === false
        && stopped.body?.saved === true
        && stopped.body?.pendingApply?.reason === 'nginx_stopped'
        && stopped.body?.message === 'Saved; nginx is not running, it will use this when it starts'
        && Boolean(domainsDb.findDomain('stopped.example'))
        && stoppedPending.pending === true && stoppedPending.reason === 'nginx_stopped',
      JSON.stringify({ body: stopped.body, pending: stoppedPending }));
    pending.clearPendingApply({ dataDir: TEST_DATA_DIR });

    resetApplyState();
    applyState.reloadOk = false;
    applyState.reloadOutput = 'Access is denied';
    const reloadFail = await req('PUT', '/api/domains/create.example', { body: { port: 3005 } });
    const pendingAfterReloadFail = pending.readPendingApply({ dataDir: TEST_DATA_DIR });
    check('update with reload failure answers 200 code reload_failed, keeps saved domain, error and pending',
      reloadFail.status === 200
        && reloadFail.body?.applied === false
        && reloadFail.body?.saved === true
        && reloadFail.body?.reloaded === false
        && reloadFail.body?.code === 'reload_failed'
        && typeof reloadFail.body?.error === 'string' && /Access is denied/.test(reloadFail.body.error)
        && reloadFail.body?.pendingApply?.reason === 'reload_failed'
        && reloadFail.body?.port === 3005
        && domainsDb.findDomain('create.example')?.port === 3005
        && fs.readFileSync(createConf, 'utf8').includes('3005')
        && pendingAfterReloadFail.pending === true
        && pendingAfterReloadFail.reason === 'reload_failed',
      JSON.stringify({ body: reloadFail.body, pending: pendingAfterReloadFail }));
    pending.clearPendingApply({ dataDir: TEST_DATA_DIR });

    resetApplyState();
    const beforeTestFailFile = fs.readFileSync(createConf, 'utf8');
    const beforeTestFailDomain = domainsDb.findDomain('create.example');
    applyState.testOk = false;
    applyState.testOutput = 'nginx: [emerg] simulated test failure';
    const testFail = await req('PUT', '/api/domains/create.example', { body: { port: 3006 } });
    const afterTestFailDomain = domainsDb.findDomain('create.example');
    check('test failure answers 500 with nginx -t failed/restored:true, restores the file and keeps the record',
      testFail.status === 500
        && testFail.body?.error === 'nginx -t failed'
        && testFail.body?.restored === true
        && /simulated test failure/.test(testFail.body?.details ?? '')
        && /simulated test failure/.test(testFail.body?.output ?? '')
        && fs.readFileSync(createConf, 'utf8') === beforeTestFailFile
        && afterTestFailDomain?.port === beforeTestFailDomain?.port,
      JSON.stringify({ status: testFail.status, body: testFail.body, port: afterTestFailDomain?.port }));

    // Delete: reload_failed keeps the delete + pending.
    resetApplyState();
    const delSource = await req('POST', '/api/domains', {
      body: { name: 'del-reload.example', port: 3010, ssl: { enabled: false } },
    });
    check('delete fixture created', delSource.status === 201);
    const delReloadConf = path.join(confDir, 'del-reload.example.conf');
    applyState.reloadCalls = 0;
    applyState.reloadOk = false;
    applyState.reloadOutput = 'reload nope';
    const delReload = await req('DELETE', '/api/domains/del-reload.example');
    const pendingDelReload = pending.readPendingApply({ dataDir: TEST_DATA_DIR });
    check('delete on reload failure keeps delete and writes pending reload_failed',
      delReload.status === 200 && delReload.body?.deleted === 'del-reload.example'
        && delReload.body?.applied === false && delReload.body?.saved === true
        && delReload.body?.code === 'reload_failed'
        && typeof delReload.body?.error === 'string'
        && delReload.body?.pendingApply?.reason === 'reload_failed'
        && !domainsDb.findDomain('del-reload.example')
        && !fs.existsSync(delReloadConf)
        && pendingDelReload.pending === true && pendingDelReload.reason === 'reload_failed',
      JSON.stringify({ body: delReload.body, pending: pendingDelReload }));
    pending.clearPendingApply({ dataDir: TEST_DATA_DIR });

    // Delete: test failure restores the file and keeps the record.
    resetApplyState();
    const delTestSource = await req('POST', '/api/domains', {
      body: { name: 'del-test.example', port: 3011, ssl: { enabled: false } },
    });
    check('delete test fixture created', delTestSource.status === 201);
    const delTestConf = path.join(confDir, 'del-test.example.conf');
    const delTestBefore = fs.readFileSync(delTestConf, 'utf8');
    applyState.testOk = false;
    applyState.testOutput = 'nginx: [emerg] delete test boom';
    const delTest = await req('DELETE', '/api/domains/del-test.example');
    check('delete on test failure answers 500 restored:true and keeps record and file',
      delTest.status === 500 && delTest.body?.restored === true
        && /nginx -t failed|delete test boom/.test(`${delTest.body?.error ?? ''} ${delTest.body?.details ?? ''}`)
        && Boolean(domainsDb.findDomain('del-test.example'))
        && fs.existsSync(delTestConf)
        && fs.readFileSync(delTestConf, 'utf8') === delTestBefore,
      JSON.stringify({ status: delTest.status, body: delTest.body }));

    // Toggle: stopped, reload failure, test failure rollback, success.
    resetApplyState();
    const toggleSource = await req('POST', '/api/domains', {
      body: { name: 'toggle.example', port: 3012, ssl: { enabled: false } },
    });
    check('toggle fixture created', toggleSource.status === 201);
    const toggleEnabled = path.join(confDir, 'toggle.example.conf');
    const toggleDisabled = `${toggleEnabled}.disabled`;

    resetApplyState();
    applyState.running = false;
    const toggleStopped = await req('PUT', '/api/domains/toggle.example/toggle');
    check('toggle with nginx stopped answers 200 applied:false pending nginx_stopped and message',
      toggleStopped.status === 200 && toggleStopped.body?.enabled === false
        && toggleStopped.body?.applied === false
        && toggleStopped.body?.pendingApply?.reason === 'nginx_stopped'
        && toggleStopped.body?.message === 'Saved; nginx is not running, it will use this when it starts'
        && applyState.testCalls === 1 && applyState.reloadCalls === 0
        && domainsDb.findDomain('toggle.example')?.enabled === false
        && domainsDb.findDomain('toggle.example')?.configFile === toggleDisabled
        && fs.existsSync(toggleDisabled) && !fs.existsSync(toggleEnabled),
      JSON.stringify({ body: toggleStopped.body, state: applyState }));
    pending.clearPendingApply({ dataDir: TEST_DATA_DIR });

    resetApplyState();
    applyState.reloadOk = false;
    applyState.reloadOutput = 'Access is denied';
    const toggleReloadFailed = await req('PUT', '/api/domains/toggle.example/toggle');
    check('toggle reload failure keeps the rename, pending reload_failed and 200 applied:false',
      toggleReloadFailed.status === 200 && toggleReloadFailed.body?.enabled === true
        && toggleReloadFailed.body?.applied === false
        && toggleReloadFailed.body?.code === 'reload_failed'
        && typeof toggleReloadFailed.body?.error === 'string'
        && toggleReloadFailed.body?.pendingApply?.reason === 'reload_failed'
        && applyState.testCalls === 1 && applyState.reloadCalls === 1
        && domainsDb.findDomain('toggle.example')?.enabled === true
        && domainsDb.findDomain('toggle.example')?.configFile === toggleEnabled
        && fs.existsSync(toggleEnabled) && !fs.existsSync(toggleDisabled),
      JSON.stringify({ body: toggleReloadFailed.body, state: applyState }));
    pending.clearPendingApply({ dataDir: TEST_DATA_DIR });

    resetApplyState();
    applyState.testOk = false;
    applyState.testOutput = 'nginx: [emerg] toggle test boom';
    const toggleTestFailed = await req('PUT', '/api/domains/toggle.example/toggle');
    check('toggle test failure rolls the rename back and answers 500',
      toggleTestFailed.status === 500
        && /nginx -t failed|toggle test boom/.test(`${toggleTestFailed.body?.error ?? ''} ${toggleTestFailed.body?.details ?? ''}`)
        && toggleTestFailed.body?.restored === true
        && applyState.testCalls === 1 && applyState.reloadCalls === 0
        && domainsDb.findDomain('toggle.example')?.enabled === true
        && fs.existsSync(toggleEnabled) && !fs.existsSync(toggleDisabled),
      JSON.stringify({ status: toggleTestFailed.status, body: toggleTestFailed.body }));

    resetApplyState();
    const toggleOk = await req('PUT', '/api/domains/toggle.example/toggle');
    check('toggle success answers applied:true/reloaded:true with one test and one reload',
      toggleOk.status === 200 && toggleOk.body?.enabled === false
        && toggleOk.body?.applied === true && toggleOk.body?.reloaded === true
        && toggleOk.body?.pendingApply === null
        && applyState.testCalls === 1 && applyState.reloadCalls === 1
        && domainsDb.findDomain('toggle.example')?.enabled === false,
      JSON.stringify({ body: toggleOk.body, state: applyState }));
  }

  setGroup('9. domains: config-status, rewrite-config and list sslPathWarning');
  {
    // config-status: managed file != stored settings -> out-of-step with diff.
    resetApplyState();
    const statusDomain = domainsDb.createDomain({
      name: 'status.example', port: 3001, ssl: { enabled: false, redirect: false },
    });
    const statusFileDomain = { ...statusDomain, port: 3000 };
    const statusFile = path.join(confDir, 'status.example.conf');
    seed(
      statusFile,
      gen.withManagedHeader(gen.buildConf(statusFileDomain, nginxDir, sslDir, { acmeChallengePort: 8089 })),
    );
    domainsDb.saveDomains([...domainsDb.getDomains(), statusDomain]);
    const configStatus = await req('GET', '/api/domains/status.example/config-status');
    check('config-status reports out-of-step, matchesSettings:false and a diff',
      configStatus.status === 200
        && configStatus.body?.exists === true
        && configStatus.body?.status === 'managed'
        && configStatus.body?.matches === 'out-of-step'
        && configStatus.body?.matchesSettings === false
        && typeof configStatus.body?.diff === 'string' && configStatus.body.diff.length > 0
        && typeof configStatus.body?.reason === 'string',
      JSON.stringify(configStatus.body));

    resetApplyState();
    const rewrite = await req('POST', '/api/domains/status.example/rewrite-config', { body: {} });
    const afterRewriteStatus = await req('GET', '/api/domains/status.example/config-status');
    check('rewrite-config success rewrites the file from settings and returns apply fields',
      rewrite.status === 200 && rewrite.body?.ok === true
        && rewrite.body?.applied === true && rewrite.body?.reloaded === true
        && rewrite.body?.saved === true && rewrite.body?.pendingApply === null
        && typeof rewrite.body?.diff === 'string'
        && afterRewriteStatus.body?.matches === 'ok'
        && afterRewriteStatus.body?.matchesSettings === true,
      JSON.stringify({ body: rewrite.body, after: afterRewriteStatus.body?.matches }));

    // hand-edited file -> 409 without overwrite; 200 with overwrite.
    resetApplyState();
    const handDomain = domainsDb.createDomain({
      name: 'hand1411.example',
      port: 3020,
      ssl: { enabled: false, redirect: false },
      configFile: path.join(confDir, 'hand1411.example.conf'),
    });
    domainsDb.saveDomains([...domainsDb.getDomains(), handDomain]);
    const handFile = path.join(confDir, 'hand1411.example.conf');
    const handText = '# hand edited by the operator\nserver {\n listen 80;\n server_name hand1411.example;\n}\n';
    seed(handFile, handText);
    const handRefused = await req('POST', '/api/domains/hand1411.example/rewrite-config', { body: {} });
    check('rewrite-config on a hand-edited file is 409 hand_edited and changes nothing',
      handRefused.status === 409
        && handRefused.body?.error === 'hand_edited'
        && handRefused.body?.code === 'hand_edited'
        && fs.readFileSync(handFile, 'utf8') === handText,
      JSON.stringify({ status: handRefused.status, body: handRefused.body }));
    const handOverwritten = await req('POST', '/api/domains/hand1411.example/rewrite-config', {
      body: { overwrite: true },
    });
    check('rewrite-config with overwrite:true replaces the hand-edited file',
      handOverwritten.status === 200 && handOverwritten.body?.ok === true
        && fs.readFileSync(handFile, 'utf8') !== handText,
      JSON.stringify(handOverwritten.body));

    // GET /api/domains: sslPathWarning comes from the REAL file, not settings.
    const forwardDomain = domainsDb.createDomain({
      name: 'file-forward.example',
      port: 3030,
      ssl: {
        enabled: true,
        redirect: false,
        certPath: 'C:\\ssl\\file-forward.example\\fullchain.pem',
        keyPath: 'C:\\ssl\\file-forward.example\\privkey.pem',
      },
    });
    const backDomain = domainsDb.createDomain({
      name: 'file-back.example',
      port: 3031,
      ssl: {
        enabled: true,
        redirect: false,
        certPath: 'C:/ssl/file-back.example/fullchain.pem',
        keyPath: 'C:/ssl/file-back.example/privkey.pem',
      },
    });
    domainsDb.saveDomains([...domainsDb.getDomains(), forwardDomain, backDomain]);
    seed(
      path.join(confDir, 'file-forward.example.conf'),
      'server {\n listen 443 ssl;\n ssl_certificate C:/ssl/file-forward.example/fullchain.pem;\n'
        + ' ssl_certificate_key C:/ssl/file-forward.example/privkey.pem;\n}\n',
    );
    seed(
      path.join(confDir, 'file-back.example.conf'),
      'server {\n listen 443 ssl;\n ssl_certificate C:\\ssl\\file-back.example\\fullchain.pem;\n'
        + ' ssl_certificate_key C:\\ssl\\file-back.example\\privkey.pem;\n}\n',
    );
    const listed = await req('GET', '/api/domains');
    const forwardItem = (listed.body ?? []).find((d) => d.name === 'file-forward.example');
    const backItem = (listed.body ?? []).find((d) => d.name === 'file-back.example');
    check('GET /api/domains: settings backslashes + forward file -> sslPathWarning false; backslash file -> true',
      listed.status === 200
        && forwardItem?.sslPathWarning === false
        && backItem?.sslPathWarning === true
        && forwardItem?.configStatus && typeof forwardItem.configStatus.matches === 'string'
        && typeof forwardItem.configStatus.matchesSettings === 'boolean'
        && backItem?.configStatus && typeof backItem.configStatus.matches === 'string',
      JSON.stringify({ forward: forwardItem, back: backItem }));
    const single = await req('GET', '/api/domains/file-forward.example');
    check('GET single domain item carries the same sslPathWarning and configStatus',
      single.status === 200 && single.body?.sslPathWarning === false
        && single.body?.configStatus && typeof single.body.configStatus.matches === 'string',
      JSON.stringify(single.body));
  }

  // ── 10. SSL unmanaged, take-over, renew unused, list configStatus ─────────
  setGroup('10. ssl: unmanaged list/take-over, renew unused, list configStatus');
  {
    const unmanagedRoot = path.join(scratchRoot, 'unmanaged');
    const unmanagedNginx = path.join(unmanagedRoot, 'nginx');
    const unmanagedConfDir = gen.getConfDDir(unmanagedNginx);
    fs.mkdirSync(unmanagedConfDir, { recursive: true });
    const unmanagedCertDir = path.join(unmanagedRoot, 'origin-cert');
    const { certFile: oldCertFile, keyFile: oldKeyFile } = writeCertAt(
      unmanagedCertDir,
      ['unmanaged.example'],
      5,
    );
    const siteConf = path.join(unmanagedConfDir, 'site.conf');
    const siteText = [
      'server {',
      ' listen 443 ssl;',
      ' server_name unmanaged.example;',
      ` ssl_certificate ${oldCertFile.replace(/\\/g, '/')};`,
      ` ssl_certificate_key ${oldKeyFile.replace(/\\/g, '/')};`,
      ' location / { return 200; }',
      '}',
      '',
    ].join('\n');
    seed(siteConf, siteText);

    nginxDeps.isWindows = true;
    nginxDeps.loadConfig = () => ({ nginxDir: unmanagedNginx, sslDir });
    sslDeps.loadConfig = () => ({ nginxDir: unmanagedNginx, sslDir });

    const unmanaged = await req('GET', '/api/ssl/unmanaged');
    const entries = unmanaged.body?.certificates ?? [];
    const entry = entries.find((e) => String(e?.certFile ?? '').toLowerCase().includes('origin-cert'));
    check('GET /api/ssl/unmanaged lists the outside-sslDir cert with expiry/closeness/usedBy',
      unmanaged.status === 200 && Array.isArray(entries) && Boolean(entry)
        && typeof entry.notAfter === 'string'
        && typeof entry.daysLeft === 'number'
        && entry.nearExpiry === true
        && Array.isArray(entry.usedBy)
        && entry.usedBy.some((f) => String(f).toLowerCase().endsWith('site.conf')),
      JSON.stringify(entry));

    const takeOverState = { issueCalls: 0, testCalls: 0, reloadCalls: 0 };
    sslDeps.takeOverDeps = {
      dataDir: TEST_DATA_DIR,
      issue: async (domain) => {
        takeOverState.issueCalls += 1;
        const managed = writeCertAt(path.join(sslDir, domain), [domain], 60);
        return { success: true, certPath: managed.certFile, keyPath: managed.keyFile };
      },
      test: async () => {
        takeOverState.testCalls += 1;
        return { ok: true, output: 'syntax is ok' };
      },
      reload: async () => {
        takeOverState.reloadCalls += 1;
        return { ok: true, output: '' };
      },
    };

    const noConfirm = await req('POST', '/api/ssl/unmanaged/take-over', {
      body: { file: siteConf, domain: 'unmanaged.example' },
    });
    check('take-over confirm:false answers needs_confirmation and issues nothing',
      [409, 400].includes(noConfirm.status)
        && noConfirm.body?.ok === false
        && noConfirm.body?.code === 'needs_confirmation'
        && typeof noConfirm.body?.message === 'string'
        && typeof noConfirm.body?.fix === 'string'
        && noConfirm.body?.domain === 'unmanaged.example'
        && takeOverState.issueCalls === 0
        && fs.readFileSync(siteConf, 'utf8') === siteText,
      JSON.stringify(noConfirm.body));

    const takenOver = await req('POST', '/api/ssl/unmanaged/take-over', {
      body: { file: siteConf, domain: 'unmanaged.example', confirm: true },
    });
    const siteAfter = fs.readFileSync(siteConf, 'utf8');
    check('take-over confirm:true issues, rewrites the file to the managed paths and reloads',
      takenOver.status === 200 && takenOver.body?.ok === true
        && takenOver.body?.domain === 'unmanaged.example'
        && takeOverState.issueCalls === 1
        && takeOverState.testCalls === 1
        && takeOverState.reloadCalls === 1
        && /unmanaged\.example\/fullchain\.pem/.test(siteAfter)
        && /unmanaged\.example\/privkey\.pem/.test(siteAfter)
        && !siteAfter.includes('origin-cert'),
      JSON.stringify({ body: takenOver.body, state: takeOverState, file: siteAfter }));

    // Issue failure changes nothing.
    const failSite = path.join(unmanagedConfDir, 'fail-site.conf');
    const failText = siteText.replaceAll('site.conf', 'fail-site.conf');
    seed(failSite, failText);
    const beforeFailReloads = takeOverState.reloadCalls;
    const beforeFailTests = takeOverState.testCalls;
    sslDeps.takeOverDeps = {
      ...sslDeps.takeOverDeps,
      issue: async () => {
        takeOverState.issueCalls += 1;
        return { success: false, error: { cause: 'ACME validation failed', fix: 'Fix DNS and retry.' } };
      },
    };
    const issueFailed = await req('POST', '/api/ssl/unmanaged/take-over', {
      body: { file: failSite, domain: 'unmanaged.example', confirm: true },
    });
    check('take-over issue failure answers ok:false with code/error/fix/restored and changes nothing',
      issueFailed.status >= 400 && issueFailed.body?.ok === false
        && issueFailed.body?.code === 'issue_failed'
        && /ACME validation failed/.test(issueFailed.body?.error ?? '')
        && typeof issueFailed.body?.fix === 'string'
        && issueFailed.body?.restored === true
        && fs.readFileSync(failSite, 'utf8') === failText
        && takeOverState.reloadCalls === beforeFailReloads
        && takeOverState.testCalls === beforeFailTests,
      JSON.stringify({ status: issueFailed.status, body: issueFailed.body }));

    // Renew unused -> 200 ok:true skipped:'unused', no failure state written.
    sslDeps.loadConfig = () => cfg.loadConfig();
    cfg.saveConfig({ ...cfg.loadConfig(), nginxDir, sslDir, acmeEmail: 'ops@example.com' });
    const stateBefore = JSON.stringify(db.dbGet('sslAutoRenewState') ?? null);
    sslDeps.listAllCerts = async () => [{
      domain: 'unused.example',
      expiry: null,
      daysLeft: 5,
      status: 'expiring',
      label: null,
    }];
    sslDeps.renewDeps = {
      listDomains: () => [{
        name: 'unused.example',
        enabled: false,
        ssl: { enabled: false },
      }],
      certUses: async () => ({ used: false }),
      describe: async () => ({ validationMethod: 'http', www: false, wildcard: false }),
    };
    const renewUnused = await req('POST', '/api/ssl/renew/unused.example', { body: {} });
    const stateAfter = JSON.stringify(db.dbGet('sslAutoRenewState') ?? null);
    check('renew unused answers 200 ok:true skipped:unused with the exact message and writes no failure',
      renewUnused.status === 200
        && renewUnused.body?.ok === true
        && renewUnused.body?.skipped === 'unused'
        && renewUnused.body?.notUsed === true
        && renewUnused.body?.domain === 'unused.example'
        && renewUnused.body?.message === 'not used: SSL is off for this domain (or no file uses it)'
        && stateAfter === stateBefore,
      JSON.stringify({ body: renewUnused.body, state: stateAfter }));

    const renewAllUnused = await req('POST', '/api/ssl/renew-all', { body: {} });
    const skippedEntry = Array.isArray(renewAllUnused.body)
      ? renewAllUnused.body.find((r) => r?.domain === 'unused.example')
      : null;
    check('renew-all reports unused as a skipped entry, not a failure',
      renewAllUnused.status === 200 && Array.isArray(renewAllUnused.body)
        && skippedEntry?.skipped === 'unused'
        && skippedEntry?.notUsed === true
        && skippedEntry?.ok === true && skippedEntry?.success !== false
        && skippedEntry?.message === 'not used: SSL is off for this domain (or no file uses it)',
      JSON.stringify(renewAllUnused.body));

    // GET /api/ssl remains an array with configStatus additive.
    writeCert('list.example', ['list.example'], 60);
    const listDomain = domainsDb.createDomain({
      name: 'list.example', port: 3040, ssl: { enabled: false, redirect: false },
    });
    domainsDb.saveDomains([...domainsDb.getDomains(), listDomain]);
    delete sslDeps.listAllCerts;
    delete sslDeps.renewDeps;
    delete sslDeps.takeOverDeps;
    const sslList = await req('GET', '/api/ssl');
    const listItem = Array.isArray(sslList.body)
      ? sslList.body.find((c) => c?.domain === 'list.example')
      : null;
    check('GET /api/ssl is still an array and each item has configStatus additive',
      sslList.status === 200 && Array.isArray(sslList.body)
        && Boolean(listItem)
        && listItem.renewal && Object.prototype.hasOwnProperty.call(listItem, 'served')
        && listItem.configStatus
        && typeof listItem.configStatus.matches === 'string'
        && typeof listItem.configStatus.matchesSettings === 'boolean'
        && (listItem.configStatus.matches === 'hand-edited' || listItem.configStatus.matches === 'missing'
          || listItem.configStatus.matches === 'ok' || listItem.configStatus.matches === 'out-of-step'),
      JSON.stringify(listItem));

    nginxDeps.loadConfig = () => cfg.loadConfig();
    nginxDeps.isWindows = true;
  }
}

main()
  .catch((err) => {
    check('suite completed without an unexpected error', false, err?.stack ?? String(err));
  })
  .finally(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
    } catch { /* already closed */ }
    try {
      const dbMod = await import(srcUrl('core/db.js'));
      dbMod.closeDb();
    } catch { /* db not loaded */ }
    try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* best effort */ }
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
