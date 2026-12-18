/**
 * Hub agent suite for 1.4.12 (Part C): `service:state.serverFeatures`,
 * the `system.serverFeatures` permission and the `hub:serverFeatures` command.
 *
 * Everything is fake: no socket, daemon, service, nginx, PM2 or real data is
 * touched. Run with:  node e2e/run.mjs hub-agent-1412
 */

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
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}
const sameJson = (a, b) => isDeepStrictEqual(a, b);

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'agent1412', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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

async function runCommandVia(handler, payload, options = {}) {
  const target = createTarget();
  const requestId = `req-${Math.random().toString(16).slice(2)}`;
  await handler({ ...payload, requestId }, null, { target, ...options });
  return {
    target,
    result: target.all('command:result').find((r) => r.requestId === requestId) ?? null,
  };
}

async function main() {
  const agent = await import(srcUrl('core/hub/agent.js'));
  const hp = await import(srcUrl('core/hubPermissions.js'));
  const hubLink = await import(srcUrl('core/hubLink.js'));
  const VERSION = '1.4.12';
  const grant = (updates) => hubLink.saveHubPermissions(updates);

  // ── 1. Permission catalog and mapping ────────────────────────────────────
  setGroup('1. system.serverFeatures permission is grantable and gates the command');
  {
    const system = hp.PERMISSION_TREE.find((g) => g.id === 'system');
    const leaf = system?.children?.find((c) => c.id === 'system.serverFeatures');
    check('the System group has a grantable system.serverFeatures leaf',
      Boolean(leaf) && leaf.comingSoon !== true
      && /Windows Server features/i.test(leaf.label ?? '')
      && hp.ALL_PERMISSION_IDS.includes('system.serverFeatures')
      && hp.GRANTABLE_PERMISSION_IDS.includes('system.serverFeatures')
      && !hp.COMING_SOON_PERMISSION_IDS.includes('system.serverFeatures'),
      JSON.stringify(leaf));
    check('permissionForCommand maps hub:serverFeatures to system.serverFeatures only',
      hp.permissionForCommand('hub:serverFeatures', { action: 'enableAll' }) === 'system.serverFeatures'
      && hp.permissionForCommand('hub:serverFeatures', { action: 'undo' }) === 'system.serverFeatures'
      && hp.permissionForCommand('hub:serverFeatures', {}) === 'system.serverFeatures');
    const none = hp.defaultPermissions();
    const only = { ...none, 'system.serverFeatures': true };
    check('checkCommandAllowed denies without the grant and allows with it',
      hp.checkCommandAllowed('hub:serverFeatures', { action: 'enableAll' }, none).allowed === false
      && hp.checkCommandAllowed('hub:serverFeatures', { action: 'undo' }, only).allowed === true,
      JSON.stringify(hp.checkCommandAllowed('hub:serverFeatures', { action: 'enableAll' }, none)));
  }

  // ── 2. service:state.serverFeatures ──────────────────────────────────────
  setGroup('2. service:state carries serverFeatures per feature and capabilities');
  {
    const dataDir = scratch('state');
    const helperFixture = {
      supported: true, installed: true, installedByRecord: true, running: true,
      state: 'running', version: VERSION, expectedVersion: VERSION,
      serviceConnected: true, lastError: null, fix: null, text: `Operator helper: running (v${VERSION})`,
    };
    const ownerFixture = {
      managed: true, startWithService: true, running: true, owner: 'service',
      ownerName: 'NT SERVICE\\EasyDevOps', isService: true,
      startupEntries: [], fix: null, text: 'nginx is owned by the service',
    };
    const serviceStateFixture = {
      installed: true, running: true, detail: 'ok', mechanism: 'winsw', mode: 'server',
      startsAt: 'boot', stoppedByUser: false, jobsRunningHere: true, runningAsService: true,
      version: VERSION, dataDir, serverMode: true, startedAt: null,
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

    const featureFixture = {
      supported: true, needed: true,
      features: {
        operatorHelper: { on: true, text: 'on — running (v1.4.12)' },
        nginxManagedByService: { on: true, text: 'on' },
        nginxStartWithService: { on: true, effective: true, text: 'on' },
        nginxOwner: { on: true, running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, text: 'on — owned by NT SERVICE\\EasyDevOps', fix: null },
        startupEntries: { on: true, count: 0, moved: 0, entries: [], text: 'on — no nginx Startup entries found', fix: null },
      },
      allOn: true, capabilities: { enableAll: true, undo: true },
      text: 'Windows Server features:\nAll Windows Server features are on.',
      lines: ['All Windows Server features are on.'],
    };
    const captured = [];
    const target = createTarget();
    await agent.pushServiceState({
      target,
      deps: baseDeps({
        serverFeatureStatus: async (args) => { captured.push(args); return featureFixture; },
      }),
    });
    const state = target.last('service:state');
    check('serverFeatures is reported with supported/needed/features/allOn/text/capabilities',
      sameJson(state?.serverFeatures, {
        supported: true, needed: true, features: featureFixture.features,
        allOn: true, text: featureFixture.text,
        capabilities: { enableAll: true, undo: true },
      }),
      JSON.stringify(state?.serverFeatures));
    check('service:state builds serverFeatures from the already-gathered helper and owner values',
      captured.length === 1
      && sameJson(captured[0].helper, helperFixture)
      && captured[0].owner?.owner === 'service' && captured[0].owner?.isService === true
      && captured[0].dataDir === dataDir,
      JSON.stringify({ helper: captured[0]?.helper?.state, owner: captured[0]?.owner?.owner }));
    check('the pre-1.4.12 service:state fields are unchanged alongside serverFeatures',
      state?.installed === true && state?.running === true
      && state?.pm2?.via === 'helper' && state?.nginxOwner?.owner === 'service');

    // Real core path with injected platform bits (no injected status function).
    const realTarget = createTarget();
    await agent.pushServiceState({
      target: realTarget,
      deps: baseDeps({
        isServerMode: true,
        serverFeatureDeps: {
          isWindows: true,
          isServerMode: true,
          loadConfig: () => ({ nginxManagedByService: true, nginxStartWithService: true }),
        },
      }),
    });
    const realState = realTarget.last('service:state')?.serverFeatures;
    check('the real server-feature status runs from the gathered values with no extra probe',
      realState?.supported === true && realState?.allOn === true
      && realState?.features?.operatorHelper?.on === true
      && realState?.features?.nginxManagedByService?.on === true
      && realState?.features?.nginxOwner?.on === true
      && realState?.features?.startupEntries?.on === true
      && realState?.capabilities?.enableAll === true
      && realState?.capabilities?.undo === true,
      JSON.stringify(realState));

    // Not Windows Server → supported false, capabilities false.
    const notNeededTarget = createTarget();
    await agent.pushServiceState({
      target: notNeededTarget,
      deps: baseDeps({
        serverFeatureStatus: async () => ({
          supported: false, needed: false, features: {}, allOn: false,
          text: 'Windows Server features are not needed on this machine.',
          capabilities: { enableAll: false, undo: false },
        }),
      }),
    });
    const notNeeded = notNeededTarget.last('service:state');
    check('unsupported platforms report serverFeatures supported:false with capabilities false',
      notNeeded?.serverFeatures?.supported === false
      && notNeeded?.serverFeatures?.needed === false
      && sameJson(notNeeded?.serverFeatures?.capabilities, { enableAll: false, undo: false })
      && sameJson(notNeeded?.serverFeatures?.features, {}),
      JSON.stringify(notNeeded?.serverFeatures));

    // A failing feature probe becomes null without losing service:state.
    const failedTarget = createTarget();
    await agent.pushServiceState({
      target: failedTarget,
      deps: baseDeps({ serverFeatureStatus: async () => { throw new Error('probe failed'); } }),
    });
    const failedState = failedTarget.last('service:state');
    check('a failing serverFeatures probe becomes null and never breaks service:state',
      failedState?.serverFeatures === null
      && failedState?.installed === true && failedState?.pm2?.state === 'empty',
      JSON.stringify({ serverFeatures: failedState?.serverFeatures, installed: failedState?.installed }));
  }

  // ── 3. hub:serverFeatures command ────────────────────────────────────────
  setGroup('3. hub:serverFeatures: permission, confirmation, elevation, per-step result');
  {
    grant({ 'system.serverFeatures': false });
    const dataDir = scratch('command');
    const calls = [];
    const okResult = {
      ok: true, supported: true, needed: true, action: 'enableAll',
      steps: [
        { id: 'operator-helper', title: 'Install and start the operator helper', status: 'ok', message: 'Installed and running.', fix: null },
        { id: 'nginx-settings', title: 'Turn on the nginx settings', status: 'ok', message: 'Both settings are on.', fix: null },
        { id: 'nginx-owner', title: 'Move nginx under the service', status: 'skipped', message: 'Already owned.', fix: null },
        { id: 'startup-cleanup', title: 'Move nginx Startup entries', status: 'ok', message: 'Moved 1 entry.', fix: null },
      ],
      status: { supported: true, allOn: true },
    };
    let resultToReturn = okResult;
    const featureDeps = { isWindows: true, isServerMode: true, isElevated: async () => true };
    const runState = { calls: [], pushed: 0 };
    const serviceStateFixture = {
      installed: true, running: true, detail: 'ok', mechanism: 'winsw', mode: 'server',
      startsAt: 'boot', stoppedByUser: false, jobsRunningHere: true, runningAsService: true,
      version: VERSION, dataDir, serverMode: true, startedAt: null,
    };
    const serviceStateDeps = {
      dataDir,
      serviceState: () => { runState.pushed += 1; return serviceStateFixture; },
      account: { user: 'admin', home: '/home/admin', serviceAccount: false },
      pm2Deps: { isWindows: false, serverMode: false, account: { user: 'admin', home: '/home/admin', serviceAccount: false } },
      pm2State: async () => ({ state: 'empty', reason: null, message: null, fix: null, user: null, version: null }),
      list: async () => ({ ok: true, apps: [] }),
      checkDrift: () => null,
      failingRenewals: () => [],
      readServiceState: () => ({ operatorConfigAccess: null, pm2Boot: null }),
      dev: false,
      helperStatus: async () => ({ installed: true, running: true, state: 'running', version: VERSION, expectedVersion: VERSION }),
      nginxOwner: async () => ({ running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [] }),
      pm2Access: () => ({ ok: true, via: 'helper' }),
      serverFeatureStatus: async () => ({ supported: true, needed: true, features: {}, allOn: true, text: '', capabilities: { enableAll: true, undo: true } }),
    };
    const deps = {
      dataDir,
      featureDeps,
      serviceStateDeps,
      enableAllServerFeatures: async (args) => { calls.push(args); return resultToReturn; },
    };

    const missingGrant = await runCommandVia(agent.handleServerFeatures, { action: 'enableAll', confirm: true }, { deps });
    check('without system.serverFeatures the command is refused and runs nothing',
      missingGrant.result?.ok === false && /system\.serverFeatures/.test(missingGrant.result?.error ?? '')
      && calls.length === 0,
      JSON.stringify(missingGrant.result));

    grant({ 'system.serverFeatures': true });
    calls.length = 0;
    const badAction = await runCommandVia(agent.handleServerFeatures, { action: 'start', confirm: true }, { deps });
    check('an unknown action is refused bad_request and runs nothing',
      badAction.result?.ok === false && badAction.result?.data?.code === 'bad_request'
      && calls.length === 0,
      JSON.stringify(badAction.result));

    resultToReturn = {
      ok: false, supported: true, code: 'needs_confirmation', action: 'enableAll',
      message: 'Enable all Windows Server features? Review the summary and confirm.',
      summary: 'Enable all Windows Server features:\n  [run] Move nginx under the service — sites down a few seconds',
      steps: [{ id: 'operator-helper', title: 'Install and start the operator helper', willRun: true, detail: 'x' }],
      willRun: 1, fix: 'Run ezz server enable-all --confirm from an Administrator PowerShell.',
    };
    const unconfirmed = await runCommandVia(agent.handleServerFeatures, { action: 'enableAll' }, { deps });
    check('missing confirm is refused needs_confirmation with the summary and steps',
      unconfirmed.result?.ok === false && unconfirmed.result?.data?.code === 'needs_confirmation'
      && /sites down a few seconds/.test(unconfirmed.result?.data?.summary ?? '')
      && unconfirmed.result?.data?.steps?.[0]?.id === 'operator-helper'
      && calls.length === 1 && calls[0].confirm === false && calls[0].undo === false
      && calls[0].deps === featureDeps,
      JSON.stringify(unconfirmed.result));

    resultToReturn = {
      ok: false, supported: true, code: 'elevation_required', needsElevation: true, action: 'undo',
      command: 'ezz server enable-all --undo --confirm', shell: 'Administrator PowerShell',
      error: 'Enabling or undoing Windows Server features needs an Administrator PowerShell.',
      fix: 'Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ezz server enable-all --undo --confirm',
      summary: 'Undo summary', steps: [],
    };
    const notElevated = await runCommandVia(agent.handleServerFeatures, { action: 'undo', confirm: true }, { deps });
    check('not elevated is refused elevation_required with command, shell and fix',
      notElevated.result?.ok === false && notElevated.result?.data?.code === 'elevation_required'
      && notElevated.result?.data?.command === 'ezz server enable-all --undo --confirm'
      && notElevated.result?.data?.shell === 'Administrator PowerShell'
      && /Administrator PowerShell/.test(notElevated.result?.data?.fix ?? '')
      && calls.at(-1).undo === true && calls.at(-1).confirm === true,
      JSON.stringify(notElevated.result));

    resultToReturn = {
      ok: true, supported: false, needed: false, action: 'enableAll', steps: [],
      message: 'Windows Server features are not needed on this machine.',
    };
    const unsupported = await runCommandVia(agent.handleServerFeatures, { action: 'enableAll', confirm: true }, { deps });
    check('Linux/Personal is refused unsupported with needed:false',
      unsupported.result?.ok === false && unsupported.result?.data?.code === 'unsupported'
      && unsupported.result?.data?.needed === false,
      JSON.stringify(unsupported.result));

    resultToReturn = {
      ok: false, supported: true, needed: true, action: 'enableAll', failed: 1,
      steps: [
        { id: 'operator-helper', title: 'Install and start the operator helper', status: 'ok', message: 'ok', fix: null },
        { id: 'nginx-owner', title: 'Move nginx under the service', status: 'failed', message: 'owner fix boom', fix: 'retry owner fix' },
      ],
      error: '1 of 2 steps failed; the others ran independently and the service was not broken.',
      fix: 'Fix each failed step using its fix above, then run ezz server status to check.',
    };
    const failedSteps = await runCommandVia(agent.handleServerFeatures, { action: 'enableAll', confirm: true }, { deps });
    check('a failed step returns ok:false with the complete per-step result and its fix',
      failedSteps.result?.ok === false
      && failedSteps.result?.data?.steps?.length === 2
      && failedSteps.result?.data?.steps[1]?.status === 'failed'
      && failedSteps.result?.data?.steps[1]?.fix === 'retry owner fix'
      && /1 of 2 steps failed/.test(failedSteps.result?.data?.error ?? ''),
      JSON.stringify(failedSteps.result));

    resultToReturn = okResult;
    const pushedBefore = runState.pushed;
    const success = await runCommandVia(agent.handleServerFeatures, { action: 'enableAll', confirm: true }, { deps });
    check('a successful action returns ok:true with action, steps and status',
      success.result?.ok === true
      && success.result?.data?.ok === true && success.result?.data?.action === 'enableAll'
      && success.result?.data?.steps?.length === 4
      && sameJson(success.result?.data?.steps, okResult.steps)
      && success.result?.data?.status?.allOn === true
      && calls.at(-1).undo === false && calls.at(-1).confirm === true && calls.at(-1).dataDir === dataDir,
      JSON.stringify(success.result));
    check('success pushes a fresh service:state after the action',
      runState.pushed > pushedBefore
      && success.target.last('service:state')?.serverFeatures?.supported === true,
      JSON.stringify({ pushedBefore, pushedAfter: runState.pushed }));

    // undo success passes undo:true
    resultToReturn = { ...okResult, action: 'undo' };
    const undoSuccess = await runCommandVia(agent.handleServerFeatures, { action: 'undo', confirm: true }, { deps });
    check('undo passes undo:true and returns its per-step steps',
      undoSuccess.result?.ok === true && undoSuccess.result?.data?.action === 'undo'
      && calls.at(-1).undo === true && calls.at(-1).confirm === true,
      JSON.stringify(undoSuccess.result));
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'-'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` - ${f.detail}` : ''}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  process.stderr.write(String(e.stack || e) + '\n');
  process.exit(1);
});
