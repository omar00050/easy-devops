/**
 * 1.4.11 Hub agent tests: D.11 reject-unknown agent contract, service:state /
 * nginx:status / certificate payload additions, hub:manageDomain rewrite,
 * hub:manageSSL takeOverUnmanaged, D.9 saveConfig/configBackup apply rules and
 * the PM2 operator-helper refusal wording.
 *
 * Run with:  node e2e/run.mjs hub-agent-1411
 *
 * No real nginx, PM2, ACME, certificate, scheduled task, Hub or service is
 * touched: every handler is driven with a fake target and injected
 * collaborators. Files live only under the runner's temporary data directory.
 */

// MUST be the first import: the guard refuses to run unless EZ_TEST and a
// throwaway EASY_DEVOPS_DATA_DIR were set before Node started.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { isDeepStrictEqual } from 'util';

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
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'agent1411', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A fake Hub socket: records every event the agent emits. */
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

function pick(obj, keys) {
  const out = {};
  for (const key of keys) out[key] = obj?.[key];
  return out;
}

function sameJson(a, b) {
  return isDeepStrictEqual(a, b);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(fn, { timeoutMs = 2_000, everyMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(everyMs);
  }
  return false;
}

async function main() {
  const agent = await import(srcUrl('core/hub/agent.js'));
  const hp = await import(srcUrl('core/hubPermissions.js'));
  const hubLink = await import(srcUrl('core/hubLink.js'));
  const ops = await import(srcUrl('core/cert-operations.js'));
  const cfg = await import(srcUrl('core/config.js'));
  const nginxGen = await import(srcUrl('core/nginx-conf-generator.js'));
  const pending = await import(srcUrl('core/nginx-pending.js'));

  const grant = (updates) => hubLink.saveHubPermissions(updates);

  /** Runs one handler and returns its command:result for a unique requestId. */
  async function runCommandVia(handler, payload, options = {}) {
    const target = createTarget();
    const requestId = `req-${Math.random().toString(16).slice(2)}`;
    await handler({ ...payload, requestId }, null, { target, ...options });
    return {
      target,
      result: target.all('command:result').find((r) => r.requestId === requestId) ?? null,
    };
  }

  // ── 1. pushNginxStatus: D.11 capabilities + owner ─────────────────────────
  setGroup('1. pushNginxStatus: rejectUnknown.capabilities and owner');
  {
    const oldCatchAll = {
      enabled: true, setting: true, notice: false, mode: 'reject_handshake',
      conflicts: [], nginxVersion: 'nginx/1.24.0',
    };
    const unknown = { hosts: [{ host: 'bad.example', count: 2, lastSeen: null }], source: 'easy-devops-unknown.log', note: '' };
    const ownerFixture = {
      owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, running: true,
      startupEntries: [{ kind: 'shortcut', file: 'nginx.lnk' }], fix: null, managed: true,
    };

    const target = createTarget();
    await agent.pushNginxStatus({
      target,
      deps: {
        getStatus: async () => ({ running: true, version: 'nginx/1.24.0' }),
        catchAllStatus: async () => ({ ...oldCatchAll, challengePath: true }),
        unknownHostsSeen: async () => unknown,
        nginxOwnerStatus: () => ownerFixture,
      },
    });
    const status = target.last('nginx:status');
    check('capabilities.manage is the literal true and challengePath true when supported',
      sameJson(status?.rejectUnknown?.capabilities, { manage: true, challengePath: true }),
      JSON.stringify(status?.rejectUnknown?.capabilities));
    check('old rejectUnknown fields are unchanged',
      status?.rejectUnknown?.enabled === true && status?.rejectUnknown?.setting === true
      && status?.rejectUnknown?.notice === false && status?.rejectUnknown?.mode === 'reject_handshake'
      && Array.isArray(status?.rejectUnknown?.conflicts) && status?.rejectUnknown?.conflicts.length === 0
      && status?.rejectUnknown?.nginxVersion === 'nginx/1.24.0'
      && sameJson(status?.rejectUnknown?.unknownHosts, unknown),
      JSON.stringify(status?.rejectUnknown));
    check('owner is present in the documented shape',
      sameJson(status?.owner, ownerFixture),
      JSON.stringify(status?.owner));

    // Old-Hub projection: every pre-1.4.11 nginx:status field equals the old fixture.
    const oldFixture = {
      running: true,
      version: 'nginx/1.24.0',
      rejectUnknown: { ...oldCatchAll, unknownHosts: unknown },
    };
    const projection = {
      running: status?.running,
      version: status?.version,
      rejectUnknown: pick(status?.rejectUnknown, [
        'enabled', 'setting', 'notice', 'mode', 'conflicts', 'nginxVersion', 'unknownHosts',
      ]),
    };
    check('old-Hub projection deep-equals the pre-1.4.11 fixture',
      sameJson(projection, oldFixture),
      JSON.stringify(projection));

    const noChallenge = createTarget();
    await agent.pushNginxStatus({
      target: noChallenge,
      deps: {
        getStatus: async () => ({ running: false, version: null }),
        catchAllStatus: async () => ({ ...oldCatchAll, enabled: false, challengePath: false }),
        unknownHostsSeen: async () => unknown,
        nginxOwnerStatus: () => ownerFixture,
      },
    });
    check('challengePath is false when the catch-all lacks the ACME location',
      noChallenge.last('nginx:status')?.rejectUnknown?.capabilities?.challengePath === false
      && noChallenge.last('nginx:status')?.rejectUnknown?.capabilities?.manage === true,
      JSON.stringify(noChallenge.last('nginx:status')?.rejectUnknown?.capabilities));

    const failed = createTarget();
    await agent.pushNginxStatus({
      target: failed,
      deps: {
        getStatus: async () => ({ running: true, version: 'nginx/1.24.0' }),
        catchAllStatus: async () => { throw new Error('unreadable nginx tree'); },
        unknownHostsSeen: async () => unknown,
        nginxOwnerStatus: () => { throw new Error('owner probe failed'); },
      },
    });
    const failedStatus = failed.last('nginx:status');
    check('catch-all/owner failure fails safe: challengePath false, owner null, fields kept',
      sameJson(failedStatus?.rejectUnknown?.capabilities, { manage: true, challengePath: false })
      && failedStatus?.owner === null
      && failedStatus?.running === true && failedStatus?.version === 'nginx/1.24.0',
      JSON.stringify(failedStatus));
  }

  // ── 2. handleNginxAction rejectUnknown expectedEnabled ────────────────────
  setGroup('2. hub:nginxAction rejectUnknown expectedEnabled precondition');
  {
    grant({
      'nginx.config.edit': true, 'nginx.reload': true,
      'nginx.view': true, 'nginx.config.view': true,
    });
    const calls = [];
    const currentFixture = {
      enabled: false, setting: false, notice: false, mode: null, nginxVersion: 'nginx/1.24.0',
    };
    const coreSuccess = {
      ok: true, enabled: true, mode: 'reject_handshake', nginxVersion: 'nginx/1.24.0',
      output: 'nginx: test is successful', reloaded: true, restored: false, pendingApply: null,
    };
    const makeCatchAll = (statusOverride = null) => ({
      status: async () => ({ ...currentFixture, ...(statusOverride ?? {}) }),
      enable: async (opts) => {
        calls.push(['enable', opts]);
        return { ...coreSuccess, ...(opts && opts.resultOverride ? opts.resultOverride : {}) };
      },
      disable: async () => {
        calls.push(['disable']);
        return {
          ok: true, removed: true, enabled: false, output: 'nginx: test is successful',
          reloaded: true, restored: false, pendingApply: null,
        };
      },
    });
    const runReject = async (payload, catchAll = makeCatchAll()) => {
      const out = await runCommandVia(agent.handleNginxAction, payload, {
        catchAll,
        pushStatus: async () => {},
        notify: () => {},
      });
      return out.result;
    };

    let before = calls.length;
    const absent = await runReject({ action: 'rejectUnknown', enabled: true });
    check('expectedEnabled absent proceeds and returns the core fields additively',
      absent?.ok === true && absent?.data?.action === 'rejectUnknown'
      && absent?.data?.enabled === true
      && absent?.data?.output === 'nginx: test is successful'
      && absent?.data?.reloaded === true && absent?.data?.restored === false
      && absent?.data?.pendingApply === null
      && calls.length === before + 1 && calls.at(-1)?.[0] === 'enable',
      JSON.stringify({ result: absent, calls }));

    before = calls.length;
    const nullExpected = await runReject({ action: 'rejectUnknown', enabled: true, expectedEnabled: null });
    check('expectedEnabled null means no check and proceeds',
      nullExpected?.ok === true && calls.length === before + 1,
      JSON.stringify(nullExpected));

    before = calls.length;
    const matchingTrue = await runReject(
      { action: 'rejectUnknown', enabled: false, expectedEnabled: false },
      makeCatchAll({ enabled: false }),
    );
    check('matching boolean proceeds (disable path) and carries output/reloaded/pendingApply',
      matchingTrue?.ok === true && calls.length === before + 1 && calls.at(-1)?.[0] === 'disable'
      && matchingTrue?.data?.reloaded === true
      && matchingTrue?.data?.output === 'nginx: test is successful'
      && matchingTrue?.data?.pendingApply === null,
      JSON.stringify({ result: matchingTrue, calls }));

    before = calls.length;
    const mismatched = await runReject(
      { action: 'rejectUnknown', enabled: true, expectedEnabled: true },
      makeCatchAll({ enabled: false }),
    );
    const current = mismatched?.data?.current;
    check('mismatching boolean is refused with code state_changed and no change',
      mismatched?.ok === false && mismatched?.data?.code === 'state_changed'
      && mismatched?.data?.ok === false && calls.length === before,
      JSON.stringify({ result: mismatched, calls }));
    check('state_changed current has exactly the five documented fields',
      sameJson(current, {
        enabled: false, setting: false, notice: false, mode: null, nginxVersion: 'nginx/1.24.0',
      })
      && sameJson(Object.keys(current ?? {}).sort(), ['enabled', 'mode', 'nginxVersion', 'notice', 'setting']),
      JSON.stringify(current));
    check('state_changed carries the exact error and fix',
      mismatched?.error === 'The "Reject unknown domains" setting changed on the server since it was last read. Refresh and confirm again.'
      && mismatched?.data?.fix === 'Refresh the server status, then confirm the change again.',
      JSON.stringify(mismatched));

    for (const bad of ['yes', 1, {}]) {
      before = calls.length;
      const refused = await runReject({ action: 'rejectUnknown', enabled: true, expectedEnabled: bad });
      check(`expectedEnabled ${JSON.stringify(bad)} is refused without changing anything`,
        refused?.ok === false && refused?.error === 'expectedEnabled must be true, false or null.'
        && calls.length === before,
        JSON.stringify(refused));
    }

    const failureCalls = [];
    const failingCatchAll = {
      status: async () => ({ ...currentFixture }),
      enable: async () => {
        failureCalls.push('enable');
        return {
          ok: false, code: 'nginx_reload_failed', error: 'nginx reload failed: boom',
          fix: 'Check nginx and try again.', restored: false, output: 'boom',
          reloaded: false, pendingApply: { reason: 'reload_failed' },
        };
      },
      disable: async () => { failureCalls.push('disable'); return { ok: true }; },
    };
    const failed = await runReject(
      { action: 'rejectUnknown', enabled: true, expectedEnabled: false },
      failingCatchAll,
    );
    check('a failure carries restored and output inside err.data',
      failed?.ok === false && failed?.error === 'nginx reload failed: boom'
      && failed?.data?.ok === false && failed?.data?.code === 'nginx_reload_failed'
      && failed?.data?.restored === false && failed?.data?.output === 'boom'
      && failed?.data?.reloaded === false
      && failed?.data?.pendingApply?.reason === 'reload_failed'
      && failureCalls.length === 1,
      JSON.stringify(failed));
  }

  // ── 3. service:state additions ────────────────────────────────────────────
  setGroup('3. service:state: operatorHelper, nginxOwner, pendingNginxApply, pm2.via');
  {
    const markerDir = scratch('service-state');
    const dataDir = markerDir;
    const helperFixture = {
      supported: true, installed: true, installedByRecord: true, running: true,
      state: 'running', version: '1.4.11', expectedVersion: '1.4.11',
      serviceConnected: true, lastError: null, fix: null,
      text: 'Operator helper: running (v1.4.11)',
    };
    const ownerFixture = {
      managed: true, startWithService: true, running: true, owner: 'service',
      ownerName: 'NT SERVICE\\EasyDevOps', isService: true,
      startupEntries: [{ kind: 'task', name: 'nginx' }], fix: null, text: 'nginx is owned by the service',
    };
    const serviceStateFixture = {
      installed: true, running: true, detail: 'ok', mechanism: 'winsw', mode: 'server',
      startsAt: 'boot', stoppedByUser: false, jobsRunningHere: true, runningAsService: true,
      version: '1.4.11', dataDir, serverMode: true, startedAt: null,
    };
    const baseDeps = (overrides = {}) => ({
      dataDir,
      serviceState: () => serviceStateFixture,
      account: { user: 'admin', home: '/home/admin', serviceAccount: false },
      pm2Deps: { isWindows: false, serverMode: false, account: { user: 'admin', home: '/home/admin', serviceAccount: false } },
      pm2State: async () => ({ state: 'empty', reason: null, message: null, fix: null, user: null, version: null }),
      list: async () => ({ ok: true, apps: [] }),
      checkDrift: () => null,
      failingRenewals: () => [],
      readServiceState: () => ({ operatorConfigAccess: null, pm2Boot: null }),
      dev: false,
      helperStatus: async () => helperFixture,
      nginxOwner: async () => ownerFixture,
      pm2Access: () => ({ ok: true, via: 'helper' }),
      ...overrides,
    });

    const target = createTarget();
    await agent.pushServiceState({ target, deps: baseDeps() });
    const state = target.last('service:state');
    check('operatorHelper is the helperStatus result',
      sameJson(state?.operatorHelper, helperFixture),
      JSON.stringify(state?.operatorHelper));
    check('nginxOwner has exactly the documented additive fields',
      sameJson(state?.nginxOwner, ownerFixture)
      && sameJson(Object.keys(state?.nginxOwner ?? {}).sort(),
        ['fix', 'isService', 'managed', 'owner', 'ownerName', 'running', 'startWithService', 'startupEntries', 'text']),
      JSON.stringify(state?.nginxOwner));
    check('pendingNginxApply is {pending:false} when no marker exists',
      sameJson(state?.pendingNginxApply, { pending: false }),
      JSON.stringify(state?.pendingNginxApply));
    check('pm2.via is helper when pm2Access reports via helper',
      state?.pm2?.via === 'helper' && state?.pm2?.state === 'empty',
      JSON.stringify(state?.pm2));

    // Pre-1.4.11 fixture from hub-agent-1410, projected to the old keys.
    const oldServiceFixture = {
      installed: true,
      running: true,
      status: 'ok',
      mechanism: 'winsw',
      mode: 'server',
      startsAt: 'boot',
      stoppedByUser: false,
      jobsRunningHere: true,
      enabledOnBoot: true,
      dev: false,
      pm2Installed: true,
      pm2Version: null,
      uptimeMs: null,
      versionDrift: null,
      runningAsService: true,
      version: '1.4.11',
      dataDir,
      serverMode: true,
      runAs: 'NT SERVICE\\EasyDevOps',
      pm2: { state: 'empty', reason: null, message: null, fix: null, user: null },
      failingRenewals: { count: 0, first: [] },
      operatorConfigAccess: null,
      pm2Boot: null,
    };
    const oldKeys = [
      'installed', 'running', 'status', 'mechanism', 'mode', 'startsAt', 'stoppedByUser',
      'jobsRunningHere', 'enabledOnBoot', 'dev', 'pm2Installed', 'pm2Version', 'uptimeMs',
      'versionDrift', 'runningAsService', 'version', 'dataDir', 'serverMode', 'runAs',
      'failingRenewals', 'operatorConfigAccess', 'pm2Boot',
    ];
    const oldProjection = pick(state, oldKeys);
    oldProjection.pm2 = pick(state?.pm2, ['state', 'reason', 'message', 'fix', 'user']);
    check('old-Hub service:state projection deep-equals the pre-1.4.11 fixture',
      sameJson(oldProjection, oldServiceFixture),
      JSON.stringify(oldProjection));
    check('new service:state fields are additive',
      'operatorHelper' in (state ?? {}) && 'nginxOwner' in (state ?? {})
      && 'pendingNginxApply' in (state ?? {}) && 'via' in (state?.pm2 ?? {}),
      JSON.stringify(Object.keys(state ?? {})));

    // Real pending marker file read from the temp data dir.
    pending.setPendingApply({
      reason: 'reload_failed', detail: 'nginx: reload failed', files: ['/etc/nginx/conf.d/a.conf'], dataDir,
    });
    const pendingTarget = createTarget();
    await agent.pushServiceState({ target: pendingTarget, deps: baseDeps() });
    const pendingState = pendingTarget.last('service:state');
    check('pendingNginxApply reflects a real marker file',
      pendingState?.pendingNginxApply?.pending === true
      && pendingState?.pendingNginxApply?.reason === 'reload_failed'
      && pendingState?.pendingNginxApply?.detail === 'nginx: reload failed'
      && pendingState?.pendingNginxApply?.files?.[0] === '/etc/nginx/conf.d/a.conf',
      JSON.stringify(pendingState?.pendingNginxApply));
    pending.clearPendingApply({ dataDir });
    check('cleared marker reads as pending:false again',
      pending.readPendingApply({ dataDir }).pending === false);

    // pm2.via null when pm2Access does not report via helper.
    const noViaTarget = createTarget();
    await agent.pushServiceState({
      target: noViaTarget,
      deps: baseDeps({ pm2Access: () => ({ ok: true }) }),
    });
    check('pm2.via is null when pm2Access is ok without the helper',
      noViaTarget.last('service:state')?.pm2?.via === null
      && noViaTarget.last('service:state')?.pm2?.state === 'empty',
      JSON.stringify(noViaTarget.last('service:state')?.pm2));

    const refusingViaTarget = createTarget();
    await agent.pushServiceState({
      target: refusingViaTarget,
      deps: baseDeps({ pm2Access: () => ({ ok: false, reason: 'service_account' }) }),
    });
    check('pm2.via is null when pm2Access refuses',
      refusingViaTarget.last('service:state')?.pm2?.via === null,
      JSON.stringify(refusingViaTarget.last('service:state')?.pm2));

    // Failures stay null and never lose the old payload.
    const failingTarget = createTarget();
    await agent.pushServiceState({
      target: failingTarget,
      deps: baseDeps({
        dataDir: scratch('service-state-fail'),
        helperStatus: async () => { throw new Error('helper probe failed'); },
        nginxOwner: async () => { throw new Error('owner probe failed'); },
      }),
    });
    const failing = failingTarget.last('service:state');
    check('helper and owner probe failures become null without losing service:state',
      failing?.operatorHelper === null && failing?.nginxOwner === null
      && failing?.installed === true && failing?.pm2?.state === 'empty'
      && failing?.pendingNginxApply?.pending === false,
      JSON.stringify(failing));
  }

  // ── 4. Certificate payload: unmanaged ─────────────────────────────────────
  setGroup('4. certificate payload gains unmanaged (cert:expiry unchanged, ssl:certs new)');
  {
    const unmanagedFixture = [{
      certFile: '/etc/letsencrypt/live/a.example.com/fullchain.pem',
      keyFile: '/etc/letsencrypt/live/a.example.com/privkey.pem',
      names: ['a.example.com'], notAfter: '2027-01-01T00:00:00.000Z',
      daysLeft: 16, expired: false, nearExpiry: false,
      usedBy: ['/etc/nginx/conf.d/a.conf'],
    }];
    const target = createTarget();
    await agent.pushCertExpiry({
      target,
      deps: {
        listCerts: async () => [{
          domain: 'a.example.com', expiry: '2027-01-02T03:04:05.000Z', daysLeft: 17,
          status: 'valid', label: 'Valid',
        }],
        describeCertificate: async () => ({ served: { notAfter: '2027-01-03T00:00:00.000Z', fingerprintMatches: true } }),
        getAutoRenewState: () => ({}),
        listUnmanaged: async () => unmanagedFixture,
      },
    });
    const rows = target.last('cert:expiry');
    check('cert:expiry is still the same array payload with the old row fields',
      Array.isArray(rows) && rows.length === 1
      && rows[0]?.domain === 'a.example.com'
      && rows[0]?.expiresAt === '2027-01-02T03:04:05.000Z'
      && rows[0]?.daysLeft === 17 && rows[0]?.status === 'valid' && rows[0]?.label === 'Valid'
      && sameJson(rows[0]?.renewal, { lastResult: null, lastError: null, failures: 0, lastAttemptAt: null })
      && sameJson(rows[0]?.served, { notAfter: '2027-01-03T00:00:00.000Z', fingerprintMatches: true }),
      JSON.stringify(rows));
    const sslCerts = target.last('ssl:certs');
    check('ssl:certs carries the rows and the unmanaged array',
      Array.isArray(sslCerts?.certs) && sslCerts.certs.length === 1
      && sslCerts.certs[0]?.domain === 'a.example.com'
      && sameJson(sslCerts?.unmanaged, unmanagedFixture),
      JSON.stringify(sslCerts));

    const failing = createTarget();
    await agent.pushCertExpiry({
      target: failing,
      deps: {
        listCerts: async () => [],
        describeCertificate: async () => null,
        getAutoRenewState: () => ({}),
        listUnmanaged: async () => { throw new Error('nginx files unreadable'); },
      },
    });
    check('unmanaged list failure is null while the old cert:expiry payload still sends',
      Array.isArray(failing.last('cert:expiry'))
      && failing.last('ssl:certs')?.unmanaged === null,
      JSON.stringify(failing.last('ssl:certs')));
  }

  // ── 5. Permissions + hub:manageDomain rewrite ─────────────────────────────
  setGroup('5. hub:manageDomain rewrite: permission map, success and refusals');
  {
    check('rewrite permission is domains.edit + nginx.reload',
      sameJson(hp.permissionForCommand('hub:manageDomain', { action: 'rewrite' }),
        ['domains.edit', 'nginx.reload']),
      JSON.stringify(hp.permissionForCommand('hub:manageDomain', { action: 'rewrite' })));
    const both = { ...hp.defaultPermissions(), 'domains.edit': true, 'nginx.reload': true };
    check('rewrite needs both permissions',
      hp.checkCommandAllowed('hub:manageDomain', { action: 'rewrite' },
        { ...hp.defaultPermissions(), 'domains.edit': true }).allowed === false
      && hp.checkCommandAllowed('hub:manageDomain', { action: 'rewrite' },
        { ...hp.defaultPermissions(), 'nginx.reload': true }).allowed === false
      && hp.checkCommandAllowed('hub:manageDomain', { action: 'rewrite' }, both).allowed === true);

    const rewriteCalls = [];
    const loadRewrite = async () => ({
      rewriteDomainConfig: async (name, options) => {
        rewriteCalls.push({ name, options });
        if (name === 'hand.example.com') {
          const err = new Error('The nginx config for hand.example.com was edited by hand.');
          err.code = 'hand_edited';
          throw err;
        }
        if (name === 'fail.example.com') {
          return {
            ok: false, code: 'nginx_test_failed', error: 'nginx -t failed: bad syntax',
            output: 'bad syntax', restored: true, saved: false,
          };
        }
        return {
          ok: true, confPath: `/nginx/conf.d/${name}.conf`, output: 'test ok',
          backups: [{ id: 'b1' }], saved: true, applied: true, reloaded: true,
          pendingApply: null, warnings: [],
        };
      },
    });
    const noTouches = {
      loadRewrite,
      pushStatus: async () => {},
      pushConfigs: async () => {},
      notify: () => {},
      deps: { marker: 'passed-through' },
    };

    grant({ 'domains.edit': true, 'nginx.reload': false });
    const noReload = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite', name: 'site.example.com' }, noTouches)).result;
    check('rewrite without nginx.reload is refused before calling core',
      noReload?.ok === false && /nginx\.reload/.test(noReload?.error ?? '')
      && rewriteCalls.length === 0,
      JSON.stringify({ noReload, calls: rewriteCalls.length }));

    grant({ 'domains.edit': false, 'nginx.reload': true });
    const noEdit = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite', name: 'site.example.com' }, noTouches)).result;
    check('rewrite without domains.edit is refused before calling core',
      noEdit?.ok === false && /domains\.edit/.test(noEdit?.error ?? '')
      && rewriteCalls.length === 0,
      JSON.stringify({ noEdit, calls: rewriteCalls.length }));

    grant({ 'domains.edit': true, 'nginx.reload': true });
    const ok = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite', name: 'site.example.com', overwrite: true }, noTouches)).result;
    check('success returns the result with action rewrite and passes overwrite/deps',
      ok?.ok === true && ok?.data?.action === 'rewrite'
      && ok?.data?.reloaded === true && ok?.data?.confPath === '/nginx/conf.d/site.example.com.conf'
      && rewriteCalls.length === 1 && rewriteCalls[0].name === 'site.example.com'
      && rewriteCalls[0].options.overwrite === true
      && rewriteCalls[0].options.deps?.marker === 'passed-through',
      JSON.stringify({ ok, rewriteCalls }));

    const hand = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite', name: 'hand.example.com' }, noTouches)).result;
    check('hand_edited refusal keeps its code and message',
      hand?.ok === false && hand?.data?.code === 'hand_edited'
      && hand?.data?.action === 'rewrite'
      && /edited by hand/.test(hand?.error ?? ''),
      JSON.stringify(hand));

    const failed = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite', name: 'fail.example.com' }, noTouches)).result;
    check('other rewrite failure is a structured refusal with the core result',
      failed?.ok === false && failed?.data?.code === 'nginx_test_failed'
      && failed?.data?.output === 'bad syntax' && failed?.data?.restored === true
      && failed?.error === 'nginx -t failed: bad syntax',
      JSON.stringify(failed));

    const callsBeforeInvalid = rewriteCalls.length;
    const badName = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite', name: '../evil.example.com' }, noTouches)).result;
    const longName = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite', name: `${'a'.repeat(250)}.com` }, noTouches)).result;
    const missingName = (await runCommandVia(agent.handleManageDomain,
      { action: 'rewrite' }, noTouches)).result;
    check('rewrite rejects missing, overlong and path-separator names without calling core',
      badName?.ok === false && longName?.ok === false && missingName?.ok === false
      && rewriteCalls.length === callsBeforeInvalid,
      JSON.stringify({ badName, longName, missingName, calls: rewriteCalls.length }));
  }

  // ── 6. hub:manageSSL takeOverUnmanaged ────────────────────────────────────
  setGroup('6. hub:manageSSL takeOverUnmanaged: permissions, preview, success, failure');
  {
    check('preview permission is nginx.config.view; confirm true needs issue + edit + reload',
      hp.permissionForCommand('hub:manageSSL', { action: 'takeOverUnmanaged' }) === 'nginx.config.view'
      && hp.permissionForCommand('hub:manageSSL', { action: 'takeOverUnmanaged', confirm: false }) === 'nginx.config.view'
      && hp.permissionForCommand('hub:manageSSL', { action: 'takeOverUnmanaged', confirm: 'true' }) === 'nginx.config.view'
      && sameJson(hp.permissionForCommand('hub:manageSSL', { action: 'takeOverUnmanaged', confirm: true }),
        ['ssl.issue', 'nginx.config.edit', 'nginx.reload']),
      JSON.stringify(hp.permissionForCommand('hub:manageSSL', { action: 'takeOverUnmanaged', confirm: true })));
    const previewPerms = { ...hp.defaultPermissions(), 'nginx.config.view': true };
    const fullPerms = {
      ...hp.defaultPermissions(), 'nginx.config.view': true,
      'ssl.issue': true, 'nginx.config.edit': true, 'nginx.reload': true,
    };
    check('confirm true is refused when any of the three permissions is off',
      hp.checkCommandAllowed('hub:manageSSL', { action: 'takeOverUnmanaged', confirm: true },
        { ...fullPerms, 'nginx.reload': false }).allowed === false
      && hp.checkCommandAllowed('hub:manageSSL', { action: 'takeOverUnmanaged', confirm: true },
        { ...fullPerms, 'ssl.issue': false }).allowed === false
      && hp.checkCommandAllowed('hub:manageSSL', { action: 'takeOverUnmanaged', confirm: true },
        fullPerms).allowed === true
      && hp.checkCommandAllowed('hub:manageSSL', { action: 'takeOverUnmanaged' },
        previewPerms).allowed === true);

    const takeOverCalls = [];
    const takeOverFn = async (options) => {
      takeOverCalls.push(options);
      if (!options.confirm) {
        return {
          ok: false, code: 'needs_confirmation', domain: 'a.example.com',
          message: 'Issue and install a managed certificate for a.example.com?',
        };
      }
      if (options.file.includes('fail.example.com')) {
        return {
          ok: false, code: 'issue_failed', domain: 'a.example.com',
          error: 'DNS did not resolve.', fix: 'Check DNS and try again.',
        };
      }
      return {
        ok: true, domain: 'a.example.com', certFile: options.file,
        managedCertPath: '/ssl/a.example.com/fullchain.pem',
        keyPath: '/ssl/a.example.com/privkey.pem', backupId: 'b1', reloaded: true,
      };
    };

    const preview = await ops.handleHubSslCommand(
      { action: 'takeOverUnmanaged', file: '/nginx/conf.d/a.conf', domain: 'a.example.com' },
      { takeOverFn },
    );
    check('confirm false returns the needs_confirmation result',
      preview?.ok === false && preview?.action === 'takeOverUnmanaged'
      && preview?.code === 'needs_confirmation' && preview?.domain === 'a.example.com'
      && /Issue and install a managed certificate/.test(preview?.error ?? '')
      && typeof preview?.fix === 'string' && preview.fix.length > 0
      && takeOverCalls.length === 1 && takeOverCalls[0].confirm === false,
      JSON.stringify({ preview, takeOverCalls }));

    const success = await ops.handleHubSslCommand(
      { action: 'takeOverUnmanaged', file: '/nginx/conf.d/a.conf', domain: 'a.example.com', confirm: true },
      { takeOverFn },
    );
    check('confirm true success returns action takeOverUnmanaged with the result',
      success?.ok === true && success?.action === 'takeOverUnmanaged'
      && success?.domain === 'a.example.com' && success?.backupId === 'b1'
      && success?.reloaded === true && takeOverCalls.at(-1)?.confirm === true,
      JSON.stringify(success));

    const issuanceFailure = await ops.handleHubSslCommand(
      { action: 'takeOverUnmanaged', file: '/nginx/conf.d/fail.example.com.conf', domain: 'a.example.com', confirm: true },
      { takeOverFn },
    );
    check('issuance failure returns the structured refusal with its fix',
      issuanceFailure?.ok === false && issuanceFailure?.code === 'issue_failed'
      && issuanceFailure?.error === 'DNS did not resolve.'
      && issuanceFailure?.fix === 'Check DNS and try again.',
      JSON.stringify(issuanceFailure));

    const invalid = [];
    for (const payload of [
      { action: 'takeOverUnmanaged' },
      { action: 'takeOverUnmanaged', file: 42 },
      { action: 'takeOverUnmanaged', file: 'x'.repeat(4097) },
      { action: 'takeOverUnmanaged', file: '/a.conf', domain: '../bad' },
    ]) {
      invalid.push(await ops.handleHubSslCommand(payload, { takeOverFn }));
    }
    check('invalid file/domain payloads are refused before calling core',
      invalid.every((r) => r?.ok === false && r?.code === 'invalid_payload')
      && takeOverCalls.length === 3,
      JSON.stringify({ invalid, calls: takeOverCalls.length }));

    // Through the agent: permission gate, refusal error surface, success.
    grant({
      'nginx.config.view': true, 'nginx.config.edit': true,
      'nginx.reload': true, 'ssl.issue': true,
    });
    const loadCommand = async () => ({
      handleHubSslCommand: (p, opts) => ops.handleHubSslCommand(p, { ...opts, takeOverFn }),
    });
    const agentSuccess = (await runCommandVia(agent.handleManageSSL,
      { action: 'takeOverUnmanaged', file: '/nginx/conf.d/a.conf', domain: 'a.example.com', confirm: true },
      { loadCommand })).result;
    check('agent hub:manageSSL takeOverUnmanaged success returns the result',
      agentSuccess?.ok === true && agentSuccess?.data?.action === 'takeOverUnmanaged'
      && agentSuccess?.data?.backupId === 'b1',
      JSON.stringify(agentSuccess));

    const agentFailure = (await runCommandVia(agent.handleManageSSL,
      { action: 'takeOverUnmanaged', file: '/nginx/conf.d/fail.example.com.conf', domain: 'a.example.com', confirm: true },
      { loadCommand })).result;
    check('agent wraps an issuance failure as a refusal error with data.code',
      agentFailure?.ok === false && agentFailure?.error === 'DNS did not resolve.'
      && agentFailure?.data?.code === 'issue_failed'
      && agentFailure?.data?.fix === 'Check DNS and try again.',
      JSON.stringify(agentFailure));

    grant({ 'nginx.config.view': true, 'ssl.issue': false, 'nginx.config.edit': false, 'nginx.reload': false });
    const before = takeOverCalls.length;
    const denied = (await runCommandVia(agent.handleManageSSL,
      { action: 'takeOverUnmanaged', file: '/nginx/conf.d/a.conf', domain: 'a.example.com', confirm: true },
      { loadCommand })).result;
    check('agent refuses confirm true without the three permissions and calls nothing',
      denied?.ok === false && /ssl\.issue/.test(denied?.error ?? '')
      && takeOverCalls.length === before,
      JSON.stringify(denied));
  }

  // ── 7. hub:saveConfig D.9 semantics ───────────────────────────────────────
  setGroup('7. hub:saveConfig D.9: reload failure keeps file + pending; test failure restores');
  {
    const root = scratch('save-d9');
    const nginxDir = path.join(root, 'nginx');
    const markerDir = path.join(root, 'data');
    fs.mkdirSync(nginxDir, { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });
    cfg.saveConfig({ ...cfg.loadConfig(), nginxDir, sslDir: path.join(root, 'ssl') });
    const confDir = nginxGen.getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    const confFile = path.join(confDir, 'site.conf');
    fs.writeFileSync(confFile, 'server { listen 8080; }\n', 'utf8');
    grant({ 'nginx.config.edit': true, 'nginx.reload': true });
    const noTouches = { pushStatus: async () => {}, pushConfigs: async () => {}, notify: () => {} };

    // Reload failure after a passed test: file stays, marker written, refusal.
    const reloadOutput = 'nginx: [error] OpenEvent("Global\\ngx_reload") failed (5: Access is denied)';
    const saveKeeps = async (filename, content) => {
      fs.writeFileSync(confFile, content, 'utf8');
      return { success: true, output: 'nginx: configuration file test is successful', backupId: 'bak-1', reloaded: false };
    };
    const reloadFails = async () => ({ success: false, output: reloadOutput });
    const reloadFail = (await runCommandVia(agent.handleSaveConfig,
      { filename: 'site.conf', content: 'server { listen 8081; }\n', reload: true },
      { save: saveKeeps, reload: reloadFails, dataDir: markerDir, ...noTouches })).result;
    const markerAfterReloadFail = pending.readPendingApply({ dataDir: markerDir });
    check('reload failure refuses with reload_failed saved true restored false pendingApply true',
      reloadFail?.ok === false && reloadFail?.data?.ok === false
      && reloadFail?.data?.code === 'reload_failed'
      && reloadFail?.data?.saved === true && reloadFail?.data?.restored === false
      && reloadFail?.data?.pendingApply === true
      && reloadFail?.data?.output === reloadOutput
      && reloadFail?.error === `Saved, but nginx did not take it - reload failed: ${reloadOutput}`,
      JSON.stringify(reloadFail));
    check('the tested file is kept after a reload failure',
      fs.readFileSync(confFile, 'utf8') === 'server { listen 8081; }\n',
      fs.readFileSync(confFile, 'utf8'));
    check('the pending marker records reload_failed with detail and file',
      markerAfterReloadFail.pending === true && markerAfterReloadFail.reason === 'reload_failed'
      && markerAfterReloadFail.detail === reloadOutput
      && markerAfterReloadFail.files?.includes(confFile),
      JSON.stringify(markerAfterReloadFail));

    // nginx -t failure: saveConfig restores; refusal says saved false restored true.
    pending.clearPendingApply({ dataDir: markerDir });
    const saveTestFails = async (filename, content) => {
      fs.writeFileSync(confFile, content, 'utf8');
      fs.writeFileSync(confFile, 'server { listen 8080; }\n', 'utf8'); // restored
      const err = new Error('nginx rejected the configuration');
      err.output = 'nginx: [emerg] invalid directive';
      throw err;
    };
    const testFail = (await runCommandVia(agent.handleSaveConfig,
      { filename: 'site.conf', content: 'server { bad; }\n', reload: true },
      { save: saveTestFails, reload: reloadFails, dataDir: markerDir, ...noTouches })).result;
    check('nginx -t failure restores and reports saved:false restored:true',
      testFail?.ok === false && testFail?.data?.code === 'nginx_test_failed'
      && testFail?.data?.saved === false && testFail?.data?.restored === true
      && /invalid directive/.test(testFail?.data?.output ?? '')
      && /nginx rejected/.test(testFail?.error ?? ''),
      JSON.stringify(testFail));
    check('the previous file content is back and no pending marker was written',
      fs.readFileSync(confFile, 'utf8') === 'server { listen 8080; }\n'
      && pending.readPendingApply({ dataDir: markerDir }).pending === false,
      fs.readFileSync(confFile, 'utf8'));

    // Success clears the pending marker and carries warnings.
    pending.setPendingApply({
      reason: 'reload_failed', detail: 'older failure', files: [confFile], dataDir: markerDir,
    });
    const saveOk = async (filename, content) => {
      fs.writeFileSync(confFile, content, 'utf8');
      return {
        success: true, output: 'nginx: configuration file test is successful',
        backupId: 'bak-2', reloaded: false,
        warnings: ['nginx: [warn] protocol options redefined'],
      };
    };
    const reloadOk = async () => ({ success: true, output: 'nginx: signal process started', warnings: [] });
    const success = (await runCommandVia(agent.handleSaveConfig,
      { filename: 'site.conf', content: 'server { listen 8082; }\n', reload: true },
      { save: saveOk, reload: reloadOk, dataDir: markerDir, ...noTouches })).result;
    check('success returns as today with reloaded true and the warnings',
      success?.ok === true && success?.data?.reloaded === true
      && success?.data?.backupId === 'bak-2' && success?.data?.reloadRequested === true
      && success?.data?.warnings?.includes('nginx: [warn] protocol options redefined'),
      JSON.stringify(success));
    check('a successful reload clears the pending marker',
      pending.readPendingApply({ dataDir: markerDir }).pending === false
      && fs.readFileSync(confFile, 'utf8') === 'server { listen 8082; }\n',
      JSON.stringify(pending.readPendingApply({ dataDir: markerDir })));
  }

  // ── 8. hub:configBackup restore D.9 mapping ───────────────────────────────
  setGroup('8. hub:configBackup restore D.9: reload failure mapped, success clears pending');
  {
    const markerDir = scratch('restore-d9');
    grant({ 'nginx.config.edit': true, 'nginx.reload': true });
    const noTouches = { pushStatus: async () => {}, pushConfigs: async () => {}, notify: () => {} };

    const restoreReloadFails = async () => {
      const err = new Error('Saved, but nginx did not take it - reload failed: boom');
      err.code = 'reload_failed';
      err.output = 'boom';
      err.reloadOutput = 'boom';
      err.restored = false;
      throw err;
    };
    const reloadFail = (await runCommandVia(agent.handleConfigBackup,
      { action: 'restore', filename: 'site.conf', id: 'bak-1' },
      { restore: restoreReloadFails, dataDir: markerDir, ...noTouches })).result;
    const marker = pending.readPendingApply({ dataDir: markerDir });
    check('restore reload_failed becomes a structured refusal with pending marker',
      reloadFail?.ok === false && reloadFail?.data?.code === 'reload_failed'
      && reloadFail?.data?.saved === true && reloadFail?.data?.restored === false
      && reloadFail?.data?.pendingApply === true && reloadFail?.data?.output === 'boom'
      && marker.pending === true && marker.reason === 'reload_failed'
      && marker.detail === 'boom',
      JSON.stringify({ reloadFail, marker }));

    const restoreTestFails = async () => {
      const err = new Error('nginx rejected the restored configuration');
      err.output = 'nginx: [emerg] bad';
      throw err;
    };
    const testFail = (await runCommandVia(agent.handleConfigBackup,
      { action: 'restore', filename: 'site.conf', id: 'bak-1' },
      { restore: restoreTestFails, dataDir: markerDir, ...noTouches })).result;
    check('restore test failure reports saved:false restored:true',
      testFail?.ok === false && testFail?.data?.code === 'nginx_test_failed'
      && testFail?.data?.saved === false && testFail?.data?.restored === true
      && testFail?.data?.output === 'nginx: [emerg] bad',
      JSON.stringify(testFail));

    const restoreOk = async () => ({ success: true, output: 'restored and tested', backupId: 'bak-2', reloaded: true });
    const ok = (await runCommandVia(agent.handleConfigBackup,
      { action: 'restore', filename: 'site.conf', id: 'bak-2' },
      { restore: restoreOk, dataDir: markerDir, ...noTouches })).result;
    check('restore success clears the pending marker and reports reloaded',
      ok?.ok === true && ok?.data?.reloaded === true && ok?.data?.backupId === 'bak-2'
      && pending.readPendingApply({ dataDir: markerDir }).pending === false,
      JSON.stringify({ ok, marker: pending.readPendingApply({ dataDir: markerDir }) }));
  }

  // ── 9. PM2 refusal wording and helper-backed manageProcess ────────────────
  setGroup('9. PM2 refusal wording names ezz operator install; helper mode works');
  {
    const baseFix = 'Manage these apps on the server as admin (the Easy DevOps dashboard there, or pm2 list). Hub process actions and Hub deploys need that PM2, so this server refuses them.';
    const updated = agent.withPm2HelperNote(baseFix, 'service_account');
    check('withPm2HelperNote appends the operator-helper install sentence',
      updated === `${baseFix} Install the operator helper: ezz operator install from an Administrator PowerShell (optional; see the docs).`
      && /ezz operator install/.test(updated)
      && !/planned for 1\.4\.11/.test(updated),
      String(updated));
    check('withPm2HelperNote leaves other reasons and empty fixes alone',
      agent.withPm2HelperNote('other fix', 'other_reason') === 'other fix'
      && agent.withPm2HelperNote('', 'service_account') === ''
      && agent.withPm2HelperNote(null, 'service_account') === null);
    check('withPm2HelperNote does not duplicate the install sentence',
      agent.withPm2HelperNote(updated, 'service_account') === updated,
      String(agent.withPm2HelperNote(updated, 'service_account')));

    grant({ 'process.start': true, 'process.stop': true, 'process.restart': true });
    const message = 'PM2 runs under the user admin; the Easy DevOps service (NT SERVICE\\EasyDevOps) cannot see it.';
    let untouched = 0;
    const refusingRunner = {
      pm2Access: () => ({ ok: false, reason: 'service_account', user: 'admin', message, fix: baseFix }),
      detect: async () => { untouched += 1; throw new Error('detect must not run'); },
      list: async () => { untouched += 1; throw new Error('list must not run'); },
      stop: async () => { untouched += 1; throw new Error('stop must not run'); },
      restart: async () => { untouched += 1; throw new Error('restart must not run'); },
    };
    const refused = (await runCommandVia(agent.handleManageProcess,
      { action: 'stop', name: 'some-app' },
      { runner: refusingRunner })).result;
    check('manageProcess refusal fix names ezz operator install (not a future release)',
      refused?.ok === false && refused?.data?.ok === false
      && refused?.data?.reason === 'service_account'
      && refused?.data?.fix === `${baseFix} Install the operator helper: ezz operator install from an Administrator PowerShell (optional; see the docs).`
      && /ezz operator install/.test(refused?.data?.fix ?? '')
      && !/planned for 1\.4\.11/.test(refused?.data?.fix ?? '')
      && sameJson(Object.keys(refused?.data ?? {}).sort(), ['fix', 'message', 'ok', 'reason', 'user'])
      && untouched === 0,
      JSON.stringify(refused));

    const deployRefused = (await runCommandVia(agent.handleManageDeploy,
      { action: 'start', id: 'app-1' },
      { runner: refusingRunner, pushApps: async () => {}, loadApps: async () => ({}) })).result;
    check('manageDeploy refusal carries the same updated fix and touches nothing',
      deployRefused?.ok === false && deployRefused?.data?.fix === refused?.data?.fix
      && untouched === 0,
      JSON.stringify(deployRefused));

    // Helper usable: pm2Access returns ok/via helper, so manageProcess acts.
    const actionCalls = [];
    const helperRunner = {
      pm2Access: () => ({ ok: true, via: 'helper' }),
      detect: async () => ({ installed: true, path: 'pm2' }),
      list: async () => ({ ok: true, apps: [{ name: 'my-app', user: 'EasyDevOps', managed: false }] }),
      currentUser: () => 'EasyDevOps',
      stop: async (name) => { actionCalls.push(['stop', name]); return { ok: true, output: 'stopped' }; },
      restart: async (name) => { actionCalls.push(['restart', name]); return { ok: true, output: 'restarted' }; },
      pm2State: async () => ({ state: 'available', reason: null, message: null, fix: null, user: null }),
    };
    const stopTarget = createTarget();
    const requestId = 'req-helper-stop';
    await agent.handleManageProcess(
      { action: 'stop', name: 'my-app', requestId },
      null,
      { target: stopTarget, runner: helperRunner, deps: {} },
    );
    const stopResult = stopTarget.all('command:result').find((r) => r.requestId === requestId);
    check('helper usable: manageProcess stop succeeds through the runner',
      stopResult?.ok === true && stopResult?.data?.name === 'my-app'
      && stopResult?.data?.action === 'stop' && stopResult?.data?.output === 'stopped'
      && actionCalls.some((c) => c[0] === 'stop' && c[1] === 'my-app'),
      JSON.stringify({ stopResult, actionCalls }));
    await waitUntil(() => Boolean(stopTarget.last('processes:list')));
    const pushedProcesses = stopTarget.last('processes:list');
    check('helper mode pm2 record carries via helper in processes:list too',
      pushedProcesses?.pm2?.via === 'helper',
      JSON.stringify(pushedProcesses?.pm2));
  }

  hubLink.clearHubLink();

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` — ${f.detail}` : ''}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(String(error?.stack || error) + '\n');
  process.exit(1);
});
