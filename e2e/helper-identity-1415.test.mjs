/**
 * e2e/helper-identity-1415.test.mjs
 *
 * Hotfix 1.4.15: the pipe host identifies a SYSTEM service client by PID
 * (GetNamedPipeClientProcessId) without impersonation, falls back to HMAC
 * alone with one log line when the identity/PID cannot be read, refuses stale
 * pipe-host.ps1 copies, repair refreshes before resume and stops/starts the
 * helper exactly once, and messages use the live account and never say
 * "Install" when the helper is installed.
 *
 * Everything is fake except group 7, which starts the real pipe-host.ps1 as
 * the current user on a unique test pipe name with a temp key/folder.
 *
 * Run with:  node e2e/run.mjs helper-identity-1415
 */

// MUST be the first static import (see e2e/run.mjs preflight).
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';
import { skip } from './lib/report.mjs';

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const IS_WINDOWS = process.platform === 'win32';

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function waitFor(predicate, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return true;
    await delay(20);
  }
  return Boolean(await predicate());
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'helper-identity-1415', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
const bad = (stderr = '') => ({ success: false, stdout: '', stderr, exitCode: 1 });

const SID_OP = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const SID_SYSTEM = 'S-1-5-18';
const SID_VIRTUAL = 'S-1-5-80-1111111111-2222222222-3333333333-4444444444-5555555555';
const DUMB_SID = 'S-1-5-21-1111111111-2222222222-3333333333-2002';

const localSystemIdentity = {
  supported: true,
  ok: true,
  account: 'NT AUTHORITY\\SYSTEM',
  sid: SID_SYSTEM,
  source: 'query',
  rawAccount: 'LocalSystem',
  configuredAccount: 'NT SERVICE\\EasyDevOps',
  configuredSid: SID_VIRTUAL,
  virtualAccountSid: SID_VIRTUAL,
  serviceSids: [SID_SYSTEM, SID_VIRTUAL],
};

function parseWrites(spawnState) {
  const out = [];
  for (const chunk of spawnState.writes) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { out.push({ raw: line }); }
    }
  }
  return out;
}
function messagesTo(spawnState, connId) {
  return parseWrites(spawnState)
    .filter((f) => f.conn === connId && typeof f.line === 'string')
    .map((f) => { try { return JSON.parse(f.line); } catch { return { raw: f.line }; } });
}
function closeDirectives(spawnState, connId) {
  return parseWrites(spawnState).filter((f) => f.conn === connId && f.close === true);
}
function readStatus(paths) { return JSON.parse(fs.readFileSync(paths.statusPath, 'utf8')); }
function readLog(paths) { try { return fs.readFileSync(paths.logPath, 'utf8'); } catch { return ''; } }

