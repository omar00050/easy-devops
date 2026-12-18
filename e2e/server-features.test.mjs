/**
 * Windows Server features suite (1.4.12, Part C): serverFeatureStatus,
 * enable-all / undo step independence and fail-safe behaviour, the CLI command
 * and the dashboard API (with the real controller, core and auth gate).
 *
 * Every collaborator is injected or a fake; the only real filesystem work is
 * under the runner's throwaway data directory. No real scheduled task, ACL,
 * service, nginx, PM2 or installation data is touched.
 *
 * Run with:  node e2e/run.mjs server-features
 */

import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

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

const VERSION = '1.4.12';

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'server-features', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const helperOff = () => ({
  supported: true, installed: false, installedByRecord: false, running: false,
  state: 'not_installed', version: null, expectedVersion: VERSION,
  serviceConnected: false, lastError: null, fix: 'run ezz operator install from an Administrator PowerShell.',
  text: 'Operator helper: not installed (optional) — install with ezz operator install from an Administrator PowerShell (Settings → Service also offers it).',
});
const helperOn = () => ({
  supported: true, installed: true, installedByRecord: true, running: true,
  state: 'running', version: VERSION, expectedVersion: VERSION,
  serviceConnected: true, lastError: null, fix: null,
  text: `Operator helper: running (v${VERSION})`,
});
const ownerUser = (entries = []) => ({
  supported: true, running: true, pids: [4242], owner: 'user', ownerName: 'DOMAIN\\admin',
  isService: false, startupEntries: entries, fix: 'nginx is running as DOMAIN\\admin, not the service.',
});
const ownerService = () => ({
  supported: true, running: true, pids: [4242], owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps',
  isService: true, startupEntries: [], fix: null,
});

function makeState(overrides = {}) {
  return {
    elevated: true,
    config: {
      nginxDir: 'C:\\nginx',
      sslDir: 'C:\\easy-devops\\ssl',
      nginxManagedByService: false,
      nginxStartWithService: false,
      ...(overrides.config ?? {}),
    },
    helper: overrides.helper ?? helperOff(),
    owner: overrides.owner ?? ownerUser(),
    ...(overrides.tail ?? {}),
  };
}

/**
 * Core deps backed by a mutable `state`. Each collaborator records its call;
 * `fail` selects a failing step. Every step gets the elevation override from
 * the core after its single up-front check.
 */
