/**
 * e2e/operator-helper-1413.test.mjs
 *
 * Hotfix 1.4.13: the operator helper must accept the real service account.
 *
 * 1.4.12 assumed `NT SERVICE\EasyDevOps`, but a real Windows Server ran the
 * service as LocalSystem (`NT AUTHORITY\SYSTEM`). Every collaborator is
 * injected or fake: no real scheduled task, ACL, pipe, process, service, PM2,
 * nginx or real data directory is touched.
 *
 * Run with:  node e2e/run.mjs operator-helper-1413
 */

// MUST be the first static import (see e2e/run.mjs preflight).
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const TEST_VERSION = '1.4.13';

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'helper-1413', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
const bad = (stderr = '') => ({ success: false, stdout: '', stderr, exitCode: 1 });

const SID_OP = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const SID_SYSTEM = 'S-1-5-18';
const SID_VIRTUAL = 'S-1-5-80-111-222-333-444-555';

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
  differsFromConfigured: true,
  error: null,
};

const virtualIdentity = {
  supported: true,
  ok: true,
  account: 'NT SERVICE\\EasyDevOps',
  sid: SID_VIRTUAL,
  source: 'query',
  rawAccount: 'NT SERVICE\\EasyDevOps',
  configuredAccount: 'NT SERVICE\\EasyDevOps',
  configuredSid: SID_VIRTUAL,
  virtualAccountSid: SID_VIRTUAL,
  serviceSids: [SID_VIRTUAL],
  differsFromConfigured: false,
  error: null,
};

function writeStatusFile(dataDir, status) {
  const dir = path.join(dataDir, 'operator-helper');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status, null, 2));
}

function readStatusFile(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'operator-helper', 'status.json'), 'utf8'));
  } catch {
    return null;
  }
}

function readLogFile(dataDir) {
  try {
    return fs.readFileSync(path.join(dataDir, 'logs', 'operator-helper.log'), 'utf8');
  } catch {
    return '';
  }
}

function systemFake({ queryPresent = true, queryRunning = true } = {}) {
  const calls = [];
  let running = queryRunning;
  const runFile = async (file, args = []) => {
    calls.push({ file: String(file), args: [...args] });
    const base = path.basename(String(file)).toLowerCase();
    if (base === 'schtasks.exe') {
      if (args[0] === '/Query') {
        if (!queryPresent) return bad('ERROR: The system cannot find the file specified.');
        return ok(`TaskName: \\EasyDevOps-OperatorHelper\r\nStatus: ${running ? 'Running' : 'Ready'}\r\n`);
      }
      if (args[0] === '/End') { running = false; return ok('SUCCESS: Attempted to stop the scheduled task.'); }
      if (args[0] === '/Run') { running = true; return ok('SUCCESS: Attempted to run the scheduled task.'); }
      return ok('SUCCESS');
    }
    if (base === 'powershell.exe') return ok('[]');
    if (base === 'taskkill.exe') return ok('SUCCESS: The process has been terminated.');
    if (base === 'icacls.exe') return ok('Successfully processed 1 files; Failed processing 0 files');
    return bad(`unexpected command ${file} ${args.join(' ')}`);
  };
  return { runFile, calls };
}

