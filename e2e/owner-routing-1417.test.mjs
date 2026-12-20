/**
 * e2e/owner-routing-1417.test.mjs
 *
 * 1.4.17: Hub actions on apps deployed through the operator helper.
 *
 *  - Route by owner: service as LocalSystem, app owned by the recorded operator
 *    and the helper connected → every action is allowed and routes through the
 *    helper; helper stopped or disconnected → refused with the helper reason and
 *    `ezz operator restart`; app owned by the service identity → direct; a third
 *    user → refused with owner/operator/service/helper state; Linux and Windows
 *    Personal unchanged.
 *  - The failed release's own *.log files are kept (size-capped, redacted, last
 *    3 per app) and readable from the dashboard and the Hub.
 *
 * Every collaborator is injected: no real PM2, git, helper pipe, ACL, service
 * or data directory is touched. Run with: node e2e/run.mjs owner-routing-1417
 */

import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'node:fs';
import os from 'node:os';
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

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'owner-1417', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });

const LOCAL_SYSTEM = {
  supported: true,
  ok: true,
  account: 'NT AUTHORITY\\SYSTEM',
  sid: 'S-1-5-18',
  source: 'query',
  rawAccount: 'LocalSystem',
  configuredAccount: 'NT SERVICE\\EasyDevOps',
  configuredSid: 'S-1-5-80-111-222-333-444-555',
  virtualAccountSid: 'S-1-5-80-111-222-333-444-555',
  serviceSids: ['S-1-5-18', 'S-1-5-80-111-222-333-444-555'],
  differsFromConfigured: true,
  error: null,
};

const SERVICE_ACCOUNT_OBJ = {
  user: 'SYSTEM',
  home: 'C:\\Windows\\system32\\config\\systemprofile',
  serviceAccount: true,
};

const SERVICE_CONTEXT = {
  isWindows: true,
  serverMode: true,
  account: SERVICE_ACCOUNT_OBJ,
  serviceIdentity: LOCAL_SYSTEM,
};

const OPERATOR_RECORD = { user: 'admin', name: 'SERVER\\admin', sid: 'S-1-5-21-1-2-3-1001' };
const OPERATOR_HELPER_RECORD = { installed: true, user: 'SERVER\\admin', sid: 'S-1-5-21-1-2-3-1001' };

function serviceStateWithOperator() {
  return { operator: { ...OPERATOR_RECORD }, operatorHelper: { ...OPERATOR_HELPER_RECORD } };
}

function createTarget() {
  const events = [];
  return {
    connected: true,
    events,
    emit(event, payload) { events.push({ event, payload }); },
    all(event) { return events.filter((e) => e.event === event).map((e) => e.payload); },
    last(event) { return this.all(event).at(-1) ?? null; },
  };
}

function callHandler(handler, req) {
  return new Promise((resolve) => {
    let statusCode = 200;
    let body = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(payload) { body = payload; resolve({ statusCode, body }); return this; },
    };
    try {
      const ret = handler(req, res);
      if (ret && typeof ret.then === 'function') {
        ret.catch((error) => resolve({ statusCode: 500, body: { error: String(error) } }));
      }
    } catch (error) {
      resolve({ statusCode: 500, body: { error: String(error) } });
    }
  });
}