async function main() {
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const client = await import(srcUrl('core/helper/client.js'));
  const runMod = await import(srcUrl('core/helper/run.js'));
  const execMod = await import(srcUrl('core/helper/exec.js'));
  const platform = await import(srcUrl('core/platform.js'));
  const shell = await import(srcUrl('core/shell.js'));
  const identity = await import(srcUrl('core/service/identity.js'));
  const operatorHelper = await import(srcUrl('core/service/operatorHelper.js'));
  const helperControl = await import(srcUrl('core/service/helperControl.js'));
  const windowsService = await import(srcUrl('core/service/windowsService.js'));
  const runner = await import(srcUrl('core/runner.js'));
  const agent = await import(srcUrl('core/hub/agent.js'));
  const db = await import(srcUrl('core/db.js'));
  const pkgVersion = runMod.packageVersion();
  const realScriptSource = path.join(ROOT, 'src', 'core', 'helper', 'pipe-host.ps1');
  const realScript = fs.readFileSync(realScriptSource, 'utf8');

  let caseNo = 0;
  function makeFakeSpawn() {
    const spawnState = { calls: [], writes: [], killed: 0 };
    const spawnHost = (opts) => {
      spawnState.calls.push(opts);
      return {
        write: (text) => { spawnState.writes.push(String(text)); return true; },
        kill: () => { spawnState.killed += 1; },
        pid: 7000 + spawnState.calls.length,
        exited: new Promise(() => {}),
      };
    };
    return { spawnState, spawnHost };
  }

  async function makeUnitHelper(label, {
    version = pkgVersion,
    script = `# EASY_DEVOPS_PIPE_HOST_VERSION: ${version}\n# fake pipe-host.ps1\n`,
    keyHex = crypto.randomBytes(32).toString('hex'),
    deps = {},
  } = {}) {
    caseNo += 1;
    const dataDir = scratch(`unit-${label}-${caseNo}`);
    const paths = runMod.operatorHelperPaths(dataDir);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.keyPath, `${keyHex}\n`);
    fs.writeFileSync(paths.scriptPath, script);
    const { spawnState, spawnHost } = makeFakeSpawn();
    const helper = runMod.createOperatorHelper({
      deps: {
        dataDir,
        version,
        operator: { sid: SID_OP, name: 'TEST\\op' },
        serviceAccount: 'NT AUTHORITY\\SYSTEM',
        spawnHost,
        exec: async () => ok(''),
        heartbeatMs: 0,
        identityCheckMs: 0,
        isServerMode: () => false,
        serviceIdentity: localSystemIdentity,
        ...deps,
      },
    });
    const started = await helper.start();
    return { helper, paths, spawnState, keyHex, dataDir, started };
  }

  async function emitHost(helper, obj) {
    await helper.handleHostLine(JSON.stringify(obj));
  }
  async function emitConnected(helper, connId, role, meta = {}) {
    await emitHost(helper, { conn: connId, event: 'connected', role, ...meta });
  }
  async function emitClient(helper, connId, msg) {
    await emitHost(helper, { conn: connId, line: JSON.stringify(msg) });
  }
  async function authService(ctx, connId, { version = pkgVersion, meta = { pid: 4242, via: 'pid' } } = {}) {
    await emitConnected(ctx.helper, connId, 'service', meta);
    const hello = messagesTo(ctx.spawnState, connId).filter((m) => m.type === 'hello').pop();
    const nonceS = protocol.generateNonce();
    await emitClient(ctx.helper, connId, {
      type: 'auth',
      version,
      nonceS,
      proof: protocol.clientProof(ctx.keyHex, hello.nonceH, nonceS, version),
    });
    return { hello, nonceS };
  }

  // ── 1. Static source and version stamp checks ──────────────────────────────
  setGroup('1. pipe-host.ps1 version stamp, Add-Type P/Invoke and classification source');
  {
    check('pipe-host.ps1 is ASCII and starts with the package version stamp',
      /^[\x00-\x7F]*$/.test(realScript)
      && realScript.split(/\r?\n/)[0] === `# EASY_DEVOPS_PIPE_HOST_VERSION: ${pkgVersion}`,
      realScript.split(/\r?\n/)[0]);
    check('pipe-host.ps1 declares the Add-Type P/Invoke for GetNamedPipeClientProcessId',
      /Add-Type -TypeDefinition/.test(realScript)
      && /GetNamedPipeClientProcessId\(IntPtr hNamedPipe, out uint lpdwProcessId\)/.test(realScript)
      && /SafePipeHandle\.DangerousGetHandle\(\)/.test(realScript)
      && /\[EasyDevOpsPipeNative\]::GetClientProcessId/.test(realScript));
    check('pipe-host.ps1 takes -ServiceDaemonPids and classifies service: identity first, then PID, then HMAC fallback',
      /\[AllowEmptyString\(\)\]\[string\]\$ServiceDaemonPids/.test(realScript)
      && realScript.indexOf('$serviceSidSet.ContainsKey([string]$clientSid)') > 0
      && realScript.indexOf('$serviceSidSet.ContainsKey([string]$clientSid)') < realScript.indexOf('$servicePidSet.ContainsKey([int]$clientPid)')
      && /accepting the service connection on the HMAC handshake alone/.test(realScript)
      && /\$fallbackLogged\s*=\s*\$true/.test(realScript));
    check('pipe-host.ps1 refusal log names client PID, identity, accepted SIDs and expected daemon PIDs',
      /refused pipe client /.test(realScript)
      && /expected service daemon PIDs: /.test(realScript)
      && /pid unknown/.test(realScript)
      && /not the Easy DevOps service or the operator account/.test(realScript));
    check('pipe-host.ps1 keeps the operator SID check unchanged and emits pid/via on connected',
      /-ieq \[string\]\$OperatorSid/.test(realScript)
      && /pid = \$clientPidValue; via = \[string\]\$via/.test(realScript)
      && !(/-ieq \$ServiceAccount/.test(realScript)));
    check('pipe-host.ps1 relay uses Asynchronous pipes and ReadLineAsync so stdin writes do not block behind a sync read',
      (realScript.match(/PipeOptions\]::Asynchronous/g) ?? []).length >= 2
      && /ReadLineAsync\(\)\.GetAwaiter\(\)\.GetResult\(\)/.test(realScript));
    check('helper/run.js refuses stale scripts before spawning and records pipe_host_version_mismatch',
      /readPipeHostVersion/.test(fs.readFileSync(path.join(ROOT, 'src/core/helper/run.js'), 'utf8'))
      && /pipe_host_version_mismatch/.test(fs.readFileSync(path.join(ROOT, 'src/core/helper/run.js'), 'utf8')));

    const tmp = scratch('stamp-read');
    const stamped = path.join(tmp, 'stamped.ps1');
    const wrong = path.join(tmp, 'wrong.ps1');
    const none = path.join(tmp, 'none.ps1');
    fs.writeFileSync(stamped, `# EASY_DEVOPS_PIPE_HOST_VERSION: ${pkgVersion}\r\nparam()\r\n`);
    fs.writeFileSync(wrong, '# EASY_DEVOPS_PIPE_HOST_VERSION: 0.0.1\n');
    fs.writeFileSync(none, '# no stamp\n');
    check('readPipeHostVersion reads a matching stamp and returns null for wrong or missing stamps',
      runMod.readPipeHostVersion(stamped) === pkgVersion
      && runMod.readPipeHostVersion(wrong) === '0.0.1'
      && runMod.readPipeHostVersion(none) === null
      && runMod.readPipeHostVersion(path.join(tmp, 'absent.ps1')) === null);
  }

  // ── 2. Daemon PID resolution, refresh and service disconnect ───────────────
  setGroup('2. resolveServiceProcesses, -ServiceDaemonPids, refresh on PID change and service disconnect');
  {
    let daemonText = '3001,3002';
    const queryCalls = [];
    const ctx = await makeUnitHelper('pid-query', {
      deps: {
        powershellPath: platform.windowsPowerShellPath(),
        runFile: async (file, args) => {
          queryCalls.push({ file: String(file), args: [...args] });
          return ok(`SERVICE_PID=2000\r\nDAEMON_PIDS=${daemonText}\r\n`);
        },
      },
    });
    const query = queryCalls[0];
    const command = query?.args?.[query.args.indexOf('-Command') + 1] ?? '';
    check('resolveServiceProcesses runs one CIM query through Windows PowerShell 5.1 for the service and child node.exe',
      queryCalls.length === 1
      && query.file === platform.windowsPowerShellPath()
      && /Get-CimInstance -ClassName Win32_Service -Filter "Name='EasyDevOps'"/.test(command)
      && /Get-CimInstance -ClassName Win32_Process -Filter \('ParentProcessId=' \+ \$spid\)/.test(command)
      && /Name -ieq 'node\.exe'/.test(command),
      command);
    const startArgs = ctx.spawnState.calls[0].args;
    check('helper start passes -ServiceDaemonPids and records serviceDaemonPids in status.json',
      startArgs[startArgs.indexOf('-ServiceDaemonPids') + 1] === '3001;3002'
      && JSON.stringify(readStatus(ctx.paths).serviceDaemonPids) === JSON.stringify([3001, 3002]),
      JSON.stringify({ args: startArgs, status: readStatus(ctx.paths).serviceDaemonPids }));

    daemonText = '4001,4002';
    const refreshed = await ctx.helper.refreshIdentity();
    const second = ctx.spawnState.calls[1];
    check('a changed daemon PID list restarts the pipe host with the new -ServiceDaemonPids and logs it',
      refreshed.changed === true && refreshed.pidsChanged === true
      && ctx.spawnState.calls.length === 2
      && second.args[second.args.indexOf('-ServiceDaemonPids') + 1] === '4001;4002'
      && /daemon process id\(s\) are now 4001, 4002/.test(readLog(ctx.paths))
      && JSON.stringify(readStatus(ctx.paths).serviceDaemonPids) === JSON.stringify([4001, 4002]),
      JSON.stringify({ refreshed, log: readLog(ctx.paths).slice(-300) }));
    await ctx.helper.stop();
  }

  {
    let pids = [5001, 5002];
    const ctx = await makeUnitHelper('pid-disconnect', {
      deps: {
        serviceProcesses: async () => ({ ok: true, servicePid: 111, daemonPids: pids.slice() }),
      },
    });
    await authService(ctx, 1, { meta: { pid: 5151, via: 'pid', sid: SID_SYSTEM, name: 'NT AUTHORITY\\SYSTEM' } });
    check('a service connection via pid authenticates and logs pid/via',
      readStatus(ctx.paths).serviceConnected === true
      && /authenticated \(NT AUTHORITY\\SYSTEM, S-1-5-18, pid 5151, via pid\)/.test(readLog(ctx.paths)),
      readLog(ctx.paths).slice(-400));
    pids = [6001, 6002];
    await emitHost(ctx.helper, { conn: 1, event: 'closed' });
    const restarted = await waitFor(() => ctx.spawnState.calls.length === 2
      && /6001, 6002/.test(readLog(ctx.paths)), 2500);
    check('closing the authenticated service connection refreshes daemon PIDs and restarts the host',
      restarted
      && /service disconnected/.test(readLog(ctx.paths))
      && ctx.spawnState.calls[1].args[ctx.spawnState.calls[1].args.indexOf('-ServiceDaemonPids') + 1] === '6001;6002'
      && JSON.stringify(readStatus(ctx.paths).serviceDaemonPids) === JSON.stringify([6001, 6002]),
      JSON.stringify({ calls: ctx.spawnState.calls.length, log: readLog(ctx.paths).slice(-400) }));
    await ctx.helper.stop();
  }

  // ── 3. Stale script refused; stamped script starts; status names repair ────
  setGroup('3. stale pipe-host.ps1 refused, stamped script starts, status names ezz service repair');
  {
    const missing = await makeUnitHelper('stale-missing', { script: '# fake without a stamp\n' });
    const missingStatus = readStatus(missing.paths);
    const missingLog = readLog(missing.paths);
    check('helper refuses to start a pipe host script with no version stamp and says so',
      missing.spawnState.calls.length === 0
      && missingStatus.pipeReady === false
      && missingStatus.lastError === 'pipe_host_version_mismatch'
      && /no pipe host version stamp/.test(missingLog)
      && /refusing to start the PowerShell pipe host/.test(missingLog)
      && /ezz service repair/.test(missingLog)
      && /ezz service repair/.test(missingStatus.serviceReason ?? ''),
      JSON.stringify({ calls: missing.spawnState.calls.length, status: missingStatus, log: missingLog.slice(-300) }));

    const wrong = await makeUnitHelper('stale-version', { script: '# EASY_DEVOPS_PIPE_HOST_VERSION: 1.4.14\n' });
    const wrongStatus = readStatus(wrong.paths);
    const wrongLog = readLog(wrong.paths);
    check('helper refuses a script whose version stamp differs from its own version',
      wrong.spawnState.calls.length === 0
      && wrongStatus.pipeReady === false
      && wrongStatus.lastError === 'pipe_host_version_mismatch'
      && wrongLog.includes(`script version 1.4.14 but this helper is v${pkgVersion}`),
      JSON.stringify({ status: wrongStatus, log: wrongLog.slice(-300) }));

    const staleStatus = await operatorHelper.helperStatus({
      dataDir: wrong.dataDir,
      deps: {
        isWindows: true,
        isServerMode: true,
        version: pkgVersion,
        runFile: async (file, args = []) => (path.basename(String(file)).toLowerCase() === 'schtasks.exe'
          && args[0] === '/Query' ? ok('TaskName: \\EasyDevOps-OperatorHelper\r\nStatus: Running\r\n') : ok('')),
      },
    });
    check('helperStatus reports failed with the stale reason and the ezz service repair fix',
      staleStatus.state === 'failed'
      && /ezz service repair/.test(staleStatus.fix ?? '')
      && /ezz service repair/.test(staleStatus.text ?? '')
      && /pipe host script is v1\.4\.14/.test(staleStatus.text ?? ''),
      JSON.stringify({ state: staleStatus.state, fix: staleStatus.fix, text: staleStatus.text }));
    await wrong.helper.stop();

    const stamped = await makeUnitHelper('stamped-start', {
      deps: { serviceProcesses: async () => ({ ok: true, servicePid: 1, daemonPids: [456, 789] }) },
    });
    const stampedStatus = readStatus(stamped.paths);
    check('a correctly stamped script starts and status is ready',
      stamped.spawnState.calls.length === 1 && stampedStatus.pipeReady === true
      && stampedStatus.lastError === null
      && JSON.stringify(stampedStatus.serviceDaemonPids) === JSON.stringify([456, 789]),
      JSON.stringify(stampedStatus));
    await stamped.helper.stop();
  }

  // ── 4. PID+HMAC service acceptance, HMAC failure and operator role ─────────
  setGroup('4. helper handshake: PID/HMAC service accepted, bad HMAC refused, operator role unchanged');
  {
    const ctx = await makeUnitHelper('handshake', {
      deps: { serviceProcesses: async () => ({ ok: true, servicePid: 1, daemonPids: [4242] }) },
    });
    await authService(ctx, 1, { meta: { pid: 4242, via: 'pid', sid: SID_SYSTEM, name: 'NT AUTHORITY\\SYSTEM' } });
    check('service via matching PID + good HMAC is accepted and status is connected',
      readStatus(ctx.paths).serviceConnected === true
      && /via pid/.test(readLog(ctx.paths)) && /pid 4242/.test(readLog(ctx.paths)));

    await authService(ctx, 2, { meta: { pid: null, via: 'hmac', sid: '', name: '' } });
    check('service via HMAC-alone fallback + good HMAC is accepted',
      readStatus(ctx.paths).serviceConnected === true
      && /via hmac/.test(readLog(ctx.paths)));

    await emitConnected(ctx.helper, 3, 'operator', { sid: SID_OP, name: 'TEST\\op' });
    const operatorHello = messagesTo(ctx.spawnState, 3).find((m) => m.type === 'hello');
    await emitClient(ctx.helper, 3, { type: 'operator-request', reqId: 'r1', cmd: 'nginx-reload' });
    const forwarded = messagesTo(ctx.spawnState, 2).find((m) => m.type === 'operator-request' && m.reqId === 'r1');
    await emitClient(ctx.helper, 2, { type: 'operator-response', reqId: 'r1', ok: true, output: 'reloaded', code: 'ok' });
    const answered = messagesTo(ctx.spawnState, 3).find((m) => m.type === 'operator-response' && m.reqId === 'r1');
    check('operator role keeps its identity path: accepted, gets hello and forwards nginx requests over the service channel',
      Boolean(operatorHello?.nonceH)
      && forwarded?.cmd === 'nginx-reload'
      && answered?.ok === true && answered?.output === 'reloaded',
      JSON.stringify({ forwarded, answered }));

    await emitConnected(ctx.helper, 4, 'service', { pid: 4242, via: 'pid' });
    const hello4 = messagesTo(ctx.spawnState, 4).find((m) => m.type === 'hello');
    await emitClient(ctx.helper, 4, {
      type: 'auth', version: pkgVersion, nonceS: protocol.generateNonce(), proof: '00'.repeat(32),
    });
    check('bad HMAC proof is refused even when the PID matched the daemon',
      readStatus(ctx.paths).lastError === 'auth_failed'
      && closeDirectives(ctx.spawnState, 4).length >= 1
      && !messagesTo(ctx.spawnState, 4).some((m) => m.type === 'auth-ok')
      && /handshake failed/.test(readLog(ctx.paths))
      && Boolean(hello4),
      JSON.stringify({ status: readStatus(ctx.paths), closes: closeDirectives(ctx.spawnState, 4).length }));
    await ctx.helper.stop();

    const badCtx = await makeUnitHelper('handshake-bad', {
      deps: { serviceProcesses: async () => ({ ok: true, servicePid: 1, daemonPids: [4242] }) },
    });
    await emitConnected(badCtx.helper, 1, 'service', { pid: 4242, via: 'pid' });
    const badHello = messagesTo(badCtx.spawnState, 1).find((m) => m.type === 'hello');
    await emitClient(badCtx.helper, 1, {
      type: 'auth', version: pkgVersion, nonceS: protocol.generateNonce(), proof: '00'.repeat(32),
    });
    check('on a fresh helper a bad HMAC proof leaves serviceConnected false and auth_failed',
      readStatus(badCtx.paths).serviceConnected === false
      && readStatus(badCtx.paths).lastError === 'auth_failed'
      && closeDirectives(badCtx.spawnState, 1).length >= 1
      && !messagesTo(badCtx.spawnState, 1).some((m) => m.type === 'auth-ok')
      && Boolean(badHello),
      JSON.stringify({ status: readStatus(badCtx.paths), closes: closeDirectives(badCtx.spawnState, 1).length }));
    await badCtx.helper.stop();
  }

  // ── 5. Messages, helperConnectionFailure, Hub note, boot-restore, live cache ─
  setGroup('5. live account messages, installed-never-install, Hub note, CLI note and primed identity cache');
  {
    const serviceDeps = {
      isWindows: true,
      serverMode: true,
      account: { user: 'EasyDevOps', home: 'C:\\Windows\\ServiceProfiles\\EasyDevOps', serviceAccount: true },
      operator: { user: 'admin' },
      serviceIdentity: localSystemIdentity,
      helperAvailable: () => false,
    };
    const liveNotInstalled = runner.pm2Access({
      deps: { ...serviceDeps, helperConnectionFailure: { running: false, installed: false, reason: null } },
    });
    check('PM2 refusal names the live account and offers install only when the helper is not installed',
      liveNotInstalled.ok === false
      && liveNotInstalled.message === 'PM2 runs under the user admin; the Easy DevOps service (NT AUTHORITY\\SYSTEM) cannot see it.'
      && /ezz operator install/.test(liveNotInstalled.fix)
      && !/NT SERVICE/i.test(liveNotInstalled.message),
      JSON.stringify(liveNotInstalled));

    const installedNotRunning = runner.pm2Access({
      deps: {
        ...serviceDeps,
        helperConnectionFailure: { running: false, installed: true, reason: 'the helper task is stopped' },
      },
    });
    check('when the helper is installed but stopped, the refusal says the real state and never says Install',
      installedNotRunning.ok === false
      && installedNotRunning.message.includes('the operator helper is installed but not running: the helper task is stopped')
      && installedNotRunning.message.includes('NT AUTHORITY\\SYSTEM')
      && !/install the operator helper/i.test(installedNotRunning.message)
      && !/install the operator helper/i.test(installedNotRunning.fix)
      && /ezz operator start/.test(installedNotRunning.fix)
      && /ezz operator restart/.test(installedNotRunning.fix),
      JSON.stringify({ message: installedNotRunning.message, fix: installedNotRunning.fix }));

    const tmpDir = scratch('helper-status-read');
    const statusDir = path.join(tmpDir, 'status');
    const helperPaths = helperControl.helperProcessPaths(statusDir);
    fs.mkdirSync(helperPaths.dir, { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(helperPaths.statusPath, JSON.stringify({
      version: pkgVersion, pipeReady: false, serviceConnected: false,
      lastError: 'pipe_host_version_mismatch',
      serviceReason: 'the pipe host script is v1.4.14 but this helper is v1.4.15; run ezz service repair',
      at: nowIso,
    }));
    const stoppedFile = execMod.helperConnectionFailure({ dataDir: statusDir, deps: { freshMs: 60_000, dbGet: () => ({}) } });
    check('helperConnectionFailure reports an installed helper that is not running, with the reason',
      stoppedFile.running === false && stoppedFile.installed === true
      && /pipe host script is v1\.4\.14/.test(stoppedFile.reason ?? ''),
      JSON.stringify(stoppedFile));
    fs.writeFileSync(helperPaths.statusPath, JSON.stringify({
      version: pkgVersion, pipeReady: true, serviceConnected: false,
      serviceReason: 'service handshake failed: the auth proof did not match the helper key',
      at: nowIso,
    }));
    const runningFile = execMod.helperConnectionFailure({ dataDir: statusDir, deps: { freshMs: 60_000, dbGet: () => ({}) } });
    check('helperConnectionFailure reports a fresh pipeReady helper as running and installed',
      runningFile.running === true && runningFile.installed === true
      && /auth proof did not match/.test(runningFile.reason ?? ''),
      JSON.stringify(runningFile));
    const missingDir = scratch('helper-status-missing');
    const recordInstalled = execMod.helperConnectionFailure({
      dataDir: missingDir,
      deps: { dbGet: () => ({ operatorHelper: { installed: true } }) },
    });
    const recordMissing = execMod.helperConnectionFailure({
      dataDir: missingDir,
      deps: { dbGet: () => ({}) },
    });
    check('helperConnectionFailure uses the recorded installed flag when status.json is missing',
      recordInstalled.running === false && recordInstalled.installed === true
      && recordMissing.running === false && recordMissing.installed === false,
      JSON.stringify({ recordInstalled, recordMissing }));

    const installedFix = 'Start the operator helper with ezz operator start (or ezz operator restart) from an Administrator PowerShell.';
    const plainFix = 'Manage the apps on the server as admin.';
    check('withPm2HelperNote never appends the install sentence when the helper is installed/running/start/restart',
      agent.withPm2HelperNote(installedFix, 'service_account') === installedFix
      && agent.withPm2HelperNote('the operator helper is installed but not running.', 'service_account') === 'the operator helper is installed but not running.'
      && agent.withPm2HelperNote('Check ezz operator status, then reconnect with ezz operator restart.', 'service_account')
        === 'Check ezz operator status, then reconnect with ezz operator restart.'
      && agent.withPm2HelperNote(plainFix, 'service_account').includes('Install the operator helper'),
      agent.withPm2HelperNote(plainFix, 'service_account'));

    const processesMod = await import(srcUrl('cli/commands/processes.js'));
    const cliOutput = async (helperState) => {
      const out = [];
      const code = await processesMod.processesCommand('boot-restore', ['status'], {
        flags: new Set(),
        deps: {
          loadConfig: () => ({}),
          saveConfig: () => {},
          isServerMode: () => true,
          helperStatus: async () => helperState,
          stdout: (text) => out.push(String(text)),
          stderr: (text) => out.push(String(text)),
        },
      });
      return { code, text: out.join('') };
    };
    const notRunningCli = await cliOutput({ supported: true, installed: true, running: false });
    const runningCli = await cliOutput({ supported: true, installed: true, running: true });
    const notInstalledCli = await cliOutput({ supported: true, installed: false, running: false });
    check('ezz processes boot-restore names the real helper state and never says install when installed',
      notRunningCli.code === 0 && notRunningCli.text.includes('installed but not running')
      && /ezz operator start/.test(notRunningCli.text) && !/ezz operator install/.test(notRunningCli.text)
      && runningCli.text.includes('installed and running')
      && notInstalledCli.text.includes('ezz operator install'),
      JSON.stringify({ notRunningCli, runningCli, notInstalledCli }));
  }

  if (!IS_WINDOWS) {
    skip('primed live identity cache names the live service account in pm2Access', 'Windows only');
  } else {
    const previousProgramData = process.env.ProgramData;
    const pdRoot = scratch('cache-programdata');
    process.env.ProgramData = pdRoot;
    platform.resetDataDirCache();
    try {
      const xmlDir = path.join(platform.programDataDir(), 'bin');
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, 'EasyDevOps.xml'),
        '<service><serviceaccount><username>LocalSystem</username></serviceaccount></service>');
      identity.invalidateServiceIdentity();
      const primed = await identity.getServiceIdentity({});
      const cached = identity.getServiceIdentitySync({
        deps: { isWindows: true, account: { user: 'EasyDevOps', home: 'C:\\Windows\\ServiceProfiles\\EasyDevOps', serviceAccount: true } },
      });
      const access = runner.pm2Access({
        deps: {
          isWindows: true,
          serverMode: true,
          account: { user: 'EasyDevOps', home: 'C:\\Windows\\ServiceProfiles\\EasyDevOps', serviceAccount: true },
          operator: { user: 'admin' },
          helperAvailable: () => false,
          helperConnectionFailure: { running: false, installed: false, reason: null },
        },
      });
      check('passing the process account does not bypass the primed live identity cache',
        primed.account === 'NT AUTHORITY\\SYSTEM'
        && cached.account === 'NT AUTHORITY\\SYSTEM'
        && access.ok === false
        && access.message.includes('NT AUTHORITY\\SYSTEM')
        && !access.message.includes('NT SERVICE\\EasyDevOps'),
        JSON.stringify({ primed: primed.account, cached: cached.account, message: access.message }));
    } finally {
      if (previousProgramData === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = previousProgramData;
      platform.resetDataDirCache();
      identity.invalidateServiceIdentity();
    }
  }

  // ── 6. Repair refreshes before resume and stops/starts helper exactly once ──
  setGroup('6. repair stops and starts the helper exactly once (refresh before resume, script copied first)');
  {
    const previousProgramData = process.env.ProgramData;
    const pdRoot = scratch('repair-programdata');
    process.env.ProgramData = pdRoot;
    platform.resetDataDirCache();
    try {
      const dataDir = platform.programDataDir();
      const runtimeDir = path.join(dataDir, 'runtime');
      const binDir = path.join(dataDir, 'bin');
      fs.mkdirSync(path.join(runtimeDir, 'app', 'src', 'cli'), { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(runtimeDir, 'node.exe'), 'old node');
      fs.writeFileSync(path.join(runtimeDir, 'app', 'package.json'), '{}');
      fs.writeFileSync(path.join(runtimeDir, 'app', 'src', 'cli', 'index.js'), '// old');
      fs.writeFileSync(path.join(binDir, 'EasyDevOps.exe'), 'wrapper');
      fs.writeFileSync(path.join(binDir, 'EasyDevOps.xml'), '<service><id>EasyDevOps</id></service>');

      const helperPaths = helperControl.helperProcessPaths(dataDir);
      fs.mkdirSync(helperPaths.dir, { recursive: true });
      let clock = 1_800_000_020_000;
      const alive = new Set([5301, 5302]);
      const helperCalls = [];
      let taskRunning = true;
      const writeHelperStatus = (patch = {}) => fs.writeFileSync(helperPaths.statusPath, JSON.stringify({
        pid: 5301,
        pipeHostPid: 5302,
        version: '1.4.14',
        startedAt: new Date(clock).toISOString(),
        at: new Date(clock).toISOString(),
        pipeReady: true,
        serviceConnected: false,
        serviceVersion: null,
        serviceReason: null,
        lastError: null,
        ...patch,
      }, null, 2));
      writeHelperStatus();
      const helperRunFile = async (file, args = []) => {
        helperCalls.push({ file: String(file), args: [...args] });
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'schtasks.exe') {
          if (args[0] === '/Query') return ok(`TaskName: \\EasyDevOps-OperatorHelper\r\nStatus: ${taskRunning ? 'Running' : 'Ready'}\r\n`);
          if (args[0] === '/End') { taskRunning = false; return ok(''); }
          if (args[0] === '/Create') return ok('SUCCESS: The scheduled task was created.\r\n');
          if (args[0] === '/Run') {
            taskRunning = true;
            writeHelperStatus({ pid: 5399, pipeHostPid: null, version: pkgVersion, at: new Date(clock).toISOString() });
            return ok('');
          }
          return ok('');
        }
        if (base === 'taskkill.exe') {
          const pid = Number(args[args.indexOf('/PID') + 1]);
          alive.delete(pid);
          return ok('');
        }
        return ok('');
      };
      const helperControlDeps = {
        isWindows: true,
        version: pkgVersion,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        helperStopTimeoutMs: 60,
        pollMs: 10,
        findHelperProcesses: async () => ({
          ok: true,
          processes: [...alive].map((pid) => ({ pid, name: pid === 5301 ? 'node.exe' : 'powershell.exe' })),
        }),
        runFile: helperRunFile,
      };
      const operatorHelperDeps = {
        isWindows: true,
        isServerMode: true,
        version: pkgVersion,
        runFile: helperRunFile,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        helperReadyTimeoutMs: 500,
        pollMs: 10,
        operator: { sid: SID_OP, name: 'TEST\\op' },
        serviceIdentity: localSystemIdentity,
        nodeExe: path.join(runtimeDir, 'node.exe'),
        entryScript: path.join(runtimeDir, 'app', 'src', 'cli', 'index.js'),
        workingDir: platform.neutralCwd(),
      };
      db.dbSet('service-state', {
        operator: { sid: SID_OP, name: 'TEST\\op' },
        operatorHelper: {
          installed: true,
          installedAt: new Date(clock - 1000).toISOString(),
          version: '1.4.14',
          user: 'TEST\\op',
          sid: SID_OP,
          serviceAccount: 'NT AUTHORITY\\SYSTEM',
          serviceSid: SID_SYSTEM,
          launchHash: 'old-hash',
        },
      });

      let serviceRunning = true;
      const run = async (cmd) => {
        const text = String(cmd);
        if (/IsInRole/.test(text)) return ok('True\r\n');
        if (/^sc\.exe query/i.test(text)) return ok(serviceRunning ? 'STATE : 4 RUNNING\r\n' : 'STATE : 1 STOPPED\r\n');
        if (/^sc\.exe stop/i.test(text)) { serviceRunning = false; return ok(''); }
        if (/^sc\.exe start/i.test(text)) { serviceRunning = true; return ok(''); }
        return ok('');
      };
      const runFile = async (file, args = [], options = {}) => {
        const base = path.basename(String(file)).toLowerCase();
        const output = base === 'icacls.exe' ? 'Successfully processed 1 files; Failed processing 0 files\r\n' : '';
        if (typeof options?.onData === 'function' && output) options.onData(output, 'stdout');
        return ok(output);
      };

      const logs = [];
      const order = [];
      let refreshResult = null;
      const repaired = await windowsService.repair({
        dataDir,
        appRoot: path.join(pdRoot, 'app'),
        config: {},
        operator: { sid: SID_OP, name: 'TEST\\op' },
        log: (line) => logs.push(String(line)),
        run,
        runFile,
        waitForStart: async () => ({ alive: true }),
        deps: {
          isWindows: true,
          isElevated: async () => true,
          canWrite: async () => true,
          verifyWinsw: async () => ({ ok: true, sha256: 'stub' }),
          prepareProtectedDir: async () => ({ ok: true }),
          copyRuntime: () => {
            fs.mkdirSync(path.join(runtimeDir, 'app', 'src', 'cli'), { recursive: true });
            fs.writeFileSync(path.join(runtimeDir, 'node.exe'), 'new node');
            fs.writeFileSync(path.join(runtimeDir, 'app', 'package.json'), '{}');
            fs.writeFileSync(path.join(runtimeDir, 'app', 'src', 'cli', 'index.js'), '// new');
            return {
              ok: true,
              dir: runtimeDir,
              nodeExe: path.join(runtimeDir, 'node.exe'),
              entry: path.join(runtimeDir, 'app', 'src', 'cli', 'index.js'),
            };
          },
          verifyNativeModules: async () => ({ ok: true, version: 'v22.0.0', abi: '127' }),
          verifyServiceCodeRoot: async () => ({ ok: true }),
          grantOperator: async () => ({
            record: { sid: SID_OP, name: 'TEST\\op' },
            protection: { ok: true, failed: [] },
            notes: [],
          }),
          refreshServiceDefinition: () => {},
          helperControlDeps,
          prepareHelperBeforeResume: async ({ dataDir: dir, log }) => {
            order.push('prepare:start');
            refreshResult = await operatorHelper.refreshOperatorHelper({
              dataDir: dir,
              log,
              deps: operatorHelperDeps,
            });
            order.push('prepare:end');
            return refreshResult;
          },
        },
      });

      const runCalls = helperCalls.filter((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Run');
      const endCalls = helperCalls.filter((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End');
      const createCalls = helperCalls.filter((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Create');
      const kills = helperCalls.filter((c) => /taskkill\.exe$/i.test(c.file));
      const stopLogs = logs.filter((line) => /^Stopped operator helper process\(es\)/.test(line));
      const finalStatus = readStatus(helperPaths);
      const copiedScript = fs.readFileSync(runMod.operatorHelperPaths(dataDir).scriptPath, 'utf8');
      const createIndex = helperCalls.findIndex((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Create');
      const runIndex = helperCalls.findIndex((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Run');
      check('repair (prepare hook) copies the stamped script and rewrites the task before the single /Run',
        repaired.ok === true && refreshResult?.ok === true
        && copiedScript.split(/\r?\n/)[0] === `# EASY_DEVOPS_PIPE_HOST_VERSION: ${pkgVersion}`
        && createCalls.length === 1 && createIndex > 0 && runIndex > createIndex,
        JSON.stringify({ ok: repaired.ok, refresh: refreshResult, copied: copiedScript.split(/\r?\n/)[0], createIndex, runIndex }));
      check('repair stops the helper once and starts it once (no second stop after started again)',
        endCalls.length === 1 && runCalls.length === 1
        && kills.length === 2 && stopLogs.length === 1
        && order.join(',') === 'prepare:start,prepare:end',
        JSON.stringify({ end: endCalls.length, run: runCalls.length, kills: kills.length, stopLogs, order, logs: logs.slice(-6) }));
      check('helper is running at the end of repair, ready on the new version, and the suspension marker is clear',
        refreshResult?.status?.running === true
        && refreshResult?.status?.state === 'running'
        && finalStatus.pipeReady === true && finalStatus.version === pkgVersion
        && helperControl.isHelperSuspended(dataDir, { deps: helperControlDeps }) === false
        && !logs.some((line) => /operator helper was not started again/.test(line)),
        JSON.stringify({ status: refreshResult?.status, finalStatus, suspended: helperControl.isHelperSuspended(dataDir, { deps: helperControlDeps }) }));
    } finally {
      if (previousProgramData === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = previousProgramData;
      platform.resetDataDirCache();
    }
  }

  // ── 7. Real Windows pipe host: GetNamedPipeClientProcessId and HMAC cases ───
  setGroup('7. real pipe-host.ps1 as the current user: PID match, mismatch refused, unreadable PID fallback log once, bad HMAC refused');
  if (!IS_WINDOWS) {
    skip('real pipe-host.ps1 PID/HMAC cases', 'Windows only');
  } else {
    const sidResult = await shell.runFile(platform.windowsPowerShellPath(), [
      '-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent() | ForEach-Object { $_.User.Value + "|" + $_.Name }',
    ], { timeout: 20_000 });
    const [currentSid = '', currentName = ''] = String(sidResult?.stdout ?? '').trim().split('|');
    check('current user SID and account name resolved for the real pipe test',
      /^S-1-\d+(?:-\d+)+$/.test(currentSid) && currentName.includes('\\'),
      JSON.stringify({ currentSid, currentName }));

    const realIdentity = {
      supported: true,
      ok: true,
      account: 'TEST\\current-user',
      sid: currentSid,
      source: 'injected',
      configuredAccount: 'NT SERVICE\\EasyDevOps',
      configuredSid: null,
      virtualAccountSid: null,
      serviceSids: [currentSid],
    };

    const realSpawnHost = (extraEnv = {}) => (opts) => {
      const handle = shell.spawnDuplex(opts.powershell, opts.args, {
        cwd: opts.cwd,
        env: { EZ_TEST: '1', ...extraEnv },
        onLine: opts.onLine,
        onExit: opts.onExit,
      });
      return {
        write: (text) => handle.write(text),
        kill: () => handle.kill(),
        pid: handle.pid,
        exited: handle.exited,
      };
    };

    async function makeRealHelper(label, { operatorSid, serviceIdentity, daemonPids, extraEnv = {} }) {
      caseNo += 1;
      const dataDir = scratch(`real-${label}-${caseNo}`);
      const paths = runMod.operatorHelperPaths(dataDir);
      fs.mkdirSync(paths.dir, { recursive: true });
      const keyHex = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(paths.keyPath, `${keyHex}\n`);
      fs.copyFileSync(realScriptSource, paths.scriptPath);
      const pipeName = `ez-test-1415-${label}-${crypto.randomBytes(6).toString('hex')}`;
      const helper = runMod.createOperatorHelper({
        deps: {
          dataDir,
          version: pkgVersion,
          operator: { sid: operatorSid, name: 'TEST\\operator' },
          serviceAccount: 'NT AUTHORITY\\SYSTEM',
          pipeName,
          spawnHost: realSpawnHost(extraEnv),
          exec: async () => ok(''),
          heartbeatMs: 0,
          identityCheckMs: 0,
          isServerMode: () => false,
          serviceIdentity,
          serviceProcesses: async () => ({ ok: true, servicePid: 4242, daemonPids }),
        },
      });
      const started = await helper.start();
      return {
        helper,
        paths,
        dataDir,
        keyHex,
        pipeName,
        pipePath: `\\\\.\\pipe\\${pipeName}`,
        started,
      };
    }

    async function connectService(pipePath, keyPath, timeoutMs = 2500) {
      return client.connectHelper({
        role: 'service',
        pipePath,
        keyPath,
        version: pkgVersion,
        timeoutMs,
      });
    }
    async function connectWhenReady(pipePath, keyPath, timeoutMs = 12_000) {
      const until = Date.now() + timeoutMs;
      let last = null;
      while (Date.now() < until) {
        const attempt = await connectService(pipePath, keyPath, 2500);
        if (attempt.ok === true) return attempt;
        last = attempt;
        if (attempt.code !== 'helper_not_installed') {
          return attempt;
        }
        await delay(150);
      }
      return last ?? { ok: false, code: 'timeout', message: 'no connect attempt made' };
    }

    // 7a. PID match + good HMAC -> accepted as service; the PID came from GetNamedPipeClientProcessId.
    {
      const h = await makeRealHelper('pid-match', {
        operatorSid: SID_OP,
        serviceIdentity: realIdentity,
        daemonPids: [process.pid],
        extraEnv: { EASY_DEVOPS_PIPE_HOST_TEST_UNREADABLE_IDENTITY: '1' },
      });
      try {
        const conn = await connectWhenReady(h.pipePath, h.paths.keyPath);
        const authOk = await waitFor(() => /authenticated .*pid /.test(readLog(h.paths)), 2000);
        check('real pipe host: GetNamedPipeClientProcessId returns the client PID through the same script code; PID match + HMAC is accepted',
          conn.ok === true && conn.role === 'service'
          && authOk
          && readStatus(h.paths).serviceConnected === true
          && readLog(h.paths).includes(`pid ${process.pid}`)
          && /via pid/.test(readLog(h.paths)),
          JSON.stringify({ conn: conn.ok ? { ok: true, role: conn.role } : conn, log: readLog(h.paths).slice(-500), pid: process.pid }));
        if (conn.ok === true) conn.close();
      } finally {
        await h.helper.stop();
        await delay(250);
      }
    }

    // 7b. Readable PID that is not the daemon -> refused and logged with expected daemon PIDs.
    {
      const wrongPid = process.pid + 100000;
      const h = await makeRealHelper('pid-mismatch', {
        operatorSid: SID_OP,
        serviceIdentity: realIdentity,
        daemonPids: [wrongPid],
        extraEnv: { EASY_DEVOPS_PIPE_HOST_TEST_UNREADABLE_IDENTITY: '1' },
      });
      try {
        let conn = null;
        const until = Date.now() + 12_000;
        while (Date.now() < until) {
          conn = await connectService(h.pipePath, h.paths.keyPath, 2500);
          if (conn.ok === false && conn.code !== 'helper_not_installed') break;
          await delay(150);
        }
        const refused = await waitFor(() => /refused pipe client/.test(readLog(h.paths)), 2000);
        const log = readLog(h.paths);
        check('real pipe host: readable PID mismatch is refused and logged with client PID, identity and expected daemon PIDs',
          conn?.ok === false
          && refused
          && log.includes(`pid ${process.pid}`)
          && log.includes(`expected service daemon PIDs: ${wrongPid}`)
          && /not the live Easy DevOps service daemon/.test(log)
          && readStatus(h.paths).serviceConnected === false,
          JSON.stringify({ conn, log: log.slice(-600) }));
      } finally {
        await h.helper.stop();
        await delay(250);
      }
    }

    // 7c. Unreadable identity + unreadable PID -> HMAC-alone fallback accepted, one log line per host start.
    {
      const h = await makeRealHelper('hmac-fallback', {
        operatorSid: SID_OP,
        serviceIdentity: realIdentity,
        daemonPids: [process.pid],
        extraEnv: {
          EASY_DEVOPS_PIPE_HOST_TEST_UNREADABLE_IDENTITY: '1',
          EASY_DEVOPS_PIPE_HOST_TEST_UNREADABLE_PID: '1',
        },
      });
      try {
        const first = await connectWhenReady(h.pipePath, h.paths.keyPath);
        const logged = await waitFor(() => /HMAC handshake alone/.test(readLog(h.paths)), 2000);
        const firstLog = readLog(h.paths);
        if (first.ok === true) first.close();
        await delay(200);
        const second = await connectWhenReady(h.pipePath, h.paths.keyPath);
        const secondLog = readLog(h.paths);
        const fallbackLines = secondLog.split(/\r?\n/).filter((line) => line.includes('HMAC handshake alone'));
        check('real pipe host: identity and PID unreadable + good HMAC is accepted as service with one fallback log line per host start',
          first.ok === true && second.ok === true && logged
          && fallbackLines.length === 1
          && firstLog.includes('accepting the service connection on the HMAC handshake alone')
          && /via hmac/.test(secondLog),
          JSON.stringify({ first: first.ok, second: second.ok, fallbackLines: fallbackLines.length, log: secondLog.slice(-700) }));
        if (second.ok === true) second.close();
      } finally {
        await h.helper.stop();
        await delay(250);
      }
    }

    // 7d. PID matches but HMAC proof is wrong -> refused by the Node helper (auth_failed).
    {
      const h = await makeRealHelper('bad-hmac', {
        operatorSid: SID_OP,
        serviceIdentity: realIdentity,
        daemonPids: [process.pid],
        extraEnv: { EASY_DEVOPS_PIPE_HOST_TEST_UNREADABLE_IDENTITY: '1' },
      });
      try {
        const wrongKeyDir = scratch('wrong-key');
        const wrongKey = path.join(wrongKeyDir, 'helper.key');
        fs.writeFileSync(wrongKey, `${crypto.randomBytes(32).toString('hex')}\n`);
        let conn = null;
        const until = Date.now() + 12_000;
        while (Date.now() < until) {
          conn = await connectService(h.pipePath, wrongKey, 2500);
          if (conn.ok === false && conn.code !== 'helper_not_installed') break;
          await delay(150);
        }
        const failedLogged = await waitFor(() => /auth proof did not match|handshake failed/.test(readLog(h.paths)), 2000);
        check('real pipe host: matching PID with a bad HMAC proof is refused by the helper and logged',
          conn?.ok === false && conn.code === 'auth_failed'
          && failedLogged
          && readStatus(h.paths).serviceConnected === false
          && readStatus(h.paths).lastError === 'auth_failed',
          JSON.stringify({ conn, status: readStatus(h.paths), log: readLog(h.paths).slice(-500) }));
      } finally {
        await h.helper.stop();
        await delay(250);
      }
    }

    // 7e. Impersonation SID check stays the first path: identity match beats a mismatched PID list.
    {
      const h = await makeRealHelper('identity-first', {
        operatorSid: SID_OP,
        serviceIdentity: realIdentity,
        daemonPids: [process.pid + 100000],
        extraEnv: { EASY_DEVOPS_PIPE_HOST_TEST_CLIENT_NAME: currentName },
      });
      try {
        const conn = await connectWhenReady(h.pipePath, h.paths.keyPath);
        const authOk = await waitFor(() => /authenticated .*via identity/.test(readLog(h.paths)), 2000);
        check('real pipe host: the impersonation SID check runs first (service identity accepted via identity despite a different PID list)',
          conn.ok === true && conn.role === 'service'
          && authOk
          && readStatus(h.paths).serviceConnected === true
          && /via identity/.test(readLog(h.paths))
          && readLog(h.paths).includes(currentSid),
          JSON.stringify({ conn: conn.ok ? { ok: true, role: conn.role } : conn, log: readLog(h.paths).slice(-500) }));
        if (conn.ok === true) conn.close();
      } finally {
        await h.helper.stop();
        await delay(250);
      }
    }

    // 7f. Operator role unchanged: current user matches OperatorSid and is accepted as operator, not service.
    {
      const operatorIdentity = {
        supported: true,
        ok: true,
        account: 'TEST\\operator-service',
        sid: DUMB_SID,
        source: 'injected',
        configuredAccount: 'NT SERVICE\\EasyDevOps',
        configuredSid: null,
        virtualAccountSid: null,
        serviceSids: [DUMB_SID],
      };
      const h = await makeRealHelper('operator-role', {
        operatorSid: currentSid,
        serviceIdentity: operatorIdentity,
        daemonPids: [process.pid + 100000],
        extraEnv: { EASY_DEVOPS_PIPE_HOST_TEST_CLIENT_NAME: currentName },
      });
      try {
        let conn = null;
        const until = Date.now() + 12_000;
        while (Date.now() < until) {
          conn = await client.connectHelper({
            role: 'operator',
            pipePath: h.pipePath,
            version: pkgVersion,
            timeoutMs: 2500,
          });
          if (conn.ok === true || conn.code !== 'helper_not_installed') break;
          await delay(150);
        }
        let reply = null;
        if (conn.ok === true) {
          reply = await conn.request({ type: 'operator-request', reqId: 'op-1', cmd: 'nginx-reload' }, 3000)
            .catch((err) => ({ ok: false, code: err?.code ?? 'error' }));
          conn.close();
        }
        check('real pipe host: operator role keeps its identity check and is accepted as operator (forwarding refuses when no service is connected)',
          conn.ok === true && conn.role === 'operator'
          && reply?.ok === false && reply?.code === 'service_unreachable'
          && readStatus(h.paths).serviceConnected === false,
          JSON.stringify({ conn: conn.ok ? { ok: true, role: conn.role } : conn, reply, log: readLog(h.paths).slice(-500) }));
      } finally {
        await h.helper.stop();
        await delay(250);
      }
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
  process.stderr.write(String(e?.stack || e) + '\n');
  process.exit(1);
});
