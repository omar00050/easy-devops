/**
 * 1.4.11 Part B — nginx owned by the service (Windows Server):
 * owner detection, service routing, service-side handler, owner fix,
 * startup cleanup, D.9 reload semantics and renewal access-denied diagnosis.
 *
 * Everything is fake: process/task/service queries, taskkill, PowerShell/sc
 * commands, nginx test/reload, helper pipe requests and task runners are
 * injected. No real nginx, task, service, ACL or data directory is touched.
 *
 * Run with:  node e2e/run.mjs nginx-owner
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'nginx-owner', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeLayout(name, gen) {
  const root = scratch(name);
  const nginxDir = path.join(root, 'nginx');
  const sslDir = path.join(root, 'ssl');
  const confDir = gen.getConfDDir(nginxDir);
  const confParent = path.dirname(confDir);
  for (const dir of [nginxDir, sslDir, confParent, confDir]) {
    assertInsideTestDataDir(dir, `create ${dir}`);
    fs.mkdirSync(dir, { recursive: true });
  }
  const nginxConf = path.join(confParent, 'nginx.conf');
  fs.writeFileSync(nginxConf, [
    'worker_processes 1;',
    'events { worker_connections 64; }',
    'http {',
    ` include "${path.join(confDir, '*.conf').replace(/\\/g, '/')}";`,
    '}',
    '',
  ].join('\n'), 'utf8');
  return { root, nginxDir, sslDir, confDir, nginxConf, dataDir: path.join(root, 'data') };
}

function fakeNginx({ testOk = true, reloadOk = true, testOutput = 'syntax is ok', reloadOutput = 'reload failed marker', nginxRunning = true } = {}) {
  const calls = { test: 0, reload: 0 };
  const deps = {
    nginxRunning,
    test: async () => {
      calls.test += 1;
      return testOk
        ? { ok: true, output: testOutput, warnings: [] }
        : { ok: false, output: testOutput, warnings: [] };
    },
    reload: async () => {
      calls.reload += 1;
      return { ok: reloadOk, output: reloadOk ? '' : reloadOutput, warnings: [] };
    },
  };
  return { calls, deps };
}

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const cfg = await import(srcUrl('core/config.js'));
  const plat = await import(srcUrl('core/platform.js'));
  const ownerMod = await import(srcUrl('core/nginx-owner.js'));
  const svc = await import(srcUrl('core/nginx-service.js'));
  const catchAll = await import(srcUrl('core/nginx-catchall.js'));
  const issuer = await import(srcUrl('core/ssl-issuer.js'));
  const renewal = await import(srcUrl('core/cert-renewal.js'));
  const pending = await import(srcUrl('core/nginx-pending.js'));
  const backups = await import(srcUrl('core/nginxBackups.js'));

  const setConfig = (overrides = {}) => {
    cfg.saveConfig({
      ...cfg.loadConfig(),
      ...overrides,
    });
  };
  const readConfig = () => cfg.loadConfig();

  // ── 1. Owner detection ───────────────────────────────────────────────────
  setGroup('1. detectNginxOwner classifies processes and lists startup entries');
  {
    const emptyStartup = { tasks: [], services: [] };
    const detect = (procs, extra = {}) => ownerMod.detectNginxOwner({
      deps: {
        isWindows: true,
        queryProcesses: async () => procs,
        queryStartupTasks: async () => emptyStartup,
        startupFolders: [],
        ...extra,
      },
    });

    const service = await detect([{ ProcessId: 101, Owner: 'NT SERVICE\\EasyDevOps' }]);
    check('service-owned nginx is owner service with isService true and pids',
      service.supported === true && service.running === true && service.owner === 'service'
      && service.isService === true && service.pids.includes(101) && service.fix === null,
      JSON.stringify(service));

    const user = await detect([{ ProcessId: 202, Owner: 'DOMAIN\\admin' }]);
    check('a user-owned nginx is owner user and carries the owner fix text',
      user.owner === 'user' && user.isService === false && user.ownerName === 'DOMAIN\\admin'
      && /nginx is running as DOMAIN\\admin, not the Easy DevOps service/.test(user.fix ?? '')
      && /ezz nginx owner-fix/.test(user.fix ?? ''),
      user.fix ?? '');

    const system = await detect([{ ProcessId: 303, Owner: 'NT AUTHORITY\\SYSTEM' }]);
    check('SYSTEM-owned nginx is owner system', system.owner === 'system' && system.isService === false);

    const none = await detect([]);
    check('no nginx process is owner none, not running, no fix',
      none.running === false && none.owner === 'none' && none.pids.length === 0 && none.fix === null);

    const mixed = await detect([
      { ProcessId: 1, Owner: 'NT SERVICE\\EasyDevOps' },
      { ProcessId: 2, Owner: 'DOMAIN\\admin' },
    ]);
    check('a foreign owner wins over a service-owned process (user preferred)',
      mixed.owner === 'user' && mixed.ownerName === 'DOMAIN\\admin' && mixed.isService === false,
      JSON.stringify({ owner: mixed.owner, ownerName: mixed.ownerName }));

    const sysMixed = await detect([
      { ProcessId: 1, Owner: 'NT SERVICE\\EasyDevOps' },
      { ProcessId: 2, Owner: 'SYSTEM' },
    ]);
    check('system is preferred over service when no user process exists',
      sysMixed.owner === 'system' && sysMixed.isService === false);

    // Startup entries from real temp folders, injected fs hooks as files on disk.
    const startupRoot = scratch('startup-entries');
    const commonStartup = path.join(startupRoot, 'programdata', 'Startup');
    const userStartup = path.join(startupRoot, 'alice', 'Startup');
    fs.mkdirSync(commonStartup, { recursive: true });
    fs.mkdirSync(userStartup, { recursive: true });
    fs.writeFileSync(path.join(commonStartup, 'nginx.lnk'), Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('nginx', 'utf16le'),
    ]));
    fs.writeFileSync(path.join(commonStartup, 'start-nginx.cmd'), 'start "" C:\\nginx\\nginx.exe\n', 'utf8');
    fs.writeFileSync(path.join(commonStartup, 'unrelated.cmd'), 'echo hello\n', 'utf8');
    fs.writeFileSync(path.join(commonStartup, 'other.lnk'), Buffer.from('something else', 'utf8'));
    fs.writeFileSync(path.join(userStartup, 'my-nginx.ps1'), '& C:\\nginx\\nginx.exe\n', 'utf8');

    const withEntries = await ownerMod.detectNginxOwner({
      deps: {
        isWindows: true,
        queryProcesses: async () => [],
        startupFolders: [
          { dir: commonStartup },
          { dir: userStartup, user: 'alice' },
        ],
        queryStartupTasks: async () => ({
          tasks: [{ name: 'NginxKeepAlive', detail: 'powershell.exe C:\\nginx\\start.ps1' }],
          services: [{ name: 'nginx', detail: 'C:\\nginx\\nginx.exe' }],
        }),
      },
    });
    const entries = withEntries.startupEntries;
    const hasEntry = (kind, needle) => entries.some((entry) => entry.kind === kind
      && JSON.stringify(entry).toLowerCase().includes(needle.toLowerCase()));
    check('a .lnk whose name or UTF-16 bytes mention nginx is listed as a shortcut',
      hasEntry('shortcut', 'nginx.lnk') && entries.find((e) => e.kind === 'shortcut')?.file?.endsWith('nginx.lnk'));
    check('a .cmd script mentioning nginx is listed as a script',
      entries.some((entry) => entry.kind === 'script' && entry.file?.endsWith('start-nginx.cmd')));
    check('an unrelated file is excluded',
      !entries.some((entry) => String(entry.file ?? '').includes('unrelated'))
      && !entries.some((entry) => String(entry.file ?? '').includes('other.lnk')));
    check('user folder script carries the user name',
      entries.some((entry) => entry.kind === 'script' && entry.file?.endsWith('my-nginx.ps1') && entry.user === 'alice'));
    check('scheduled task and service rows are listed as task/service entries',
      hasEntry('task', 'NginxKeepAlive') && hasEntry('service', 'nginx'));

    const textService = ownerMod.nginxOwnerStatusText({
      running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [],
    });
    const textUser = ownerMod.nginxOwnerStatusText({
      running: true, owner: 'user', ownerName: 'DOMAIN\\admin', isService: false, fix: 'FIXME', startupEntries: [],
    });
    const textNone = ownerMod.nginxOwnerStatusText({ running: false, owner: 'none', startupEntries: [] });
    const textEntry = ownerMod.nginxOwnerStatusText({
      running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true,
      startupEntries: [{ kind: 'task', name: 'NginxTask' }],
    });
    check('status text lines cover service, foreign with fix, and not running',
      textService === 'Nginx owner: NT SERVICE\\EasyDevOps'
      && textUser === 'Nginx owner: DOMAIN\\admin (not the service — FIXME)'
      && textNone === 'Nginx owner: not running'
      && textEntry.includes('Nginx startup entry: task NginxTask'),
      JSON.stringify({ textService, textUser, textNone, textEntry }));
  }

  // ── 2. Setting off: exact 1.4.10 direct commands ─────────────────────────
  setGroup('2. Setting off keeps direct 1.4.10 commands and never requests the service');
  {
    const area = makeLayout('off', gen);
    setConfig({
      nginxDir: area.nginxDir,
      sslDir: area.sslDir,
      nginxManagedByService: false,
      nginxStartWithService: false,
      acmeChallengePort: 8089,
    });
    const commands = [];
    const runner = async (cmd) => {
      commands.push(String(cmd));
      if (/-v\b/.test(String(cmd))) {
        return { success: true, stdout: '', stderr: 'nginx version: nginx/1.20.0', exitCode: 0 };
      }
      if (/which nginx/.test(String(cmd))) return { success: true, stdout: '/usr/bin/nginx\n', stderr: '', exitCode: 0 };
      if (/tasklist/.test(String(cmd))) return { success: true, stdout: 'nginx.exe 1234', stderr: '', exitCode: 0 };
      if (/pgrep/.test(String(cmd))) return { success: true, stdout: '1234\n', stderr: '', exitCode: 0 };
      if (/systemctl is-active/.test(String(cmd))) return { success: true, stdout: 'active\n', stderr: '', exitCode: 0 };
      return { success: true, stdout: 'syntax is ok', stderr: '', exitCode: 0 };
    };
    let requested = 0;
    const requestNginxControl = async () => { requested += 1; return { ok: true, output: 'service' }; };
    const deps = { run: runner, requestNginxControl };

    const reloaded = await svc.reload(deps);
    check('reload runs the direct reload command and not the service',
      reloaded.success === true && requested === 0
      && commands.some((cmd) => (plat.isWindows
        ? /-s reload/.test(cmd)
        : cmd === 'sudo -n /usr/bin/systemctl reload nginx')),
      `${reloaded.output} | ${commands.join(' ; ')}`);

    commands.length = 0;
    const stopped = await svc.stop(deps);
    check('stop runs the direct stop command and not the service',
      stopped.success === true && requested === 0
      && commands.some((cmd) => (plat.isWindows
        ? cmd === 'taskkill /f /IM nginx.exe'
        : cmd === 'sudo -n /usr/bin/systemctl stop nginx')),
      commands.join(' ; '));

    commands.length = 0;
    const started = await svc.start(deps);
    check('start runs the direct start command and not the service',
      started.success === true && requested === 0
      && commands.some((cmd) => (plat.isWindows ? /Start-Process/.test(cmd) : cmd === 'sudo -n /usr/bin/systemctl start nginx')),
      `${started.output} | ${commands.join(' ; ')}`);

    commands.length = 0;
    const tested = await svc.test(deps);
    check('test runs the direct test command and returns warnings array',
      tested.success === true && Array.isArray(tested.warnings) && requested === 0
      && commands.some((cmd) => (plat.isWindows ? /-c .* -t/.test(cmd) : cmd === 'nginx -t')),
      commands.join(' ; '));
  }

  // ── 3. Setting on: routed through the service ────────────────────────────
  setGroup('3. Setting on routes all control calls through the service helper');
  {
    const area = makeLayout('on', gen);
    setConfig({
      nginxDir: area.nginxDir,
      sslDir: area.sslDir,
      nginxManagedByService: true,
      nginxStartWithService: false,
      acmeChallengePort: 8089,
    });
    const actions = [];
    let directCalls = 0;
    const direct = async () => { directCalls += 1; return { success: true, stdout: '', stderr: '', exitCode: 0 }; };
    const deps = {
      isWindows: true,
      isServerMode: true,
      isServiceProcess: false,
      run: direct,
      requestNginxControl: async (action) => {
        actions.push(action);
        return { ok: true, output: `service ${action}`, code: 'ok' };
      },
    };
    const resultsByAction = {
      reload: await svc.reload(deps),
      start: await svc.start(deps),
      stop: await svc.stop(deps),
      restart: await svc.restart(deps),
      test: await svc.test(deps),
    };
    check('all five control calls request the service and never run a direct command',
      JSON.stringify(actions) === JSON.stringify(['reload', 'start', 'stop', 'restart', 'test'])
      && directCalls === 0
      && Object.values(resultsByAction).every((res) => res.success === true && /service /.test(res.output ?? '')),
      JSON.stringify({ actions, directCalls, outputs: Object.values(resultsByAction).map((r) => r.output) }));

    const failRunCalls = [];
    const failDeps = (code) => ({
      isWindows: true,
      isServerMode: true,
      isServiceProcess: false,
      run: async (cmd) => { failRunCalls.push(String(cmd)); return { success: true, stdout: '', stderr: '' }; },
      requestNginxControl: async () => ({ ok: false, code, message: 'helper failure message', output: '', fix: '' }),
    });
    const notInstalled = await ownerMod.runNginxControl('reload', { deps: failDeps('helper_not_installed') });
    check('helper_not_installed returns the exact install fix with no direct fallback',
      notInstalled?.ok === false && notInstalled.code === 'helper_not_installed'
      && /ezz operator install from an Administrator PowerShell/.test(notInstalled.fix ?? '')
      && /ezz operator install/.test(notInstalled.output ?? '') && failRunCalls.length === 0,
      JSON.stringify(notInstalled));

    const unreachable = await ownerMod.runNginxControl('reload', { deps: failDeps('service_unreachable') });
    check('service_unreachable returns the exact start-service/helper fix',
      unreachable?.ok === false && unreachable.code === 'service_unreachable'
      && unreachable.fix === 'The Easy DevOps service is not connected to the operator helper. Start the service (ezz service start) and the helper (ezz operator start), then try again.'
      && failRunCalls.length === 0,
      JSON.stringify(unreachable));

    const mismatch = await ownerMod.runNginxControl('reload', { deps: failDeps('version_mismatch') });
    check('version_mismatch returns the service repair fix',
      mismatch?.ok === false && mismatch.code === 'version_mismatch'
      && mismatch.fix === 'Run ezz service repair from an Administrator PowerShell.'
      && failRunCalls.length === 0,
      JSON.stringify(mismatch));

    const linux = await ownerMod.runNginxControl('reload', {
      deps: { isWindows: false, isServerMode: true, isServiceProcess: false, requestNginxControl: async () => ({ ok: true }) },
    });
    check('non-Windows routing returns null so Linux keeps 1.4.10', linux === null);

    setConfig({ nginxManagedByService: false });
  }

  // ── 4. Service-side handler ──────────────────────────────────────────────
  setGroup('4. handleServiceNginxRequest runs direct commands as the service');
  {
    const area = makeLayout('handler', gen);
    const offHandler = await ownerMod.handleServiceNginxRequest({
      cmd: 'nginx-reload',
      deps: {
        isWindows: true,
        isServerMode: true,
        loadConfig: () => ({ nginxDir: area.nginxDir, sslDir: area.sslDir, nginxManagedByService: false }),
        run: async () => { throw new Error('must not run'); },
      },
    });
    check('setting off answers not_enabled with the settings fix',
      offHandler.ok === false && offHandler.code === 'not_enabled'
      && /nginx is not managed by the service/.test(offHandler.output ?? '')
      && /nginx is managed by the service/.test(offHandler.fix ?? ''),
      JSON.stringify(offHandler));

    const enabledConfig = { nginxDir: area.nginxDir, sslDir: area.sslDir, nginxManagedByService: true };
    const commands = [];
    const runner = async (cmd) => {
      commands.push(String(cmd));
      return { success: true, stdout: 'syntax is ok', stderr: '', exitCode: 0 };
    };
    const deps = {
      isWindows: true,
      isServerMode: true,
      loadConfig: () => enabledConfig,
      queryProcesses: async () => [],
      queryStartupTasks: async () => ({ tasks: [], services: [] }),
      startupFolders: [],
      run: runner,
    };
    const testRes = await ownerMod.handleServiceNginxRequest({ cmd: 'nginx-test', deps });
    check('nginx-test runs nginxTestCmd directly as the service',
      testRes.ok === true && commands.some((cmd) => cmd === plat.nginxTestCmd(area.nginxDir)),
      commands.join(' ; '));
    commands.length = 0;
    const reloadRes = await ownerMod.handleServiceNginxRequest({ cmd: 'nginx-reload', deps });
    check('nginx-reload runs nginxServiceReloadCmd directly',
      reloadRes.ok === true && commands.includes(plat.nginxServiceReloadCmd(area.nginxDir)),
      commands.join(' ; '));
    commands.length = 0;
    const startRes = await ownerMod.handleServiceNginxRequest({ command: 'nginx-start', deps });
    check('nginx-start runs nginxServiceStartCmd directly',
      startRes.ok === true && commands.includes(plat.nginxServiceStartCmd(area.nginxDir)),
      commands.join(' ; '));
    commands.length = 0;
    const stopRes = await ownerMod.handleServiceNginxRequest({ cmd: 'nginx-stop', deps });
    check('nginx-stop runs nginxServiceStopCmd directly',
      stopRes.ok === true && commands.includes(plat.nginxServiceStopCmd(area.nginxDir)),
      commands.join(' ; '));
    commands.length = 0;
    const restartRes = await ownerMod.handleServiceNginxRequest({ cmd: 'nginx-restart', deps });
    check('nginx-restart runs stop then start directly',
      restartRes.ok === true && commands.includes(plat.nginxServiceStopCmd(area.nginxDir))
      && commands.includes(plat.nginxServiceStartCmd(area.nginxDir)),
      commands.join(' ; '));

    const accessDeps = {
      ...deps,
      queryProcesses: async () => [{ ProcessId: 9, Owner: 'DOMAIN\\admin' }],
      run: async () => ({
        success: false,
        stdout: '',
        stderr: 'OpenEvent("Global\\ngx_reload_4228") failed (5: Access is denied)',
        exitCode: 1,
      }),
    };
    const accessRes = await ownerMod.handleServiceNginxRequest({ cmd: 'nginx-reload', deps: accessDeps });
    check('an access-denied reload reports the exact cause, owner name and fix (never "may not have reloaded")',
      accessRes.ok === false
      && /Access is denied/.test(accessRes.output ?? '')
      && /DOMAIN\\admin/.test(accessRes.output ?? '')
      && /one-click owner fix/.test(accessRes.output ?? '')
      && !/may not have reloaded/.test(accessRes.output ?? ''),
      accessRes.output ?? '');

    const unknown = await ownerMod.handleServiceNginxRequest({ cmd: 'rm -rf /', deps });
    check('an unknown command is refused',
      unknown.ok === false && unknown.code === 'command_not_allowed');
  }

  // ── 5. fixNginxOwner ─────────────────────────────────────────────────────
  setGroup('5. fixNginxOwner confirmation, elevation, happy path and fail-safe restore');
  {
    const area = makeLayout('fix-owner', gen);
    const noConfirm = await ownerMod.fixNginxOwner({
      deps: { elevated: false, run: async () => { throw new Error('must not run'); } },
    });
    check('confirm false asks for confirmation and changes nothing',
      noConfirm.ok === false && noConfirm.code === 'needs_confirmation'
      && noConfirm.message === 'nginx will be stopped for a few seconds while it is moved under the Easy DevOps service.'
      && /confirm: true/.test(noConfirm.fix ?? ''));

    let state = {
      owner: { running: true, owner: 'user', ownerName: 'DOMAIN\\admin', isService: false, startupEntries: [] },
      running: true,
    };
    const commands = [];
    const saves = [];
    let current = {
      nginxDir: area.nginxDir, sslDir: area.sslDir,
      nginxManagedByService: false, nginxStartWithService: false,
    };
    const requestActions = [];
    const runner = async (cmd) => {
      const text = String(cmd);
      commands.push(text);
      if (/taskkill/i.test(text)) state.running = false;
      if (text === plat.nginxServiceStartCmd(area.nginxDir)) {
        state.running = true;
        state.owner = { running: true, owner: 'user', ownerName: 'DOMAIN\\admin', isService: false, startupEntries: [] };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const baseDeps = {
      elevated: false,
      sleep: async () => {},
      run: runner,
      loadConfig: () => current,
      saveConfig: async (next) => { current = { ...next }; saves.push({ ...next }); },
      detectOwner: async () => state.owner,
      nginxRunning: async () => state.running,
    };

    const noElevation = await ownerMod.fixNginxOwner({
      confirm: true,
      deps: { ...baseDeps, requestNginxControl: async () => { throw new Error('must not request'); } },
    });
    check('confirm true without elevation returns elevation_required and touches nothing',
      noElevation.ok === false && noElevation.code === 'elevation_required'
      && noElevation.command === 'ezz nginx owner-fix --confirm'
      && noElevation.shell === 'Administrator PowerShell'
      && commands.length === 0 && saves.length === 0
      && current.nginxManagedByService === false && current.nginxStartWithService === false,
      JSON.stringify({ code: noElevation.code, commands, saves }));

    const happyDeps = {
      ...baseDeps,
      elevated: true,
      requestNginxControl: async (action) => {
        requestActions.push(action);
        state.owner = {
          running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [],
        };
        state.running = true;
        return { ok: true, output: 'started by service', code: 'ok' };
      },
    };
    const happy = await ownerMod.fixNginxOwner({ confirm: true, deps: happyDeps });
    check('elevated happy path kills the foreign nginx, turns both settings on, asks the service to start and verifies',
      happy.ok === true && happy.enabled === true && happy.owner?.owner === 'service'
      && commands.some((cmd) => /taskkill \/f \/IM nginx\.exe/i.test(cmd))
      && requestActions.includes('start')
      && saves.length === 1 && saves[0].nginxManagedByService === true && saves[0].nginxStartWithService === true
      && state.owner.owner === 'service',
      JSON.stringify({ ok: happy.ok, commands, requestActions, saves }));

    // Already service: enables the setting only.
    current = {
      nginxDir: area.nginxDir, sslDir: area.sslDir,
      nginxManagedByService: false, nginxStartWithService: true,
    };
    saves.length = 0;
    const already = await ownerMod.fixNginxOwner({
      confirm: true,
      deps: {
        ...baseDeps,
        elevated: true,
        detectOwner: async () => ({
          running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [],
        }),
        requestNginxControl: async () => { throw new Error('must not request'); },
      },
    });
    check('an already service-owned nginx enables only nginxManagedByService and reports already',
      already.ok === true && already.enabled === true && already.already === true
      && saves.length === 1 && saves[0].nginxManagedByService === true && saves[0].nginxStartWithService === true,
      JSON.stringify({ already, saves }));

    // Failure to start: old nginx restarted, settings restored.
    current = {
      nginxDir: area.nginxDir, sslDir: area.sslDir,
      nginxManagedByService: false, nginxStartWithService: false,
    };
    saves.length = 0;
    commands.length = 0;
    state = {
      owner: { running: true, owner: 'user', ownerName: 'DOMAIN\\admin', isService: false, startupEntries: [] },
      running: true,
    };
    const failing = await ownerMod.fixNginxOwner({
      confirm: true,
      deps: {
        ...baseDeps,
        elevated: true,
        requestNginxControl: async () => ({
          ok: false, code: 'service_unreachable', message: 'service not connected', output: '', fix: '',
        }),
      },
    });
    check('a failed service start restarts nginx the old way, restores both settings and reports ok:false restored:true',
      failing.ok === false && failing.restored === true
      && commands.some((cmd) => cmd === plat.nginxServiceStartCmd(area.nginxDir))
      && saves.length === 2
      && saves[0].nginxManagedByService === true && saves[0].nginxStartWithService === true
      && saves[1].nginxManagedByService === false && saves[1].nginxStartWithService === false
      && current.nginxManagedByService === false && current.nginxStartWithService === false
      && typeof failing.fix === 'string' && failing.fix.length > 0,
      JSON.stringify({ failing, commands, saves }));
  }

  // ── 6. cleanupNginxStartup ───────────────────────────────────────────────
  setGroup('6. cleanupNginxStartup moves files, exports/disables tasks, restores on failure');
  {
    const root = scratch('cleanup');
    const dataDir = path.join(root, 'data');
    const fileDir = path.join(root, 'startup');
    fs.mkdirSync(fileDir, { recursive: true });
    const file = path.join(fileDir, 'nginx.lnk');
    const fileBytes = Buffer.from('shortcut bytes nginx');
    fs.writeFileSync(file, fileBytes);
    const entries = [
      { kind: 'shortcut', name: 'nginx.lnk', file },
      { kind: 'task', name: 'NginxTask' },
    ];
    const date = '2026-12-16';

    const preview = await ownerMod.cleanupNginxStartup({
      confirm: false, entries, deps: { elevated: false, dataDir, now: Date.UTC(2026, 11, 16, 12) },
    });
    check('confirm false lists the detected entries and changes nothing',
      preview.ok === false && preview.code === 'needs_confirmation'
      && preview.entries?.length === 2 && fs.existsSync(file));

    const noElevation = await ownerMod.cleanupNginxStartup({
      confirm: true, entries, deps: { elevated: false, dataDir, now: Date.UTC(2026, 11, 16, 12) },
    });
    check('confirm true without elevation returns elevation_required before moving anything',
      noElevation.ok === false && noElevation.code === 'elevation_required'
      && noElevation.command === 'ezz nginx startup-cleanup --confirm'
      && noElevation.shell === 'Administrator PowerShell' && fs.existsSync(file));

    const calls = [];
    const okRunFile = async (fileCmd, args) => {
      calls.push({ file: String(fileCmd), args: [...args] });
      if (/schtasks\.exe$/i.test(String(fileCmd)) && args[0] === '/Query') {
        return { success: true, stdout: '<Task name="NginxTask"/>', stderr: '', exitCode: 0 };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const cleaned = await ownerMod.cleanupNginxStartup({
      confirm: true,
      entries,
      deps: { elevated: true, dataDir, now: Date.UTC(2026, 11, 16, 12), runFile: okRunFile },
    });
    const backupFile = path.join(dataDir, 'nginx-backups', 'startup', date, 'nginx.lnk');
    const backupXml = path.join(dataDir, 'nginx-backups', 'startup', date, 'NginxTask.xml');
    const backupXmlBytes = fs.existsSync(backupXml) ? fs.readFileSync(backupXml) : Buffer.alloc(0);
    const backupXmlText = backupXmlBytes.toString('utf16le').replace(/^\uFEFF/, '');
    const manifestFile = ownerMod.startupManifestPath(dataDir);
    const manifest = fs.existsSync(manifestFile)
      ? JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
      : null;
    check('confirm true moves the startup file to the dated backup folder (original gone, bytes equal)',
      cleaned.ok === true && !fs.existsSync(file) && fs.existsSync(backupFile)
      && fs.readFileSync(backupFile).equals(fileBytes)
      && cleaned.moved.includes(file),
      JSON.stringify(cleaned));
    check('the task XML is exported as UTF-16 LE with BOM (schtasks /XML encoding) and the task disabled with /Change /DISABLE',
      backupXmlBytes[0] === 0xFF && backupXmlBytes[1] === 0xFE
      && backupXmlText.startsWith('<?xml version="1.0" encoding="UTF-16"?>')
      && backupXmlText.includes('NginxTask')
      && calls.some((c) => c.file.toLowerCase() === 'schtasks.exe'
        && JSON.stringify(c.args) === JSON.stringify(['/Query', '/TN', 'NginxTask', '/XML']))
      && calls.some((c) => c.file.toLowerCase() === 'schtasks.exe'
        && JSON.stringify(c.args) === JSON.stringify(['/Change', '/TN', 'NginxTask', '/DISABLE'])),
      JSON.stringify(calls));
    check('cleanup records a restore manifest for the moved shortcut and disabled task',
      Array.isArray(manifest?.entries) && manifest.entries.length === 2
      && manifest.entries.some((entry) => entry.kind === 'shortcut' && entry.originalPath === file && entry.backupPath === backupFile)
      && manifest.entries.some((entry) => entry.kind === 'task' && entry.name === 'NginxTask' && entry.backupPath === backupXml),
      JSON.stringify(manifest));

    // Failure restores the moved file and recreates the disabled task.
    const failRoot = scratch('cleanup-fail');
    const failData = path.join(failRoot, 'data');
    const failDir = path.join(failRoot, 'startup');
    fs.mkdirSync(failDir, { recursive: true });
    const failFile = path.join(failDir, 'nginx.cmd');
    const failBytes = Buffer.from('start nginx.exe\n');
    fs.writeFileSync(failFile, failBytes);
    const failCalls = [];
    const failingRunFile = async (fileCmd, args) => {
      failCalls.push({ file: String(fileCmd), args: [...args] });
      if (args[0] === '/Query') return { success: true, stdout: '<Task/>', stderr: '', exitCode: 0 };
      if (args[0] === '/Change') return { success: false, stdout: '', stderr: 'Access is denied', exitCode: 1 };
      if (args[0] === '/Create') return { success: true, stdout: '', stderr: '', exitCode: 0 };
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const failed = await ownerMod.cleanupNginxStartup({
      confirm: true,
      entries: [
        { kind: 'script', name: 'nginx.cmd', file: failFile },
        { kind: 'task', name: 'FailTask' },
      ],
      deps: { elevated: true, dataDir: failData, now: Date.UTC(2026, 11, 16, 12), runFile: failingRunFile },
    });
    check('a failure restores the moved file and recreates the restored task XML',
      failed.ok === false && failed.restored === true
      && fs.existsSync(failFile) && fs.readFileSync(failFile).equals(failBytes)
      && failCalls.some((c) => c.args[0] === '/Create' && c.args.includes('FailTask'))
      && typeof failed.error === 'string' && typeof failed.fix === 'string',
      JSON.stringify({ failed, failCalls }));
  }

  // ── 7. saveConfig D.9 ────────────────────────────────────────────────────
  setGroup('7. saveConfig D.9: failed test restores, failed reload keeps file + pending, success clears');
  {
    const area = makeLayout('save-d9', gen);
    setConfig({ nginxDir: area.nginxDir, sslDir: area.sslDir, nginxManagedByService: false });
    fs.mkdirSync(area.dataDir, { recursive: true });
    const confPath = path.join(area.confDir, 'test.example.conf');
    const previous = Buffer.from('server {\r\n # old café\r\n listen 80;\r\n}\r\n', 'utf8');

    // Failed test restores byte-exact and throws with prefixed output.
    fs.writeFileSync(confPath, previous);
    const failTest = fakeNginx({ testOk: false, testOutput: 'syntax error marker' });
    let thrown = null;
    try {
      await svc.saveConfig('test.example.conf', 'server { listen 81; }\n', {
        deps: { ...failTest.deps, dataDir: area.dataDir },
      });
    } catch (err) { thrown = err; }
    check('a failed nginx -t restores the old bytes exactly and throws with the nginx -t failed prefix',
      thrown instanceof svc.NginxConfigError && /syntax error marker/.test(thrown.output ?? '')
      && thrown.output.startsWith('nginx -t failed: ')
      && fs.readFileSync(confPath).equals(previous),
      thrown?.output?.slice(0, 100));
    check('a failed test never reloads and writes no pending marker',
      failTest.calls.reload === 0 && pending.readPendingApply({ dataDir: area.dataDir }).pending === false);

    // Failed reload keeps new bytes and writes pending reload_failed.
    const failReload = fakeNginx({ testOk: true, reloadOk: false, reloadOutput: 'reload exploded marker' });
    let reloadError = null;
    try {
      await svc.saveConfig('test.example.conf', 'server { listen 82; }\n', {
        deps: { ...failReload.deps, dataDir: area.dataDir },
      });
    } catch (err) { reloadError = err; }
    const newBytes = fs.readFileSync(confPath, 'utf8');
    const marker = pending.readPendingApply({ dataDir: area.dataDir });
    check('a failed reload keeps the new tested file, writes pending reload_failed and throws code reload_failed',
      reloadError instanceof svc.NginxConfigError && reloadError.code === 'reload_failed'
      && reloadError.saved === true && reloadError.pendingApply === true
      && /Saved, but nginx did not take it — reload failed: /.test(reloadError.output ?? '')
      && /reload exploded marker/.test(reloadError.output ?? '')
      && newBytes === 'server { listen 82; }\n'
      && marker.pending === true && marker.reason === 'reload_failed'
      && marker.detail.includes('reload exploded marker') && marker.files.includes(confPath),
      JSON.stringify({ code: reloadError?.code, marker: marker.reason, newBytes }));

    // nginx stopped: no reload, saved, pending nginx_stopped.
    pending.clearPendingApply({ dataDir: area.dataDir });
    const stoppedFake = fakeNginx({ testOk: true, nginxRunning: false });
    const stopped = await svc.saveConfig('test.example.conf', 'server { listen 83; }\n', {
      deps: { ...stoppedFake.deps, dataDir: area.dataDir },
    });
    check('nginx stopped saves and tests only, reports applied:false and pending nginx_stopped',
      stopped.success === true && stopped.saved === true && stopped.applied === false
      && stopped.reloaded === false
      && stopped.message === 'Saved; nginx is not running, it will use this when it starts'
      && stoppedFake.calls.reload === 0
      && pending.readPendingApply({ dataDir: area.dataDir }).reason === 'nginx_stopped');

    // Success clears the pending marker.
    pending.setPendingApply({ reason: 'reload_failed', detail: 'older', files: [confPath], dataDir: area.dataDir });
    const okFake = fakeNginx({ testOk: true, reloadOk: true });
    const ok = await svc.saveConfig('test.example.conf', 'server { listen 84; }\n', {
      deps: { ...okFake.deps, dataDir: area.dataDir },
    });
    check('a successful reload applies and clears the pending marker',
      ok.success === true && ok.applied === true && ok.reloaded === true
      && ok.pendingApply === null && okFake.calls.reload === 1
      && pending.readPendingApply({ dataDir: area.dataDir }).pending === false);
  }

  // ── 8. Catch-all D.9 reload failure keeps tested config + marker ─────────
  setGroup('8. Catch-all enable/disable reload failure keeps tested files and marks pending');
  {
    const area = makeLayout('catchall-reload', gen);
    setConfig({
      nginxDir: area.nginxDir,
      sslDir: area.sslDir,
      rejectUnknownDomains: false,
      rejectUnknownNotice: false,
      acmeChallengePort: 8089,
    });
    const enableFailReload = fakeNginx({
      testOk: true, reloadOk: false, reloadOutput: 'catchall reload failed marker',
    });
    enableFailReload.deps.version = async () => 'nginx/1.20.0';
    const enabled = await catchAll.enableCatchAll({
      deps: { ...enableFailReload.deps, dataDir: area.dataDir },
    });
    check('enableCatchAll reload failure keeps the new catch-all file and writes pending reload_failed',
      enabled.ok === false && enabled.code === 'nginx_reload_failed'
      && enabled.restored === false && enabled.pendingApply?.reason === 'reload_failed'
      && fs.existsSync(path.join(area.confDir, gen.CATCHALL_FILENAME))
      && fs.readFileSync(path.join(area.confDir, gen.CATCHALL_FILENAME), 'utf8').includes('return 444;')
      && pending.readPendingApply({ dataDir: area.dataDir }).reason === 'reload_failed'
      && !('restoreFailures' in enabled),
      JSON.stringify({ code: enabled.code, restored: enabled.restored, pending: enabled.pendingApply }));

    // Make a clean enabled catch-all, then fail the disable reload.
    const okEnableFake = fakeNginx({ testOk: true, reloadOk: true });
    okEnableFake.deps.version = async () => 'nginx/1.20.0';
    const enabledOk = await catchAll.enableCatchAll({
      deps: { ...okEnableFake.deps, dataDir: area.dataDir },
    });
    check('a successful catch-all enable applies and clears pending',
      enabledOk.ok === true && enabledOk.applied === true && enabledOk.reloaded === true
      && enabledOk.pendingApply === null
      && pending.readPendingApply({ dataDir: area.dataDir }).pending === false);

    const disableFailReload = fakeNginx({
      testOk: true, reloadOk: false, reloadOutput: 'disable reload failed marker',
    });
    disableFailReload.deps.version = async () => 'nginx/1.20.0';
    const disabled = await catchAll.disableCatchAll({
      deps: { ...disableFailReload.deps, dataDir: area.dataDir },
    });
    check('disableCatchAll reload failure keeps the removal, reports restored:false and marks pending reload_failed',
      disabled.ok === false && disabled.code === 'nginx_reload_failed'
      && disabled.restored === false && disabled.pendingApply?.reason === 'reload_failed'
      && !fs.existsSync(path.join(area.confDir, gen.CATCHALL_FILENAME))
      && pending.readPendingApply({ dataDir: area.dataDir }).reason === 'reload_failed',
      JSON.stringify({ code: disabled.code, restored: disabled.restored, pending: disabled.pendingApply }));
  }

  // ── 9. ssl-issuer reload routing and renewal access-denied cause ─────────
  setGroup('9. ssl-issuer reload routes via service; renewal access-denied cause + fix');
  {
    const area = makeLayout('ssl-issuer', gen);
    setConfig({
      nginxDir: area.nginxDir,
      sslDir: area.sslDir,
      nginxManagedByService: true,
      acmeChallengePort: 8089,
    });
    const actions = [];
    let directCalls = 0;
    const routed = await issuer.reloadNginx(
      async () => { directCalls += 1; return { success: true, stdout: '', stderr: '', exitCode: 0 }; },
      {
        isWindows: true,
        isServerMode: true,
        isServiceProcess: false,
        requestNginxControl: async (action) => {
          actions.push(action);
          return { ok: true, output: `service ${action}`, code: 'ok' };
        },
      },
    );
    check('reloadNginx with the setting on tests and reloads through the service without direct commands',
      routed.ok === true && JSON.stringify(actions) === JSON.stringify(['test', 'reload'])
      && directCalls === 0,
      JSON.stringify({ actions, directCalls, routed }));
    setConfig({ nginxManagedByService: false });

    const renewalResult = await renewal.renewCertificate('access.example.com', {
      deps: {
        describe: async () => ({
          names: ['access.example.com'], www: false, wildcard: false,
          validationMethod: 'http', source: 'certificate', served: null,
        }),
        lookupDomain: () => null,
        certUses: async () => ({ used: true, reason: 'domain' }),
        prepare: async () => ({ ok: true, regenerated: false }),
        issue: async () => ({
          success: true, mode: 'proxy', certPath: 'c', keyPath: 'k', preflight: {},
        }),
        reload: async () => ({
          ok: false,
          output: 'OpenEvent("Global\\ngx_reload_4228") failed (5: Access is denied)',
        }),
        nginxStatus: async () => ({ running: true }),
        nginxOwner: { ownerName: 'DOMAIN\\admin' },
        verify: async () => ({
          ok: false,
          message: 'the server is not serving the new certificate yet (nginx may not have reloaded)',
        }),
      },
    });
    const cause = renewalResult.error?.cause ?? '';
    check('renewCertificate reload Access denied fails at served certificate with the cause, owner and fix, not "may not have reloaded"',
      renewalResult.success === false && renewalResult.error?.step === 'served certificate'
      && /Access is denied/.test(cause) && /DOMAIN\\admin/.test(cause)
      && /one-click owner fix/.test(cause) && /ezz nginx owner-fix/.test(cause)
      && !/may not have reloaded/.test(cause),
      cause);
  }

  // ── 10. Daemon start starts nginx through the service setting ────────────
  setGroup('10. daemon start starts nginx with the service when configured');
  {
    const daemon = await import(srcUrl('core/daemon/run.js'));
    const db = await import(srcUrl('core/db.js'));
    const area = makeLayout('daemon-start', gen);
    fs.writeFileSync(path.join(area.nginxDir, 'nginx.exe'), 'fake');
    db.dbSet('domains', [{ name: 'daemon-start.example.com', port: 3000 }]);
    setConfig({
      nginxDir: area.nginxDir,
      sslDir: area.sslDir,
      nginxManagedByService: true,
      nginxStartWithService: true,
      nginxBootStartDecision: {
        at: '2026-12-20T00:00:00.000Z', version: '1.4.18',
        action: 'kept', managed: true, reason: 'test',
      },
      acmeChallengePort: 8089,
    });
    const runDaemonCase = async (name, { running, extra = {} }) => {
      const dataDir = scratch(`daemon-data-${name}`);
      const commands = [];
      const lines = [];
      const state = { running };
      const handle = await daemon.startDaemon({
        dataDir,
        hub: false,
        exitOnStop: false,
        intervals: { nginx: 600_000, domains: 600_000, certs: 600_000 },
        log: (line) => lines.push(String(line)),
        deps: {
          isWindows: true,
          isServerMode: true,
          helperChannel: { getServiceHelper: () => null },
          watchHelperBootRestore: () => () => {},
          nginxRunning: () => state.running,
          run: async (cmd) => {
            commands.push(String(cmd));
            if (String(cmd) === plat.nginxServiceStartCmd(area.nginxDir)) state.running = true;
            return { success: true, stdout: '', stderr: '', exitCode: 0 };
          },
          bootRestore: async () => ({ action: 'skipped', reason: 'test' }),
          runVersionDriftCheck: async () => ({}),
          assessStartup: () => ({ ok: true, refused: false, warnings: [], applied: [], drift: null }),
          ...extra,
        },
      });
      try {
        if (handle.ok) await handle.stop();
        return { handle, commands, lines };
      } catch (error) {
        if (handle?.stop) try { await handle.stop(); } catch { /* ignore */ }
        throw error;
      }
    };

    const notRunning = await runDaemonCase('not-running', { running: false });
    check('with nginxStartWithService and nginx stopped, daemon runs the start command and logs the 1.4.18 line',
      notRunning.handle.ok === true
      && notRunning.commands.includes(plat.nginxServiceStartCmd(area.nginxDir))
      && notRunning.lines.includes('nginx: started at boot'),
      JSON.stringify({ commands: notRunning.commands, lines: notRunning.lines.filter((l) => l.includes('nginx')) }));

    const alreadyRunning = await runDaemonCase('running', { running: true });
    check('with nginx already running, daemon starts nothing and logs the already-running line',
      alreadyRunning.handle.ok === true
      && !alreadyRunning.commands.includes(plat.nginxServiceStartCmd(area.nginxDir))
      && alreadyRunning.lines.some((line) => line.startsWith('nginx: not started at boot because already running')),
      JSON.stringify({ commands: alreadyRunning.commands, lines: alreadyRunning.lines.filter((l) => l.includes('nginx')) }));
  }

  // ── Summary ──────────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'='.repeat(62)}\n`);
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