function makeHarness({ dataDir, state, fail = {} }) {
  const startCmd = `Start-Process -FilePath C:\\nginx\\nginx.exe`;
  const calls = {
    install: [], uninstall: [], saves: [], fix: [], cleanup: [], run: [], restarts: 0,
  };
  const deps = {
    isWindows: true,
    isServerMode: true,
    isElevated: async () => state.elevated !== false,
    loadConfig: () => ({ ...state.config }),
    saveConfig: async (next) => {
      calls.saves.push({ ...next });
      state.config = { ...next };
    },
    helperStatus: async () => ({ ...state.helper }),
    installOperatorHelper: async ({ dataDir: dir, log, deps: inner }) => {
      calls.install.push({ dir, inner });
      if (fail.install) return { ok: false, code: 'task_create_failed', reason: 'install failed: boom', fix: 'fix install' };
      state.helper = helperOn();
      return { ok: true, installed: true, version: VERSION, status: { ...state.helper } };
    },
    uninstallOperatorHelper: async ({ dataDir: dir, log, deps: inner }) => {
      calls.uninstall.push({ dir, inner });
      if (fail.uninstall) return { ok: false, reason: 'uninstall failed: boom', fix: 'fix uninstall' };
      state.helper = helperOff();
      return { ok: true, status: { ...state.helper } };
    },
    detectOwner: async () => ({
      ...state.owner,
      startupEntries: [...(state.owner.startupEntries ?? [])],
    }),
    fixNginxOwner: async ({ confirm, deps: inner }) => {
      calls.fix.push({ confirm, inner });
      if (fail.fix) {
        return {
          ok: false, restored: true,
          error: 'Could not move nginx under the Easy DevOps service: boom',
          fix: 'Start the service and the helper, then retry.',
        };
      }
      state.owner = { ...ownerService(), startupEntries: [...(state.owner.startupEntries ?? [])] };
      return { ok: true, enabled: true, owner: { owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps' } };
    },
    cleanupNginxStartup: async ({ confirm, entries, deps: inner }) => {
      calls.cleanup.push({ confirm, entries, inner });
      if (fail.cleanup) return { ok: false, error: 'cleanup failed: boom', fix: 'fix cleanup' };
      state.owner = { ...state.owner, startupEntries: [] };
      return { ok: true, moved: entries.map((e) => e.file ?? e.name) };
    },
    run: async (cmd) => {
      const text = String(cmd);
      calls.run.push(text);
      if (/taskkill/i.test(text)) {
        if (!fail.taskkillStop) state.owner = { ...state.owner, running: false };
      } else if (text.includes('nginx.exe')) {
        if (fail.directStart) state.owner = { ...state.owner, running: false };
        else state.owner = { ...state.owner, running: true, owner: 'user', ownerName: 'DOMAIN\\admin', isService: false };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    },
    runFile: async () => ({ success: true, stdout: '', stderr: '', exitCode: 0 }),
    sleep: async () => {},
    windowsService: {
      restart: async () => {
        calls.restarts += 1;
        if (fail.fallbackRestart !== 'keep-stopped') {
          state.owner = { ...state.owner, running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true };
        }
        return { ok: true };
      },
    },
    getDataDir: () => dataDir,
  };
  deps._startCmd = startCmd;
  return { deps, calls };
}

async function main() {
  const features = await import(srcUrl('core/server-features.js'));
  const nginxOwner = await import(srcUrl('core/nginx-owner.js'));
  const serverCl = await import(srcUrl('cli/commands/server.js'));

  // ── 1. supported / not needed ────────────────────────────────────────────
  setGroup('1. status: not needed on Linux and Windows Personal, no probe runs');
  {
    let touched = 0;
    const probe = async () => { touched += 1; return helperOff(); };
    const linux = await features.serverFeatureStatus({
      dataDir: scratch('linux'),
      deps: { isWindows: false, isServerMode: false, helperStatus: probe, detectOwner: probe },
    });
    check('Linux reports supported:false, needed:false and the not-needed message',
      linux.ok === true && linux.supported === false && linux.needed === false
      && /not needed/i.test(linux.text) && Object.keys(linux.features).length === 0,
      linux.text);
    check('Linux runs no helper or owner probe', touched === 0, String(touched));

    const personal = await features.serverFeatureStatus({
      dataDir: scratch('personal'),
      deps: { isWindows: true, isServerMode: false, helperStatus: probe, detectOwner: probe },
    });
    check('Windows Personal reports not needed and touches nothing',
      personal.supported === false && personal.needed === false && touched === 0,
      JSON.stringify({ supported: personal.supported, touched }));

    const plan = features.buildServerFeaturePlan(linux, { undo: false });
    check('the plan on an unsupported platform is empty and says not needed',
      plan.supported === false && plan.steps.length === 0 && plan.willRun === 0
      && /not needed/i.test(plan.summary));
  }

  // ── 2. per-feature state ─────────────────────────────────────────────────
  setGroup('2. status: each feature on/off, allOn, version mismatch and nginx stopped');
  {
    const dataDir = scratch('status-off');
    const offStatus = await features.serverFeatureStatus({
      dataDir,
      deps: {
        isWindows: true, isServerMode: true,
        loadConfig: () => ({ nginxManagedByService: false, nginxStartWithService: false }),
        helperStatus: async () => helperOff(),
        detectOwner: async () => ownerUser([{ kind: 'shortcut', name: 'nginx.lnk', file: 'C:\\Startup\\nginx.lnk' }]),
      },
    });
    const f = offStatus.features;
    check('everything off is reported per feature with on:false',
      offStatus.supported === true && offStatus.needed === true && offStatus.allOn === false
      && f.operatorHelper.on === false && f.nginxManagedByService.on === false
      && f.nginxStartWithService.on === false && f.nginxOwner.on === false
      && f.startupEntries.on === false && f.startupEntries.count === 1,
      JSON.stringify({ allOn: offStatus.allOn, f }));
    check('the status lines show each feature off and the enable command',
      offStatus.lines.some((line) => /Operator helper: off/.test(line))
      && offStatus.lines.some((line) => /nginx is managed by the service: off/.test(line))
      && offStatus.lines.some((line) => /Start nginx with the service: off/.test(line))
      && offStatus.lines.some((line) => /nginx owner: off/.test(line))
      && offStatus.lines.some((line) => /Startup entries: off/.test(line))
      && offStatus.lines.some((line) => /ezz server enable-all --confirm/.test(line)),
      offStatus.lines.join(' | '));
    check('capabilities say enableAll and undo are available on Windows Server',
      offStatus.capabilities?.enableAll === true && offStatus.capabilities?.undo === true);

    const onStatus = await features.serverFeatureStatus({
      dataDir: scratch('status-on'),
      deps: {
        isWindows: true, isServerMode: true,
        loadConfig: () => ({ nginxManagedByService: true, nginxStartWithService: true }),
        helperStatus: async () => helperOn(),
        detectOwner: async () => ownerService(),
      },
    });
    check('all features on reports allOn:true and the all-on line',
      onStatus.allOn === true
      && onStatus.features.operatorHelper.on === true
      && onStatus.features.nginxManagedByService.on === true
      && onStatus.features.nginxStartWithService.on === true
      && onStatus.features.nginxOwner.on === true
      && onStatus.features.startupEntries.on === true
      && onStatus.lines.includes('All Windows Server features are on.'),
      JSON.stringify({ allOn: onStatus.allOn, lines: onStatus.lines }));

    const mismatch = await features.serverFeatureStatus({
      dataDir: scratch('status-mismatch'),
      deps: {
        isWindows: true, isServerMode: true,
        loadConfig: () => ({ nginxManagedByService: true, nginxStartWithService: true }),
        helperStatus: async () => ({ ...helperOn(), state: 'version_mismatch', version: '1.4.11' }),
        detectOwner: async () => ownerService(),
      },
    });
    check('a helper version mismatch is off with the versions named',
      mismatch.features.operatorHelper.on === false
      && /version mismatch/.test(mismatch.features.operatorHelper.text)
      && mismatch.features.operatorHelper.text.includes('1.4.11')
      && mismatch.features.operatorHelper.text.includes(VERSION)
      && mismatch.allOn === false,
      mismatch.features.operatorHelper.text);

    const stopped = await features.serverFeatureStatus({
      dataDir: scratch('status-stopped'),
      deps: {
        isWindows: true, isServerMode: true,
        loadConfig: () => ({ nginxManagedByService: true, nginxStartWithService: true }),
        helperStatus: async () => helperOn(),
        detectOwner: async () => ({ supported: true, running: false, owner: 'none', ownerName: null, isService: false, startupEntries: [] }),
      },
    });
    check('with nginx stopped the owner feature is off but allOn still holds once settings and helper are on',
      stopped.features.nginxOwner.on === false
      && /nginx is not running/.test(stopped.features.nginxOwner.text)
      && stopped.allOn === true,
      JSON.stringify({ owner: stopped.features.nginxOwner, allOn: stopped.allOn }));
  }

  // ── 3. plans and summaries ───────────────────────────────────────────────
  setGroup('3. plans show what will run, including the sites-down warning and undo restore');
  {
    const dataDir = scratch('plan');
    const state = makeState({ owner: ownerUser([{ kind: 'script', name: 'nginx.cmd', file: 'C:\\Startup\\nginx.cmd' }]) });
    const { deps } = makeHarness({ dataDir, state });
    const status = await features.serverFeatureStatus({ dataDir, deps });
    const enablePlan = features.buildServerFeaturePlan(status, { undo: false, dataDir });
    check('enable plan lists all four steps with the owner fix marked as sites down a few seconds',
      enablePlan.action === 'enableAll' && enablePlan.willRun === 4
      && enablePlan.steps.map((s) => s.id).join(',') === 'operator-helper,nginx-settings,nginx-owner,startup-cleanup'
      && enablePlan.steps.every((s) => s.willRun === true)
      && enablePlan.steps.some((s) => /sites down a few seconds/.test(s.title))
      && enablePlan.summary.includes('sites down a few seconds'),
      enablePlan.summary);
    check('enable plan says steps are independent', /independently/.test(enablePlan.summary));

    // Undo plan with a real manifest entry on disk.
    fs.mkdirSync(path.dirname(nginxOwner.startupManifestPath(dataDir)), { recursive: true });
    fs.writeFileSync(nginxOwner.startupManifestPath(dataDir), JSON.stringify({
      version: 1, entries: [{ kind: 'shortcut', name: 'nginx.lnk', originalPath: 'C:\\Startup\\nginx.lnk', backupPath: path.join(dataDir, 'nginx-backups', 'startup', '2026-12-18', 'nginx.lnk') }],
    }));
    state.owner = ownerService();
    state.config = { ...state.config, nginxManagedByService: true, nginxStartWithService: true };
    state.helper = helperOn();
    const undoStatus = await features.serverFeatureStatus({ dataDir, deps });
    const undoPlan = features.buildServerFeaturePlan(undoStatus, { undo: true, dataDir });
    check('undo plan lists restore, owner hand-back, settings off and helper uninstall',
      undoPlan.action === 'undo'
      && undoPlan.steps.map((s) => s.id).join(',') === 'startup-restore,nginx-owner-restore,nginx-settings,operator-helper'
      && undoPlan.steps.every((s) => s.willRun === true)
      && undoPlan.steps.some((s) => /sites down a few seconds/.test(s.title))
      && undoPlan.summary.includes('restore'),
      undoPlan.summary);
    fs.rmSync(nginxOwner.startupManifestPath(dataDir), { force: true });
  }

  // ── 4. confirmation and elevation gates ──────────────────────────────────
  setGroup('4. enable-all: missing confirmation and missing elevation change nothing');
  {
    const dataDir = scratch('gates');
    const state = makeState({ owner: ownerUser([{ kind: 'shortcut', name: 'nginx.lnk', file: 'C:\\Startup\\nginx.lnk' }]) });
    const { deps, calls } = makeHarness({ dataDir, state });

    const unconfirmed = await features.enableAllServerFeatures({ dataDir, confirm: false, deps });
    check('confirm:false returns needs_confirmation with the summary and no step runs',
      unconfirmed.ok === false && unconfirmed.code === 'needs_confirmation'
      && unconfirmed.summary.includes('sites down a few seconds')
      && Array.isArray(unconfirmed.steps) && unconfirmed.steps.length === 4
      && unconfirmed.willRun === 4
      && calls.install.length === 0 && calls.saves.length === 0 && calls.fix.length === 0 && calls.cleanup.length === 0
      && state.config.nginxManagedByService === false && state.helper.installed === false,
      JSON.stringify({ code: unconfirmed.code, willRun: unconfirmed.willRun }));

    state.elevated = false;
    const denied = await features.enableAllServerFeatures({ dataDir, confirm: true, deps });
    check('confirm:true without elevation returns elevation_required with command and shell',
      denied.ok === false && denied.code === 'elevation_required' && denied.needsElevation === true
      && denied.command === 'ezz server enable-all --confirm'
      && denied.shell === 'Administrator PowerShell'
      && calls.install.length === 0 && calls.saves.length === 0 && calls.fix.length === 0 && calls.cleanup.length === 0
      && state.config.nginxManagedByService === false,
      JSON.stringify(denied));

    state.elevated = false;
    const undoDenied = await features.enableAllServerFeatures({ dataDir, undo: true, confirm: true, deps });
    check('undo without elevation names the --undo command',
      undoDenied.code === 'elevation_required'
      && undoDenied.command === 'ezz server enable-all --undo --confirm'
      && calls.uninstall.length === 0 && state.config.nginxManagedByService === false,
      undoDenied.command);

    const unsupported = await features.enableAllServerFeatures({
      dataDir, undo: true, confirm: false, deps: { isWindows: false, isServerMode: false },
    });
    check('unsupported platforms return not-needed without asking for confirmation',
      unsupported.ok === true && unsupported.supported === false && unsupported.needed === false
      && Array.isArray(unsupported.steps) && unsupported.steps.length === 0,
      JSON.stringify({ ok: unsupported.ok, supported: unsupported.supported }));
  }

  // ── 5. enable-all happy path and already-on ──────────────────────────────
  setGroup('5. enable-all: independent steps turn everything on; already-on steps are skipped');
  {
    const dataDir = scratch('enable-happy');
    const state = makeState({ owner: ownerUser([{ kind: 'script', name: 'nginx.cmd', file: 'C:\\Startup\\nginx.cmd' }]) });
    const { deps, calls } = makeHarness({ dataDir, state });
    const result = await features.enableAllServerFeatures({ dataDir, confirm: true, deps });
    check('all four steps run in order and succeed',
      result.ok === true && result.action === 'enableAll'
      && result.steps.map((s) => `${s.id}:${s.status}`).join(',')
        === 'operator-helper:ok,nginx-settings:ok,nginx-owner:ok,startup-cleanup:ok',
      JSON.stringify(result.steps.map((s) => ({ id: s.id, status: s.status, message: s.message }))));
    check('the final state has every feature on',
      result.status?.allOn === true
      && state.helper.installed === true && state.helper.state === 'running'
      && state.config.nginxManagedByService === true && state.config.nginxStartWithService === true
      && state.owner.owner === 'service' && (state.owner.startupEntries ?? []).length === 0,
      JSON.stringify({ allOn: result.status?.allOn, config: state.config, owner: state.owner.owner }));
    check('each collaborator was called once with the right confirmation',
      calls.install.length === 1 && calls.saves.length === 1
      && calls.fix.length === 1 && calls.fix[0].confirm === true
      && calls.cleanup.length === 1 && calls.cleanup[0].confirm === true
      && calls.cleanup[0].entries.length === 1,
      JSON.stringify({ install: calls.install.length, saves: calls.saves.length, fix: calls.fix.length, cleanup: calls.cleanup.length }));
    check('step sub-calls received the elevation override',
      calls.install[0].inner.isElevated !== undefined
      && calls.fix[0].inner.elevated === true);

    const secondDir = scratch('enable-already');
    const secondState = makeState({
      config: { nginxManagedByService: true, nginxStartWithService: true },
      helper: helperOn(),
      owner: ownerService(),
    });
    const second = makeHarness({ dataDir: secondDir, state: secondState });
    const again = await features.enableAllServerFeatures({ dataDir: secondDir, confirm: true, deps: second.deps });
    check('when everything is already on every step is skipped and nothing is called',
      again.ok === true
      && again.steps.every((step) => step.status === 'skipped')
      && second.calls.install.length === 0 && second.calls.saves.length === 0
      && second.calls.fix.length === 0 && second.calls.cleanup.length === 0,
      JSON.stringify(again.steps.map((s) => `${s.id}:${s.status}`)));

    const stoppedDir = scratch('enable-stopped');
    const stoppedState = makeState({
      owner: { supported: true, running: false, owner: 'none', ownerName: null, isService: false, startupEntries: [] },
    });
    const stopped = makeHarness({ dataDir: stoppedDir, state: stoppedState });
    const stoppedResult = await features.enableAllServerFeatures({ dataDir: stoppedDir, confirm: true, deps: stopped.deps });
    check('nginx stopped skips only the owner step; helper and settings still turn on',
      stoppedResult.ok === true
      && stoppedResult.steps.find((s) => s.id === 'nginx-owner')?.status === 'skipped'
      && stoppedState.config.nginxManagedByService === true
      && stoppedState.helper.installed === true && stopped.calls.fix.length === 0,
      JSON.stringify(stoppedResult.steps.map((s) => `${s.id}:${s.status}`)));
  }

  // ── 6. enable-all partial failures ───────────────────────────────────────
  setGroup('6. enable-all: a failed step never blocks or undoes the others');
  {
    const dataDir = scratch('enable-owner-fails');
    const state = makeState({ owner: ownerUser([{ kind: 'script', name: 'nginx.cmd', file: 'C:\\Startup\\nginx.cmd' }]) });
    const { deps, calls } = makeHarness({ dataDir, state, fail: { fix: true } });
    const result = await features.enableAllServerFeatures({ dataDir, confirm: true, deps });
    const byId = Object.fromEntries(result.steps.map((s) => [s.id, s]));
    check('a failed owner fix leaves the other steps ok and the service untouched',
      result.ok === false && result.failed === 1
      && byId['operator-helper'].status === 'ok'
      && byId['nginx-settings'].status === 'ok'
      && byId['nginx-owner'].status === 'failed'
      && /boom/.test(byId['nginx-owner'].message)
      && /Start the service/.test(byId['nginx-owner'].fix ?? '')
      && byId['startup-cleanup'].status === 'ok'
      && calls.cleanup.length === 1 && calls.install.length === 1
      && state.config.nginxManagedByService === true && state.helper.installed === true
      && (state.owner.startupEntries ?? []).length === 0,
      JSON.stringify(result.steps.map((s) => `${s.id}:${s.status}`)));
    check('the result explains the partial failure with a next step',
      /1 of 4 steps failed/.test(result.error ?? '') && /eZZ server status|ezz server status/i.test(result.fix ?? ''));

    const installDir = scratch('enable-install-fails');
    const installState = makeState({ owner: ownerUser([{ kind: 'script', name: 'nginx.cmd', file: 'C:\\Startup\\nginx.cmd' }]) });
    const installH = makeHarness({ dataDir: installDir, state: installState, fail: { install: true } });
    const installResult = await features.enableAllServerFeatures({ dataDir: installDir, confirm: true, deps: installH.deps });
    const installById = Object.fromEntries(installResult.steps.map((s) => [s.id, s]));
    check('a failed helper install still turns settings on, fixes the owner and moves Startup entries',
      installResult.ok === false && installResult.failed === 1
      && installById['operator-helper'].status === 'failed'
      && /install failed/.test(installById['operator-helper'].message)
      && installById['nginx-settings'].status === 'ok'
      && installById['nginx-owner'].status === 'ok'
      && installById['startup-cleanup'].status === 'ok'
      && installH.calls.fix.length === 1 && installH.calls.cleanup.length === 1,
      JSON.stringify(installResult.steps.map((s) => `${s.id}:${s.status}`)));

    const cleanupDir = scratch('enable-cleanup-fails');
    const cleanupState = makeState({ owner: ownerUser([{ kind: 'script', name: 'nginx.cmd', file: 'C:\\Startup\\nginx.cmd' }]) });
    const cleanupH = makeHarness({ dataDir: cleanupDir, state: cleanupState, fail: { cleanup: true } });
    const cleanupResult = await features.enableAllServerFeatures({ dataDir: cleanupDir, confirm: true, deps: cleanupH.deps });
    check('a failed Startup cleanup reports its fix and leaves the earlier steps done',
      cleanupResult.ok === false
      && cleanupResult.steps.find((s) => s.id === 'startup-cleanup')?.status === 'failed'
      && cleanupResult.steps.find((s) => s.id === 'startup-cleanup')?.fix === 'fix cleanup'
      && cleanupResult.steps.filter((s) => s.status === 'ok').length === 3,
      JSON.stringify(cleanupResult.steps.map((s) => `${s.id}:${s.status}`)));
  }

  // ── 7. cleanup manifest + undo integration ───────────────────────────────
  setGroup('7. undo restores moved Startup entries, hands nginx back, turns settings off and uninstalls the helper');
  {
    const dataDir = scratch('undo-integration');
    const startupDir = scratch('undo-startup');
    const file = path.join(startupDir, 'nginx.lnk');
    const fileBytes = Buffer.from('shortcut bytes nginx');
    fs.writeFileSync(file, fileBytes);
    const cleanupCalls = [];
    const cleanupRun = async (fileCmd, args = []) => {
      cleanupCalls.push({ file: String(fileCmd), args: [...args] });
      if (/schtasks\.exe$/i.test(String(fileCmd)) && args[0] === '/Query') {
        return { success: true, stdout: '<Task name="NginxTask"/>', stderr: '', exitCode: 0 };
      }
      if (/sc\.exe$/i.test(String(fileCmd)) && args[0] === 'qc') {
        return { success: true, stdout: 'START_TYPE : 2 AUTO_START\n', stderr: '', exitCode: 0 };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const cleaned = await nginxOwner.cleanupNginxStartup({
      confirm: true,
      entries: [
        { kind: 'shortcut', name: 'nginx.lnk', file },
        { kind: 'task', name: 'NginxTask' },
        { kind: 'service', name: 'nginx' },
      ],
      deps: { elevated: true, dataDir, now: Date.UTC(2026, 11, 18, 12), runFile: cleanupRun },
    });
    const cleanedManifest = JSON.parse(fs.readFileSync(nginxOwner.startupManifestPath(dataDir), 'utf8'));
    check('cleanup moves the file and records a restore manifest for all three entries',
      cleaned.ok === true && !fs.existsSync(file)
      && fs.existsSync(nginxOwner.startupManifestPath(dataDir))
      && JSON.parse(fs.readFileSync(nginxOwner.startupManifestPath(dataDir), 'utf8')).entries.length === 3,
      JSON.stringify(cleaned));
    const taskEntry = cleanedManifest.entries.find((entry) => entry.kind === 'task');
    const taskBackupBytes = taskEntry && fs.existsSync(taskEntry.backupPath)
      ? fs.readFileSync(taskEntry.backupPath)
      : Buffer.alloc(0);
    const taskBackupText = taskBackupBytes.toString('utf16le').replace(/^\uFEFF/, '');
    check('the exported task XML is UTF-16 LE with BOM so schtasks /Create /XML can restore it',
      taskBackupBytes[0] === 0xFF && taskBackupBytes[1] === 0xFE
      && taskBackupText.startsWith('<?xml version="1.0" encoding="UTF-16"?>')
      && taskBackupText.includes('NginxTask'),
      `bytes=${taskBackupBytes.length}`);

    const state = makeState({
      config: { nginxManagedByService: true, nginxStartWithService: true },
      helper: helperOn(),
      owner: ownerService(),
    });
    const h = makeHarness({ dataDir, state });
    const restoreCalls = [];
    h.deps.runFile = async (fileCmd, args = []) => {
      restoreCalls.push({ file: String(fileCmd), args: [...args] });
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const undo = await features.enableAllServerFeatures({ dataDir, undo: true, confirm: true, deps: h.deps });
    check('undo runs all four steps in order and succeeds',
      undo.ok === true && undo.action === 'undo'
      && undo.steps.map((s) => `${s.id}:${s.status}`).join(',')
        === 'startup-restore:ok,nginx-owner-restore:ok,nginx-settings:ok,operator-helper:ok',
      JSON.stringify(undo.steps.map((s) => ({ id: s.id, status: s.status, message: s.message, fix: s.fix }))));
    check('the moved Startup file is restored byte for byte and the manifest is emptied',
      fs.existsSync(file) && fs.readFileSync(file).equals(fileBytes)
      && !fs.existsSync(nginxOwner.startupManifestPath(dataDir)),
      fs.existsSync(file) ? 'file present' : 'file missing');
    check('the disabled task is re-created from its exported XML and the service start type restored',
      restoreCalls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Create'
        && c.args.includes('NginxTask') && c.args.includes('/F'))
      && restoreCalls.some((c) => /sc\.exe$/i.test(c.file) && c.args[0] === 'config'
        && c.args.includes('nginx') && c.args.includes('start=') && c.args.includes('auto')),
      JSON.stringify(restoreCalls));
    check('nginx is stopped briefly and started directly by the operator account',
      h.calls.run.some((cmd) => /taskkill \/f \/IM nginx\.exe/i.test(cmd))
      && h.calls.run.some((cmd) => /nginx\.exe/.test(cmd))
      && state.owner.running === true && state.owner.owner === 'user' && state.owner.isService === false,
      JSON.stringify({ owner: state.owner, run: h.calls.run }));
    check('both nginx settings are turned off and the operator helper is uninstalled',
      state.config.nginxManagedByService === false && state.config.nginxStartWithService === false
      && h.calls.uninstall.length === 1 && state.helper.installed === false
      && undo.status?.allOn === false,
      JSON.stringify({ config: state.config, helper: state.helper.state }));
    check('the final undo status reports every feature off',
      undo.status.features.operatorHelper.on === false
      && undo.status.features.nginxManagedByService.on === false
      && undo.status.features.nginxOwner.on === false
      && undo.status.features.startupEntries.on === true,
      JSON.stringify(undo.status.features));

    // Nothing to undo.
    const emptyDir = scratch('undo-empty');
    const emptyState = makeState({
      helper: helperOff(),
      owner: { supported: true, running: true, owner: 'user', ownerName: 'DOMAIN\\admin', isService: false, startupEntries: [] },
    });
    const emptyH = makeHarness({ dataDir: emptyDir, state: emptyState });
    const nothing = await features.enableAllServerFeatures({ dataDir: emptyDir, undo: true, confirm: true, deps: emptyH.deps });
    check('undo with nothing enabled skips every step and changes nothing',
      nothing.ok === true && nothing.steps.every((s) => s.status === 'skipped')
      && emptyH.calls.uninstall.length === 0 && emptyH.calls.saves.length === 0 && emptyH.calls.run.length === 0,
      JSON.stringify(nothing.steps.map((s) => `${s.id}:${s.status}`)));
  }

  // ── 8. undo fail-safe: a failed step never stops the rest ────────────────
  setGroup('8. undo: a failed hand-back does not block settings-off or helper uninstall');
  {
    const dataDir = scratch('undo-fail');
    const state = makeState({
      config: { nginxManagedByService: true, nginxStartWithService: true },
      helper: helperOn(),
      owner: ownerService(),
    });
    const h = makeHarness({ dataDir, state, fail: { taskkillStop: true } });
    const undo = await features.enableAllServerFeatures({ dataDir, undo: true, confirm: true, deps: h.deps });
    const byId = Object.fromEntries(undo.steps.map((s) => [s.id, s]));
    check('a hand-back that cannot stop nginx is failed with a fix while the other undo steps finish',
      undo.ok === false && undo.failed === 1
      && byId['nginx-owner-restore'].status === 'failed'
      && /still running after taskkill/.test(byId['nginx-owner-restore'].message)
      && /Stop nginx/.test(byId['nginx-owner-restore'].fix ?? '')
      && byId['nginx-settings'].status === 'ok'
      && byId['operator-helper'].status === 'ok'
      && state.config.nginxManagedByService === false && state.helper.installed === false,
      JSON.stringify(undo.steps.map((s) => `${s.id}:${s.status}`)));

    const dataDir2 = scratch('undo-fallback');
    const state2 = makeState({
      config: { nginxManagedByService: true, nginxStartWithService: true },
      helper: helperOn(),
      owner: ownerService(),
    });
    const h2 = makeHarness({ dataDir: dataDir2, state: state2, fail: { directStart: true } });
    const undo2 = await features.enableAllServerFeatures({ dataDir: dataDir2, undo: true, confirm: true, deps: h2.deps });
    const ownerStep = undo2.steps.find((s) => s.id === 'nginx-owner-restore');
    check('when the direct start fails the service is restarted so nginx is not left stopped',
      h2.calls.restarts === 1 && state2.owner.running === true
      && ownerStep.status === 'failed'
      && /still owned by the Easy DevOps service/.test(ownerStep.message)
      && /Stop nginx/.test(ownerStep.fix ?? ''),
      JSON.stringify({ ownerStep, restarts: h2.calls.restarts, owner: state2.owner }));
  }

  // ── 9. real cleanup failure removes manifest records ─────────────────────
  setGroup('9. a failed cleanup restores the file and leaves no manifest entry behind');
  {
    const dataDir = scratch('cleanup-fail');
    const dir = scratch('cleanup-fail-startup');
    const file = path.join(dir, 'nginx.cmd');
    const bytes = Buffer.from('start nginx.exe\n');
    fs.writeFileSync(file, bytes);
    const failingRun = async (_file, args = []) => {
      if (args[0] === '/Query') return { success: true, stdout: '<Task/>', stderr: '', exitCode: 0 };
      if (args[0] === '/Change') return { success: false, stdout: '', stderr: 'Access is denied', exitCode: 1 };
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const failed = await nginxOwner.cleanupNginxStartup({
      confirm: true,
      entries: [{ kind: 'script', name: 'nginx.cmd', file }, { kind: 'task', name: 'FailTask' }],
      deps: { elevated: true, dataDir, now: Date.UTC(2026, 11, 18, 12), runFile: failingRun },
    });
    check('the failure restores the file and writes no restore manifest',
      failed.ok === false && failed.restored === true
      && fs.existsSync(file) && fs.readFileSync(file).equals(bytes)
      && !fs.existsSync(nginxOwner.startupManifestPath(dataDir)),
      JSON.stringify({ ok: failed.ok, restored: failed.restored }));
  }

  // ── 10. CLI ezz server ───────────────────────────────────────────────────
  setGroup('10. CLI server status / enable-all / --undo');
  {
    const cliSnapshot = (overrides = {}) => ({
      ok: true, supported: true, needed: true, platform: 'windows', serverMode: true,
      features: {
        operatorHelper: { on: false, state: 'not_installed', installed: false, running: false, version: null, expectedVersion: VERSION, lastError: null, text: 'off — not installed', fix: null },
        nginxManagedByService: { on: false, text: 'off — only the service controls nginx' },
        nginxStartWithService: { on: false, effective: false, text: 'off' },
        nginxOwner: { on: false, running: true, owner: 'user', ownerName: 'DOMAIN\\admin', isService: false, text: 'off — running as DOMAIN\\admin, not the service', fix: null },
        startupEntries: { on: false, count: 1, moved: 0, entries: [{ kind: 'shortcut', name: 'nginx.lnk' }], text: 'off — 1 nginx Startup entry found', fix: null },
      },
      allOn: false, capabilities: { enableAll: true, undo: true },
      text: 'Windows Server features:\n  Operator helper: off — not installed',
      lines: ['Windows Server features:', '  Operator helper: off — not installed', 'Not all Windows Server features are on — run ezz server enable-all --confirm from an Administrator PowerShell.'],
      plans: {
        enableAll: {
          action: 'enableAll', supported: true, willRun: 4,
          steps: [{ id: 'operator-helper', title: 'Install and start the operator helper', willRun: true, detail: 'x' }],
          lines: ['Enable all Windows Server features:', '  [run] Move nginx under the Easy DevOps service — sites down a few seconds'],
          summary: 'Enable all Windows Server features:\n  [run] Move nginx under the Easy DevOps service — sites down a few seconds',
        },
        undo: {
          action: 'undo', supported: true, willRun: 0,
          steps: [],
          lines: ['Undo all Windows Server features (restore the 1.4.11 state):', 'Nothing to undo — every feature is already off.'],
          summary: 'Undo all Windows Server features (restore the 1.4.11 state):\nNothing to undo — every feature is already off.',
        },
      },
      ...overrides,
    });

    const makeCliDeps = (overrides = {}) => {
      const out = [];
      const err = [];
      const state = {
        calls: [], records: [], prompts: 0, elevation: [],
      };
      const deps = {
        getDataDir: () => TEST_DATA_DIR,
        isWindows: true,
        isInteractive: false,
        stdout: (text) => out.push(String(text)),
        stderr: (text) => err.push(String(text)),
        snapshot: async () => cliSnapshot(),
        enableAll: async (args) => {
          state.calls.push(args);
          return {
            ok: true, supported: true, needed: true, action: args.undo ? 'undo' : 'enableAll',
            steps: [
              { id: 'operator-helper', title: 'Install and start the operator helper', status: 'ok', message: 'Installed and running.', fix: null },
              { id: 'nginx-owner', title: 'Move nginx under the Easy DevOps service', status: 'skipped', message: 'Already owned by the service.', fix: null },
            ],
            status: cliSnapshot(),
          };
        },
        requireElevation: async (opts) => { state.elevation.push(opts); return { proceed: true }; },
        recordLocalAction: (entry) => state.records.push(entry),
        ...overrides,
      };
      return { deps, state, out: () => out.join(''), err: () => err.join('') };
    };

    // status: not needed and normal
    const notNeededOut = [];
    const notNeededCode = await serverCl.serverCommand('status', [], {
      flags: new Set(), deps: {
        getDataDir: () => TEST_DATA_DIR,
        snapshot: async () => ({ ok: true, supported: false, needed: false, platform: 'linux', text: 'Windows Server features are not needed on this machine: they only apply to Windows Server in Server mode (Linux and Windows Personal behaviour is unchanged).' }),
        stdout: (t) => notNeededOut.push(String(t)),
      },
    });
    check('status on Linux/Personal exits 0 and says the features are not needed',
      notNeededCode === 0 && /not needed/i.test(notNeededOut.join('')),
      notNeededOut.join(''));

    const statusHarness = makeCliDeps();
    const statusCode = await serverCl.serverCommand('status', [], { flags: new Set(), deps: statusHarness.deps });
    check('status prints each feature line and exits 0',
      statusCode === 0 && /Operator helper: off/.test(statusHarness.out())
      && /Not all Windows Server features/.test(statusHarness.out()),
      statusHarness.out().slice(0, 200));

    const statusJsonHarness = makeCliDeps();
    const statusJsonCode = await serverCl.serverCommand('status', [], { flags: new Set(['json']), deps: statusJsonHarness.deps });
    let statusJson = null;
    try { statusJson = JSON.parse(statusJsonHarness.out()); } catch { statusJson = null; }
    check('status --json is one JSON document with the features and plans',
      statusJsonCode === 0 && statusJson?.ok === true && statusJson?.supported === true
      && statusJson.features?.operatorHelper?.on === false
      && statusJson.plans?.enableAll?.willRun === 4,
      statusJsonHarness.out().slice(0, 160));

    // enable-all without confirmation in a pipe: summary printed, nothing runs.
    const pipeHarness = makeCliDeps();
    const pipeCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(), deps: pipeHarness.deps });
    check('enable-all without --confirm in a pipe prints the summary and exits 1 with nothing run',
      pipeCode === 1 && pipeHarness.state.calls.length === 0
      && /sites down a few seconds/.test(pipeHarness.out())
      && /needs_confirmation|Re-run with --confirm/.test(pipeHarness.err() + pipeHarness.out()),
      pipeHarness.out() + pipeHarness.err());

    const yesHarness = makeCliDeps();
    const yesCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(['yes']), deps: yesHarness.deps });
    check('--yes never confirms server enable-all',
      yesCode === 1 && yesHarness.state.calls.length === 0,
      String(yesCode));

    // interactive prompt declined then accepted
    const declinedHarness = makeCliDeps({
      isInteractive: true,
      prompt: async () => { declinedHarness.state.prompts += 1; return { confirm: false }; },
    });
    const declinedCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(), deps: declinedHarness.deps });
    check('an interactive decline exits 1 and runs nothing',
      declinedCode === 1 && declinedHarness.state.prompts === 1 && declinedHarness.state.calls.length === 0,
      declinedHarness.out());

    const acceptedHarness = makeCliDeps({
      isInteractive: true,
      prompt: async () => ({ confirm: true }),
    });
    const acceptedCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(), deps: acceptedHarness.deps });
    check('an interactive yes runs enable-all with confirm:true and prints per-step results',
      acceptedCode === 0 && acceptedHarness.state.calls.length === 1
      && acceptedHarness.state.calls[0].confirm === true && acceptedHarness.state.calls[0].undo === false
      && /\[ok\] Install and start the operator helper — Installed and running\./.test(acceptedHarness.out())
      && /\[skipped\] Move nginx under the Easy DevOps service — Already owned by the service\./.test(acceptedHarness.out())
      && acceptedHarness.state.records.some((entry) => entry.action === 'server.enable-all'),
      acceptedHarness.out());

    // --confirm non-interactive; JSON mode
    const confirmHarness = makeCliDeps();
    const confirmCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(['confirm']), deps: confirmHarness.deps });
    check('--confirm runs enable-all without a prompt and records server.enable-all',
      confirmCode === 0 && confirmHarness.state.calls.length === 1
      && confirmHarness.state.calls[0].confirm === true
      && confirmHarness.state.records[0]?.action === 'server.enable-all',
      JSON.stringify(confirmHarness.state.calls));

    const jsonNoConfirm = makeCliDeps({ enableAll: async (args) => { jsonNoConfirm.state.calls.push(args); return { ok: true }; } });
    const jsonNoConfirmCode = await serverCl.serverCommand('enable-all', [], {
      flags: new Set(['json']),
      options: {},
      deps: { ...jsonNoConfirm.deps, isInteractive: true, prompt: async () => { throw new Error('must not prompt in --json'); } },
    });
    let jsonNoConfirmPayload = null;
    try { jsonNoConfirmPayload = JSON.parse(jsonNoConfirm.out()); } catch { jsonNoConfirmPayload = null; }
    check('--json without --confirm never prompts and returns needs_confirmation with the summary',
      jsonNoConfirmCode === 1 && jsonNoConfirm.state.calls.length === 0
      && jsonNoConfirmPayload?.ok === false && jsonNoConfirmPayload?.code === 'needs_confirmation'
      && /sites down a few seconds/.test(jsonNoConfirmPayload?.summary ?? ''),
      jsonNoConfirm.out());

    // --undo with all-off plan runs without a prompt
    const undoHarness = makeCliDeps();
    const undoCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(['undo']), deps: undoHarness.deps });
    check('enable-all --undo with nothing to undo runs the (skipped) action and passes undo:true',
      undoCode === 0 && undoHarness.state.calls.length === 1 && undoHarness.state.calls[0].undo === true
      && undoHarness.state.records.some((entry) => entry.action === 'server.undo'),
      JSON.stringify(undoHarness.state.calls));

    // failed step exits 1 with fix
    const failHarness = makeCliDeps({
      enableAll: async () => ({
        ok: false, supported: true, needed: true, action: 'enableAll',
        steps: [
          { id: 'operator-helper', title: 'Install and start the operator helper', status: 'ok', message: 'ok', fix: null },
          { id: 'nginx-owner', title: 'Move nginx under the Easy DevOps service', status: 'failed', message: 'boom', fix: 'Start the service and retry' },
        ],
        failed: 1, error: '1 of 2 steps failed; the others ran independently and the service was not broken.',
        fix: 'Fix each failed step using its fix above, then run ezz server status to check.',
      }),
    });
    const failCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(['confirm']), deps: failHarness.deps });
    check('a failed step exits 1 and prints [failed] with the fix',
      failCode === 1
      && /\[failed\] Move nginx under the Easy DevOps service — boom \(fix: Start the service and retry\)/.test(failHarness.err())
      && failHarness.state.records.length === 0,
      failHarness.err());

    // elevation refusal non-interactive then interactive relaunch retry
    const elevHarness = makeCliDeps({
      enableAll: async (args) => {
        elevHarness.state.calls.push(args);
        if (elevHarness.state.calls.length === 1) {
          return {
            ok: false, supported: true, code: 'elevation_required', needsElevation: true, action: 'enableAll',
            command: 'ezz server enable-all --confirm', shell: 'Administrator PowerShell',
            error: 'Enabling or undoing Windows Server features needs an Administrator PowerShell.',
            fix: 'Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ezz server enable-all --confirm',
            steps: [],
          };
        }
        return { ok: true, supported: true, needed: true, action: 'enableAll', steps: [] };
      },
    });
    const elevCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(['confirm']), deps: elevHarness.deps });
    check('elevation refusal without a TTY prints the exact command and exits 1',
      elevCode === 1 && /Administrator PowerShell/.test(elevHarness.err())
      && /ezz server enable-all --confirm/.test(elevHarness.err()),
      elevHarness.err());

    const elevInteractive = makeCliDeps({
      isInteractive: true,
      requireElevation: async (opts) => { elevInteractive.state.elevation.push(opts); return { proceed: true }; },
      enableAll: async (args) => {
        elevInteractive.state.calls.push(args);
        if (elevInteractive.state.calls.length === 1) {
          return {
            ok: false, supported: true, code: 'elevation_required', needsElevation: true, action: 'enableAll',
            command: 'ezz server enable-all --confirm', shell: 'Administrator PowerShell',
            error: 'needs admin', fix: 'run as admin', steps: [],
          };
        }
        return { ok: true, supported: true, needed: true, action: 'enableAll', steps: [] };
      },
    });
    const elevRetryCode = await serverCl.serverCommand('enable-all', [], { flags: new Set(['confirm']), deps: elevInteractive.deps });
    check('elevation_required in a TTY relaunches with --confirm and retries',
      elevRetryCode === 0 && elevInteractive.state.calls.length === 2
      && elevInteractive.state.elevation.length === 1
      && elevInteractive.state.elevation[0].args.join(' ') === 'server enable-all --confirm',
      JSON.stringify(elevInteractive.state.elevation));
  }

  // ── 11. dashboard API ────────────────────────────────────────────────────
  setGroup('11. dashboard API: GET features, POST enable-all / undo, auth, elevation, partial failure');
  {
    const expressMod = await import('express');
    const express = expressMod.default ?? expressMod;
    const { createServerRouter } = await import(srcUrl('dashboard/routes/server.js'));
    const { default: ServerController } = await import(srcUrl('dashboard/controllers/serverController.js'));
    const { matchAction } = await import(srcUrl('dashboard/lib/actionLogMiddleware.js'));

    check('the action log middleware maps the new mutating routes',
      matchAction('POST', '/api/server/features/enable-all')?.action === 'server.enable-all'
      && matchAction('POST', '/api/server/features/undo')?.action === 'server.undo'
      && matchAction('GET', '/api/server/features') === null);

    const dataDir = scratch('api');
    const state = makeState({ owner: ownerUser([{ kind: 'script', name: 'nginx.cmd', file: 'C:\\Startup\\nginx.cmd' }]) });
    const h = makeHarness({ dataDir, state });
    const controller = new ServerController({
      getDataDir: () => dataDir,
      featureDeps: h.deps,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', (req, _res, next) => {
      if (req.headers['x-test-session'] === '1') req.session = { authenticated: true };
      next();
    });
    app.use('/api/server', createServerRouter(controller));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, route, { body, authed = true } = {}) => {
      const res = await fetch(`${base}${route}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(authed ? { 'x-test-session': '1' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let json = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, body: json };
    };
    try {
      const unauth = await call('GET', '/api/server/features', { authed: false });
      const unauthPost = await call('POST', '/api/server/features/enable-all', { body: { confirm: true }, authed: false });
      check('both routes stay behind the session gate (401 without a session)',
        unauth.status === 401 && unauthPost.status === 401,
        JSON.stringify({ get: unauth.status, post: unauthPost.status }));

      const got = await call('GET', '/api/server/features');
      check('GET returns the per-feature state and both plans with summaries',
        got.status === 200 && got.body?.ok === true && got.body.supported === true
        && got.body.features?.operatorHelper?.on === false
        && got.body.plans?.enableAll?.summary?.includes('sites down a few seconds')
        && got.body.plans?.undo?.steps?.length === 4,
        JSON.stringify({ status: got.status }));

      const noConfirm = await call('POST', '/api/server/features/enable-all', { body: {} });
      check('POST enable-all without confirm is 400 needs_confirmation with the summary and no change',
        noConfirm.status === 400 && noConfirm.body?.code === 'needs_confirmation'
        && noConfirm.body.summary.includes('sites down a few seconds')
        && Array.isArray(noConfirm.body.steps) && noConfirm.body.steps.length === 4
        && h.calls.install.length === 0 && state.config.nginxManagedByService === false,
        JSON.stringify({ status: noConfirm.status, code: noConfirm.body?.code }));

      const badBody = await call('POST', '/api/server/features/enable-all', { body: { confirm: 'yes' } });
      check('POST with a non-boolean confirm is 400 bad_request and runs nothing',
        badBody.status === 400 && badBody.body?.code === 'bad_request' && h.calls.install.length === 0,
        JSON.stringify(badBody.body));

      state.elevated = false;
      const notElevated = await call('POST', '/api/server/features/enable-all', { body: { confirm: true } });
      const notElevatedUndo = await call('POST', '/api/server/features/undo', { body: { confirm: true } });
      check('POST without elevation is 403 elevation_required with command, shell and fix',
        notElevated.status === 403 && notElevated.body?.code === 'elevation_required'
        && notElevated.body.command === 'ezz server enable-all --confirm'
        && notElevated.body.shell === 'Administrator PowerShell'
        && /administrator/i.test(notElevated.body.fix ?? '')
        && notElevatedUndo.status === 403
        && notElevatedUndo.body.command === 'ezz server enable-all --undo --confirm'
        && h.calls.install.length === 0 && h.calls.saves.length === 0,
        JSON.stringify({ up: notElevated.body?.command, undo: notElevatedUndo.body?.command }));

      state.elevated = true;
      h.deps.fixNginxOwner = async () => ({ ok: false, restored: true, error: 'owner fix boom', fix: 'retry owner fix' });
      const partial = await call('POST', '/api/server/features/enable-all', { body: { confirm: true } });
      check('POST enable-all with one failing step returns 200 ok:false with every step and its fix',
        partial.status === 200 && partial.body?.ok === false && partial.body.action === 'enableAll'
        && partial.body.steps.length === 4
        && partial.body.steps.find((s) => s.id === 'nginx-owner')?.status === 'failed'
        && partial.body.steps.find((s) => s.id === 'nginx-owner')?.fix === 'retry owner fix'
        && partial.body.steps.filter((s) => s.status === 'ok').length === 3
        && state.config.nginxManagedByService === true,
        JSON.stringify(partial.body.steps.map((s) => `${s.id}:${s.status}`)));

      const undo = await call('POST', '/api/server/features/undo', { body: { confirm: true } });
      check('POST undo turns the settings off and uninstalls the helper',
        undo.status === 200 && undo.body?.ok === true && undo.body.action === 'undo'
        && state.config.nginxManagedByService === false && state.config.nginxStartWithService === false
        && state.helper.installed === false,
        JSON.stringify({ status: undo.status, steps: undo.body?.steps?.map((s) => `${s.id}:${s.status}`) }));

      // Unsupported platform on a fresh controller.
      const unsupportedController = new ServerController({
        getDataDir: () => dataDir,
        featureDeps: { isWindows: false, isServerMode: false },
      });
      const app2 = express();
      app2.use(express.json());
      app2.use('/api', (req, _res, next) => { req.session = { authenticated: true }; next(); });
      app2.use('/api/server', createServerRouter(unsupportedController));
      const server2 = http.createServer(app2);
      await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
      const base2 = `http://127.0.0.1:${server2.address().port}`;
      try {
        const res = await fetch(`${base2}/api/server/features`);
        const body = await res.json();
        const res2 = await fetch(`${base2}/api/server/features/enable-all`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }),
        });
        const body2 = await res2.json();
        check('Linux/Personal returns supported:false/needed:false on GET and POST changes nothing',
          res.status === 200 && body.supported === false && body.needed === false
          && res2.status === 200 && body2.ok === true && body2.supported === false
          && Array.isArray(body2.steps) && body2.steps.length === 0,
          JSON.stringify({ get: body.supported, post: body2.ok }));
      } finally {
        await new Promise((resolve) => server2.close(resolve));
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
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