async function main() {
  const identity = await import(srcUrl('core/service/identity.js'));
  const helper = await import(srcUrl('core/service/operatorHelper.js'));
  const helperControl = await import(srcUrl('core/service/helperControl.js'));
  const runMod = await import(srcUrl('core/helper/run.js'));
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const execMod = await import(srcUrl('core/helper/exec.js'));
  const runner = await import(srcUrl('core/runner.js'));
  const ownerMod = await import(srcUrl('core/nginx-owner.js'));
  const cliService = await import(srcUrl('cli/menus/service.js'));
  const db = await import(srcUrl('core/db.js'));

  // ── 1. Live service identity ───────────────────────────────────────────────
  setGroup('1. live service identity: token, query, sc qc, configured fallback');
  {
    identity.invalidateServiceIdentity();
    const xmlDir = scratch('identity-xml');
    const xmlPath = path.join(xmlDir, 'EasyDevOps.xml');
    fs.writeFileSync(xmlPath, `<service><serviceaccount><username>NT SERVICE\\EasyDevOps</username></serviceaccount></service>`);

    const viaQuery = await identity.getServiceIdentity({
      deps: {
        isWindows: true,
        xmlPath,
        queryServiceAccount: async () => ({ name: 'LocalSystem', sid: '' }),
        virtualAccountSid: SID_VIRTUAL,
      },
    });
    check('Win32_Service StartName LocalSystem normalizes to NT AUTHORITY\\SYSTEM with S-1-5-18',
      viaQuery.account === 'NT AUTHORITY\\SYSTEM' && viaQuery.sid === SID_SYSTEM
      && viaQuery.source === 'query' && viaQuery.ok === true,
      JSON.stringify({ account: viaQuery.account, sid: viaQuery.sid, source: viaQuery.source }));
    check('configured XML account stays separate and differs from the live account',
      viaQuery.configuredAccount === 'NT SERVICE\\EasyDevOps'
      && viaQuery.differsFromConfigured === true
      && viaQuery.virtualAccountSid === SID_VIRTUAL);
    check('serviceSids carries the live SID and the virtual account SID',
      viaQuery.serviceSids.includes(SID_SYSTEM) && viaQuery.serviceSids.includes(SID_VIRTUAL),
      JSON.stringify(viaQuery.serviceSids));

    let queried = false;
    const viaToken = await identity.getServiceIdentity({
      deps: {
        isWindows: true,
        xmlPath,
        serviceProcess: true,
        currentToken: async () => ({ sid: SID_VIRTUAL, name: 'NT SERVICE\\EasyDevOps' }),
        queryServiceAccount: async () => { queried = true; return { name: 'LocalSystem', sid: SID_SYSTEM }; },
        virtualAccountSid: SID_VIRTUAL,
      },
    });
    check('inside the service the daemon token wins and the registry is not queried',
      viaToken.source === 'token' && viaToken.account === 'NT SERVICE\\EasyDevOps'
      && viaToken.sid === SID_VIRTUAL && viaToken.differsFromConfigured === false && queried === false,
      JSON.stringify({ source: viaToken.source, account: viaToken.account, queried }));

    const scCalls = [];
    const scRunFile = async (file, args = []) => {
      scCalls.push({ file: String(file), args: [...args] });
      const base = path.basename(String(file)).toLowerCase();
      if (base === 'powershell.exe') return bad('no CIM here');
      if (base === 'sc.exe' && args[0] === 'qc') return ok('SERVICE_NAME: EasyDevOps\r\nSERVICE_START_NAME : LocalSystem\r\n');
      if (base === 'sc.exe' && args[0] === 'showsid') return ok(`SERVICE SID : ${SID_VIRTUAL}\r\n`);
      return bad('unexpected');
    };
    const viaScQc = await identity.getServiceIdentity({
      deps: { isWindows: true, xmlPath, identityRunFile: scRunFile },
    });
    check('sc qc fallback gives LocalSystem -> NT AUTHORITY\\SYSTEM and resolves the virtual SID',
      viaScQc.account === 'NT AUTHORITY\\SYSTEM' && viaScQc.sid === SID_SYSTEM
      && viaScQc.source === 'query' && viaScQc.virtualAccountSid === SID_VIRTUAL,
      JSON.stringify({ account: viaScQc.account, sid: viaScQc.sid, virtual: viaScQc.virtualAccountSid }));

    const fallbackRun = async (file) => (path.basename(String(file)).toLowerCase() === 'sc.exe' ? bad('denied') : bad('denied'));
    const fallback = await identity.getServiceIdentity({
      deps: { isWindows: true, xmlPath, identityRunFile: fallbackRun },
    });
    check('no live source falls back to the XML account and says so',
      fallback.account === 'NT SERVICE\\EasyDevOps' && fallback.source === 'configured'
      && fallback.differsFromConfigured === false,
      JSON.stringify({ account: fallback.account, source: fallback.source }));

    const linux = await identity.getServiceIdentity({ deps: { isWindows: false } });
    check('Linux is unsupported, not an account guess', linux.supported === false && linux.account === null);
    check('account comparison treats LocalSystem, SYSTEM and NT AUTHORITY\\SYSTEM as one account',
      identity.accountsEqual('LocalSystem', 'NT AUTHORITY\\SYSTEM')
      && identity.accountsEqual('SYSTEM', 'nt authority\\system')
      && !identity.accountsEqual('NT AUTHORITY\\SYSTEM', 'NT SERVICE\\EasyDevOps'));

    const cached = identity.getServiceIdentitySync({
      deps: { isWindows: true, serviceIdentity: localSystemIdentity },
    });
    check('the synchronous accessor honors an injected live identity',
      cached.account === 'NT AUTHORITY\\SYSTEM' && cached.sid === SID_SYSTEM);
  }

  // ── 2. Pipe host and helper accept the live SID ────────────────────────────
  setGroup('2. pipe host + helper accept the live service SID (LocalSystem and virtual account)');
  {
    const pipeHostText = fs.readFileSync(path.join(ROOT, 'src', 'core', 'helper', 'pipe-host.ps1'), 'utf8');
    check('pipe host takes ServiceSids, translates the client name to a SID and compares SIDs',
      /\[AllowEmptyString\(\)\]\[string\]\$ServiceSids/.test(pipeHostText)
      && /Resolve-ClientSid/.test(pipeHostText)
      && /\$serviceSidSet\.ContainsKey\(\[string\]\$clientSid\)/.test(pipeHostText)
      && /-ieq \[string\]\$OperatorSid/.test(pipeHostText)
      && !/-ieq \$ServiceAccount/.test(pipeHostText));
    check('pipe host grants each service SID ReadWrite and reads the DACL back',
      /\$ruleDefs \+= \[pscustomobject\]@\{ Sid = \$sidObj; Rights = \[System\.IO\.Pipes\.PipeAccessRights\]::ReadWrite \}/.test(pipeHostText)
      && /\$expected\[\$sidValue\] = \$true/.test(pipeHostText)
      && /GetAccessControl\(/.test(pipeHostText)
      && /exit 2/.test(pipeHostText));
    check('pipe host logs every refused client with the identity seen and the reason',
      /refused pipe client /.test(pipeHostText)
      && /no SID/.test(pipeHostText)
      && /not the Easy DevOps service or the operator account/.test(pipeHostText)
      && /Write-Refusal/.test(pipeHostText));
    check('pipe host adds NT SERVICE\\EasyDevOps when Windows resolves it, in addition to the passed SIDs',
      /NT SERVICE\\EasyDevOps/.test(pipeHostText) && /serviceSidList/.test(pipeHostText));

    let currentQuery = { name: 'LocalSystem', sid: '' };
    const dataDir = scratch('helper-live');
    const paths = runMod.operatorHelperPaths(dataDir);
    fs.mkdirSync(path.dirname(paths.keyPath), { recursive: true });
    fs.writeFileSync(paths.keyPath, 'a'.repeat(64));
    fs.writeFileSync(paths.scriptPath, `# EASY_DEVOPS_PIPE_HOST_VERSION: ${TEST_VERSION}\n# fake pipe-host.ps1\n`);
    db.dbSet('service-state', { operator: { sid: SID_OP, user: 'op', name: 'TEST\\op' } });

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
    const ctx = runMod.createOperatorHelper({
      deps: {
        dataDir,
        version: TEST_VERSION,
        operator: { sid: SID_OP, user: 'op', name: 'TEST\\op' },
        spawnHost,
        exec: async () => ok(''),
        heartbeatMs: 0,
        identityCheckMs: 0,
        isServerMode: () => false,
        identityDeps: {
          isWindows: true,
          queryServiceAccount: async () => currentQuery,
          virtualAccountSid: SID_VIRTUAL,
        },
      },
    });
    const started = await ctx.start();
    check('helper starts with the live account as the service account name',
      started.ok === true
      && spawnState.calls[0].args[spawnState.calls[0].args.indexOf('-ServiceAccount') + 1] === 'NT AUTHORITY\\SYSTEM',
      JSON.stringify(spawnState.calls[0]?.args));
    const sidsArg = spawnState.calls[0].args[spawnState.calls[0].args.indexOf('-ServiceSids') + 1] ?? '';
    check('helper passes the live SID and the virtual account SID to the pipe host',
      sidsArg.includes(SID_SYSTEM) && sidsArg.includes(SID_VIRTUAL),
      sidsArg);
    const status1 = readStatusFile(dataDir);
    check('status.json records the live service account and SID',
      status1?.serviceAccount === 'NT AUTHORITY\\SYSTEM' && status1?.serviceSid === SID_SYSTEM,
      JSON.stringify({ account: status1?.serviceAccount, sid: status1?.serviceSid }));

    currentQuery = { name: 'NT SERVICE\\EasyDevOps', sid: SID_VIRTUAL };
    const refreshed = await ctx.refreshIdentity();
    check('re-reading a changed identity restarts the pipe host with the new SID set',
      refreshed.changed === true && spawnState.killed >= 1 && spawnState.calls.length === 2
      && spawnState.calls[1].args[spawnState.calls[1].args.indexOf('-ServiceAccount') + 1] === 'NT SERVICE\\EasyDevOps'
      && (spawnState.calls[1].args[spawnState.calls[1].args.indexOf('-ServiceSids') + 1] ?? '').includes(SID_VIRTUAL),
      JSON.stringify(spawnState.calls[1]?.args));
    check('the identity change is logged',
      /service account is now NT SERVICE\\EasyDevOps/.test(readLogFile(dataDir)));

    // Handshake failures and refused clients are logged by the helper.
    const emit = async (obj) => ctx.handleHostLine(JSON.stringify(obj));
    const msgsFor = (conn) => spawnState.writes
      .flatMap((chunk) => String(chunk).split('\n'))
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((frame) => frame && frame.conn === conn && typeof frame.line === 'string')
      .map((frame) => { try { return JSON.parse(frame.line); } catch { return null; } })
      .filter(Boolean);

    const connId = 10;
    await emit({ conn: connId, event: 'connected', role: 'service', sid: SID_SYSTEM, name: 'NT AUTHORITY\\SYSTEM' });
    const hello = msgsFor(connId).find((m) => m.type === 'hello');
    await emit({
      conn: connId,
      line: JSON.stringify({ type: 'auth', version: TEST_VERSION, nonceS: protocol.generateNonce(), proof: '00'.repeat(32) }),
    });
    const afterBadProof = readStatusFile(dataDir);
    check('a client without the HMAC proof is refused and logged with the reason',
      afterBadProof?.lastError === 'auth_failed'
      && /service handshake failed: rejected a service connection: the auth proof did not match/.test(readLogFile(dataDir))
      && /service handshake failed: the auth proof did not match/.test(afterBadProof?.serviceReason ?? ''),
      JSON.stringify({ lastError: afterBadProof?.lastError, reason: afterBadProof?.serviceReason }));

    const execBefore = spawnState.writes.length;
    const connId2 = 11;
    await emit({ conn: connId2, event: 'connected', role: 'service', sid: SID_SYSTEM, name: 'NT AUTHORITY\\SYSTEM' });
    await emit({ conn: connId2, line: JSON.stringify({ type: 'exec', id: 'x1', cmd: 'pm2', argv: ['stop', 'demo'] }) });
    check('a message before authentication is ignored and logged as a handshake failure',
      /ignored "exec" before authentication/.test(readLogFile(dataDir))
      && spawnState.writes.length >= execBefore);
    await emit({ conn: connId2, event: 'closed' });
    check('a connection closed before authentication is logged and recorded as the reason',
      /service handshake failed: connection 11 closed before authentication/.test(readLogFile(dataDir))
      && /closed before authentication/.test(readStatusFile(dataDir)?.serviceReason ?? ''),
      String(readStatusFile(dataDir)?.serviceReason));

    const connId3 = 12;
    await emit({ conn: connId3, event: 'connected', role: 'service', sid: SID_SYSTEM, name: 'NT AUTHORITY\\SYSTEM' });
    await emit({ conn: connId3, line: JSON.stringify({ type: 'auth', version: '1.4.10', nonceS: protocol.generateNonce(), proof: 'aa'.repeat(32) }) });
    check('a version mismatch handshake failure is logged and recorded',
      /service handshake failed: version mismatch/.test(readLogFile(dataDir))
      && /service version mismatch/.test(readStatusFile(dataDir)?.serviceReason ?? ''));

    await emit({ conn: 13, event: 'connected', role: 'stranger', sid: 'S-1-5-21-9-9-9-999', name: 'CONTOSO\\third' });
    check('an unknown role is closed and logged', /refused a pipe connection with unknown role/.test(readLogFile(dataDir)));

    await emit({ conn: 14, event: 'connected', role: 'service', sid: SID_SYSTEM, name: 'NT AUTHORITY\\SYSTEM' });
    const hello14 = msgsFor(14).find((m) => m.type === 'hello');
    const nonceS14 = protocol.generateNonce();
    await emit({
      conn: 14,
      line: JSON.stringify({
        type: 'auth', version: TEST_VERSION, nonceS: nonceS14,
        proof: protocol.clientProof('a'.repeat(64), hello14.nonceH, nonceS14, TEST_VERSION),
      }),
    });
    const connectedStatus = readStatusFile(dataDir);
    check('a valid HMAC handshake authenticates the service and clears the failure reason',
      connectedStatus?.serviceConnected === true && connectedStatus?.serviceReason === null
      && connectedStatus?.lastError === null,
      JSON.stringify({ connected: connectedStatus?.serviceConnected, reason: connectedStatus?.serviceReason }));

    // Refused pipe clients written by the pipe host reach the helper log.
    spawnState.calls[1].onLine('operator-helper pipe host: refused pipe client CONTOSO\\third (S-1-5-21-9-9-9-999): not the Easy DevOps service or the operator account.', 'stderr');
    await sleep(20);
    check('the helper log records refused pipe clients (identity seen, reason) from the pipe host',
      /pipe host: operator-helper pipe host: refused pipe client CONTOSO\\third \(S-1-5-21-9-9-9-999\): not the Easy DevOps service or the operator account/.test(readLogFile(dataDir)),
      readLogFile(dataDir).split('\n').slice(-1)[0]);
    await ctx.stop();

    // helperStatus texts.
    const statusDir = scratch('status-texts');
    const sys = systemFake({ queryPresent: true, queryRunning: true });
    writeStatusFile(statusDir, {
      version: TEST_VERSION, pipeReady: true, serviceConnected: true, serviceReason: null,
      serviceAccount: 'NT AUTHORITY\\SYSTEM', serviceSid: SID_SYSTEM,
      at: new Date().toISOString(), lastError: null,
    });
    const connected = await helper.helperStatus({
      dataDir: statusDir,
      deps: { isWindows: true, isServerMode: true, version: TEST_VERSION, runFile: sys.runFile },
    });
    check('operator status says running, service connected, with the live account and SID',
      connected.state === 'running' && connected.serviceConnected === true
      && connected.text === `Operator helper: running, service connected (v${TEST_VERSION})`
      && connected.serviceAccount === 'NT AUTHORITY\\SYSTEM' && connected.serviceSid === SID_SYSTEM,
      connected.text);

    writeStatusFile(statusDir, {
      version: TEST_VERSION, pipeReady: true, serviceConnected: false,
      serviceReason: 'service handshake failed: the auth proof did not match the helper key',
      at: new Date().toISOString(), lastError: 'auth_failed',
    });
    const notConnected = await helper.helperStatus({
      dataDir: statusDir,
      deps: { isWindows: true, isServerMode: true, version: TEST_VERSION, runFile: sys.runFile },
    });
    check('operator status says running, service not connected: reason',
      notConnected.state === 'running' && notConnected.serviceConnected === false
      && notConnected.text === 'Operator helper: running, service not connected: service handshake failed: the auth proof did not match the helper key'
      && notConnected.serviceReason === 'service handshake failed: the auth proof did not match the helper key',
      notConnected.text);
  }

  // ── 3. PM2 access, process actions and deploy through the helper ───────────
  setGroup('3. LocalSystem service: PM2 access, process action and deploy route through the helper');
  {
    const serviceDeps = {
      isWindows: true,
      serverMode: true,
      account: { user: 'SYSTEM', home: 'C:\\Windows\\system32\\config\\systemprofile', serviceAccount: true },
      serviceIdentity: localSystemIdentity,
      operator: { user: 'admin', pm2Path: 'C:\\Users\\admin\\AppData\\Roaming\\npm\\pm2.cmd' },
    };
    const via = runner.pm2Access({ deps: { ...serviceDeps, helperAvailable: () => true } });
    check('pm2Access with a connected helper is ok via helper for the LocalSystem service',
      via.ok === true && via.via === 'helper', JSON.stringify(via));

    const viaAnyAccount = runner.pm2Access({
      deps: {
        ...serviceDeps,
        account: { user: 'ops', home: 'C:\\Users\\ops', serviceAccount: false },
        helperAvailable: () => true,
      },
    });
    check('an authenticated helper is used whatever account the service runs as',
      viaAnyAccount.ok === true && viaAnyAccount.via === 'helper', JSON.stringify(viaAnyAccount));

    const runningNotConnected = runner.pm2Access({
      deps: {
        ...serviceDeps,
        helperAvailable: () => false,
        helperConnectionFailure: {
          running: true,
          reason: 'service handshake failed: the auth proof did not match the helper key',
        },
      },
    });
    check('a running helper with no service connection refuses with the real reason and live account',
      runningNotConnected.ok === false && runningNotConnected.reason === 'service_account'
      && runningNotConnected.message.includes('the operator helper is running but the service is not connected: service handshake failed: the auth proof did not match the helper key')
      && runningNotConnected.message.includes('NT AUTHORITY\\SYSTEM')
      && !runningNotConnected.message.includes('NT SERVICE\\EasyDevOps')
      && !/install the operator helper/i.test(runningNotConnected.fix)
      && /ezz operator restart/i.test(runningNotConnected.fix),
      JSON.stringify({ message: runningNotConnected.message, fix: runningNotConnected.fix }));

    const notRunning = runner.pm2Access({
      deps: {
        ...serviceDeps,
        helperAvailable: () => false,
        helperConnectionFailure: { running: false, reason: null },
      },
    });

    const freshRefusalDir = scratch('refusal-status');
    writeStatusFile(freshRefusalDir, {
      version: TEST_VERSION, pipeReady: true, serviceConnected: false,
      serviceReason: 'service handshake failed: the auth proof did not match the helper key',
      at: new Date().toISOString(), lastError: 'auth_failed',
    });
    const failureFromFile = execMod.helperConnectionFailure({ dataDir: freshRefusalDir, deps: {} });
    check('helperConnectionFailure reads fresh status.json: helper running, with the real reason',
      failureFromFile.running === true
      && /auth proof did not match the helper key/.test(failureFromFile.reason ?? ''),
      JSON.stringify(failureFromFile));
    writeStatusFile(freshRefusalDir, {
      version: TEST_VERSION, pipeReady: true, serviceConnected: false,
      at: new Date(Date.now() - 120_000).toISOString(), lastError: null,
    });
    const staleFailure = execMod.helperConnectionFailure({ dataDir: freshRefusalDir, deps: {} });
    check('a stale status.json is not reported as a running helper', staleFailure.running === false);

    execMod.resetServiceHelper();
    const connectLogs = [];
    let attempts = 0;
    const loggedController = execMod.getServiceHelper({
      deps: {
        dataDir: scratch('connect-log'),
        log: (line) => connectLogs.push(line),
        connectHelper: async () => {
          attempts += 1;
          return { ok: false, code: 'helper_not_installed', message: 'the helper pipe does not exist' };
        },
      },
    });
    await loggedController.connect();
    check('the service logs each helper connect attempt result',
      attempts >= 1 && connectLogs.some((line) => line.includes('service connect failed: helper_not_installed')),
      JSON.stringify(connectLogs));
    execMod.resetServiceHelper();
    check('without a helper the refusal names the live account (never a literal) and how to install',
      notRunning.ok === false && notRunning.reason === 'service_account'
      && notRunning.message === 'PM2 runs under the user admin; the Easy DevOps service (NT AUTHORITY\\SYSTEM) cannot see it.'
      && /ezz operator install/.test(notRunning.fix),
      notRunning.message);

    const virtualDeps = { ...serviceDeps, serviceIdentity: virtualIdentity };
    db.dbSet('service-state', {});
    const virtualRefused = runner.pm2Access({
      deps: { ...virtualDeps, operator: { user: 'admin' }, helperAvailable: () => false, helperConnectionFailure: { running: false, reason: null } },
    });
    const virtualNoOperator = runner.pm2Access({
      deps: {
        ...virtualDeps,
        operator: undefined,
        helperAvailable: () => false,
        helperConnectionFailure: { running: false, reason: null },
      },
    });
    check('NT SERVICE\\EasyDevOps keeps the exact 1.4.12 refusal text (unchanged)',
      virtualRefused.message === 'PM2 runs under the user admin; the Easy DevOps service (NT SERVICE\\EasyDevOps) cannot see it.'
      && virtualNoOperator.message === 'PM2 runs under the account that started it; the Easy DevOps service (NT SERVICE\\EasyDevOps) cannot see it.',
      JSON.stringify({ refused: virtualRefused.message, noOperator: virtualNoOperator.message }));

    // Process action routes through the authenticated helper.
    const execCalls = [];
    const fakeInfo = {
      pm2: { installed: true, daemonRunning: true, path: 'C:\\pm2\\pm2.cmd', dumpExists: true },
      operator: { user: 'admin' },
    };
    const fakeController = {
      state: () => ({ available: true, connected: true, versionMismatch: false, lastError: null, lastCode: null, info: fakeInfo }),
      async info() { return { ...fakeInfo }; },
      async exec(opts) {
        execCalls.push(opts);
        if (opts.cmd === 'pm2' && opts.argv[0] === 'jlist') {
          return { ok: true, code: 'ok', stdout: JSON.stringify([{ name: 'demo', pm_id: 1, pid: 10, pm2_env: { status: 'online', restart_time: 0 } }]), stderr: '' };
        }
        return { ok: true, code: 'ok', stdout: 'done\n', stderr: '' };
      },
      send() { return true; },
      onMessage() { return () => {}; },
    };
    execMod.setServiceHelperForTests(fakeController);
    const neverRun = async () => { throw new Error('direct run must not be called in helper mode'); };
    const restartRes = await runner.restart('demo', { run: neverRun, deps: serviceDeps });
    const stopRes = await runner.stop('demo', { run: neverRun, deps: serviceDeps });
    check('a process action (restart/stop) runs through the helper, never directly',
      restartRes.ok === true && stopRes.ok === true
      && execCalls.some((c) => c.cmd === 'pm2' && JSON.stringify(c.argv) === JSON.stringify(['restart', 'demo']))
      && execCalls.some((c) => c.cmd === 'pm2' && JSON.stringify(c.argv) === JSON.stringify(['stop', 'demo'])),
      JSON.stringify(execCalls.map((c) => c.argv)));

    // Deploy engine preflight uses the real pm2Access (helper mode) and routes through helper exec.
    const apps = await import(srcUrl('core/deploy/apps.js'));
    const engine = await import(srcUrl('core/deploy/engine.js'));
    db.dbSet('deployApps', []);
    const created = apps.createApp({
      id: 'helper-live',
      repoUrl: 'https://github.com/me/app.git',
      branch: 'main',
      env: {},
      settings: {},
      notifyChannelIds: [],
    });
    let pm2AccessResult = null;
    let clock = Date.UTC(2026, 11, 18, 12, 0, 0);
    const helperCalls = [];
    const filesFor = {
      'ez.json': JSON.stringify({ install: 'npm install', build: 'npm run build', start: 'node server.js', port: 3000, health: { path: '/healthz', timeout: 1 } }),
      'package.json': JSON.stringify({ name: 'demo', scripts: { start: 'node server.js', build: 'echo' } }),
    };
    const helperExec = async (opts) => {
      helperCalls.push({ ...opts, argv: [...(opts.argv ?? [])] });
      if (opts.cmd === 'git') {
        const argv = opts.argv;
        if (argv[0] === '--version') return { success: true, stdout: 'git version 2.43.0\n', stderr: '' };
        if (argv[0] === 'init') {
          const dir = argv[argv.length - 1];
          fs.mkdirSync(dir, { recursive: true });
          for (const [rel, body] of Object.entries(filesFor)) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
            fs.writeFileSync(path.join(dir, rel), body);
          }
          return { success: true, stdout: '', stderr: '' };
        }
        if (argv.includes('rev-parse')) return { success: true, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
        return { success: true, stdout: '', stderr: '' };
      }
      if (opts.cmd === 'npm') return { success: true, stdout: 'built\n', stderr: '' };
      return { success: true, stdout: '', stderr: '' };
    };
    const deployRunner = {
      pm2Access: () => {
        pm2AccessResult = runner.pm2Access({ deps: serviceDeps });
        return pm2AccessResult;
      },
      detect: async () => ({ installed: true, version: '6.0.14', path: 'C:\\pm2\\pm2.cmd', error: null }),
      statusAll: async () => ({ ok: true, apps: [{ name: 'ez-helper-live', status: 'online', restarts: 0, pmId: 1 }], daemonRunning: true, error: null }),
      list: async () => ({ ok: true, apps: [{ name: 'ez-helper-live', status: 'online', restarts: 0, pmId: 1 }], error: null }),
      del: async () => ({ ok: true, output: '' }),
      startConfig: async () => ({ ok: true, output: '' }),
      reloadConfig: async () => ({ ok: true, output: '' }),
      logs: async () => ({ ok: true, lines: [], output: '' }),
      save: async () => ({ ok: true, output: '' }),
      isDaemonRunning: () => true,
      currentUser: () => 'admin',
    };
    const startedDeploy = engine.startDeployment('helper-live', {
      deps: {
        run: async () => bad('direct run must not be used'),
        runFile: async () => bad('direct runFile must not be used'),
        helperExec,
        runner: deployRunner,
        probe: async () => ({ ok: true, status: 200, error: null }),
        sleep: async (ms) => { clock += ms; },
        now: () => clock,
        sendNotification: async () => ({ ok: true }),
        syncDomain: async () => null,
      },
    });
    const deployRun = startedDeploy.ok ? await startedDeploy.done : null;
    check('a deploy on the LocalSystem service passes preflight through the helper and succeeds',
      created.ok === true && startedDeploy.ok === true && deployRun?.status === 'success'
      && pm2AccessResult?.ok === true && pm2AccessResult?.via === 'helper'
      && helperCalls.some((c) => c.cmd === 'git' && c.argv.includes('fetch'))
      && helperCalls.some((c) => c.cmd === 'npm' && c.argv.includes('build')),
      JSON.stringify({ ok: startedDeploy.ok, status: deployRun?.status, error: deployRun?.error }));
    execMod.resetServiceHelper();
  }

  // ── 4. nginx owner: SYSTEM is the service when the service runs as SYSTEM ───
  setGroup('4. nginx owner: owner = live service identity means owned by the service');
  {
    const systemOwned = await ownerMod.detectNginxOwner({
      deps: {
        isWindows: true,
        serviceIdentity: localSystemIdentity,
        queryProcesses: [{ ProcessId: 4242, Owner: 'NT AUTHORITY\\SYSTEM' }],
        startupFolders: [],
        queryStartupTasks: async () => ({ tasks: [], services: [] }),
      },
    });
    check('nginx owned by SYSTEM is reported as the service (not "system", no fix)',
      systemOwned.owner === 'service' && systemOwned.isService === true
      && systemOwned.ownerName === 'NT AUTHORITY\\SYSTEM' && systemOwned.fix === null,
      JSON.stringify({ owner: systemOwned.owner, ownerName: systemOwned.ownerName, fix: systemOwned.fix }));
    const text = ownerMod.nginxOwnerStatusText(systemOwned);
    check('nginx owner status says Nginx owner: NT AUTHORITY\\SYSTEM without "not the service"',
      text === 'Nginx owner: NT AUTHORITY\\SYSTEM' && !/not the service/.test(text), text);

    const userOwned = await ownerMod.detectNginxOwner({
      deps: {
        isWindows: true,
        serviceIdentity: localSystemIdentity,
        queryProcesses: [{ ProcessId: 4242, Owner: 'DOMAIN\\admin' }],
        startupFolders: [],
        queryStartupTasks: async () => ({ tasks: [], services: [] }),
      },
    });
    check('nginx owned by another account is still not the service', userOwned.owner === 'user' && userOwned.isService === false);

    const virtualOwned = await ownerMod.detectNginxOwner({
      deps: {
        isWindows: true,
        serviceIdentity: virtualIdentity,
        queryProcesses: [{ ProcessId: 4242, Owner: 'NT SERVICE\\EasyDevOps' }],
        startupFolders: [],
        queryStartupTasks: async () => ({ tasks: [], services: [] }),
      },
    });
    check('NT SERVICE\\EasyDevOps as the live identity is unchanged (owned by the service)',
      virtualOwned.owner === 'service' && virtualOwned.isService === true
      && virtualOwned.ownerName === 'NT SERVICE\\EasyDevOps');

    const deniedSystem = ownerMod.describeNginxAccessDenied(
      'nginx reload failed: OpenEvent(...) failed (5: Access is denied)',
      { ownerName: 'DOMAIN\\admin' },
      { serviceAccount: 'NT AUTHORITY\\SYSTEM' },
    );
    check('access-denied text names the live service account, not a literal',
      deniedSystem.includes('not the Easy DevOps service (NT AUTHORITY\\SYSTEM)')
      && !deniedSystem.includes('NT SERVICE\\EasyDevOps'),
      deniedSystem);

    const deniedFor = await ownerMod.describeNginxAccessDeniedFor(
      'Access is denied (OpenEvent)',
      { deps: { isWindows: true, serviceIdentity: localSystemIdentity }, owner: { ownerName: 'DOMAIN\\admin' } },
    );
    check('describeNginxAccessDeniedFor resolves the live identity for the message',
      deniedFor.includes('not the Easy DevOps service (NT AUTHORITY\\SYSTEM)'), deniedFor);
  }

  // ── 5. ezz service status: Service account line ────────────────────────────
  setGroup('5. ezz service status shows the live service account (and the XML difference)');
  {
    const strip = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, '');
    const differing = strip(cliService.buildStatusLines({
      mode: 'server',
      mechanism: 'winsw',
      service: { installed: true, running: true, enabledOnBoot: true },
      daemon: { running: true, pid: 1, startedAt: new Date().toISOString() },
      serviceAccount: localSystemIdentity,
      dataDir: TEST_DATA_DIR,
    }).join('\n'));
    check('status prints Service account: <live account> and configured as <xml>, running as <live>',
      differing.includes('Service account: NT AUTHORITY\\SYSTEM')
      && differing.includes('configured as NT SERVICE\\EasyDevOps, running as NT AUTHORITY\\SYSTEM'),
      differing.split('\n').find((line) => line.includes('Service account')) ?? '(missing)');

    const same = strip(cliService.buildStatusLines({
      mode: 'server',
      mechanism: 'winsw',
      service: { installed: true, running: true, enabledOnBoot: true },
      daemon: { running: true, pid: 1, startedAt: new Date().toISOString() },
      serviceAccount: virtualIdentity,
      dataDir: TEST_DATA_DIR,
    }).join('\n'));
    check('NT SERVICE\\EasyDevOps prints Service account: NT SERVICE\\EasyDevOps with no difference suffix',
      same.includes('Service account: NT SERVICE\\EasyDevOps') && !same.includes('configured as'),
      same.split('\n').find((line) => line.includes('Service account')) ?? '(missing)');
  }

  // ── 6. ezz operator stop: task ended, processes gone, verified, real state ─
  setGroup('6. operator stop ends the task, stops node.exe and the pipe host, and verifies they are gone');
  {
    let taskRunning = true;
    let processes = [
      { ProcessId: 9001, ParentProcessId: 1, Name: 'node.exe', CommandLine: 'node.exe index.js _operator-helper' },
      { ProcessId: 9002, ParentProcessId: 9001, Name: 'powershell.exe', CommandLine: 'powershell.exe -File pipe-host.ps1 -PipeName easy-devops-operator-helper' },
      { ProcessId: 9999, ParentProcessId: 1, Name: 'notepad.exe', CommandLine: 'notepad.exe' },
    ];
    const calls = [];
    let clock = 1_800_000_000_000;
    const dataDir = scratch('operator-stop');
    writeStatusFile(dataDir, {
      pid: 9001, version: TEST_VERSION, pipeReady: true, serviceConnected: true,
      serviceReason: null, at: new Date(clock).toISOString(), lastError: null,
    });
    const deps = {
      isWindows: true,
      isServerMode: true,
      isElevated: async () => true,
      version: TEST_VERSION,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      helperStopTimeoutMs: 50,
      pollMs: 10,
      runFile: async (file, args = []) => {
        calls.push({ file: String(file), args: [...args] });
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'schtasks.exe') {
          if (args[0] === '/Query') {
            return ok(`TaskName: \\EasyDevOps-OperatorHelper\r\nStatus: ${taskRunning ? 'Running' : 'Ready'}\r\n`);
          }
          if (args[0] === '/End') { taskRunning = false; return ok(''); }
          return ok('');
        }
        if (base === 'powershell.exe') {
          const rows = processes.filter((p) => /_operator-helper|pipe-host\.ps1/.test(String(p.CommandLine ?? '')));
          return ok(JSON.stringify(rows));
        }
        if (base === 'taskkill.exe') {
          const pid = Number(args[args.indexOf('/PID') + 1]);
          processes = processes.filter((p) => p.ProcessId !== pid);
          return ok('');
        }
        return bad(`unexpected ${file}`);
      },
    };
    const stopped = await helper.stopOperatorHelper({ dataDir, deps });
    const killedPids = calls.filter((c) => /taskkill\.exe$/i.test(c.file)).map((c) => Number(c.args[c.args.indexOf('/PID') + 1]));
    const finalStatus = readStatusFile(dataDir);
    check('stop ends the task and kills both the helper node and the PS pipe host (not other processes)',
      stopped.ok === true && calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End')
      && killedPids.includes(9001) && killedPids.includes(9002) && !killedPids.includes(9999)
      && processes.some((p) => p.ProcessId === 9999),
      JSON.stringify(killedPids));
    check('stop verifies the processes are gone and prints the real final state (stopped)',
      stopped.status?.state === 'stopped' && stopped.status?.running === false
      && stopped.status?.text === 'Operator helper: stopped — start it with ezz operator start (Administrator PowerShell).'
      && finalStatus?.pipeReady === false && finalStatus?.serviceConnected === false,
      JSON.stringify({ state: stopped.status?.state, text: stopped.status?.text }));

    // A process that survives the kill fails stop with its pid, never a false "stopped".
    const stuckDir = scratch('operator-stop-stuck');
    let stuckClock = 1_800_000_000_000;
    const stuckDeps = {
      ...deps,
      now: () => stuckClock,
      sleep: async (ms) => { stuckClock += ms; },
      runFile: async (file, args = []) => {
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'schtasks.exe') return ok(args[0] === '/Query' ? 'Status: Running\r\n' : '');
        if (base === 'powershell.exe') {
          return ok(JSON.stringify([
            { ProcessId: 9555, ParentProcessId: 1, Name: 'node.exe', CommandLine: 'node.exe index.js _operator-helper' },
          ]));
        }
        if (base === 'taskkill.exe') return ok('');
        return bad('unexpected');
      },
    };
    const stuck = await helper.stopOperatorHelper({ dataDir: stuckDir, deps: stuckDeps });
    check('a helper process that does not stop fails with its pid and the remaining list',
      stuck.ok === false && stuck.code === 'helper_processes_remaining'
      && stuck.reason.includes('9555') && Array.isArray(stuck.remaining) && stuck.remaining[0]?.pid === 9555,
      stuck.reason);
  }

  // ── 7. Suspend / resume and uninstall with the helper running ──────────────
  setGroup('7. uninstall / repair / update suspend the helper before runtime\\node.exe; uninstall leaves it stopped');
  {
    const dataDir = scratch('suspended');
    const runtimeNode = path.join(dataDir, 'runtime', 'node.exe');
    fs.mkdirSync(path.dirname(runtimeNode), { recursive: true });
    fs.writeFileSync(runtimeNode, 'node binary');

    let alive = new Set([9101, 9102]);
    let clock = 1_800_000_000_000;
    const calls = [];
    const deps = {
      isWindows: true,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      helperStopTimeoutMs: 100,
      pollMs: 10,
      version: TEST_VERSION,
      runFile: async (file, args = []) => {
        calls.push({ file: String(file), args: [...args] });
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'schtasks.exe') {
          if (args[0] === '/Query') {
            return ok(alive.size > 0 ? 'Status: Running\r\n' : 'Status: Ready\r\n');
          }
          if (args[0] === '/Run') {
            writeStatusFile(dataDir, {
              version: TEST_VERSION, pipeReady: true, serviceConnected: false,
              at: new Date(clock).toISOString(), lastError: null,
            });
            alive = new Set([9201]);
            return ok('');
          }
          return ok('');
        }
        if (base === 'powershell.exe') {
          return ok(JSON.stringify([...alive].map((pid) => ({
            ProcessId: pid, ParentProcessId: 1, Name: pid === 9101 ? 'node.exe' : 'powershell.exe',
            CommandLine: pid === 9101 ? 'node.exe index.js _operator-helper' : 'powershell.exe -File pipe-host.ps1 -PipeName easy-devops-operator-helper',
          }))));
        }
        if (base === 'taskkill.exe') {
          const pid = Number(args[args.indexOf('/PID') + 1]);
          alive.delete(pid);
          return ok('');
        }
        return bad('unexpected');
      },
    };

    // Emulate Windows: removing the running runtime\node.exe fails while the helper process is alive.
    const removeRuntime = () => {
      if (alive.size > 0) {
        const error = new Error(`EPERM: operation not permitted, unlink '${runtimeNode}'`);
        error.code = 'EPERM';
        throw error;
      }
      fs.rmSync(runtimeNode, { force: true });
    };
    let eperm = false;
    try { removeRuntime(); } catch (error) { eperm = error.code === 'EPERM'; }
    check('baseline: removing runtime\\node.exe while the helper runs fails with EPERM', eperm === true);

    const suspended = await helperControl.suspendOperatorHelper({ dataDir, deps });
    check('suspend stops the helper processes, records that it was running, and verifies they are gone',
      suspended.ok === true && suspended.wasRunning === true && alive.size === 0
      && helperControl.isHelperSuspended(dataDir, { deps }) === true,
      JSON.stringify({ ok: suspended.ok, wasRunning: suspended.wasRunning, alive: [...alive] }));
    let removed = false;
    try { removeRuntime(); removed = true; } catch { removed = false; }
    check('after suspend runtime\\node.exe can be removed with no EPERM', removed === true && !fs.existsSync(runtimeNode));

    const resumed = await helperControl.resumeOperatorHelper({ dataDir, deps });
    check('resume starts the task again and clears the marker when it was running',
      resumed.ok === true && resumed.started === true
      && calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Run')
      && helperControl.isHelperSuspended(dataDir, { deps }) === false,
      JSON.stringify(resumed));

    // Not running: nothing to remember and resume is a no-op.
    const idleDir = scratch('suspended-idle');
    const idle = await helperControl.suspendOperatorHelper({
      dataDir: idleDir,
      deps: {
        ...deps,
        runFile: async (file, args = []) => (path.basename(String(file)).toLowerCase() === 'schtasks.exe'
          ? ok('Status: Ready\r\n')
          : ok('[]')),
      },
    });
    const noopResume = await helperControl.resumeOperatorHelper({ dataDir: idleDir, deps });
    check('a helper that was not running is not marked and resume does nothing',
      idle.ok === true && idle.wasRunning === false
      && noopResume.ok === true && noopResume.skipped === true);

    // Uninstall helper removes processes too, and uninstallOperatorHelper leaves nothing behind.
    const unDir = scratch('uninstall-helper');
    const unPaths = helper.helperPaths(unDir);
    fs.mkdirSync(unPaths.dir, { recursive: true });
    fs.writeFileSync(unPaths.keyPath, 'b'.repeat(64));
    fs.writeFileSync(unPaths.scriptPath, '# script');
    fs.writeFileSync(unPaths.statusPath, '{}');
    let procs = [{ ProcessId: 9301, ParentProcessId: 1, Name: 'node.exe', CommandLine: 'node.exe index.js _operator-helper' }];
    const sysUn = systemFake({ queryPresent: true, queryRunning: true });
    const unDeps = {
      isWindows: true,
      isServerMode: true,
      isElevated: async () => true,
      version: TEST_VERSION,
      helperStopTimeoutMs: 20,
      pollMs: 5,
      runFile: async (file, args = []) => {
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'powershell.exe') return ok(JSON.stringify(procs));
        if (base === 'taskkill.exe') {
          const pid = Number(args[args.indexOf('/PID') + 1]);
          procs = procs.filter((p) => p.ProcessId !== pid);
          return ok('');
        }
        return sysUn.runFile(file, args);
      },
    };
    const un = await helper.uninstallOperatorHelper({ dataDir: unDir, deps: unDeps });
    check('operator uninstall stops helper processes before deleting the task and files',
      un.ok === true && procs.length === 0
      && sysUn.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Delete')
      && !fs.existsSync(unPaths.keyPath),
      JSON.stringify({ ok: un.ok, code: un.code, reason: un.reason }));

    // ezz service uninstall with the helper running: the helper is stopped
    // before runtime\node.exe is removed, so the unlink never hits EPERM.
    const windowsService = await import(srcUrl('core/service/windowsService.js'));
    const platform = await import(srcUrl('core/platform.js'));
    const previousProgramData = process.env.ProgramData;
    const pdRoot = scratch('uninstall-service-programdata');
    process.env.ProgramData = pdRoot;
    platform.resetDataDirCache();
    const originalUnlink = fs.promises.unlink;
    try {
      const serviceDataDir = platform.programDataDir();
      fs.mkdirSync(path.join(serviceDataDir, 'runtime', 'app', 'src', 'cli'), { recursive: true });
      fs.mkdirSync(path.join(serviceDataDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(serviceDataDir, 'runtime', 'node.exe'), 'node binary');
      fs.writeFileSync(path.join(serviceDataDir, 'bin', 'EasyDevOps.exe'), 'wrapper');
      fs.writeFileSync(path.join(serviceDataDir, 'bin', 'EasyDevOps.xml'), '<service/>');

      let helperAlive = true;
      let serviceState = { registered: true, sc: 'RUNNING' };
      const uninstallCalls = [];
      const run = async (cmd) => {
        uninstallCalls.push(String(cmd));
        if (/IsInRole/.test(cmd)) return ok('True');
        if (/^sc\.exe query /.test(cmd)) {
          return serviceState.sc === 'MISSING'
            ? bad('The specified service does not exist as an installed service. (1060)')
            : ok(`SERVICE_NAME: EasyDevOps\n        STATE              : 4  ${serviceState.sc}`);
        }
        if (/^sc\.exe stop /.test(cmd)) { serviceState.sc = 'STOPPED'; return ok(''); }
        if (/^sc\.exe delete /.test(cmd)) { serviceState.registered = false; serviceState.sc = 'MISSING'; return ok(''); }
        if (/^sc\.exe showsid /.test(cmd)) return ok(`SERVICE SID : ${SID_VIRTUAL}\r\n`);
        if (/^sc\.exe /.test(cmd)) return ok('');
        return bad(`unexpected run: ${cmd}`);
      };
      const uninstallRunFile = async (file, args = []) => {
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'powershell.exe') return ok('');
        if (base === 'icacls.exe') return ok('Successfully processed 1 files; Failed processing 0 files');
        return ok('');
      };
      fs.promises.unlink = async (target, ...args) => {
        if (helperAlive && String(target).toLowerCase().endsWith(path.join('runtime', 'node.exe').toLowerCase())) {
          const error = new Error(`EPERM: operation not permitted, unlink '${target}'`);
          error.code = 'EPERM';
          throw error;
        }
        return originalUnlink.call(fs.promises, target, ...args);
      };
      const removedService = await windowsService.uninstall({
        dataDir: serviceDataDir,
        config: {},
        operator: null,
        keepOperatorDataAccess: false,
        run,
        runFile: uninstallRunFile,
        deps: {
          suspendOperatorHelper: async ({ remember }) => {
            uninstallCalls.push(`suspend remember=${remember}`);
            helperAlive = false;
            return { ok: true, wasRunning: true };
          },
        },
      });
      check('service uninstall stops the helper (remember:false) before removing runtime\\node.exe: no EPERM',
        removedService.ok === true
        && helperAlive === false
        && uninstallCalls.includes('suspend remember=false')
        && !fs.existsSync(path.join(serviceDataDir, 'runtime', 'node.exe')),
        JSON.stringify({ ok: removedService.ok, reason: removedService.reason?.slice(0, 200), calls: uninstallCalls.filter((c) => /suspend/.test(c)) }));
      check('uninstall says the helper was stopped and left stopped',
        removedService.notes?.some((note) => /operator helper was running; it was stopped and left stopped/.test(note))
        && /ezz operator install/.test(removedService.notes?.find((note) => /operator helper was running/.test(note)) ?? ''),
        JSON.stringify(removedService.notes ?? []));
    } finally {
      fs.promises.unlink = originalUnlink;
      if (previousProgramData === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = previousProgramData;
      platform.resetDataDirCache();
    }

    // Updater: prepareUpdate suspends before the runtime snapshot; finishUpdate resumes in finally.
    const updater = await import(srcUrl('core/updater.js'));
    const order = [];
    const updateDir = scratch('updater-helper');
    const prep = await updater.prepareUpdate({
      version: '1.4.13',
      dataDir: updateDir,
      log: () => {},
      deps: {
        detectInstallSource: () => ({ npmUpdatable: true, root: updateDir, kind: 'npm', reason: 'npm install' }),
        currentVersion: () => '1.4.12',
        isElevated: async () => true,
        service: {
          status: async () => ({ mode: 'server', mechanism: 'winsw', service: { installed: true, running: true } }),
          recordedState: () => ({}),
          stop: async () => ({ ok: true }),
          start: async () => ({ ok: true }),
          waitForDaemon: async () => ({ alive: true, lock: { version: '1.4.12' } }),
        },
        suspendOperatorHelper: async () => { order.push('suspend'); return { ok: true, wasRunning: true }; },
        resumeOperatorHelper: async () => { order.push('resume'); return { ok: true, skipped: true }; },
        captureUpdateState: async () => { order.push('capture'); return { ok: true, root: null }; },
      },
    });
    check('prepareUpdate stops the helper before captureUpdateState touches runtime\\node.exe',
      prep.ok === true && JSON.stringify(order) === JSON.stringify(['suspend', 'capture']),
      JSON.stringify({ ok: prep.ok, order, reason: prep.failure?.reason }));

    order.length = 0;
    let finishError = null;
    try {
      await updater.finishUpdate({
        plan: { dataDir: updateDir, log: () => {}, deps: {}, from: '1.4.12', version: '1.4.13', serviceSteps: false, transaction: { ok: true } },
        dataDir: updateDir,
        log: () => {},
        deps: {
          resumeOperatorHelper: async () => { order.push('resume'); return { ok: true }; },
          detectInstallSource: () => { throw new Error('stop-before-npm'); },
        },
      });
    } catch (error) {
      finishError = error;
    }
    check('finishUpdate always tries to resume the helper afterwards (even on an error path)',
      order.includes('resume') && finishError !== null,
      JSON.stringify({ order, error: finishError?.message }));

    // A failed snapshot also resumes the helper before returning the failure.
    order.length = 0;
    let restarted = false;
    const failPrep = await updater.prepareUpdate({
      version: '1.4.13',
      dataDir: updateDir,
      log: () => {},
      deps: {
        detectInstallSource: () => ({ npmUpdatable: true, root: updateDir, kind: 'npm', reason: 'npm install' }),
        currentVersion: () => '1.4.12',
        isElevated: async () => true,
        service: {
          status: async () => ({ mode: 'server', mechanism: 'winsw', service: { installed: true, running: true } }),
          recordedState: () => ({}),
          stop: async () => ({ ok: true }),
          start: async () => { restarted = true; return { ok: true }; },
          waitForDaemon: async () => ({ alive: true, lock: { version: '1.4.12' } }),
        },
        suspendOperatorHelper: async () => { order.push('suspend'); return { ok: true, wasRunning: true }; },
        resumeOperatorHelper: async () => { order.push('resume'); return { ok: true }; },
        captureUpdateState: async () => ({ ok: false, reason: 'snapshot boom' }),
      },
    });
    check('a prepareUpdate failure after suspend restarts the service and resumes the helper',
      failPrep.ok === false && restarted === true && order.includes('resume')
      && /snapshot boom/.test(failPrep.failure?.reason ?? ''),
      JSON.stringify({ ok: failPrep.ok, order, reason: failPrep.failure?.reason }));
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
