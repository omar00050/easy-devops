/**
 * 1.4.10 Hub agent tests: action log tail (P1), app-scoped deploy process
 * control (P2), command:progress serverId (P3), reject-unknown (B), config
 * preview/backups (C) and the agent side of Part G.
 *
 * Run with:  node e2e/run.mjs hub-agent-1410
 *
 * No real nginx, PM2, ACME, certificate or Hub is touched: every handler is
 * driven with a fake target and injected collaborators. Files live only under
 * the runner's temporary data directory.
 */

// MUST be the first import: the guard refuses to run unless EZ_TEST and a
// throwaway EASY_DEVOPS_DATA_DIR were set before Node started.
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
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'agent1410', name);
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

async function main() {
  const agent = await import(srcUrl('core/hub/agent.js'));
  const hp = await import(srcUrl('core/hubPermissions.js'));
  const hubLink = await import(srcUrl('core/hubLink.js'));
  const actionLog = await import(srcUrl('core/actionLog.js'));
  const apps = await import(srcUrl('core/deploy/apps.js'));
  const cfg = await import(srcUrl('core/config.js'));
  const nginxGen = await import(srcUrl('core/nginx-conf-generator.js'));
  const nginxSvc = await import(srcUrl('core/nginx-service.js'));
  const ops = await import(srcUrl('core/cert-operations.js'));

  // ── 1. action:log tail ────────────────────────────────────────────────────
  setGroup('1. action:log: new entries only, exact fields, deduped, bounded');
  {
    const dir = scratch('action-log');
    const target = createTarget();
    actionLog.recordLocalAction({ source: 'cli', action: 'nginx.reload' }, { dataDir: dir });
    actionLog.recordLocalAction({ source: 'dashboard', action: 'domains.edit', target: 'old.example.com' }, { dataDir: dir });

    const tailer = agent.createActionLogTailer({ target, dataDir: dir, watch: false, pollMs: 60_000 });
    tailer.start();
    tailer.poll();
    check('history before connect is never replayed', target.all('action:log').length === 0,
      `${target.all('action:log').length} frame(s)`);

    const entry = actionLog.recordLocalAction({
      source: 'dashboard', actor: 'alice', action: 'ssl.renew', target: 'site.example.com',
    }, { dataDir: dir });
    tailer.poll();
    const frames = target.all('action:log');
    check('a new local entry is emitted once', frames.length === 1, `${frames.length} frame(s)`);
    const payload = frames[0] ?? {};
    check('exactly the five documented fields are sent',
      Object.keys(payload).sort().join(',') === 'action,actor,at,source,target',
      Object.keys(payload).sort().join(','));
    check('the field values match the entry',
      payload.at === entry.at && payload.source === 'dashboard' && payload.actor === 'alice'
      && payload.action === 'ssl.renew' && payload.target === 'site.example.com',
      JSON.stringify(payload));

    tailer.poll();
    check('the same entry is never emitted twice', target.all('action:log').length === 1,
      `${target.all('action:log').length} frame(s)`);

    // Rewrite the file shorter than the offset: the reader starts at 0 again,
    // and dedupe by entry id must swallow the re-read.
    const file = actionLog.actionLogPath(dir);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    fs.writeFileSync(file, `${lines[lines.length - 1]}\n`, 'utf8');
    tailer.poll();
    check('a trimmed file re-read is deduped by id', target.all('action:log').length === 1,
      `${target.all('action:log').length} frame(s)`);

    // A line claiming to be a Hub command has no local source and is ignored.
    fs.appendFileSync(file, `${JSON.stringify({
      id: 'hub-source-1', at: new Date().toISOString(), source: 'hub', action: 'nginx.reload',
    })}\n`, 'utf8');
    tailer.poll();
    check('agent-originated (Hub) commands are never emitted', target.all('action:log').length === 1,
      `${target.all('action:log').length} frame(s)`);
    tailer.stop();

    // Bounded memory: only the last 500 ids are remembered.
    const dir2 = scratch('action-log-bounded');
    const target2 = createTarget();
    const tailer2 = agent.createActionLogTailer({ target: target2, dataDir: dir2, watch: false, pollMs: 60_000 });
    tailer2.start();
    const file2 = actionLog.actionLogPath(dir2);
    const at = new Date().toISOString();
    const synthetic = (i) => JSON.stringify({
      id: `id-${i}`, at, source: 'cli', action: 'nginx.reload',
    });
    fs.writeFileSync(file2, `${Array.from({ length: 501 }, (_, i) => synthetic(i)).join('\n')}\n`, 'utf8');
    tailer2.poll();
    check('501 new entries are emitted', target2.all('action:log').length === 501,
      `${target2.all('action:log').length}`);
    // File is now shorter, so id-0 is read again. It was evicted from the
    // 500-entry set, so it is emitted again; the newest ids stay deduped.
    fs.writeFileSync(file2, `${synthetic(0)}\n${synthetic(500)}\n`, 'utf8');
    tailer2.poll();
    const after = target2.all('action:log').length;
    check('the dedupe set is bounded to the last 500 ids', after === 502,
      `${after} (expected 502: id-0 evicted, id-500 kept)`);
    tailer2.stop();
  }

  // ── 2. Permission mapping ─────────────────────────────────────────────────
  setGroup('2. permission mapping for every new or changed command');
  {
    check('manageDeploy start/stop/restart map to process.*',
      hp.permissionForCommand('hub:manageDeploy', { action: 'start' }) === 'process.start'
      && hp.permissionForCommand('hub:manageDeploy', { action: 'stop' }) === 'process.stop'
      && hp.permissionForCommand('hub:manageDeploy', { action: 'restart' }) === 'process.restart');
    check('manageDeploy start is refused without process.start',
      hp.checkCommandAllowed('hub:manageDeploy', { action: 'start', id: 'a' }, hp.defaultPermissions()).allowed === false);
    check('manageDeploy start is allowed with process.start only',
      hp.checkCommandAllowed('hub:manageDeploy', { action: 'start', id: 'a' }, { ...hp.defaultPermissions(), 'process.start': true }).allowed === true);

    check('rejectUnknown needs nginx.config.edit AND nginx.reload (it writes and reloads)',
      JSON.stringify(hp.permissionForCommand('hub:nginxAction', { action: 'rejectUnknown' })) === JSON.stringify(['nginx.config.edit', 'nginx.reload'])
      && hp.checkCommandAllowed('hub:nginxAction', { action: 'rejectUnknown' }, hp.defaultPermissions()).allowed === false
      && hp.checkCommandAllowed('hub:nginxAction', { action: 'rejectUnknown' }, { ...hp.defaultPermissions(), 'nginx.config.edit': true }).allowed === false
      && hp.checkCommandAllowed('hub:nginxAction', { action: 'rejectUnknown' }, { ...hp.defaultPermissions(), 'nginx.config.edit': true, 'nginx.reload': true }).allowed === true);

    check('saveConfig preview needs nginx.config.view, save needs edit',
      hp.permissionForCommand('hub:saveConfig', { preview: true }) === 'nginx.config.view'
      && hp.permissionForCommand('hub:saveConfig', { preview: false }) === 'nginx.config.edit'
      && hp.permissionForCommand('hub:saveConfig') === 'nginx.config.edit'
      && hp.permissionForCommand('hub:saveConfig', { preview: 'true' }) === 'nginx.config.edit');
    check('preview is allowed with only nginx.config.view',
      hp.checkCommandAllowed('hub:saveConfig', { preview: true }, { ...hp.defaultPermissions(), 'nginx.config.view': true }).allowed === true
      && hp.checkCommandAllowed('hub:saveConfig', { preview: true }, hp.defaultPermissions()).allowed === false);

    check('configBackup list needs view, restore needs edit and reload',
      hp.permissionForCommand('hub:configBackup', { action: 'list' }) === 'nginx.config.view'
      && JSON.stringify(hp.permissionForCommand('hub:configBackup', { action: 'restore' })) === JSON.stringify(['nginx.config.edit', 'nginx.reload'])
      && hp.permissionForCommand('hub:configBackup', { action: 'nope' }) === undefined);

    check('fixChallenge preview needs view; applying needs edit and reload',
      hp.permissionForCommand('hub:manageSSL', { action: 'fixChallenge' }) === 'nginx.config.view'
      && hp.permissionForCommand('hub:manageSSL', { action: 'fixChallenge', confirm: 'true' }) === 'nginx.config.view'
      && JSON.stringify(hp.permissionForCommand('hub:manageSSL', { action: 'fixChallenge', confirm: true })) === JSON.stringify(['nginx.config.edit', 'nginx.reload'])
      && hp.checkCommandAllowed('hub:manageSSL', { action: 'fixChallenge', confirm: true }, hp.defaultPermissions()).allowed === false);

    const refuse = hp.permissionForCommand('hub:manageSSL', { action: 'delete' });
    const removeHttps = hp.permissionForCommand('hub:manageSSL', { action: 'delete', inUse: 'remove-https' });
    const replace = hp.permissionForCommand('hub:manageSSL', { action: 'delete', inUse: 'replace' });
    check('delete without a choice stays ssl.delete',
      refuse === 'ssl.delete', JSON.stringify(refuse));
    check('delete remove-https/replace add domains.edit and nginx.reload',
      Array.isArray(removeHttps) && Array.isArray(replace)
      && removeHttps.includes('ssl.delete') && removeHttps.includes('domains.edit') && removeHttps.includes('nginx.reload')
      && replace.includes('ssl.delete') && replace.includes('domains.edit') && replace.includes('nginx.reload'),
      JSON.stringify({ removeHttps, replace }));
    check('delete replace is refused when nginx.reload is missing',
      hp.checkCommandAllowed('hub:manageSSL', { action: 'delete', inUse: 'replace' },
        { ...hp.defaultPermissions(), 'ssl.delete': true, 'domains.edit': true }).allowed === false);
  }

  // ── 3. manageDeploy start/stop/restart ────────────────────────────────────
  setGroup('3. hub:manageDeploy start/stop/restart uses the registry process name');
  const APP_ID = 'agent-1410-demo';
  {
    const created = apps.createApp({
      id: APP_ID,
      repoUrl: `https://github.com/example/${APP_ID}.git`,
    });
    check('the test app is registered', created.ok === true, created.ok ? '' : created.errors?.join('; '));

    const calls = [];
    const fakeRunner = {
      pm2Access: () => ({ ok: true }),
      restart: async (name) => { calls.push(['restart', name]); return { ok: true, output: 'restarted' }; },
      stop: async (name) => { calls.push(['stop', name]); return { ok: true, output: 'stopped' }; },
      start: async (...args) => { calls.push(['start', ...args]); throw new Error('runner.start must not be used by name'); },
    };
    const runAction = async (payload, { grant = true, runnerOverride = fakeRunner } = {}) => {
      if (grant) {
        hubLink.saveHubPermissions({
          'process.start': true, 'process.stop': true, 'process.restart': true,
        });
      }
      const target = createTarget();
      const requestId = `req-deploy-${payload.action}-${Math.random().toString(16).slice(2)}`;
      await agent.handleManageDeploy({ ...payload, requestId }, null, {
        target,
        runner: runnerOverride,
        pushApps: async () => {},
      });
      return target.all('command:result').find((r) => r.requestId === requestId) ?? null;
    };

    const startResult = await runAction({ action: 'start', id: APP_ID });
    const stopResult = await runAction({ action: 'stop', id: APP_ID });
    const restartResult = await runAction({ action: 'restart', id: APP_ID });
    const expectedName = apps.pm2Name(APP_ID);
    check('start calls runner.restart with the app PM2 name',
      calls.some((c) => c[0] === 'restart' && c[1] === expectedName) && startResult?.ok === true,
      JSON.stringify({ calls, result: startResult }));
    check('stop calls runner.stop with the app PM2 name',
      calls.some((c) => c[0] === 'stop' && c[1] === expectedName) && stopResult?.ok === true,
      JSON.stringify({ calls, result: stopResult }));
    check('restart calls runner.restart with the app PM2 name',
      calls.filter((c) => c[0] === 'restart' && c[1] === expectedName).length >= 2 && restartResult?.ok === true,
      JSON.stringify({ calls, result: restartResult }));
    check('the result echoes id, action, name and managed',
      startResult?.data?.id === APP_ID && startResult?.data?.action === 'start'
      && startResult?.data?.name === expectedName && startResult?.data?.managed === true,
      JSON.stringify(startResult?.data));

    const beforeUnknown = calls.length;
    const unknown = await runAction({ action: 'start', id: 'ghost-app' });
    check('an unknown app id is refused as not found (404-style)',
      unknown?.ok === false && /No app named/.test(unknown?.error ?? '')
      && unknown?.data?.status === 404 && unknown?.data?.code === 'app_not_found',
      JSON.stringify(unknown));
    check('no PM2 call is made for an unknown app', calls.length === beforeUnknown,
      `${calls.length - beforeUnknown} extra call(s)`);

    const invalid = await runAction({ action: 'stop', id: '../evil' });
    check('a malformed app id is refused without a PM2 call',
      invalid?.ok === false && calls.length === beforeUnknown, JSON.stringify(invalid));

    hubLink.saveHubPermissions({ 'process.start': false, 'process.stop': false, 'process.restart': false });
    const noPerm = await runAction({ action: 'stop', id: APP_ID }, { grant: false });
    check('the permission gate refuses before the handler runs',
      noPerm?.ok === false && /process\.stop/.test(noPerm?.error ?? '') && calls.length === beforeUnknown,
      JSON.stringify(noPerm));
  }

  // ── 4. Service-account refusal before any spawn ───────────────────────────
  setGroup('4. service account: manageDeploy and manageProcess refuse before any spawn');
  {
    hubLink.saveHubPermissions({
      'process.start': true, 'process.stop': true, 'process.restart': true,
    });
    const message = 'PM2 runs under the user admin; the Easy DevOps service (NT SERVICE\\EasyDevOps) cannot see it.';
    const baseFix = 'Manage these apps on the server as admin (the Easy DevOps dashboard there, or pm2 list). Hub process actions and Hub deploys need that PM2, so this server refuses them.';
    let untouched = 0;
    const refusingRunner = {
      pm2Access: () => ({ ok: false, reason: 'service_account', user: 'admin', message, fix: baseFix }),
      detect: async () => { untouched += 1; throw new Error('detect must not run'); },
      list: async () => { untouched += 1; throw new Error('list must not run'); },
      restart: async () => { untouched += 1; throw new Error('restart must not run'); },
      stop: async () => { untouched += 1; throw new Error('stop must not run'); },
    };

    const deployTarget = createTarget();
    await agent.handleManageDeploy({ action: 'start', id: APP_ID, requestId: 'req-sa-deploy' }, null, {
      target: deployTarget,
      runner: refusingRunner,
      pushApps: async () => {},
      loadApps: async () => { untouched += 1; throw new Error('loadApps must not run'); },
    });
    const deployRefusal = deployTarget.last('command:result');
    check('manageDeploy start is refused with the service_account shape',
      deployRefusal?.ok === false
      && deployRefusal?.data?.ok === false
      && deployRefusal?.data?.reason === 'service_account'
      && deployRefusal?.data?.message === message
      && deployRefusal?.data?.user === 'admin'
      && Object.keys(deployRefusal?.data ?? {}).sort().join(',') === 'fix,message,ok,reason,user',
      JSON.stringify(deployRefusal));
    check('the refusal fix names ezz operator install instead of a planned release',
      deployRefusal?.data?.fix === `${baseFix} Install the operator helper: ezz operator install from an Administrator PowerShell (optional; see the docs).`
      && !/planned for 1\.4\.11/.test(deployRefusal?.data?.fix ?? ''),
      String(deployRefusal?.data?.fix));

    const processTarget = createTarget();
    await agent.handleManageProcess({ action: 'stop', name: 'some-app', requestId: 'req-sa-process' }, null, {
      target: processTarget,
      runner: refusingRunner,
    });
    const processRefusal = processTarget.last('command:result');
    check('manageProcess returns the same refusal and fix text',
      processRefusal?.ok === false
      && processRefusal?.data?.reason === 'service_account'
      && processRefusal?.data?.fix === deployRefusal?.data?.fix
      && processRefusal?.error === message,
      JSON.stringify(processRefusal));
    check('nothing was spawned or looked up before either refusal',
      untouched === 0, `${untouched} call(s)`);
  }

  // ── 5. command:progress serverId ──────────────────────────────────────────
  setGroup('5. command:progress carries serverId, omitted when unknown');
  {
    hubLink.saveHubLink({ hubUrl: 'https://hub.example.com', serverId: 'srv-1410', secret: 'secret' });
    const target = createTarget();
    const progress = agent.createCommandProgress('req-sid-1', {
      target,
      isAllowed: () => true,
      isConnected: () => true,
      getRevision: () => 7,
    });
    progress('preflight', 'running', 'Checking');
    const frame = target.last('command:progress');
    check('the frame carries the hub link serverId',
      frame?.serverId === 'srv-1410' && frame?.requestId === 'req-sid-1' && frame?.step === 'preflight',
      JSON.stringify(frame));
    check('the existing progress fields are unchanged',
      frame?.status === 'running' && frame?.detail === 'Checking'
      && typeof frame?.at === 'string' && !Number.isNaN(Date.parse(frame.at)),
      JSON.stringify(frame));

    hubLink.clearHubLink();
    const target2 = createTarget();
    const progress2 = agent.createCommandProgress('req-sid-2', {
      target: target2,
      isAllowed: () => true,
      isConnected: () => true,
      getRevision: () => 7,
    });
    progress2('preflight', 'running');
    const frame2 = target2.last('command:progress');
    check('with no known serverId the field is omitted',
      frame2 && !Object.prototype.hasOwnProperty.call(frame2, 'serverId'),
      JSON.stringify(frame2));
  }

  // ── 6. rejectUnknown + nginx status payload ───────────────────────────────
  setGroup('6. rejectUnknown action, permission and nginx:status payload');
  {
    hubLink.saveHubPermissions({ 'nginx.config.edit': true, 'nginx.view': true, 'nginx.config.view': true, 'nginx.reload': true });
    const calls = [];
    const catchAll = {
      enable: async (opts) => { calls.push(['enable', opts]); return { ok: true, enabled: true, mode: 'reject_handshake' }; },
      disable: async () => { calls.push(['disable']); return { ok: true, removed: true, enabled: false }; },
    };
    const runReject = async (payload) => {
      const target = createTarget();
      const requestId = `req-reject-${Math.random().toString(16).slice(2)}`;
      await agent.handleNginxAction({ ...payload, requestId }, null, {
        target,
        catchAll,
        pushStatus: async () => {},
        notify: () => {},
      });
      return target.all('command:result').find((r) => r.requestId === requestId) ?? null;
    };

    const enabled = await runReject({ action: 'rejectUnknown', enabled: true, confirmDisableDistroDefault: true });
    check('enabling rejectUnknown calls enableCatchAll with the confirmation flag',
      enabled?.ok === true && enabled?.data?.action === 'rejectUnknown'
      && enabled?.data?.enabled === true
      && calls[0]?.[0] === 'enable' && calls[0]?.[1]?.confirmDisableDistroDefault === true,
      JSON.stringify({ result: enabled, calls }));

    const disabled = await runReject({ action: 'rejectUnknown', enabled: false });
    check('disabling rejectUnknown calls disableCatchAll',
      disabled?.ok === true && disabled?.data?.action === 'rejectUnknown'
      && calls.some((c) => c[0] === 'disable'),
      JSON.stringify({ result: disabled, calls }));

    hubLink.saveHubPermissions({ 'nginx.config.edit': false });
    const beforeDenied = calls.length;
    const denied = await runReject({ action: 'rejectUnknown', enabled: true });
    check('without nginx.config.edit rejectUnknown is refused',
      denied?.ok === false && /nginx\.config\.edit/.test(denied?.error ?? '')
      && calls.length === beforeDenied,
      JSON.stringify(denied));

    hubLink.saveHubPermissions({ 'nginx.config.edit': true, 'nginx.view': true, 'nginx.config.view': true, 'nginx.reload': true });
    const refusingCatchAll = {
      enable: async () => ({
        ok: false, code: 'needs_confirmation', file: '/etc/nginx/sites-enabled/default',
        fix: 'Retry with confirmDisableDistroDefault: true to back it up and disable it.',
      }),
      disable: async () => ({ ok: true, enabled: false }),
    };
    const refusalTarget = createTarget();
    await agent.handleNginxAction(
      { action: 'rejectUnknown', enabled: true, requestId: 'req-reject-refuse' },
      null,
      { target: refusalTarget, catchAll: refusingCatchAll, pushStatus: async () => {}, notify: () => {} },
    );
    const refusal = refusalTarget.last('command:result');
    check('a structured enable refusal is forwarded with its code and fix',
      refusal?.ok === false && refusal?.data?.code === 'needs_confirmation'
      && /confirmDisableDistroDefault/.test(refusal?.data?.fix ?? '')
      && /confirmDisableDistroDefault/.test(refusal?.error ?? ''),
      JSON.stringify(refusal));

    const statusTarget = createTarget();
    await agent.pushNginxStatus({
      target: statusTarget,
      deps: {
        getStatus: async () => ({ running: true, version: 'nginx/1.24.0' }),
        catchAllStatus: async () => ({
          enabled: true, setting: true, notice: false, mode: 'reject_handshake',
          conflicts: [], nginxVersion: 'nginx/1.24.0',
        }),
        unknownHostsSeen: async () => ({
          hosts: [{ host: 'bad.example', count: 2, lastSeen: null }],
          source: 'easy-devops-unknown.log', note: '',
        }),
      },
    });
    const status = statusTarget.last('nginx:status');
    check('nginx:status keeps its old fields',
      status?.running === true && status?.version === 'nginx/1.24.0',
      JSON.stringify(status));
    check('nginx:status adds rejectUnknown status and unknown hosts',
      status?.rejectUnknown?.enabled === true
      && status?.rejectUnknown?.mode === 'reject_handshake'
      && status?.rejectUnknown?.unknownHosts?.hosts?.[0]?.host === 'bad.example'
      && status?.rejectUnknown?.unknownHosts?.source === 'easy-devops-unknown.log',
      JSON.stringify(status?.rejectUnknown));
  }

  // ── 7. saveConfig preview, reload:false and backupId ───────────────────────
  setGroup('7. hub:saveConfig preview writes nothing; save uses reload:false + backupId');
  {
    const dir = scratch('save-config');
    const nginxDir = path.join(dir, 'nginx');
    const sslDir = path.join(dir, 'ssl');
    cfg.saveConfig({ ...cfg.loadConfig(), nginxDir, sslDir });
    const confDir = nginxGen.getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    const file = path.join(confDir, 'site.conf');
    const before = 'server {\n    listen 8080;\n}\n';
    const after = 'server {\n    listen 8081;\n}\n';
    fs.writeFileSync(file, before, 'utf8');

    hubLink.saveHubPermissions({ 'nginx.config.view': true, 'nginx.config.edit': false, 'nginx.reload': false });
    const previewCalls = [];
    const saveCalls = [];
    const reloadCalls = [];
    const previewTarget = createTarget();
    await agent.handleSaveConfig(
      { filename: 'site.conf', content: after, preview: true, requestId: 'req-preview' },
      null,
      {
        target: previewTarget,
        save: async (...args) => { saveCalls.push(args); throw new Error('save must not run for a preview'); },
        reload: async () => { reloadCalls.push(1); return { success: true, output: 'reloaded' }; },
        pushStatus: async () => {},
        pushConfigs: async () => {},
        notify: () => {},
      },
    );
    const preview = previewTarget.last('command:result');
    check('preview is allowed with nginx.config.view only',
      preview?.ok === true && typeof preview?.data?.diff === 'string' && preview.data.diff.length > 0,
      JSON.stringify(preview));
    check('preview reports the diff without writing anything',
      fs.readFileSync(file, 'utf8') === before
      && saveCalls.length === 0 && reloadCalls.length === 0
      && !fs.existsSync(path.join(dir, 'nginx-backups'))
      && nginxSvc.listConfigBackups('site.conf', { deps: { dataDir: TEST_DATA_DIR } }).length === 0,
      `save=${saveCalls.length} reload=${reloadCalls.length}`);

    const deniedTarget = createTarget();
    await agent.handleSaveConfig(
      { filename: 'site.conf', content: after, requestId: 'req-preview-denied' },
      null,
      {
        target: deniedTarget,
        save: async () => { throw new Error('save must not run without edit'); },
        reload: async () => { throw new Error('reload must not run'); },
        pushStatus: async () => {},
        pushConfigs: async () => {},
        notify: () => {},
      },
    );
    const denied = deniedTarget.last('command:result');
    check('a real save without nginx.config.edit is still refused',
      denied?.ok === false && /nginx\.config\.edit/.test(denied?.error ?? ''),
      JSON.stringify(denied));

    hubLink.saveHubPermissions({ 'nginx.config.edit': true, 'nginx.reload': false });
    const saveSpy = async (filename, content, options) => {
      saveCalls.push({ filename, content, options });
      return { success: true, output: 'nginx: test is successful', backupId: 'bak-1' };
    };
    const reloadSpy = async () => { reloadCalls.push(1); return { success: true, output: 'reloaded' }; };
    const noTouches = { pushStatus: async () => {}, pushConfigs: async () => {}, notify: () => {} };

    const saveTarget = createTarget();
    await agent.handleSaveConfig(
      { filename: 'site.conf', content: after, reload: true, requestId: 'req-save-1' },
      null,
      { target: saveTarget, save: saveSpy, reload: reloadSpy, ...noTouches },
    );
    let saveResult = saveTarget.last('command:result');
    check('hub:saveConfig always calls saveConfig with reload: false',
      saveCalls.length === 1 && saveCalls[0]?.options?.reload === false,
      JSON.stringify(saveCalls[0]?.options));
    check('without nginx.reload the save does not reload',
      reloadCalls.length === 0 && saveResult?.ok === true && saveResult?.data?.reloaded === false
      && /nginx\.reload/.test(saveResult?.data?.reloadDetail ?? ''),
      JSON.stringify(saveResult));
    check('the save result carries backupId and reloaded',
      saveResult?.data?.backupId === 'bak-1' && saveResult?.data?.reloaded === false
      && saveResult?.data?.reloadRequested === true,
      JSON.stringify(saveResult?.data));

    hubLink.saveHubPermissions({ 'nginx.config.edit': true, 'nginx.reload': true });
    const saveTarget2 = createTarget();
    await agent.handleSaveConfig(
      { filename: 'site.conf', content: after, reload: true, requestId: 'req-save-2' },
      null,
      { target: saveTarget2, save: saveSpy, reload: reloadSpy, ...noTouches },
    );
    saveResult = saveTarget2.last('command:result');
    check('with nginx.reload the separate reload runs and is reported',
      saveCalls.length === 2 && saveCalls[1]?.options?.reload === false
      && reloadCalls.length === 1
      && saveResult?.data?.reloaded === true && saveResult?.data?.backupId === 'bak-1',
      JSON.stringify({ saveResult, reloadCalls: reloadCalls.length }));
  }

  // ── 8. hub:configBackup ───────────────────────────────────────────────────
  setGroup('8. hub:configBackup list and restore');
  {
    hubLink.saveHubPermissions({ 'nginx.config.view': true, 'nginx.config.edit': false, 'nginx.reload': false });
    const listCalls = [];
    const restoreCalls = [];
    const target = createTarget();
    await agent.handleConfigBackup(
      { action: 'list', filename: 'site.conf', requestId: 'req-backup-list' },
      null,
      {
        target,
        list: async (filename) => {
          listCalls.push(filename);
          return [{
            id: 'backup-1', path: 'C:\\secret\\nginx-backups\\site.conf-123\\backup-1.conf',
            reason: 'editor', at: '2026-01-01T00:00:00.000Z', size: 42, sha256: 'abc123',
          }];
        },
        restore: async () => { throw new Error('restore must not run for list'); },
        pushStatus: async () => {},
        pushConfigs: async () => {},
        notify: () => {},
      },
    );
    const listResult = target.last('command:result');
    check('list is allowed with nginx.config.view and returns backup metadata',
      listResult?.ok === true && listCalls.length === 1
      && listResult?.data?.backups?.length === 1
      && listResult?.data?.backups?.[0]?.id === 'backup-1'
      && !Object.prototype.hasOwnProperty.call(listResult?.data?.backups?.[0] ?? {}, 'path'),
      JSON.stringify(listResult));

    const restoreSpy = async (filename, id) => {
      restoreCalls.push({ filename, id });
      return { success: true, output: 'restored and tested', backupId: 'bak-restore-1', reloaded: true };
    };
    const noTouches = { pushStatus: async () => {}, pushConfigs: async () => {}, notify: () => {} };

    const deniedTarget = createTarget();
    await agent.handleConfigBackup(
      { action: 'restore', filename: 'site.conf', id: 'backup-1', requestId: 'req-restore-denied' },
      null,
      { target: deniedTarget, restore: restoreSpy, ...noTouches },
    );
    const denied = deniedTarget.last('command:result');
    check('restore without nginx.config.edit is refused',
      denied?.ok === false && /nginx\.config\.edit/.test(denied?.error ?? '') && restoreCalls.length === 0,
      JSON.stringify(denied));

    // Edit alone is not enough: a restore reloads nginx (orchestrator review).
    hubLink.saveHubPermissions({ 'nginx.config.edit': true, 'nginx.reload': false });
    const noReloadTarget = createTarget();
    await agent.handleConfigBackup(
      { action: 'restore', filename: 'site.conf', id: 'backup-1', requestId: 'req-restore-0' },
      null,
      { target: noReloadTarget, restore: restoreSpy, ...noTouches },
    );
    const noReload = noReloadTarget.last('command:result');
    check('restore without nginx.reload is refused and restores nothing',
      noReload?.ok === false && /nginx.reload/.test(noReload?.error ?? '') && restoreCalls.length === 0,
      JSON.stringify(noReload));

    hubLink.saveHubPermissions({ 'nginx.config.edit': true, 'nginx.reload': true });
    const restoreTarget = createTarget();
    await agent.handleConfigBackup(
      { action: 'restore', filename: 'site.conf', id: 'backup-1', requestId: 'req-restore-1' },
      null,
      { target: restoreTarget, restore: restoreSpy, ...noTouches },
    );
    const restoreResult = restoreTarget.last('command:result');
    check('restore calls restoreConfigBackup with the filename and id',
      restoreCalls.length === 1 && restoreCalls[0]?.filename === 'site.conf'
      && restoreCalls[0]?.id === 'backup-1',
      JSON.stringify(restoreCalls));
    check('restore reports backupId and reloaded',
      restoreResult?.ok === true && restoreResult?.data?.backupId === 'bak-restore-1'
      && restoreResult?.data?.reloaded === true,
      JSON.stringify(restoreResult));
  }

  // ── 9. fixChallenge preview and delete inUse forwarding ───────────────────
  setGroup('9. fixChallenge preview writes nothing; delete forwards inUse/replacement');
  {
    const dir = scratch('fix-challenge');
    const nginxDir = path.join(dir, 'nginx');
    const sslDir = path.join(dir, 'ssl');
    cfg.saveConfig({ ...cfg.loadConfig(), nginxDir, sslDir, acmeEmail: 'ops@example.com' });
    const confDir = nginxGen.getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    const file = path.join(confDir, 'fixme.example.com.conf');
    const before = 'server {\n    listen 80;\n    server_name fixme.example.com;\n    location / { proxy_pass http://127.0.0.1:3000; }\n}\n';
    fs.writeFileSync(file, before, 'utf8');

    hubLink.saveHubPermissions({ 'nginx.config.edit': true, 'nginx.view': true, 'nginx.config.view': true, 'nginx.reload': true });
    const preview = await ops.handleHubSslCommand({
      action: 'fixChallenge', domain: 'fixme.example.com', confirm: false,
    });
    check('fixChallenge confirm:false returns a diff and changes nothing',
      preview?.ok === true && preview?.confirm === false && typeof preview?.diff === 'string'
      && preview.diff.includes('acme-challenge')
      && fs.readFileSync(file, 'utf8') === before,
      JSON.stringify(preview));
    check('the preview wrote no backup', !fs.existsSync(path.join(TEST_DATA_DIR, 'nginx-backups')));

    const deleteCalls = [];
    const deleteFn = async (domain, options) => {
      deleteCalls.push({ domain, options });
      return {
        ok: false, code: 'cert_in_use', domain, usedBy: [domain], domains: [domain],
        choices: ['renew', 'replace', 'remove-https'],
        references: [{ file: path.join(confDir, 'used.example.com.conf'), line: 4 }],
      };
    };
    hubLink.saveHubPermissions({ 'ssl.delete': true, 'domains.edit': true, 'nginx.reload': true });
    const refused = await ops.handleHubSslCommand(
      { action: 'delete', domain: 'used.example.com', inUse: 'replace', replacement: 'new.example.com' },
      { deleteFn },
    );
    check('delete forwards inUse and replacement to deleteCertificate',
      deleteCalls.length === 1 && deleteCalls[0].domain === 'used.example.com'
      && deleteCalls[0].options.inUse === 'replace'
      && deleteCalls[0].options.replacement === 'new.example.com',
      JSON.stringify(deleteCalls));
    check('the cert_in_use refusal keeps code and usedBy, adds domains and choices',
      refused?.ok === false && refused?.code === 'cert_in_use'
      && refused?.usedBy?.[0] === 'used.example.com'
      && refused?.domains?.[0] === 'used.example.com'
      && refused?.choices?.includes('remove-https')
      && refused?.references?.[0]?.file === 'used.example.com.conf'
      && refused?.references?.[0]?.line === 4,
      JSON.stringify(refused));

    const okFn = async () => ({
      ok: true, domain: 'used.example.com', deleted: true, action: 'remove-https',
      domains: ['used.example.com'], changedDomains: ['used.example.com'],
    });
    const removed = await ops.handleHubSslCommand(
      { action: 'delete', domain: 'used.example.com', inUse: 'remove-https' },
      { deleteFn: okFn },
    );
    check('a remove-https success reports the changed domains',
      removed?.ok === true && removed?.deleted === true && removed?.action === 'remove-https'
      && removed?.changedDomains?.[0] === 'used.example.com',
      JSON.stringify(removed));
  }

  // ── 10. allowStop and needs_stop_confirmation ─────────────────────────────
  setGroup('10. allowStop is passed only for explicit true; needs_stop_confirmation surfaces');
  {
    cfg.saveConfig({ ...cfg.loadConfig(), acmeEmail: 'ops@example.com' });
    hubLink.saveHubPermissions({ 'ssl.renew': true, 'ssl.renewAll': true, 'ssl.issue': true });

    const seen = [];
    const fakeRenew = async (domain, options) => {
      seen.push({ fn: 'renew', domain, allowStop: options?.allowStop });
      return { success: false, mode: 'standalone', error: { cause: 'stop refused for test' } };
    };
    const fakeIssue = async (domain, options) => {
      seen.push({ fn: 'issue', domain, allowStop: options?.allowStop });
      return { success: false, mode: 'standalone', error: { cause: 'stop refused for test' } };
    };
    const fakeList = async () => [{ domain: 'expiring.example.com', daysLeft: 5 }];

    await ops.handleHubSslCommand({ action: 'renew', domain: 'a.example.com' }, { renewFn: fakeRenew });
    await ops.handleHubSslCommand({ action: 'renew', domain: 'a.example.com', allowStop: true }, { renewFn: fakeRenew });
    await ops.handleHubSslCommand({ action: 'renew', domain: 'a.example.com', allowStop: 'true' }, { renewFn: fakeRenew });
    await ops.handleHubSslCommand({ action: 'renew', domain: 'a.example.com', allowStop: 1 }, { renewFn: fakeRenew });
    const renewAllow = seen.filter((e) => e.fn === 'renew').map((e) => e.allowStop);
    check('renew passes allowStop true only for an explicit boolean true',
      JSON.stringify(renewAllow) === JSON.stringify([false, true, false, false]),
      JSON.stringify(renewAllow));

    const beforeAll = seen.length;
    await ops.handleHubSslCommand({ action: 'renewAll' }, { renewFn: fakeRenew, listCertsFn: fakeList });
    await ops.handleHubSslCommand({ action: 'renewAll', allowStop: true }, { renewFn: fakeRenew, listCertsFn: fakeList });
    const allFlags = seen.slice(beforeAll).map((e) => e.allowStop);
    check('renewAll passes allowStop explicitly to each renewal',
      JSON.stringify(allFlags) === JSON.stringify([false, true]), JSON.stringify(allFlags));

    const beforeIssue = seen.length;
    await ops.handleHubSslCommand({ action: 'issue', domain: 'issue-stop.example.com' }, { issueFn: fakeIssue });
    await ops.handleHubSslCommand({ action: 'issue', domain: 'issue-stop.example.com', allowStop: true }, { issueFn: fakeIssue });
    await ops.handleHubSslCommand({ action: 'issue', domain: 'issue-stop.example.com', allowStop: 'yes' }, { issueFn: fakeIssue });
    const issueFlags = seen.slice(beforeIssue).map((e) => e.allowStop);
    check('issue passes allowStop true only for an explicit boolean true',
      JSON.stringify(issueFlags) === JSON.stringify([false, true, false]), JSON.stringify(issueFlags));

    const stopResult = {
      success: false, mode: 'standalone', code: 'needs_stop_confirmation',
      reason: 'Standalone mode stops nginx for a few seconds.',
      error: {
        stage: 'challenge mode', cause: 'Standalone mode stops nginx for a few seconds.',
        fix: 'Confirm the brief nginx stop.', code: 'needs_stop_confirmation',
      },
    };
    const renewStop = await ops.handleHubSslCommand(
      { action: 'renew', domain: 'stop.example.com' },
      { renewFn: async () => stopResult },
    );
    check('renew surfaces code, reason and fix for needs_stop_confirmation',
      renewStop?.ok === false && renewStop?.code === 'needs_stop_confirmation'
      && renewStop?.reason === stopResult.reason && renewStop?.fix === stopResult.error.fix,
      JSON.stringify(renewStop));
    const issueStop = await ops.handleHubSslCommand(
      { action: 'issue', domain: 'stop.example.com' },
      { issueFn: async () => stopResult },
    );
    check('issue surfaces code, reason and fix for needs_stop_confirmation',
      issueStop?.ok === false && issueStop?.code === 'needs_stop_confirmation'
      && issueStop?.reason === stopResult.reason && issueStop?.fix === stopResult.error.fix,
      JSON.stringify(issueStop));
  }

  // ── 11. cert:expiry and service:state additive fields ─────────────────────
  setGroup('11. cert:expiry and service:state additive fields, old fields unchanged');
  {
    const certTarget = createTarget();
    const certs = [
      {
        domain: 'a.example.com', expiry: '2027-01-02T03:04:05.000Z', daysLeft: 17,
        status: 'valid', label: 'Valid',
      },
      {
        domain: 'b.example.com', expiry: null, daysLeft: null,
        status: 'unreadable', label: 'Unreadable',
      },
    ];
    await agent.pushCertExpiry({
      target: certTarget,
      deps: {
        listCerts: async () => certs,
        describeCertificate: async (domain) => {
          if (domain === 'a.example.com') {
            return { served: { notAfter: '2027-01-03T00:00:00.000Z', fingerprintMatches: true } };
          }
          throw new Error('handshake failed');
        },
        getAutoRenewState: () => ({
          'a.example.com': {
            lastResult: 'failed', lastError: 'DNS did not resolve',
            failures: 2, lastAttemptAt: 1700000000000,
          },
        }),
      },
    });
    const rows = certTarget.last('cert:expiry');
    const a = rows?.find((r) => r.domain === 'a.example.com');
    const b = rows?.find((r) => r.domain === 'b.example.com');
    check('cert:expiry keeps the old fields unchanged',
      a?.domain === 'a.example.com' && a?.expiresAt === certs[0].expiry
      && a?.daysLeft === 17 && a?.status === 'valid' && a?.label === 'Valid'
      && b?.domain === 'b.example.com' && b?.expiresAt === null
      && b?.daysLeft === null && b?.status === 'unreadable' && b?.label === 'Unreadable',
      JSON.stringify(rows));
    check('each certificate carries renewal {lastResult,lastError,failures,lastAttemptAt}',
      JSON.stringify(a?.renewal) === JSON.stringify({
        lastResult: 'failed', lastError: 'DNS did not resolve', failures: 2, lastAttemptAt: 1700000000000,
      })
      && JSON.stringify(b?.renewal) === JSON.stringify({
        lastResult: null, lastError: null, failures: 0, lastAttemptAt: null,
      }),
      JSON.stringify({ a: a?.renewal, b: b?.renewal }));
    check('each certificate carries served {notAfter,fingerprintMatches}',
      JSON.stringify(a?.served) === JSON.stringify({
        notAfter: '2027-01-03T00:00:00.000Z', fingerprintMatches: true,
      })
      && b?.served === null,
      JSON.stringify({ a: a?.served, b: b?.served }));

    const serviceTarget = createTarget();
    const manyFailures = Array.from({ length: 6 }, (_, i) => ({
      domain: `d${i + 1}.example.com`, lastError: `error ${i + 1}`,
      failures: i + 1, lastAttemptAt: 1700000000000 + i, lastResult: 'failed',
    }));
    await agent.pushServiceState({
      target: serviceTarget,
      deps: {
        serviceState: () => ({
          installed: true, running: true, detail: null, mechanism: 'winsw', mode: 'server',
          startsAt: 'boot', stoppedByUser: false, jobsRunningHere: true,
          runningAsService: true, version: '1.4.10', dataDir: TEST_DATA_DIR,
          serverMode: true, startedAt: Date.now() - 1000,
        }),
        account: { user: 'EasyDevOps', home: '', serviceAccount: true },
        pm2Deps: {
          isWindows: true, serverMode: true,
          account: { user: 'EasyDevOps', home: '', serviceAccount: true },
        },
        pm2State: async () => ({
          state: 'empty', reason: null, message: null, fix: null, user: null, version: null,
        }),
        list: async () => ({ ok: true, apps: [] }),
        checkDrift: () => null,
        failingRenewals: () => manyFailures,
        readServiceState: () => ({
          operatorConfigAccess: {
            ok: false,
            fix: 'Run ezz service repair from an Administrator PowerShell.',
            dirs: [{ dir: 'C:\\nginx', status: 'failed', reason: 'access denied', extra: 'drop' }],
          },
          pm2Boot: 'pm2-startup',
        }),
      },
    });
    const state = serviceTarget.last('service:state');
    check('service:state keeps the old fields unchanged',
      state?.installed === true && state?.running === true && state?.mechanism === 'winsw'
      && state?.mode === 'server' && state?.startsAt === 'boot'
      && state?.runningAsService === true && state?.version === '1.4.10'
      && state?.runAs === 'NT SERVICE\\EasyDevOps'
      && state?.pm2Installed === true && state?.pm2?.state === 'empty',
      JSON.stringify(state));
    check('service:state failingRenewals has count and the first five {domain,lastError}',
      state?.failingRenewals?.count === 6
      && state?.failingRenewals?.first?.length === 5
      && Object.keys(state?.failingRenewals?.first?.[0] ?? {}).sort().join(',') === 'domain,lastError'
      && state?.failingRenewals?.first?.[0]?.domain === 'd1.example.com'
      && state?.failingRenewals?.first?.[0]?.lastError === 'error 1',
      JSON.stringify(state?.failingRenewals));
    check('service:state operatorConfigAccess is {ok,fix,dirs:[{dir,status,reason}]}',
      state?.operatorConfigAccess?.ok === false
      && state?.operatorConfigAccess?.fix === 'Run ezz service repair from an Administrator PowerShell.'
      && JSON.stringify(state?.operatorConfigAccess?.dirs) === JSON.stringify([
        { dir: 'C:\\nginx', status: 'failed', reason: 'access denied' },
      ]),
      JSON.stringify(state?.operatorConfigAccess));
    check('service:state carries pm2Boot',
      state?.pm2Boot === 'pm2-startup', String(state?.pm2Boot));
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