function capture(extra = {}) {
  const out = [];
  const err = [];
  return {
    deps: {
      ...extra,
      stdout: (text) => out.push(String(text)),
      stderr: (text) => err.push(String(text)),
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

async function main() {
  process.stdout.write('\nOwner routing and failed-release logs (1.4.17)\n');
  const agent = await import(srcUrl('core/hub/agent.js'));
  const hubLink = await import(srcUrl('core/hubLink.js'));
  const db = await import(srcUrl('core/db.js'));
  const { default: ProcessesController } = await import(srcUrl('dashboard/controllers/processesController.js'));
  const { processesCommand } = await import(srcUrl('cli/commands/processes.js'));
  const engine = await import(srcUrl('core/deploy/engine.js'));
  const store = await import(srcUrl('core/deploy/store.js'));
  const apps = await import(srcUrl('core/deploy/apps.js'));
  const hubCommands = await import(srcUrl('core/deploy/hubCommands.js'));
  const telemetry = await import(srcUrl('core/hub/telemetry.js'));
  const runner = await import(srcUrl('core/runner.js'));
  // Kept lazy so a tree without the 1.4.17 modules still reaches the
  // behavioural checks below and fails them instead of crashing the import.
  const owner = await import(srcUrl('core/pm2Owner.js')).catch(() => null);
  const failedLogs = (await import(srcUrl('core/deploy/failedLogs.js')).catch(() => null)) ?? {
    MAX_FAILED_LOG_BYTES: 0,
    readFailedLog: () => null,
  };

  // ── 1. sameOsUser and the owner decision ───────────────────────────────────
  setGroup('1. sameOsUser and resolveProcessOwner');
  if (!owner) {
    check('src/core/pm2Owner.js provides the shared owner decision', false, 'module missing');
  } else {
    check('account aliases: SYSTEM = LocalSystem = NT AUTHORITY\\SYSTEM',
      owner.sameOsUser('SYSTEM', 'NT AUTHORITY\\SYSTEM')
      && owner.sameOsUser('LocalSystem', 'system')
      && owner.sameOsUser('nt authority\\system', 'NT AUTHORITY\\SYSTEM'));
    check('bare PM2 username matches MACHINE\\user, different domains do not',
      owner.sameOsUser('admin', 'SERVER\\admin')
      && owner.sameOsUser('ADMIN', 'server\\Admin')
      && !owner.sameOsUser('DOMAIN1\\admin', 'DOMAIN2\\admin')
      && !owner.sameOsUser('admin', 'someone'));
    check('NT SERVICE\\EasyDevOps matches the bare EasyDevOps name',
      owner.sameOsUser('EasyDevOps', 'NT SERVICE\\EasyDevOps'));

    const viaHelper = owner.resolveProcessOwner({
      name: 'ez-cst-board',
      appUser: 'admin',
      access: { ok: true, via: 'helper' },
      deps: {
        ...SERVICE_CONTEXT,
        currentUser: () => 'SYSTEM',
        serviceState: serviceStateWithOperator(),
      },
    });
    check('LocalSystem service + app owned by the recorded operator + helper connected → via helper',
      viaHelper.ok === true && viaHelper.via === 'helper' && viaHelper.ownerKind === 'operator',
      JSON.stringify(viaHelper));

    const serviceOwned = owner.resolveProcessOwner({
      name: 'ez-local',
      appUser: 'NT AUTHORITY\\SYSTEM',
      access: { ok: true, via: 'helper' },
      deps: {
        ...SERVICE_CONTEXT,
        currentUser: () => 'SYSTEM',
        serviceState: serviceStateWithOperator(),
      },
    });
    check('an app owned by the live service identity is allowed directly',
      serviceOwned.ok === true && serviceOwned.via === 'direct' && serviceOwned.ownerKind === 'service',
      JSON.stringify(serviceOwned));

    const serviceNamed = owner.resolveProcessOwner({
      name: 'ez-local',
      appUser: 'SYSTEM',
      access: { ok: false, reason: 'service_account' },
      deps: {
        ...SERVICE_CONTEXT,
        currentUser: () => 'SYSTEM',
        serviceState: serviceStateWithOperator(),
      },
    });
    check('the service identity comparison uses the live identity, not a fixed name',
      serviceNamed.ok === true && serviceNamed.via === 'direct', JSON.stringify(serviceNamed));

    const helperDisconnected = owner.resolveProcessOwner({
      name: 'ez-cst-board',
      appUser: 'admin',
      access: { ok: false, reason: 'service_account' },
      deps: {
        ...SERVICE_CONTEXT,
        currentUser: () => 'SYSTEM',
        serviceState: serviceStateWithOperator(),
        helperConnectionFailure: {
          running: true,
          installed: true,
          reason: 'the auth proof did not match the helper key',
        },
      },
    });
    check('helper connected is required: disconnected refuses with the helper reason',
      helperDisconnected.ok === false && helperDisconnected.code === 'helper_unavailable'
      && helperDisconnected.helperState === 'not_connected'
      && /operator helper is running but the Easy DevOps service \(NT AUTHORITY\\SYSTEM\) is not connected/.test(helperDisconnected.message)
      && /auth proof did not match/.test(helperDisconnected.message)
      && /ezz operator restart from an Administrator PowerShell/.test(helperDisconnected.fix)
      && !/sign in/i.test(helperDisconnected.message)
      && !/sign in/i.test(helperDisconnected.fix),
      JSON.stringify({ message: helperDisconnected.message, fix: helperDisconnected.fix }));

    const helperStopped = owner.resolveProcessOwner({
      name: 'ez-cst-board',
      appUser: 'admin',
      access: { ok: false, reason: 'service_account' },
      deps: {
        ...SERVICE_CONTEXT,
        currentUser: () => 'SYSTEM',
        serviceState: serviceStateWithOperator(),
        helperConnectionFailure: { running: false, installed: true, reason: null },
      },
    });
    check('helper installed but stopped refuses saying so and names ezz operator restart',
      helperStopped.ok === false && helperStopped.code === 'helper_unavailable'
      && helperStopped.helperState === 'stopped'
      && /operator helper is stopped/.test(helperStopped.message)
      && /ezz operator restart from an Administrator PowerShell/.test(helperStopped.fix)
      && !/sign in as/i.test(helperStopped.message),
      JSON.stringify({ message: helperStopped.message, fix: helperStopped.fix }));

    const helperNotInstalled = owner.resolveProcessOwner({
      name: 'ez-cst-board',
      appUser: 'admin',
      access: { ok: false, reason: 'service_account' },
      deps: {
        ...SERVICE_CONTEXT,
        currentUser: () => 'SYSTEM',
        serviceState: { operator: { user: 'admin' } },
        helperConnectionFailure: { running: false, installed: false, reason: null },
      },
    });
    check('helper not installed names ezz operator install',
      helperNotInstalled.ok === false && helperNotInstalled.code === 'helper_unavailable'
      && helperNotInstalled.helperState === 'not_installed'
      && /operator helper is not installed/.test(helperNotInstalled.message)
      && /ezz operator install/.test(helperNotInstalled.fix),
      JSON.stringify({ message: helperNotInstalled.message, fix: helperNotInstalled.fix }));

    const thirdUser = owner.resolveProcessOwner({
      name: 'ez-cst-board',
      appUser: 'stranger',
      access: { ok: true, via: 'helper' },
      deps: {
        ...SERVICE_CONTEXT,
        currentUser: () => 'SYSTEM',
        serviceState: serviceStateWithOperator(),
      },
    });
    check('a third user is refused with the real owner, operator, service identity and helper state',
      thirdUser.ok === false && thirdUser.code === 'owner_mismatch'
      && thirdUser.owner === 'stranger' && thirdUser.operator === 'admin'
      && thirdUser.serviceAccount === 'NT AUTHORITY\\SYSTEM'
      && thirdUser.helper.connected === true
      && /belongs to OS user "stranger", not the operator "admin"/.test(thirdUser.message)
      && /the Easy DevOps service runs as NT AUTHORITY\\SYSTEM/.test(thirdUser.message)
      && /operator helper is connected/.test(thirdUser.message)
      && /Control "ez-cst-board" as stranger on that server/.test(thirdUser.fix),
      JSON.stringify({ message: thirdUser.message, fix: thirdUser.fix }));

    const linuxSame = owner.resolveProcessOwner({
      name: 'app',
      appUser: 'deploy',
      deps: { isWindows: false, serverMode: false, currentUser: 'deploy' },
    });
    check('Linux: an app owned by the current user runs directly, unchanged',
      linuxSame.ok === true && linuxSame.via === 'direct' && linuxSame.ownerKind === 'current');

    const personalSame = owner.resolveProcessOwner({
      name: 'app',
      appUser: 'kevin',
      deps: { isWindows: true, serverMode: false, currentUser: 'kevin', account: { user: 'kevin', serviceAccount: false } },
    });
    check('Windows Personal: an app owned by the current user runs directly, unchanged',
      personalSame.ok === true && personalSame.via === 'direct' && personalSame.ownerKind === 'current');

    const linuxOther = owner.resolveProcessOwner({
      name: 'app',
      appUser: 'other',
      deps: { isWindows: false, serverMode: false, currentUser: 'deploy' },
    });
    check('Linux: another user is refused with the original wording and no helper mention',
      linuxOther.ok === false && linuxOther.code === 'owner_mismatch'
      && linuxOther.owner === 'other' && linuxOther.serviceAccount === null
      && linuxOther.message === '"app" belongs to OS user "other", not "deploy".'
      && /Sign in as other/.test(linuxOther.fix),
      JSON.stringify({ message: linuxOther.message, fix: linuxOther.fix }));
  }

  // ── 2. Hub hub:manageProcess and hub:manageDeploy start/stop/restart ────────
  setGroup('2. Hub process actions route by owner');
  {
    db.dbSet('service-state', serviceStateWithOperator());
    hubLink.saveHubPermissions({ 'process.start': true, 'process.stop': true, 'process.restart': true });

    const makeRunner = ({ access, appUser = 'admin', installed = true }) => {
      const calls = [];
      return {
        calls,
        pm2Access: () => access,
        currentUser: () => 'SYSTEM',
        detect: async () => ({ installed, version: null, path: installed ? 'pm2' : null, error: null }),
        list: async () => ({ ok: true, error: null, apps: installed ? [{ name: 'ez-cst-board', user: appUser, managed: true, status: 'online' }] : [] }),
        stop: async (name) => { calls.push({ action: 'stop', name }); return { ok: true, output: 'stopped' }; },
        restart: async (name) => { calls.push({ action: 'restart', name }); return { ok: true, output: 'restarted' }; },
      };
    };

    const connected = makeRunner({ access: { ok: true, via: 'helper' } });
    const target = createTarget();
    await agent.handleManageProcess(
      { action: 'restart', name: 'ez-cst-board', requestId: 'req-owner-restart' },
      null,
      { target, runner: connected, deps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() } },
    );
    const restarted = target.last('command:result');
    check('hub:manageProcess restart of an operator-owned app succeeds and runs through the runner/helper',
      restarted?.ok === true
      && restarted?.data?.name === 'ez-cst-board'
      && restarted?.data?.action === 'restart'
      && connected.calls.some((c) => c.action === 'restart' && c.name === 'ez-cst-board'),
      JSON.stringify(restarted));

    const serviceOwnedRunner = makeRunner({ access: { ok: true, via: 'helper' }, appUser: 'NT AUTHORITY\\SYSTEM' });
    const serviceTarget = createTarget();
    await agent.handleManageProcess(
      { action: 'stop', name: 'ez-cst-board', requestId: 'req-owner-service' },
      null,
      { target: serviceTarget, runner: serviceOwnedRunner, deps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() } },
    );
    check('an app owned by the service identity is allowed directly',
      serviceTarget.last('command:result')?.ok === true
      && serviceOwnedRunner.calls.some((c) => c.action === 'stop'));

    const thirdRunner = makeRunner({ access: { ok: true, via: 'helper' }, appUser: 'stranger' });
    const thirdTarget = createTarget();
    await agent.handleManageProcess(
      { action: 'restart', name: 'ez-cst-board', requestId: 'req-owner-third' },
      null,
      { target: thirdTarget, runner: thirdRunner, deps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() } },
    );
    const thirdRefusal = thirdTarget.last('command:result');
    check('a third user is refused with owner_mismatch and the structured fields, nothing run',
      thirdRefusal?.ok === false
      && thirdRefusal?.data?.code === 'owner_mismatch'
      && thirdRefusal?.data?.reason === 'owner_mismatch'
      && thirdRefusal?.data?.owner === 'stranger'
      && thirdRefusal?.data?.operator === 'admin'
      && thirdRefusal?.data?.serviceAccount === 'NT AUTHORITY\\SYSTEM'
      && thirdRefusal?.data?.helper?.connected === true
      && thirdRunner.calls.length === 0
      && /belongs to OS user "stranger"/.test(thirdRefusal?.error ?? ''),
      JSON.stringify(thirdRefusal));

    const disconnectedRunner = makeRunner({
      access: {
        ok: false,
        reason: 'service_account',
        user: 'admin',
        message: 'PM2 runs under the user admin; the Easy DevOps service (NT AUTHORITY\\SYSTEM) cannot see it: the operator helper is running but the service is not connected: auth failed.',
        fix: 'Check ezz operator status and the helper log, then reconnect with ezz operator restart from an Administrator PowerShell.',
      },
    });
    const offTarget = createTarget();
    await agent.handleManageProcess(
      { action: 'restart', name: 'ez-cst-board', requestId: 'req-owner-off' },
      null,
      { target: offTarget, runner: disconnectedRunner, deps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() } },
    );
    const offRefusal = offTarget.last('command:result');
    check('helper disconnected refuses with the helper reason and ezz operator restart, nothing run',
      offRefusal?.ok === false
      && offRefusal?.data?.reason === 'service_account'
      && /service is not connected: auth failed/.test(offRefusal?.error ?? '')
      && /ezz operator restart from an Administrator PowerShell/.test(offRefusal?.data?.fix ?? '')
      && disconnectedRunner.calls.length === 0,
      JSON.stringify(offRefusal));

    // hub:manageDeploy start/stop/restart
    const loadApps = () => ({
      getApp: (id) => (id === 'cst-board' || id === 'stranger-app' ? { id } : null),
      pm2Name: (id) => `ez-${id}`,
      validateAppId: () => null,
    });
    const deployRunner = (appUsers) => {
      const calls = [];
      return {
        calls,
        pm2Access: () => ({ ok: true, via: 'helper' }),
        currentUser: () => 'SYSTEM',
        detect: async () => ({ installed: true, path: 'pm2' }),
        list: async () => ({ ok: true, apps: Object.entries(appUsers).map(([name, user]) => ({ name, user })) }),
        restart: async (name) => { calls.push({ action: 'restart', name }); return { ok: true, output: '' }; },
        stop: async (name) => { calls.push({ action: 'stop', name }); return { ok: true, output: '' }; },
      };
    };
    const okRunner = deployRunner({ 'ez-cst-board': 'admin' });
    const okTarget = createTarget();
    await agent.handleManageDeploy(
      { action: 'restart', id: 'cst-board', requestId: 'req-deploy-restart' },
      null,
      {
        target: okTarget,
        runner: okRunner,
        deps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() },
        loadApps: async () => loadApps(),
      },
    );
    const deployResult = okTarget.last('command:result');
    check('hub:manageDeploy restart of an operator-owned app succeeds through the helper route',
      deployResult?.ok === true
      && deployResult?.data?.name === 'ez-cst-board'
      && okRunner.calls.some((c) => c.action === 'restart'),
      JSON.stringify(deployResult));

    const badRunner = deployRunner({ 'ez-stranger-app': 'stranger' });
    const badTarget = createTarget();
    await agent.handleManageDeploy(
      { action: 'stop', id: 'stranger-app', requestId: 'req-deploy-stranger' },
      null,
      {
        target: badTarget,
        runner: badRunner,
        deps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() },
        loadApps: async () => loadApps(),
      },
    );
    const badResult = badTarget.last('command:result');
    check('hub:manageDeploy refuses a third user with owner_mismatch and spawns nothing',
      badResult?.ok === false && badResult?.data?.code === 'owner_mismatch'
      && badResult?.data?.owner === 'stranger' && badRunner.calls.length === 0,
      JSON.stringify(badResult));
  }

  // ── 3. Local dashboard Processes page ──────────────────────────────────────
  setGroup('3. dashboard /api/processes owner routing');
  {
    db.dbSet('service-state', serviceStateWithOperator());
    const makeController = ({ access, appUser = 'admin' }) => {
      const calls = [];
      const fakeRunner = {
        pm2Access: () => access,
        currentUser: () => 'SYSTEM',
        detect: async () => ({ installed: true, path: 'pm2' }),
        list: async () => ({ ok: true, apps: [{ name: 'ez-cst-board', user: appUser, managed: true }] }),
        restart: async (name) => { calls.push({ action: 'restart', name }); return { ok: true, output: 'restarted' }; },
        logs: async (name, opts) => { calls.push({ action: 'logs', name, lines: opts.lines }); return { ok: true, lines: ['line 1'] }; },
      };
      const controller = new ProcessesController({
        runner: fakeRunner,
        ownerDeps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() },
      });
      return { controller, calls };
    };

    const good = makeController({ access: { ok: true, via: 'helper' } });
    // The controller must route through its injected runner and the shared
    // owner decision; older versions used the module-level runner directly,
    // which this suite will not drive against a real machine.
    const injectable = typeof good.controller.checkOwner === 'function';
    check('dashboard ProcessesController uses the shared owner decision and an injectable runner',
      injectable === true, injectable ? '' : 'controller.action has no injectable owner check');
    const okRes = injectable
      ? await callHandler(good.controller.action.bind(good.controller), {
        params: { name: 'ez-cst-board', action: 'restart' },
      })
      : { statusCode: 0, body: null };
    check('dashboard restart of an operator-owned app succeeds and runs through the helper route',
      injectable && okRes.statusCode === 200 && okRes.body?.ok === true
      && good.calls.some((c) => c.action === 'restart' && c.name === 'ez-cst-board'),
      JSON.stringify(okRes.body));

    const goodLogs = injectable
      ? await callHandler(good.controller.logs.bind(good.controller), {
        params: { name: 'ez-cst-board' }, query: { lines: 50 },
      })
      : { statusCode: 0, body: null };
    check('dashboard logs of a helper-owned app succeed through the helper route',
      injectable && goodLogs.statusCode === 200 && goodLogs.body?.lines?.[0] === 'line 1'
      && good.calls.some((c) => c.action === 'logs'),
      JSON.stringify(goodLogs.body));

    const bad = makeController({ access: { ok: true, via: 'helper' }, appUser: 'stranger' });
    const badRes = injectable
      ? await callHandler(bad.controller.action.bind(bad.controller), {
        params: { name: 'ez-cst-board', action: 'restart' },
      })
      : { statusCode: 0, body: null };
    check('dashboard refuses a third user with the real owner, hint and structured fields',
      injectable && badRes.statusCode === 409
      && badRes.body?.code === 'owner_mismatch'
      && badRes.body?.owner === 'stranger'
      && badRes.body?.operator === 'admin'
      && /belongs to OS user "stranger"/.test(badRes.body?.error ?? '')
      && /Control "ez-cst-board" as stranger/.test(badRes.body?.hint ?? '')
      && bad.calls.length === 0,
      JSON.stringify(badRes.body));

    const badLogs = injectable
      ? await callHandler(bad.controller.logs.bind(bad.controller), {
        params: { name: 'ez-cst-board' }, query: {},
      })
      : { statusCode: 0, body: null };
    check('dashboard logs refuses a third user with the same shape and reads nothing',
      injectable && badLogs.statusCode === 409 && badLogs.body?.code === 'owner_mismatch'
      && bad.calls.length === 0, JSON.stringify(badLogs.body));

    const off = makeController({
      access: {
        ok: false,
        reason: 'service_account',
        user: 'admin',
        message: 'PM2 runs under the user admin; the Easy DevOps service (NT AUTHORITY\\SYSTEM) cannot see it: the operator helper is running but the service is not connected: auth failed.',
        fix: 'Check ezz operator status and the helper log, then reconnect with ezz operator restart from an Administrator PowerShell.',
      },
    });
    off.controller.ownerDeps = {
      ...off.controller.ownerDeps,
      helperConnectionFailure: { running: true, installed: true, reason: 'auth failed' },
    };
    const offRes = injectable
      ? await callHandler(off.controller.action.bind(off.controller), {
        params: { name: 'ez-cst-board', action: 'restart' },
      })
      : { statusCode: 0, body: null };
    check('dashboard with the helper disconnected refuses with the helper reason and fix',
      injectable && offRes.statusCode === 409 && offRes.body?.code === 'helper_unavailable'
      && /is not connected to it: auth failed/.test(offRes.body?.error ?? '')
      && /ezz operator restart from an Administrator PowerShell/.test(offRes.body?.hint ?? '')
      && off.calls.length === 0,
      JSON.stringify(offRes.body));
  }

  // ── 4. CLI processes ────────────────────────────────────────────────────────
  setGroup('4. ezz processes owner routing');
  {
    db.dbSet('service-state', serviceStateWithOperator());
    const makeCliDeps = ({ access, appUser = 'admin' }) => {
      const calls = [];
      return {
        calls,
        deps: {
          pm2Access: () => access,
          currentUser: () => 'SYSTEM',
          detect: async () => ({ installed: true, path: 'pm2' }),
          list: async () => ({ ok: true, apps: [{ name: 'ez-cst-board', user: appUser, managed: true }] }),
          restart: async (name) => { calls.push({ action: 'restart', name }); return { ok: true, output: 'restarted' }; },
          stop: async (name) => { calls.push({ action: 'stop', name }); return { ok: true, output: '' }; },
          logs: async (name, opts) => { calls.push({ action: 'logs', name, lines: opts.lines }); return { ok: true, lines: ['cli line'] }; },
          ownerDeps: { ...SERVICE_CONTEXT, serviceState: serviceStateWithOperator() },
          recordLocalAction: () => {},
        },
      };
    };

    const good = makeCliDeps({ access: { ok: true, via: 'helper' } });
    const goodCap = capture(good.deps);
    const goodCode = await processesCommand('restart', ['ez-cst-board'], {
      flags: new Set(['json', 'yes']), deps: goodCap.deps,
    });
    check('CLI restart of an operator-owned app succeeds through the helper route',
      goodCode === 0 && good.calls.some((c) => c.action === 'restart'),
      `code=${goodCode} out=${goodCap.stdout().slice(0, 200)}`);

    const bad = makeCliDeps({ access: { ok: true, via: 'helper' }, appUser: 'stranger' });
    const badCap = capture(bad.deps);
    const badCode = await processesCommand('restart', ['ez-cst-board'], {
      flags: new Set(['json', 'yes']), deps: badCap.deps,
    });
    let badJson = null;
    try { badJson = JSON.parse(badCap.stdout()); } catch { badJson = null; }
    check('CLI refuses a third user with owner_mismatch and runs nothing',
      badCode === 1 && badJson?.code === 'owner_mismatch'
      && badJson?.owner === 'stranger' && bad.calls.length === 0
      && !/Sign in as that user/.test(badCap.stdout()),
      badCap.stdout().slice(0, 300));

    const badLogsCap = capture(bad.deps);
    const badLogsCode = await processesCommand('logs', ['ez-cst-board'], {
      flags: new Set(['json']), deps: badLogsCap.deps,
    });
    let badLogsJson = null;
    try { badLogsJson = JSON.parse(badLogsCap.stdout()); } catch { badLogsJson = null; }
    check('CLI logs refuses a third user and reads nothing',
      badLogsCode === 1 && badLogsJson?.code === 'owner_mismatch'
      && /belongs to OS user "stranger"/.test(badLogsJson?.error ?? '')
      && bad.calls.length === 0, badLogsCap.stdout().slice(0, 200));
  }

  // ── 5. Engine: failed-release logs and owner checks ────────────────────────
  setGroup('5. failed release logs kept, capped, redacted and pruned');
  const secret = 'EZ17_SECRET_value_918273645';
  const gitStub = (() => {
    let files = {};
    const calls = [];
    const run = async (command, args) => {
      if (Array.isArray(args)) command = [command, ...args].join(' ');
      calls.push(String(command));
      if (command === 'git --version') return ok('git version 2.43.0');
      const init = /^git init -q (.+)$/.exec(command);
      if (init) {
        const dir = init[1];
        fs.mkdirSync(dir, { recursive: true });
        for (const [rel, content] of Object.entries(files)) {
          const file = path.join(dir, rel);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
        }
        return ok('');
      }
      if (/rev-parse HEAD/.test(command)) return ok(`${'a'.repeat(40)}\n`);
      return ok('');
    };
    return { run, calls, setFiles(next) { files = next; } };
  })();

  const commandStub = (() => {
    const calls = [];
    let failure = null;
    const runCommandLine = async (command, opts = {}) => {
      calls.push({ command });
      if (failure && command === failure.command) {
        opts.onData?.(`${failure.output}\n`);
        return { success: false, stdout: '', stderr: '', exitCode: 1 };
      }
      opts.onData?.(`ran: ${command}\n`);
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    return {
      calls,
      runCommandLine,
      fail(command, output) { failure = { command, output }; },
      clearFailures() { failure = null; },
    };
  })();

  const pm2Stub = (() => {
    const calls = [];
    let existing = [];
    let current = null;
    return {
      calls,
      get currentName() { return current?.name ?? null; },
      get currentDir() { return current?.dir ?? null; },
      setExisting(list) { existing = list; },
      clearExisting() { existing = []; },
      async detect() { return { installed: true, version: null, path: 'pm2', error: null }; },
      async list() {
        const apps = [...existing];
        if (current) apps.push({ name: current.name, status: 'online', restarts: 0, user: current.user });
        return { ok: true, error: null, apps };
      },
      async status(name) {
        const listed = await this.list();
        return { ok: true, daemonRunning: true, error: null, app: listed.apps.find((a) => a.name === name) ?? null };
      },
      async del(name) {
        calls.push({ type: 'delete', name });
        existing = existing.filter((a) => a.name !== name);
        if (current?.name === name) current = null;
        return { ok: true, output: '' };
      },
      async startConfig(file) {
        const config = JSON.parse(fs.readFileSync(file, 'utf8')).apps[0];
        calls.push({ type: 'start', file, dir: config.cwd, name: config.name });
        current = { name: config.name, dir: config.cwd, user: os.userInfo().username };
        return { ok: true, output: '' };
      },
      async save() { calls.push({ type: 'save' }); return { ok: true, output: '' }; },
      async reloadConfig() { calls.push({ type: 'reload' }); return { ok: true, output: '' }; },
      async logs() { return { ok: true, lines: [], output: '' }; },
    };
  })();

  let clock = Date.UTC(2026, 11, 19, 12, 0, 0);
  const deployDeps = {
    run: gitStub.run,
    runFile: gitStub.run,
    runCommandLine: commandStub.runCommandLine,
    runner: pm2Stub,
    probe: async () => ({ ok: true, status: 200, error: null }),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    sendNotification: async () => ({ ok: true }),
    syncDomain: async () => null,
    pm2Installed: () => true,
  };

  const deploy = async (id) => {
    const started = engine.startDeployment(id, { deps: deployDeps });
    if (!started.ok) return started;
    const run = await started.done;
    clock += 120_000;
    return run;
  };

  db.dbSet('deployApps', []);
  {
    const created = apps.createApp({
      id: 'logs-app',
      repoUrl: 'https://github.com/me/logs-app.git',
      branch: 'main',
      env: { API_TOKEN: secret },
      settings: {},
      notifyChannelIds: [],
    });
    check('test app registered', created.ok === true, created.errors?.join('; ') ?? '');

    const big = `BEGIN-OF-BIG-LOG\n${'log line of the failed build\n'.repeat(12_000)}END-OF-BIG-LOG\n`;
    gitStub.setFiles({
      'ez.json': JSON.stringify({ install: 'npm ci', build: 'npm run build', start: 'node server.js', port: 3000 }),
      'package.json': JSON.stringify({ name: 'logs-app', scripts: { start: 'node server.js' } }),
      '.kan-runtime/logs/build.log': `Building...\ntoken=${secret}\nfailed: real build error line\n`,
      'nested/big.log': big,
      'node_modules/pkg/ignored.log': 'must not be copied\n',
    });
    commandStub.fail('npm run build', 'build command failed');

    const failed = await deploy('logs-app');
    const logsRoot = store.appPaths('logs-app').failedLogs
      ?? path.join(TEST_DATA_DIR, 'missing-failed-logs');
    const relPath = '.kan-runtime/logs/build.log';
    const entries = Array.isArray(failed.failedLogs) ? failed.failedLogs : [];
    const kept = entries.find((e) => e.path === relPath);
    const bigKept = entries.find((e) => e.path === 'nested/big.log');
    check('a failed deploy keeps the release\'s *.log files in the run record',
      failed.status === 'failed' && Boolean(kept) && !entries.some((e) => /ignored\.log/.test(e.path)),
      JSON.stringify(entries));
    check('the failed release folder is still removed as before',
      !fs.existsSync(store.releaseDir('logs-app', failed.releaseId)));
    const storedFile = path.join(logsRoot, failed.id, ...relPath.split('/'));
    check('the kept log file is stored under failed-logs/<runId>/',
      fs.existsSync(storedFile)
      && JSON.stringify(failed.failedLogs).includes(relPath),
      storedFile);
    const storedText = fs.existsSync(storedFile) ? fs.readFileSync(storedFile, 'utf8') : '';
    check('the kept log is redacted: the app secret never reaches the kept copy',
      !storedText.includes(secret) && storedText.includes('***')
      && storedText.includes('failed: real build error line'),
      storedText.slice(0, 200));
    const bigStored = path.join(logsRoot, failed.id, 'nested', 'big.log');
    const bigText = fs.existsSync(bigStored) ? fs.readFileSync(bigStored, 'utf8') : '';
    check('a large log file is size-capped to the newest bytes and marked truncated',
      Boolean(bigKept) && bigKept.truncated === true
      && bigKept.keptBytes <= failedLogs.MAX_FAILED_LOG_BYTES
      && !bigText.includes('BEGIN-OF-BIG-LOG')
      && bigText.includes('END-OF-BIG-LOG'),
      JSON.stringify(bigKept));

    // Read API shapes
    const read = failedLogs.readFailedLog('logs-app', failed.id, relPath);
    check('readFailedLog returns the kept text and size',
      read && read.text.includes('real build error line') && !read.text.includes(secret) && read.size > 0);
    check('readFailedLog refuses traversal, absolute paths and unknown files',
      failedLogs.readFailedLog('logs-app', failed.id, '../state.json') === null
      && failedLogs.readFailedLog('logs-app', failed.id, 'C:/Windows/win.ini') === null
      && failedLogs.readFailedLog('logs-app', failed.id, 'missing.log') === null
      && failedLogs.readFailedLog('logs-app', failed.id, '') === null);

    // Dashboard controller run/failedLog
    const { default: DeploymentsController } = await import(srcUrl('dashboard/controllers/deploymentsController.js'));
    const controller = new DeploymentsController();
    const runRes = await callHandler(controller.run.bind(controller), { params: { id: 'logs-app', runId: failed.id } });
    check('dashboard run response carries failedLogs metadata and the deploy log',
      runRes.statusCode === 200 && Array.isArray(runRes.body?.failedLogs)
      && runRes.body.failedLogs.some((e) => e.path === relPath)
      && /build command failed/.test(runRes.body?.log ?? ''),
      JSON.stringify(runRes.body?.failedLogs));
    const hasFailedLogRoute = typeof controller.failedLog === 'function';
    const fileRes = hasFailedLogRoute
      ? await callHandler(controller.failedLog.bind(controller), {
        params: { id: 'logs-app', runId: failed.id }, query: { path: relPath },
      })
      : { statusCode: 0, body: null };
    check('dashboard failed-log route returns the kept file text, redacted',
      hasFailedLogRoute && fileRes.statusCode === 200 && fileRes.body?.path === relPath
      && /real build error line/.test(fileRes.body?.text ?? '')
      && !String(fileRes.body?.text ?? '').includes(secret),
      JSON.stringify(fileRes.body).slice(0, 200));
    const missingRes = hasFailedLogRoute
      ? await callHandler(controller.failedLog.bind(controller), {
        params: { id: 'logs-app', runId: failed.id }, query: { path: '../state.json' },
      })
      : { statusCode: 0 };
    check('dashboard failed-log route refuses a traversal path with 404',
      hasFailedLogRoute && missingRes.statusCode === 404);

    // Hub projection and commands
    const projected = telemetry.projectRunForHub(store.readRun('logs-app', failed.id), { 'deploy.logs': true });
    check('projectRunForHub keeps failedLogs metadata and no text',
      Array.isArray(projected.failedLogs) && projected.failedLogs.some((e) => e.path === relPath)
      && !JSON.stringify(projected.failedLogs).includes('real build error line'),
      JSON.stringify(projected.failedLogs));
    const legacyProjected = telemetry.projectRunForHub({ ...store.readRun('logs-app', failed.id), logSecurity: undefined }, {});
    check('projectRunForHub: an unmarked legacy run has failedLogs []',
      Array.isArray(legacyProjected.failedLogs) && legacyProjected.failedLogs.length === 0);

    const hubRun = await hubCommands.handleHubDeployCommand(
      { action: 'run', id: 'logs-app', runId: failed.id },
      { permissions: { 'deploy.logs': true } },
    );
    check('Hub run returns failedLogs metadata beside the log',
      Array.isArray(hubRun.failedLogs) && hubRun.failedLogs.some((e) => e.path === relPath),
      JSON.stringify(hubRun.failedLogs));
    let hubFile = null;
    try {
      hubFile = await hubCommands.handleHubDeployCommand(
        { action: 'runFailedLog', id: 'logs-app', runId: failed.id, path: relPath },
        { permissions: { 'deploy.logs': true } },
      );
    } catch { hubFile = null; }
    check('Hub runFailedLog returns the kept file text, redacted',
      Boolean(hubFile) && hubFile.path === relPath && /real build error line/.test(hubFile.text)
      && !hubFile.text.includes(secret), JSON.stringify(hubFile).slice(0, 200));
    let hubDenied = false;
    try {
      await hubCommands.handleHubDeployCommand(
        { action: 'runFailedLog', id: 'logs-app', runId: failed.id, path: relPath },
        { permissions: {} },
      );
    } catch (error) {
      hubDenied = /deploy\.logs/.test(error?.message ?? '');
    }
    check('Hub runFailedLog without deploy.logs is refused', hubDenied === true);

    // Prune: last 3 failed ones kept
    commandStub.clearFailures();
    commandStub.fail('npm run build', 'build command failed');
    const failed2 = await deploy('logs-app');
    const failed3 = await deploy('logs-app');
    const failed4 = await deploy('logs-app');
    const keptDirs = fs.existsSync(logsRoot) ? fs.readdirSync(logsRoot).sort() : [];
    check('only the last 3 failed runs\' kept-log folders are kept per app',
      [failed2, failed3, failed4].every((r) => r.status === 'failed' && Array.isArray(r.failedLogs) && r.failedLogs.length > 0)
      && keptDirs.length === 3
      && !keptDirs.includes(failed.id)
      && keptDirs.includes(failed4.id),
      JSON.stringify(keptDirs));
    const pruneRead = failedLogs.readFailedLog('logs-app', failed.id, relPath);
    check('the oldest pruned failed run\'s kept file is gone',
      pruneRead === null && (failed4.failedLogs ?? []).length > 0);

    commandStub.clearFailures();
  }

  // ── 6. Engine owner checks (start, delete, rollback) ────────────────────────
  setGroup('6. engine start, delete and rollback refuse a foreign PM2 owner');
  {
    db.dbSet('deployApps', []);
    const created = apps.createApp({
      id: 'owner-start',
      repoUrl: 'https://github.com/me/owner-start.git',
      branch: 'main',
      env: {},
      settings: {},
      notifyChannelIds: [],
    });
    check('owner test app registered', created.ok === true, created.errors?.join('; ') ?? '');
    gitStub.setFiles({
      'ez.json': JSON.stringify({ install: 'npm ci', build: 'npm run build', start: 'node server.js', port: 3000 }),
      'package.json': JSON.stringify({ name: 'owner-start', scripts: { start: 'node server.js' } }),
    });
    pm2Stub.calls.length = 0;
    pm2Stub.setExisting([{ name: 'ez-owner-start', user: 'stranger', status: 'online' }]);
    const refusedRun = await deploy('owner-start');
    check('a redeploy whose existing PM2 process belongs to a third user is refused at the start step',
      refusedRun.status === 'failed'
      && /belongs to OS user "stranger"/.test(refusedRun.error ?? '')
      && /PM2 keeps a separate process list per user/.test(refusedRun.error ?? '')
      && !pm2Stub.calls.some((c) => c.type === 'delete' || c.type === 'start'),
      JSON.stringify({ error: refusedRun.error, calls: pm2Stub.calls }));

    const removed = await engine.removeApp('owner-start', { deps: deployDeps });
    check('deleting an app whose PM2 process belongs to a third user is refused and deletes nothing',
      removed.ok === false && removed.status === 409
      && /belongs to OS user "stranger"/.test(removed.error ?? '')
      && !pm2Stub.calls.some((c) => c.type === 'delete'),
      JSON.stringify(removed));

    // Start when the owner matches the current user proceeds normally.
    pm2Stub.clearExisting();
    pm2Stub.calls.length = 0;
    const okRun = await deploy('owner-start');
    check('an app with no foreign owner deploys normally',
      okRun.status === 'success' && pm2Stub.calls.some((c) => c.type === 'start'),
      okRun.error ?? '');

    // Rollback restart refusal
    const state = store.readState('owner-start');
    pm2Stub.setExisting([{ name: 'ez-owner-start', user: 'stranger', status: 'online' }]);
    pm2Stub.calls.length = 0;
    const previousId = '20261219-000000-aaaaaa';
    const previousDir = store.releaseDir('owner-start', previousId);
    fs.mkdirSync(previousDir, { recursive: true });
    store.ensureEngineReleaseDir('owner-start', previousId);
    fs.writeFileSync(
      path.join(store.engineReleaseDir('owner-start', previousId), engine.PM2_CONFIG_FILE),
      JSON.stringify({ apps: [{ name: 'ez-owner-start', cwd: previousDir }] }),
    );
    fs.writeFileSync(
      path.join(store.engineReleaseDir('owner-start', previousId), 'ez.release.json'),
      JSON.stringify({ port: 3000, healthPath: '/', strict: false, sha: 'b'.repeat(40), ref: 'main' }),
    );
    store.writeState('owner-start', { current: state.current, previous: previousId });
    const rollback = engine.startRollback('owner-start', { deps: deployDeps });
    let rollbackRun = null;
    if (rollback.ok) rollbackRun = await rollback.done;
    check('a rollback restart of a foreign-owned PM2 process is refused before touching it',
      rollback.ok === true && rollbackRun?.status === 'failed'
      && /belongs to OS user "stranger"/.test(rollbackRun?.error ?? '')
      && !pm2Stub.calls.some((c) => c.type === 'delete' || c.type === 'start'),
      JSON.stringify({ ok: rollback.ok, error: rollbackRun?.error, calls: pm2Stub.calls }));
  }

  // ── 7. pm2Access refusal texts ─────────────────────────────────────────────
  setGroup('7. pm2Access messages: ezz operator restart, no manage-as-user alternative');
  {
    const serviceDeps = {
      isWindows: true,
      serverMode: true,
      account: SERVICE_ACCOUNT_OBJ,
      operator: { user: 'admin' },
      serviceIdentity: LOCAL_SYSTEM,
      helperAvailable: () => false,
    };
    const runningNotConnected = runner.pm2Access({
      deps: {
        ...serviceDeps,
        helperConnectionFailure: { running: true, installed: true, reason: 'service handshake failed' },
      },
    });
    check('helper running but service not connected: fix gives ezz operator restart, no "manage the apps as"',
      runningNotConnected.ok === false
      && /operator helper is running but the service is not connected: service handshake failed/.test(runningNotConnected.message)
      && /ezz operator restart from an Administrator PowerShell/.test(runningNotConnected.fix)
      && !/manage the apps on the server as/i.test(runningNotConnected.fix)
      && !/sign in/i.test(runningNotConnected.fix),
      JSON.stringify(runningNotConnected));

    const stopped = runner.pm2Access({
      deps: {
        ...serviceDeps,
        helperConnectionFailure: { running: false, installed: true, reason: 'the helper task is stopped' },
      },
    });
    check('helper installed but stopped: fix gives ezz operator start/restart, no "manage the apps as"',
      stopped.ok === false
      && /operator helper is installed but not running/.test(stopped.message)
      && /ezz operator start/.test(stopped.fix) && /ezz operator restart/.test(stopped.fix)
      && !/manage the apps on the server as/i.test(stopped.fix),
      JSON.stringify(stopped));
  }

  const failed = results.filter((r) => !r.passed);
  // (The section-5 guard above records a failure when failedLogs.js is absent.)
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` — ${f.detail}` : ''}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(1);
});
