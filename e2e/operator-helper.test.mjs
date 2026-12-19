/**
 * Operator helper Part A wiring suite (1.4.11): install/status/refresh, the
 * helper-backed runner and deploy engine, the daemon's operator channel,
 * `ezz operator`, and the neutral cwd (C.1).
 *
 * Everything is fake: schtasks, icacls, PowerShell, runner, connect helpers and
 * the helper channel are injected. No real scheduled task, ACL, PM2, nginx,
 * service or data directory is touched.
 *
 * Run with:  node e2e/run.mjs operator-helper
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

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'operator-helper', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const VERSION = '1.4.11';

const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
const bad = (stderr = '') => ({ success: false, stdout: '', stderr, exitCode: 1 });

function icaclsListing(keyPath, entries) {
  const [first, ...rest] = entries;
  const lines = [`${keyPath} ${first.trustee}:(${first.perm})`];
  for (const ace of rest) lines.push(`${' '.repeat(keyPath.length + 1)}${ace.trustee}:(${ace.perm})`);
  return lines.join('\r\n') + '\r\n';
}

function writeRuntimeFixture(dataDir, versionTag = '1') {
  const root = scratch(`runtime-${versionTag}-${Math.random().toString(16).slice(2)}`);
  const nodeExe = path.join(root, 'runtime', 'node.exe');
  const entryScript = path.join(root, 'runtime', 'app', 'src', 'cli', 'index.js');
  fs.mkdirSync(path.dirname(entryScript), { recursive: true });
  fs.writeFileSync(nodeExe, 'node fixture');
  fs.writeFileSync(entryScript, '// entry fixture');
  return { root, nodeExe, entryScript };
}

function writeStatusFile(dataDir, status) {
  const dir = path.join(dataDir, 'operator-helper');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status));
}

/**
 * One fake runFile for icacls + schtasks. Records every call and lets each
 * test decide whether the task exists, whether Create fails, what icacls
 * prints back, and what happens on /Run.
 */
function makeSystemFake({
  keyListing = null,
  queryPresent = true,
  queryRunning = true,
  createOk = true,
  deleteOk = true,
  onRun = null,
  onDelete = null,
} = {}) {
  const calls = [];
  let listing = keyListing;
  const runFile = async (file, args = []) => {
    const call = { file: String(file), args: [...args] };
    calls.push(call);
    const base = path.basename(String(file)).toLowerCase();
    if (base === 'icacls.exe') {
      if (args.includes('/grant:r')) {
        const keyPath = args[0];
        if (!listing) {
          const grants = args.slice(args.indexOf('/grant:r') + 1).filter((a) => a.includes(':') && !a.startsWith('/'));
          listing = icaclsListing(keyPath, grants.map((grant) => {
            const idx = grant.lastIndexOf(':');
            return { trustee: grant.slice(0, idx), perm: grant.slice(idx + 1) };
          }));
        }
        return ok('Successfully processed 1 files; Failed processing 0 files');
      }
      return listing ? ok(listing) : bad('Access is denied.');
    }
    if (base === 'schtasks.exe') {
      const action = args[0];
      if (action === '/Create') {
        if (!createOk) return bad('ERROR: Access is denied.');
        return ok('SUCCESS: The scheduled task has been successfully created.');
      }
      if (action === '/Run') {
        if (onRun) await onRun();
        return ok('SUCCESS: Attempted to run the scheduled task.');
      }
      if (action === '/End') return ok('SUCCESS: Attempted to stop the scheduled task.');
      if (action === '/Delete') {
        if (onDelete) await onDelete();
        return deleteOk ? ok('SUCCESS: The scheduled task was successfully deleted.') : bad('ERROR: Access is denied.');
      }
      if (action === '/Query') {
        if (!queryPresent) return bad('ERROR: The system cannot find the file specified.');
        return ok(`TaskName: \\EasyDevOps-OperatorHelper\r\nStatus: ${queryRunning ? 'Running' : 'Ready'}\r\n`);
      }
    }
    if (base === 'powershell.exe') return ok('[]');
    if (base === 'taskkill.exe') return ok('SUCCESS: The process has been terminated.');
    return bad(`unexpected command ${file} ${args.join(' ')}`);
  };
  return { runFile, calls };
}

function fakeClock() {
  let value = 1_000_000;
  return {
    now: () => value,
    sleep: async (ms) => { value += ms; },
    advance: (ms) => { value += ms; },
  };
}

async function main() {
  const platform = await import(srcUrl('core/platform.js'));
  const helper = await import(srcUrl('core/service/operatorHelper.js'));
  const execMod = await import(srcUrl('core/helper/exec.js'));
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const runner = await import(srcUrl('core/runner.js'));
  const db = await import(srcUrl('core/db.js'));
  db.dbSet('service-state', {});

  // ── 1. Task XML ────────────────────────────────────────────────────────────
  setGroup('1. buildHelperTaskXml: S4U, LeastPrivilege, boot trigger, PT0S');
  {
    const xml = helper.buildHelperTaskXml({
      nodeExe: 'C:\\ProgramData\\easy-devops\\runtime\\node.exe',
      entryScript: 'C:\\ProgramData\\easy-devops\\runtime\\app\\src\\cli\\index.js',
      operatorUserId: 'DOMAIN\\admin',
      workingDir: 'C:\\Users\\admin & <ops>',
    });
    check('LogonType S4U', xml.includes('<LogonType>S4U</LogonType>'));
    check('RunLevel LeastPrivilege and never HighestAvailable',
      xml.includes('<RunLevel>LeastPrivilege</RunLevel>') && !xml.includes('HighestAvailable'));
    check('one BootTrigger enabled', /<BootTrigger>[\s\S]*?<Enabled>true<\/Enabled>[\s\S]*?<\/BootTrigger>/.test(xml));
    check('ExecutionTimeLimit PT0S', xml.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'));
    check('MultipleInstancesPolicy IgnoreNew and RestartOnFailure PT1M x3',
      xml.includes('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>')
      && xml.includes('<Interval>PT1M</Interval>') && xml.includes('<Count>3</Count>'));
    check('arguments run the entry with _operator-helper and the node path',
      xml.includes('_operator-helper') && xml.includes('node.exe') && xml.includes('index.js'));
    check('working directory is the neutral cwd and XML-escaped',
      xml.includes('C:\\Users\\admin &amp; &lt;ops&gt;') && helper.buildHelperTaskXml({ nodeExe: 'a', entryScript: 'b', operatorUserId: 'u', workingDir: platform.neutralCwd() }).includes(`<WorkingDirectory>${platform.neutralCwd().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</WorkingDirectory>`));
    check('the operator account is XML-escaped', helper.buildHelperTaskXml({
      nodeExe: 'a', entryScript: 'b', operatorUserId: 'A&B', workingDir: 'c',
    }).includes('<UserId>A&amp;B</UserId>'));
  }

  // ── 2. helperLaunchTargets ─────────────────────────────────────────────────
  setGroup('2. helperLaunchTargets requires both runtime files');
  {
    const dataDir = scratch('targets');
    const missing = helper.helperLaunchTargets({
      dataDir,
      deps: {
        nodeExe: path.join(dataDir, 'no-node.exe'),
        entryScript: path.join(dataDir, 'no-entry.js'),
      },
    });
    check('missing runtime files refuse with an actionable reason',
      missing.ok === false && /service repair/i.test(missing.reason), missing.reason);
    const fx = writeRuntimeFixture(dataDir);
    const found = helper.helperLaunchTargets({
      dataDir,
      deps: {
        runtimeNodePath: () => fx.nodeExe,
        runtimeDir: () => path.dirname(fx.nodeExe),
      },
    });
    check('present files resolve node, entry and the neutral working directory',
      found.ok === true && found.nodeExe === fx.nodeExe
      && found.entryScript === path.join(fx.root, 'runtime', 'app', 'src', 'cli', 'index.js')
      && found.workingDir === platform.neutralCwd(), JSON.stringify(found));
  }

  // ── 3. helperStatus ────────────────────────────────────────────────────────
  setGroup('3. helperStatus texts, states and precedence');
  {
    const dataDir = scratch('status');
    const unsupportedLinux = await helper.helperStatus({
      dataDir,
      deps: { isWindows: false, isServerMode: true, version: VERSION },
    });
    check('Linux is unsupported with empty text',
      unsupportedLinux.supported === false && unsupportedLinux.installed === false
      && unsupportedLinux.state === 'unsupported' && unsupportedLinux.text === '');
    const unsupportedPersonal = await helper.helperStatus({
      dataDir,
      deps: { isWindows: true, isServerMode: false, version: VERSION },
    });
    check('Windows Personal is unsupported too',
      unsupportedPersonal.supported === false && unsupportedPersonal.state === 'unsupported');

    const baseDeps = {
      isWindows: true,
      isServerMode: true,
      version: VERSION,
    };
    const notInstalled = makeSystemFake({ queryPresent: false });
    const s1 = await helper.helperStatus({ dataDir, deps: { ...baseDeps, runFile: notInstalled.runFile } });
    check('not installed has the exact optional text',
      s1.state === 'not_installed' && s1.supported === true && s1.installed === false
      && s1.text === 'Operator helper: not installed (optional) — install with ezz operator install from an Administrator PowerShell (Settings → Service also offers it).',
      s1.text);

    writeStatusFile(dataDir, { version: '1.0.0', pipeReady: true, at: new Date(1_000_000).toISOString(), lastError: null });
    const mismatchFake = makeSystemFake({ queryPresent: true, queryRunning: true });
    const s2 = await helper.helperStatus({
      dataDir,
      deps: { ...baseDeps, runFile: mismatchFake.runFile, now: () => 1_000_000 },
    });
    check('version mismatch wins over running heartbeat',
      s2.state === 'version_mismatch' && s2.version === '1.0.0'
      && s2.text === `Operator helper: failed — version mismatch (helper v1.0.0, service v${VERSION}). Fix: run ezz service repair from an Administrator PowerShell.`
      && /ezz service repair/.test(s2.fix), s2.text);

    writeStatusFile(dataDir, { version: VERSION, pipeReady: true, serviceConnected: true, at: new Date(1_000_000).toISOString(), lastError: null });
    const s3 = await helper.helperStatus({
      dataDir,
      deps: { ...baseDeps, runFile: mismatchFake.runFile, now: () => 1_000_000 },
    });
    check('fresh heartbeat + pipeReady + service connected is running with exact text',
      s3.state === 'running' && s3.running === true && s3.serviceConnected === true
      && s3.text === `Operator helper: running, service connected (v${VERSION})`, s3.text);

    writeStatusFile(dataDir, {
      version: VERSION, pipeReady: true, serviceConnected: false,
      serviceReason: 'the Easy DevOps service has not connected yet',
      at: new Date(1_000_000).toISOString(), lastError: null,
    });
    const s3b = await helper.helperStatus({
      dataDir,
      deps: { ...baseDeps, runFile: mismatchFake.runFile, now: () => 1_000_000 },
    });
    check('fresh heartbeat without the service says running, service not connected: reason',
      s3b.state === 'running' && s3b.serviceConnected === false
      && s3b.serviceReason === 'the Easy DevOps service has not connected yet'
      && s3b.text === 'Operator helper: running, service not connected: the Easy DevOps service has not connected yet',
      s3b.text);

    writeStatusFile(dataDir, { version: VERSION, pipeReady: false, at: new Date(0).toISOString(), lastError: 'pipe_host_exited' });
    const s4 = await helper.helperStatus({
      dataDir,
      deps: { ...baseDeps, runFile: mismatchFake.runFile, now: () => 1_000_000 },
    });
    check('stale heartbeat with lastError is failed and names the fix',
      s4.state === 'failed' && s4.lastError === 'pipe_host_exited'
      && /ezz operator restart/.test(s4.text) && /ezz operator restart/.test(s4.fix),
      s4.text);

    writeStatusFile(dataDir, { version: VERSION, pipeReady: false, at: new Date(0).toISOString(), lastError: null });
    const s5 = await helper.helperStatus({
      dataDir,
      deps: { ...baseDeps, runFile: mismatchFake.runFile, now: () => 1_000_000 },
    });
    check('installed but not fresh is stopped with exact text',
      s5.state === 'stopped'
      && s5.text === 'Operator helper: stopped — start it with ezz operator start (Administrator PowerShell).',
      s5.text);
  }

  // ── 4. ensureHelperKey / installOperatorHelper ─────────────────────────────
  setGroup('4. installOperatorHelper: key, ACL, task, record, start, wait');
  {
    const dataDir = scratch('install');
    const fx = writeRuntimeFixture(dataDir);
    let xmlSeen = null;
    let xmlBytesSeen = null;
    const clock = fakeClock();
    const sys = makeSystemFake({
      createOk: true,
      onRun: async () => {
        writeStatusFile(dataDir, {
          version: VERSION, pipeReady: true, serviceConnected: true,
          at: new Date(clock.now()).toISOString(), lastError: null,
        });
      },
    });
    const wrappedRunFile = async (file, args = []) => {
      if (path.basename(String(file)).toLowerCase() === 'schtasks.exe' && args[0] === '/Create') {
        try {
          xmlBytesSeen = fs.readFileSync(args[args.indexOf('/XML') + 1]);
          xmlSeen = xmlBytesSeen.toString('utf16le').replace(/^\uFEFF/, '');
        } catch { xmlSeen = null; xmlBytesSeen = null; }
      }
      return sys.runFile(file, args);
    };
    const result = await helper.installOperatorHelper({
      dataDir,
      deps: {
        isWindows: true,
        isServerMode: true,
        isElevated: async () => true,
        operator: { sid: SID, name: 'DOMAIN\\admin' },
        runFile: wrappedRunFile,
        nodeExe: fx.nodeExe,
        entryScript: fx.entryScript,
        workingDir: platform.neutralCwd(),
        version: VERSION,
        now: clock.now,
        sleep: clock.sleep,
      },
    });
    check('install succeeds and reports running', result.ok === true && result.status?.state === 'running',
      JSON.stringify({ ok: result.ok, code: result.code, reason: result.reason, state: result.status?.state }));
    const keyPath = helper.helperKeyPath(dataDir);
    const keyText = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : '';
    check('key is 32 random bytes as 64 hex characters', /^[0-9a-f]{64}$/.test(keyText), keyText.length);
    const icaclsGrant = sys.calls.find((c) => /icacls\.exe$/i.test(c.file) && c.args.includes('/grant:r'));
    check('ACL command grants SYSTEM:F, Administrators:F, service:R and the operator SID:R with inheritance removed',
      Boolean(icaclsGrant)
      && icaclsGrant.args.includes('/inheritance:r')
      && icaclsGrant.args.includes('*S-1-5-18:F')
      && icaclsGrant.args.includes('*S-1-5-32-544:F')
      && icaclsGrant.args.includes('NT SERVICE\\EasyDevOps:R')
      && icaclsGrant.args.includes(`*${SID}:R`),
      icaclsGrant?.args.join(' '));
    check('key ACL is read back and verified before the task is registered',
      sys.calls.some((c) => /icacls\.exe$/i.test(c.file) && !c.args.includes('/grant:r'))
      && sys.calls.findIndex((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Create')
        > sys.calls.findIndex((c) => /icacls\.exe$/i.test(c.file) && !c.args.includes('/grant:r')));
    check('task XML is UTF-16 LE with a BOM, declares UTF-16 and carries S4U/LeastPrivilege/BootTrigger and the entry argument',
      Boolean(xmlSeen) && xmlBytesSeen[0] === 0xFF && xmlBytesSeen[1] === 0xFE
      && xmlSeen.startsWith('<?xml version="1.0" encoding="UTF-16"?>')
      && xmlSeen.includes('<Task version="1.3"')
      && xmlSeen.includes('<LogonType>S4U</LogonType>')
      && xmlSeen.includes('LeastPrivilege') && xmlSeen.includes('<BootTrigger>')
      && xmlSeen.includes('_operator-helper'));
    const createCall = sys.calls.find((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Create');
    const tempXml = createCall?.args[createCall.args.indexOf('/XML') + 1];
    check('task created via schtasks /Create /TN EasyDevOps-OperatorHelper /XML temp /F and temp removed',
      Boolean(createCall) && createCall.args.includes('EasyDevOps-OperatorHelper')
      && createCall.args.includes('/F') && tempXml && !fs.existsSync(tempXml));
    check('pipe-host.ps1 was copied into the helper folder',
      fs.existsSync(helper.helperPaths(dataDir).scriptPath)
      && fs.readFileSync(helper.helperPaths(dataDir).scriptPath, 'utf8').length > 0);
    const record = db.dbGet('service-state')?.operatorHelper;
    check('service-state.operatorHelper records installed/version/user/sid',
      record?.installed === true && record.version === VERSION && record.user === 'DOMAIN\\admin' && record.sid === SID,
      JSON.stringify(record));
    check('the task was started', sys.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Run'));

    // elevation missing
    const dataDirElev = scratch('install-elevation');
    const fx2 = writeRuntimeFixture(dataDirElev);
    let elevCalled = false;
    const denied = await helper.installOperatorHelper({
      dataDir: dataDirElev,
      deps: {
        isWindows: true,
        isServerMode: true,
        isElevated: async () => false,
        runFile: async () => { elevCalled = true; return ok(''); },
        nodeExe: fx2.nodeExe,
        entryScript: fx2.entryScript,
        version: VERSION,
        operator: { sid: SID, name: 'DOMAIN\\admin' },
      },
    });
    check('missing elevation returns elevation_required with command and shell',
      denied.ok === false && denied.code === 'elevation_required' && denied.needsElevation === true
      && denied.command === 'ezz operator install' && denied.shell === 'Administrator PowerShell'
      && /Administrator PowerShell/.test(denied.fix)
      && !elevCalled && !fs.existsSync(helper.helperKeyPath(dataDirElev)),
      JSON.stringify(denied));

    // schtasks create fails: nothing half-installed, failed XML kept.
    db.dbSet('service-state', {});
    const dataDirFail = scratch('install-create-fails');
    const fx3 = writeRuntimeFixture(dataDirFail);
    const failLogs = [];
    const failSys = makeSystemFake({ createOk: false, queryPresent: false });
    const failed = await helper.installOperatorHelper({
      dataDir: dataDirFail,
      log: (line) => failLogs.push(line),
      deps: {
        isWindows: true,
        isServerMode: true,
        isElevated: async () => true,
        operator: { sid: SID, name: 'DOMAIN\\admin' },
        runFile: failSys.runFile,
        nodeExe: fx3.nodeExe,
        entryScript: fx3.entryScript,
        version: VERSION,
      },
    });
    const keptXmlPath = path.join(dataDirFail, 'logs', 'operator-task-failed.xml');
    check('schtasks /Create failure returns ok:false, records nothing and keeps the failed XML',
      failed.ok === false && failed.code === 'task_create_failed'
      && db.dbGet('service-state')?.operatorHelper?.installed !== true
      && failed.failedXmlPath === keptXmlPath && fs.existsSync(keptXmlPath)
      && fs.readFileSync(keptXmlPath)[0] === 0xFF && fs.readFileSync(keptXmlPath)[1] === 0xFE
      && fs.readFileSync(keptXmlPath).toString('utf16le').includes('<Task version="1.3"')
      && !/key|secret/i.test(fs.readFileSync(keptXmlPath).toString('utf16le').replace(/KeyFile|helper key/gi, '')),
      failed.reason);
    check('the failure reports the exact command output and where the XML was kept',
      /ERROR: Access is denied\./.test(failed.reason ?? '')
      && /ERROR: Access is denied\./.test(failed.output ?? '')
      && (failed.reason ?? '').includes(keptXmlPath)
      && failLogs.some((line) => /ERROR: Access is denied\./.test(line))
      && failLogs.some((line) => line.includes(keptXmlPath)),
      JSON.stringify({ reason: failed.reason, logs: failLogs }));
    check('nothing half-installed is left behind: no key, no script, no helper folder, no task deletion',
      !fs.existsSync(helper.helperKeyPath(dataDirFail))
      && !fs.existsSync(helper.helperPaths(dataDirFail).scriptPath)
      && !fs.existsSync(helper.helperPaths(dataDirFail).dir)
      && !failSys.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Delete'),
      JSON.stringify(failSys.calls.filter((c) => /schtasks\.exe$/i.test(c.file))));

    // An existing helper's key/script/task survive a failed reinstall.
    db.dbSet('service-state', {});
    const dataDirKeepFail = scratch('install-reinstall-fails');
    const fxKeep = writeRuntimeFixture(dataDirKeepFail);
    const keepKey = helper.helperKeyPath(dataDirKeepFail);
    const keepScript = helper.helperPaths(dataDirKeepFail).scriptPath;
    fs.mkdirSync(path.dirname(keepKey), { recursive: true });
    fs.writeFileSync(keepKey, 'k'.repeat(64));
    fs.writeFileSync(keepScript, 'old pipe host script');
    const keepFailSys = makeSystemFake({ createOk: false, queryPresent: true });
    const keepFailed = await helper.installOperatorHelper({
      dataDir: dataDirKeepFail,
      deps: {
        isWindows: true, isServerMode: true, isElevated: async () => true,
        operator: { sid: SID, name: 'DOMAIN\\admin' },
        runFile: keepFailSys.runFile,
        nodeExe: fxKeep.nodeExe, entryScript: fxKeep.entryScript, version: VERSION,
      },
    });
    check('a failed reinstall keeps the pre-existing key, script and task untouched',
      keepFailed.ok === false
      && fs.existsSync(keepKey) && fs.readFileSync(keepKey, 'utf8') === 'k'.repeat(64)
      && fs.readFileSync(keepScript, 'utf8') === 'old pipe host script'
      && !keepFailSys.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Delete'),
      JSON.stringify({ ok: keepFailed.ok, calls: keepFailSys.calls.filter((c) => /schtasks\.exe$/i.test(c.file)) }));

    // key read-back missing trustee
    const dataDirAcl = scratch('install-acl-fail');
    const fx4 = writeRuntimeFixture(dataDirAcl);
    const keyPathAcl = helper.helperKeyPath(dataDirAcl);
    const badListing = icaclsListing(keyPathAcl, [
      { trustee: 'NT AUTHORITY\\SYSTEM', perm: 'F' },
      { trustee: 'BUILTIN\\Administrators', perm: 'F' },
      { trustee: 'NT SERVICE\\EasyDevOps', perm: 'R' },
    ]);
    const aclSys = makeSystemFake({ keyListing: badListing });
    const aclFailed = await helper.installOperatorHelper({
      dataDir: dataDirAcl,
      deps: {
        isWindows: true,
        isServerMode: true,
        isElevated: async () => true,
        operator: { sid: SID, name: 'DOMAIN\\admin' },
        runFile: aclSys.runFile,
        nodeExe: fx4.nodeExe,
        entryScript: fx4.entryScript,
        version: VERSION,
      },
    });
    check('missing operator ACE fails closed, deletes the created key, creates no task',
      aclFailed.ok === false && aclFailed.code === 'key_acl_failed' && aclFailed.restored === true
      && !fs.existsSync(keyPathAcl)
      && !aclSys.calls.some((c) => /schtasks\.exe$/i.test(c.file)),
      JSON.stringify({ code: aclFailed.code, reason: aclFailed.reason, restored: aclFailed.restored }));

    // extra Users ACE fails closed
    const dataDirAcl2 = scratch('install-acl-extra');
    const fx5 = writeRuntimeFixture(dataDirAcl2);
    const keyPathAcl2 = helper.helperKeyPath(dataDirAcl2);
    const extraListing = icaclsListing(keyPathAcl2, [
      { trustee: 'NT AUTHORITY\\SYSTEM', perm: 'F' },
      { trustee: 'BUILTIN\\Administrators', perm: 'F' },
      { trustee: 'NT SERVICE\\EasyDevOps', perm: 'R' },
      { trustee: SID, perm: 'R' },
      { trustee: 'Everyone', perm: 'R' },
    ]);
    const aclSys2 = makeSystemFake({ keyListing: extraListing });
    const aclFailed2 = await helper.installOperatorHelper({
      dataDir: dataDirAcl2,
      deps: {
        isWindows: true,
        isServerMode: true,
        isElevated: async () => true,
        operator: { sid: SID, name: 'DOMAIN\\admin' },
        runFile: aclSys2.runFile,
        nodeExe: fx5.nodeExe,
        entryScript: fx5.entryScript,
        version: VERSION,
      },
    });
    check('an extra Everyone ACE fails closed',
      aclFailed2.ok === false && aclFailed2.code === 'key_acl_failed' && !fs.existsSync(keyPathAcl2)
      && !aclSys2.calls.some((c) => /schtasks\.exe$/i.test(c.file)), aclFailed2.reason);

    // existing key is kept, never rotated
    const dataDirKeep = scratch('install-key-kept');
    const keepKeyPath = helper.helperKeyPath(dataDirKeep);
    fs.mkdirSync(path.dirname(keepKeyPath), { recursive: true });
    fs.writeFileSync(keepKeyPath, 'a'.repeat(64));
    const keepSys = makeSystemFake();
    const kept = await helper.ensureHelperKey({
      dataDir: dataDirKeep,
      operatorSid: SID,
      operatorName: 'DOMAIN\\admin',
      deps: { runFile: keepSys.runFile },
    });
    check('an existing key is kept byte for byte (never rotated)',
      kept.ok === true && fs.readFileSync(keepKeyPath, 'utf8') === 'a'.repeat(64), kept.reason);
  }

  // ── 5. uninstall / logs / start-stop-restart ──────────────────────────────
  setGroup('5. uninstall, logs and stop/start/restart');
  {
    const dataDir = scratch('uninstall');
    const sibling = scratch('uninstall-sibling');
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'keep');
    const paths = helper.helperPaths(dataDir);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.keyPath, 'b'.repeat(64));
    fs.writeFileSync(paths.scriptPath, 'script');
    fs.writeFileSync(paths.statusPath, '{}');
    db.dbSet('service-state', { operatorHelper: { installed: true, version: VERSION }, otherKey: 'stay' });
    const sys = makeSystemFake({ queryPresent: true });
    const res = await helper.uninstallOperatorHelper({
      dataDir,
      deps: {
        isWindows: true,
        isServerMode: true,
        isElevated: async () => true,
        runFile: sys.runFile,
        version: VERSION,
      },
    });
    check('uninstall ends and deletes the task and removes key/script/status',
      res.ok === true
      && sys.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End')
      && sys.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Delete')
      && !fs.existsSync(paths.keyPath) && !fs.existsSync(paths.scriptPath) && !fs.existsSync(paths.statusPath),
      JSON.stringify({ ok: res.ok, code: res.code, reason: res.reason }));
    check('uninstall records installed:false and leaves other service-state keys alone',
      db.dbGet('service-state')?.operatorHelper?.installed === false
      && db.dbGet('service-state')?.otherKey === 'stay');
    check('uninstall never touches another data directory',
      fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8') === 'keep');

    const logDir = scratch('logs');
    fs.mkdirSync(path.join(logDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(logDir, 'logs', 'operator-helper.log'), 'one\ntwo\nthree\n');
    const tail = helper.readOperatorHelperLog({ dataDir: logDir, lines: 2 });
    check('logs returns the tail of the helper log',
      tail.ok === true && JSON.stringify(tail.lines) === JSON.stringify(['two', 'three']));
    const missingLog = helper.readOperatorHelperLog({ dataDir: scratch('logs-none'), lines: 5 });
    check('a missing log is an empty tail, not an error', missingLog.ok === true && missingLog.lines.length === 0);

    const stopDir = scratch('stop-start');
    const stopSys = makeSystemFake({ queryPresent: true });
    const stopped = await helper.stopOperatorHelper({
      dataDir: stopDir,
      deps: { isWindows: true, isServerMode: true, isElevated: async () => true, runFile: stopSys.runFile, version: VERSION },
    });
    check('stop calls schtasks /End', stopped.ok === true
      && stopSys.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End'));

    const badStart = await helper.startOperatorHelper({
      dataDir: stopDir,
      deps: {
        isWindows: true, isServerMode: true, isElevated: async () => true,
        runFile: async (file, args) => (args[0] === '/Run' ? bad('ERROR: denied') : ok('')),
        version: VERSION,
      },
    });
    check('a failing /Run returns task_start_failed with the fix', badStart.ok === false
      && badStart.code === 'task_start_failed' && /ezz operator install/.test(badStart.fix));
  }

  // ── 6. refreshOperatorHelper ──────────────────────────────────────────────
  setGroup('6. refreshOperatorHelper: opt-in, keeps installed helper current, never throws');
  {
    const dataDir = scratch('refresh-absent');
    const fx = writeRuntimeFixture(dataDir);
    db.dbSet('service-state', { operator: { sid: SID, name: 'DOMAIN\\admin' } });
    const absentSys = makeSystemFake({ queryPresent: true });
    const skipped = await helper.refreshOperatorHelper({
      dataDir,
      log: () => {},
      deps: {
        isWindows: true, isServerMode: true, runFile: absentSys.runFile,
        nodeExe: fx.nodeExe, entryScript: fx.entryScript, version: VERSION,
      },
    });
    check('no record means no-op and zero schtasks calls',
      skipped.ok === true && skipped.skipped === true && absentSys.calls.length === 0,
      JSON.stringify(skipped));

    const dataDir2 = scratch('refresh-present');
    const fx2 = writeRuntimeFixture(dataDir2);
    db.dbSet('service-state', {
      operator: { sid: SID, name: 'DOMAIN\\admin' },
      operatorHelper: { installed: true, version: '1.0.0', user: 'DOMAIN\\admin', sid: SID, launchHash: 'old' },
    });
    const clock = fakeClock();
    const logs = [];
    const sys2 = makeSystemFake({
      queryPresent: true,
      onRun: async () => {
        writeStatusFile(dataDir2, {
          version: VERSION, pipeReady: true, status: 'running',
          at: new Date(clock.now()).toISOString(), lastError: null,
        });
      },
    });
    const refreshed = await helper.refreshOperatorHelper({
      dataDir: dataDir2,
      log: (line) => logs.push(line),
      deps: {
        isWindows: true, isServerMode: true, runFile: sys2.runFile,
        nodeExe: fx2.nodeExe, entryScript: fx2.entryScript,
        workingDir: platform.neutralCwd(), version: VERSION,
        now: clock.now, sleep: clock.sleep,
      },
    });
    check('refresh rewrites the XML, restarts the task and waits for the new version',
      refreshed.ok === true
      && sys2.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Create')
      && sys2.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End')
      && sys2.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Run'),
      JSON.stringify({ ok: refreshed.ok, reason: refreshed.reason, logs }));
    check('refresh updates the recorded version and refreshes the script copy',
      db.dbGet('service-state')?.operatorHelper?.version === VERSION
      && fs.existsSync(helper.helperPaths(dataDir2).scriptPath));

    const dataDir3 = scratch('refresh-task-missing');
    const fx3 = writeRuntimeFixture(dataDir3);
    db.dbSet('service-state', {
      operator: { sid: SID, name: 'DOMAIN\\admin' },
      operatorHelper: { installed: true, version: VERSION, sid: SID },
    });
    const missingLogs = [];
    const missingSys = makeSystemFake({ queryPresent: false });
    const missing = await helper.refreshOperatorHelper({
      dataDir: dataDir3,
      log: (line) => missingLogs.push(line),
      deps: {
        isWindows: true, isServerMode: true, runFile: missingSys.runFile,
        nodeExe: fx3.nodeExe, entryScript: fx3.entryScript, version: VERSION,
      },
    });
    check('a deleted task is a warning only and is not recreated',
      missing.ok === false && missing.skipped === true
      && !missingSys.calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Create')
      && missingLogs.some((line) => /not found in Task Scheduler/.test(line))
      && db.dbGet('service-state')?.operatorHelper?.installed === true,
      missingLogs.join(' | '));

    const dataDir4 = scratch('refresh-create-fails');
    const fx4 = writeRuntimeFixture(dataDir4);
    db.dbSet('service-state', {
      operator: { sid: SID, name: 'DOMAIN\\admin' },
      operatorHelper: { installed: true, version: '1.0.0', sid: SID },
    });
    const failSys = makeSystemFake({ queryPresent: true, createOk: false });
    let threw = false;
    let failedRefresh = null;
    try {
      failedRefresh = await helper.refreshOperatorHelper({
        dataDir: dataDir4,
        deps: {
          isWindows: true, isServerMode: true, runFile: failSys.runFile,
          nodeExe: fx4.nodeExe, entryScript: fx4.entryScript, version: VERSION,
        },
      });
    } catch { threw = true; }
    check('schtasks failure returns ok:false and never throws',
      threw === false && failedRefresh?.ok === false && /operator helper task/i.test(failedRefresh.reason ?? ''),
      failedRefresh?.reason);

    const post = await import(srcUrl('core/service/postUpdate.js'));
    const postLogs = [];
    const postDir = scratch('post-update-refresh-fails');
    const postResult = await post.applyPostUpdate({
      dataDir: postDir,
      mode: 'server',
      mechanism: 'winsw',
      log: (line) => postLogs.push(line),
      deps: {
        installedPackageVersion: () => VERSION,
        recoverInterruptedUpdate: async () => ({ ok: true }),
        readStopRequest: () => ({ requested: false }),
        clearStopRequest: () => true,
        stopRequestPath: () => path.join(postDir, 'daemon.stop'),
        copyRuntime: async () => ({
          ok: true,
          dir: path.join(postDir, 'runtime'),
          nodeExe: path.join(postDir, 'runtime', 'node.exe'),
          entry: path.join(postDir, 'runtime', 'app', 'src', 'cli', 'index.js'),
        }),
        verifyNativeModules: async () => ({ ok: true, version: 'v22.0.0', abi: '127' }),
        protectServiceFiles: async () => ({ ok: true }),
        refreshServiceDefinition: () => {},
        grantOperatorConfigDirsFromState: async () => ({ ok: true }),
        sslDir: '',
        refreshOperatorHelper: async () => ({ ok: false, reason: 'boom' }),
      },
    });
    check('applyPostUpdate still succeeds when the helper refresh fails and logs a warning',
      postResult.ok === true
      && postLogs.some((line) => line === 'warning: the operator helper could not be refreshed: boom; run ezz operator install from an Administrator PowerShell'),
      JSON.stringify({ ok: postResult.ok, logs: postLogs }));
  }

  // ── 7. pm2Access and runner helper mode ───────────────────────────────────
  setGroup('7. pm2Access and runner helper mode');
  {
    const serviceDeps = {
      isWindows: true,
      serverMode: true,
      account: { user: 'EasyDevOps', home: 'C:\\Windows\\ServiceProfiles\\EasyDevOps', serviceAccount: true },
      operator: { user: 'admin', pm2Path: 'C:\\Users\\admin\\AppData\\Roaming\\npm\\pm2.cmd' },
    };
    const via = runner.pm2Access({ deps: { ...serviceDeps, helperAvailable: () => true } });
    check('pm2Access with helperAvailable true returns ok and via helper',
      via.ok === true && via.via === 'helper', JSON.stringify(via));
    db.dbSet('service-state', {});
    const refused = runner.pm2Access({ deps: { ...serviceDeps, helperAvailable: () => false } });
    check('without the helper the refusal keeps reason/user/message and the fix names ezz operator install',
      refused.ok === false && refused.reason === 'service_account' && refused.user === 'admin'
      && refused.message === 'PM2 runs under the user admin; the Easy DevOps service (NT SERVICE\\EasyDevOps) cannot see it.'
      && /ezz operator install/.test(refused.fix), refused.fix);
    const normal = runner.pm2Access({
      deps: { ...serviceDeps, account: { user: 'admin', home: 'C:\\Users\\admin', serviceAccount: false }, helperAvailable: () => false },
    });
    check('the operator account is still allowed directly', normal.ok === true && normal.via === undefined);

    const execCalls = [];
    let daemonRunning = true;
    const fakeInfo = { pm2: { installed: true, daemonRunning: true, path: 'C:\\pm2\\pm2.cmd', dumpExists: true }, operator: { user: 'admin' } };
    const fakeController = {
      state: () => ({ available: true, connected: true, versionMismatch: false, lastError: null, lastCode: null, info: fakeInfo }),
      async info() { return { ...fakeInfo, pm2: { ...fakeInfo.pm2, daemonRunning } }; },
      async exec(opts) {
        execCalls.push(opts);
        if (opts.cmd === 'pm2' && opts.argv[0] === 'jlist') {
          return { ok: true, code: 'ok', stdout: JSON.stringify([{ name: 'demo', pm_id: 1, pid: 10, pm2_env: { status: 'online', restart_time: 0 } }]), stderr: '' };
        }
        if (opts.cmd === 'pm2' && opts.argv[0] === '--version') return { ok: true, code: 'ok', stdout: '6.0.14\n', stderr: '' };
        if (opts.cmd === 'pm2' && opts.argv[0] === 'logs') return { ok: true, code: 'ok', stdout: 'line one\nline two\n', stderr: '' };
        return { ok: true, code: 'ok', stdout: 'done\n', stderr: '' };
      },
      send() { return true; },
      onMessage() { return () => {}; },
    };
    execMod.setServiceHelperForTests(fakeController);
    const deps = { ...serviceDeps };
    const neverRun = async () => { throw new Error('direct run must not be called in helper mode'); };

    const detected = await runner.detect({ run: neverRun, deps });
    check('detect runs pm2 --version through the helper and takes the path from the operator record',
      detected.installed === true && detected.version === '6.0.14'
      && detected.path === 'C:\\Users\\admin\\AppData\\Roaming\\npm\\pm2.cmd'
      && execCalls.some((c) => c.cmd === 'pm2' && JSON.stringify(c.argv) === JSON.stringify(['--version'])),
      JSON.stringify(detected));

    const listed = await runner.list({ run: neverRun, deps });
    check('list sends jlist through the helper and returns the existing parsed shape',
      listed.ok === true && listed.apps.length === 1 && listed.apps[0].name === 'demo'
      && execCalls.some((c) => c.cmd === 'pm2' && JSON.stringify(c.argv) === JSON.stringify(['jlist'])));

    const st = await runner.status('demo', { run: neverRun, deps });
    check('status uses helper info for daemonRunning and filters the list',
      st.ok === true && st.daemonRunning === true && st.app?.name === 'demo');

    const startRes = await runner.start({ script: 'C:\\apps\\server.js', name: 'demo', args: ['--port', '3000'], cwd: 'C:\\apps', run: neverRun, deps });
    check('start sends start <script> --name <name> -- <args> and ignores the cwd option',
      startRes.ok === true
      && execCalls.some((c) => c.cmd === 'pm2' && JSON.stringify(c.argv) === JSON.stringify(['start', 'C:\\apps\\server.js', '--name', 'demo', '--', '--port', '3000'])),
      JSON.stringify(execCalls.at(-1)?.argv));

    const sc = await runner.startConfig('C:\\apps\\ecosystem.json', { run: neverRun, deps });
    check('startConfig sends start <file>', sc.ok === true
      && execCalls.at(-1)?.argv?.join(' ') === 'start C:\\apps\\ecosystem.json');
    const stopRes = await runner.stop('demo', { run: neverRun, deps });
    check('stop sends stop <name>', stopRes.ok === true
      && execCalls.at(-1)?.argv?.join(' ') === 'stop demo');
    const restartRes = await runner.restart('demo', { run: neverRun, deps });
    check('restart sends restart <name>', restartRes.ok === true
      && execCalls.at(-1)?.argv?.join(' ') === 'restart demo');
    const reloadRes = await runner.reload('demo', { run: neverRun, deps });
    check('reload sends reload <name>', reloadRes.ok === true
      && execCalls.at(-1)?.argv?.join(' ') === 'reload demo');
    const rc = await runner.reloadConfig('C:\\apps\\ecosystem.json', { run: neverRun, deps });
    check('reloadConfig sends reload <file> --update-env', rc.ok === true
      && execCalls.at(-1)?.argv?.join(' ') === 'reload C:\\apps\\ecosystem.json --update-env');
    const delRes = await runner.del('demo', { run: neverRun, deps });
    check('del sends delete <name>', delRes.ok === true
      && execCalls.at(-1)?.argv?.join(' ') === 'delete demo');
    const logsRes = await runner.logs('demo', { lines: 25, run: neverRun, deps });
    check('logs sends logs <name> --lines n --nostream and returns lines',
      logsRes.ok === true && logsRes.lines.length === 2
      && execCalls.at(-1)?.argv?.join(' ') === 'logs demo --lines 25 --nostream');
    const saveRes = await runner.save({ run: neverRun, deps });
    check('save sends save', saveRes.ok === true && execCalls.at(-1)?.argv?.join(' ') === 'save');
    const resRes = await runner.resurrect({ run: neverRun, deps });
    check('resurrect sends resurrect', resRes.ok === true && execCalls.at(-1)?.argv?.join(' ') === 'resurrect');
    const instRes = await runner.install({ run: neverRun, deps });
    check('install sends npm install -g pm2', instRes.ok === true
      && execCalls.at(-1)?.cmd === 'npm' && execCalls.at(-1)?.argv?.join(' ') === 'install -g pm2');

    daemonRunning = false;
    const idle = await runner.statusAll('demo', { run: neverRun, deps });
    check('statusAll with helper info daemonRunning=false returns the existing not-running shape',
      idle.ok === false && idle.daemonRunning === false && idle.error === 'PM2 is not running.',
      JSON.stringify(idle));
    check('isDaemonRunning in helper mode reads the cached info synchronously',
      typeof runner.isDaemonRunning({ deps }) === 'boolean');
    execMod.resetServiceHelper();
  }

  // ── 8. engine helper mode ──────────────────────────────────────────────────
  setGroup('8. deploy engine helper mode: git argv+env, npm --prefix, clear refusal');
  {
    const apps = await import(srcUrl('core/deploy/apps.js'));
    const store = await import(srcUrl('core/deploy/store.js'));
    const engine = await import(srcUrl('core/deploy/engine.js'));
    const ez = (extra = {}) => JSON.stringify({
      install: 'npm install',
      build: 'npm run build',
      start: 'node server.js',
      port: 3000,
      health: { path: '/healthz', timeout: 1 },
      ...extra,
    });

    async function runDeploy(id, ezJson, helperExecImplementation) {
      const dir = scratch(`engine-${id}`);
      db.dbSet('deployApps', []);
      const created = apps.createApp({
        id,
        repoUrl: 'https://github.com/me/app.git',
        branch: 'main',
        env: {},
        settings: {},
        notifyChannelIds: [],
      });
      if (!created.ok) throw new Error(created.errors.join('; '));
      void dir;
      const helperCalls = [];
      const runFileCalls = [];
      const runCalls = [];
      const commandLineCalls = [];
      let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
      const filesFor = {
        'ez.json': ezJson,
        'package.json': JSON.stringify({ name: 'demo', scripts: { start: 'node server.js', build: 'echo' } }),
      };
      const helperExec = async (opts) => {
        helperCalls.push({ ...opts, argv: [...(opts.argv ?? [])] });
        return helperExecImplementation(opts, { clock, files: filesFor });
      };
      const deps = {
        run: async (cmd, opts) => { runCalls.push({ cmd, opts }); return bad('direct run must not be used in helper mode'); },
        runFile: async (cmd, args, opts) => { runFileCalls.push({ cmd, args, opts }); return bad('direct runFile must not be used in helper mode'); },
        runCommandLine: async (cmd, opts) => { commandLineCalls.push({ cmd, opts }); return ok(''); },
        helperExec,
        runner: {
          pm2Access: () => ({ ok: true, via: 'helper' }),
          detect: async () => ({ installed: true, version: '6.0.14', path: 'C:\\pm2\\pm2.cmd', error: null }),
          statusAll: async () => ({ ok: true, apps: [{ name: pm2Name(id), status: 'online', restarts: 0, pmId: 1 }], daemonRunning: true, error: null }),
          list: async () => ({ ok: true, apps: [{ name: pm2Name(id), status: 'online', restarts: 0, pmId: 1 }], error: null }),
          del: async () => ({ ok: true, output: '' }),
          startConfig: async () => ({ ok: true, output: '' }),
          reloadConfig: async () => ({ ok: true, output: '' }),
          logs: async () => ({ ok: true, lines: [], output: '' }),
          save: async () => ({ ok: true, output: '' }),
          isDaemonRunning: () => true,
        },
        probe: async () => ({ ok: true, status: 200, error: null }),
        sleep: async (ms) => { clock += ms; },
        now: () => clock,
        sendNotification: async () => ({ ok: true }),
        syncDomain: async () => null,
      };
      const started = engine.startDeployment(id, { deps });
      if (!started.ok) return { started, helperCalls, runFileCalls, runCalls, commandLineCalls };
      const run = await started.done;
      return { run, helperCalls, runFileCalls, runCalls, commandLineCalls };
    }
    const pm2Name = (id) => `ez-${id}`;

    const gitAndNpm = (opts, { files }) => {
      if (opts.cmd === 'git') {
        const argv = opts.argv;
        if (argv[0] === '--version') return ok('git version 2.43.0');
        if (argv[0] === 'init') {
          const dir = argv[argv.length - 1];
          fs.mkdirSync(dir, { recursive: true });
          for (const [rel, body] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
            fs.writeFileSync(path.join(dir, rel), body);
          }
          return ok('');
        }
        if (argv.includes('rev-parse')) return ok(`${'a'.repeat(40)}\n`);
        return ok('');
      }
      if (opts.cmd === 'npm') return ok('built\n');
      return bad('unexpected');
    };

    const { run, helperCalls, runFileCalls, runCalls, commandLineCalls } = await runDeploy(
      'helper-ok',
      ez(),
      gitAndNpm,
    );
    check('deploy in helper mode succeeds with no direct run/runFile/runCommandLine',
      run?.status === 'success' && runFileCalls.length === 0 && runCalls.length === 0 && commandLineCalls.length === 0,
      JSON.stringify({ status: run?.status, error: run?.error }));
    const gitCalls = helperCalls.filter((c) => c.cmd === 'git');
    check('engine git --version and git init/fetch go through the helper with argv arrays',
      gitCalls.some((c) => c.argv[0] === '--version')
      && gitCalls.some((c) => c.argv[0] === 'init')
      && gitCalls.some((c) => c.argv.includes('fetch')));
    const fetchCall = gitCalls.find((c) => c.argv.includes('fetch'));
    check('fetch carries the auth env (GIT_TERMINAL_PROMPT=0) through the helper',
      fetchCall?.env?.GIT_TERMINAL_PROMPT === '0', JSON.stringify(fetchCall?.env));
    const npmCalls = helperCalls.filter((c) => c.cmd === 'npm');
    const buildCall = npmCalls.find((c) => c.argv[0] === 'run' && c.argv.includes('build'));
    check('npm run build is sent in npm --prefix <release dir> form',
      Boolean(buildCall) && buildCall.argv[0] === 'run'
      && buildCall.argv[1].startsWith('--prefix=') && buildCall.argv[1].includes('/releases/')
      && buildCall.argv.includes('build'),
      JSON.stringify(buildCall?.argv));
    const installCall = npmCalls.find((c) => c.argv[0] === 'install');
    check('npm install is sent with --prefix too',
      Boolean(installCall) && installCall.argv[1]?.startsWith('--prefix='),
      JSON.stringify(installCall?.argv));

    const denied = await runDeploy('helper-bad-step', ez({ build: 'npm run build && echo hi' }), gitAndNpm);
    check('a shell-operator step fails the deploy naming the step, exact command and the npm/script advice',
      denied.run?.status === 'failed'
      && /^Build step refused: "npm run build && echo hi" cannot run through the operator helper/.test(denied.run.error ?? '')
      && /Wrap it in an npm script/.test(denied.run.error ?? '')
      && /script file inside the release folder/.test(denied.run.error ?? '')
      && !/run the deploy from the account['’]s own terminal/.test(denied.run.error ?? ''),
      denied.run?.error);
    check('the disallowed step refuses before any npm spawn',
      !denied.helperCalls.some((c) => c.cmd === 'npm')
      && denied.commandLineCalls.length === 0 && denied.runFileCalls.length === 0);

    const nodeDenied = await runDeploy('helper-node-step', ez({ build: 'node build.js' }), gitAndNpm);
    check('a node step is refused too with the same clear refusal shape',
      nodeDenied.run?.status === 'failed'
      && /^Build step refused: "node build\.js" cannot run through the operator helper/.test(nodeDenied.run.error ?? '')
      && /direct node command is not allowed/.test(nodeDenied.run.error ?? '')
      && /Wrap it in an npm script/.test(nodeDenied.run.error ?? ''),
      nodeDenied.run?.error);
  }

  // ── 9. neutral cwd ─────────────────────────────────────────────────────────
  setGroup('9. neutral cwd for runner spawns, engine git and deployKey ls-remote');
  {
    const neutral = platform.neutralCwd();
    const calls = [];
    const recordRun = async (command, opts = {}) => {
      calls.push({ command, opts });
      if (String(command).includes('jlist')) return { success: true, stdout: '[]', stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
      if (String(command).includes('--version')) return { success: true, stdout: '6.0.14\n', stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
      if (/where\.exe pm2|command -v pm2/i.test(String(command))) return { success: true, stdout: '/usr/bin/pm2\n', stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
      return { success: true, stdout: '', stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
    };
    const deps = { isWindows: false, serverMode: false, account: { user: 'tester', home: '/home/tester', serviceAccount: false } };
    await runner.detect({ run: recordRun, deps });
    await runner.list({ run: recordRun, deps });
    await runner.start({ script: '/apps/server.js', name: 'demo', cwd: '/apps', run: recordRun, deps });
    await runner.startConfig('/apps/ecosystem.json', { run: recordRun, deps });
    await runner.stop('demo', { run: recordRun, deps });
    await runner.reloadConfig('/apps/ecosystem.json', { run: recordRun, deps });
    await runner.logs('demo', { run: recordRun, deps });
    await runner.save({ run: recordRun, deps });
    await runner.resurrect({ run: recordRun, deps });
    await runner.install({ run: recordRun, deps });
    await runner.startup({ run: recordRun, deps });
    await runner.unstartup({ run: recordRun, deps });
    check('every runner pm2/npm/where spawn passes cwd neutralCwd()',
      calls.length >= 12 && calls.every((c) => c.opts?.cwd === neutral),
      `${calls.filter((c) => c.opts?.cwd !== neutral).map((c) => `${c.command}:${JSON.stringify(c.opts?.cwd)}`).join(' | ')}`);

    // engine git direct mode
    const apps = await import(srcUrl('core/deploy/apps.js'));
    const engine = await import(srcUrl('core/deploy/engine.js'));
    db.dbSet('deployApps', []);
    const created = apps.createApp({
      id: 'neutral-engine',
      repoUrl: 'https://github.com/me/neutral.git',
      branch: 'main',
      env: {},
      settings: {},
      notifyChannelIds: [],
    });
    if (!created.ok) throw new Error(created.errors.join('; '));
    const gitOpts = [];
    const gitRun = async (command, opts = {}) => {
      gitOpts.push({ kind: 'run', command, opts });
      if (String(command).includes('git --version')) return { success: true, stdout: 'git version 2.43.0', stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
      return { success: true, stdout: `sha\trefs/heads/main\n`, stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
    };
    const gitRunFile = async (file, args, opts = {}) => {
      gitOpts.push({ kind: 'runFile', file, args, opts });
      return { success: true, stdout: '', stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
    };
    const started = engine.startDeployment('neutral-engine', {
      deps: {
        run: gitRun,
        runFile: gitRunFile,
        runCommandLine: async () => ok(''),
        runner: {
          pm2Access: () => ({ ok: true }),
          detect: async () => ({ installed: true, version: null, path: '/usr/bin/pm2', error: null }),
          statusAll: async () => ({ ok: true, apps: [], daemonRunning: true, error: null }),
          list: async () => ({ ok: true, apps: [], error: null }),
          del: async () => ({ ok: true, output: '' }),
          startConfig: async () => ({ ok: true, output: '' }),
          reloadConfig: async () => ({ ok: true, output: '' }),
          logs: async () => ({ ok: true, lines: [], output: '' }),
          save: async () => ({ ok: true, output: '' }),
          isDaemonRunning: () => true,
        },
        probe: async () => ({ ok: false, status: null, error: 'ECONNREFUSED' }),
        sleep: async () => {},
        now: () => Date.now(),
        sendNotification: async () => ({ ok: true }),
        syncDomain: async () => null,
      },
    });
    if (started.ok) await started.done;
    check('engine git --version and own git spawns pass cwd neutralCwd()',
      gitOpts.length > 0 && gitOpts.every((c) => c.opts?.cwd === neutral),
      gitOpts.map((c) => JSON.stringify(c.opts?.cwd)).filter((v) => v !== JSON.stringify(neutral)).join(','));

    // deployKey ls-remote
    const deployKeyMod = await import(srcUrl('core/deploy/deployKey.js'));
    const store = await import(srcUrl('core/deploy/store.js'));
    db.dbSet('deployApps', []);
    const keyApp = apps.createApp({
      id: 'neutral-key',
      repoUrl: 'git@github.com:me/neutral-key.git',
      branch: 'main',
      env: {},
      settings: {},
      notifyChannelIds: [],
    });
    if (!keyApp.ok) throw new Error(keyApp.errors.join('; '));
    const keyFile = store.appPaths('neutral-key').deployKey;
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, 'dummy-key');
    let lsOpts = null;
    const testRes = await deployKeyMod.testDeployKey('neutral-key', {
      run: async (command, opts = {}) => {
        lsOpts = opts;
        return { success: true, stdout: `sha\trefs/heads/main\n`, stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } };
      },
    });
    check('deployKey git ls-remote passes cwd neutralCwd()',
      testRes.ok === true && lsOpts?.cwd === neutral,
      JSON.stringify({ ok: testRes.ok, cwd: lsOpts?.cwd }));
  }

  // ── 10. CLI operator ───────────────────────────────────────────────────────
  setGroup('10. ezz operator CLI: status/install --json, elevation refusal');
  {
    const cli = await import(srcUrl('cli/commands/operator.js'));
    let out = '';
    let err = '';
    const ioDeps = (extra = {}) => ({
      stdout: (t) => { out += t; },
      stderr: (t) => { err += t; },
      dataDir: scratch('cli-operator'),
      ...extra,
    });

    out = ''; err = '';
    const statusPayload = {
      supported: true, installed: true, state: 'running', version: VERSION,
      expectedVersion: VERSION, running: true, serviceConnected: true,
      lastError: null, fix: null, text: `Operator helper: running (v${VERSION})`,
    };
    const statusCode = await cli.operatorCommand('status', [], {
      flags: new Set(['json']),
      options: {},
      deps: ioDeps({ status: async () => statusPayload }),
    });
    let parsedStatus = null;
    try { parsedStatus = JSON.parse(out.trim()); } catch { parsedStatus = null; }
    check('operator status --json prints one JSON document',
      statusCode === 0 && out.trim().split('\n').length === 1
      && parsedStatus?.ok === true && parsedStatus?.state === 'running'
      && parsedStatus?.operatorHelper?.text === statusPayload.text,
      out.trim());

    out = ''; err = '';
    const installResult = {
      ok: true, installed: true, version: VERSION,
      status: { state: 'running', text: `Operator helper: running (v${VERSION})` },
    };
    const installCode = await cli.operatorCommand('install', [], {
      flags: new Set(['json']),
      options: {},
      deps: ioDeps({ install: async () => installResult }),
    });
    let parsedInstall = null;
    try { parsedInstall = JSON.parse(out.trim()); } catch { parsedInstall = null; }
    check('operator install --json prints one JSON document',
      installCode === 0 && out.trim().split('\n').length === 1
      && parsedInstall?.ok === true && parsedInstall?.action === 'install',
      out.trim());

    out = ''; err = '';
    const elevation = await cli.operatorCommand('install', [], {
      flags: new Set(),
      options: {},
      deps: ioDeps({
        isWindows: true,
        isInteractive: () => false,
        install: async () => ({
          ok: false, code: 'elevation_required', needsElevation: true,
          command: 'ezz operator install', shell: 'Administrator PowerShell',
          fix: 'Open PowerShell with "Run as administrator" and run: ezz operator install',
        }),
      }),
    });
    check('elevation_required in a non-TTY prints the exact command and exits 1',
      elevation === 1 && `${out}${err}`.includes('ezz operator install')
      && /Administrator PowerShell/.test(`${out}${err}`),
      JSON.stringify({ code: elevation, text: `${out}${err}` }));

    out = ''; err = '';
    const statusHuman = await cli.operatorCommand('status', [], {
      flags: new Set(),
      options: {},
      deps: ioDeps({ status: async () => statusPayload }),
    });
    check('operator status prints the text line and state line',
      statusHuman === 0 && out.includes(statusPayload.text) && out.includes('state: running'),
      out);

    // --dry-run: prints the task definition and account, registers nothing.
    out = ''; err = '';
    let installedDuringDryRun = false;
    const dryRunPayload = {
      ok: true, dryRun: true, valid: true, taskName: 'EasyDevOps-OperatorHelper',
      account: { user: 'CONTOSO\\ops', sid: SID, userId: 'CONTOSO\\ops' },
      launch: {
        nodeExe: 'C:\\ProgramData\\easy-devops\\runtime\\node.exe',
        entryScript: 'C:\\ProgramData\\easy-devops\\runtime\\app\\src\\cli\\index.js',
        arguments: '"C:\\ProgramData\\easy-devops\\runtime\\app\\src\\cli\\index.js" _operator-helper',
        workingDir: 'C:\\Users\\ops',
      },
      registration: { method: 'schtasks.exe /Create /XML', encoding: 'UTF-16 LE with BOM', declaration: '<?xml version="1.0" encoding="UTF-16"?>', byteLength: 1234 },
      xml: '<?xml version="1.0" encoding="UTF-16"?>\n<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n  <Principals><Principal id="Author"><UserId>CONTOSO\\ops</UserId></Principal></Principals>\n</Task>\n',
      note: 'Dry run — nothing was created, registered or changed.',
    };
    const dryRunCode = await cli.operatorCommand('install', [], {
      flags: new Set(['dry-run']),
      options: {},
      deps: ioDeps({
        dryRun: async () => dryRunPayload,
        install: async () => { installedDuringDryRun = true; return { ok: true }; },
      }),
    });
    check('operator install --dry-run prints the task definition and account, registers nothing',
      dryRunCode === 0 && installedDuringDryRun === false
      && out.includes('Dry run — nothing was created, registered or changed.')
      && out.includes('Account: CONTOSO\\ops')
      && out.includes('XML validation: ok')
      && out.includes('<?xml version="1.0" encoding="UTF-16"?>')
      && out.includes('<LogonType') === false
      && out.includes('<?xml') && out.includes('_operator-helper'),
      out.slice(0, 400));

    out = ''; err = '';
    let dryJsonInstall = false;
    const dryJsonCode = await cli.operatorCommand('install', [], {
      flags: new Set(['dry-run', 'json']),
      options: {},
      deps: ioDeps({
        dryRun: async () => dryRunPayload,
        install: async () => { dryJsonInstall = true; return { ok: true }; },
      }),
    });
    let dryJson = null;
    try { dryJson = JSON.parse(out.trim()); } catch { dryJson = null; }
    check('operator install --dry-run --json prints one JSON document with the xml',
      dryJsonCode === 0 && dryJsonInstall === false && out.trim().split('\n').length === 1
      && dryJson?.ok === true && dryJson?.dryRun === true && dryJson?.valid === true
      && dryJson?.account?.sid === SID && /<Task version="1\.3"/.test(dryJson?.xml ?? ''),
      out.slice(0, 200));

    out = ''; err = '';
    const dryFailCode = await cli.operatorCommand('install', [], {
      flags: new Set(['dry-run']),
      options: {},
      deps: ioDeps({
        dryRun: async () => ({
          ok: false, code: 'runtime_missing',
          reason: 'the pinned runtime node.exe is missing at C:\\x. Run ezz service repair.',
          fix: 'Run ezz service repair from an Administrator PowerShell.',
        }),
      }),
    });
    check('a failed dry run exits 1 with the reason and fix',
      dryFailCode === 1 && /pinned runtime node\.exe is missing/.test(err)
      && /service repair/.test(err),
      err);

    out = ''; err = '';
    const cliFailCode = await cli.operatorCommand('install', [], {
      flags: new Set(['json']),
      options: {},
      deps: ioDeps({
        install: async () => ({
          ok: false,
          code: 'task_create_failed',
          reason: 'could not register the operator helper task: ERROR: The task XML is malformed.. The generated XML was kept at C:\\ProgramData\\easy-devops\\logs\\operator-task-failed.xml. Nothing was left behind.',
          output: 'ERROR: The task XML is malformed.',
          failedXmlPath: 'C:\\ProgramData\\easy-devops\\logs\\operator-task-failed.xml',
          restored: true,
          fix: 'Inspect the Task Scheduler error and the kept XML.',
        }),
      }),
    });
    let cliFailPayload = null;
    try { cliFailPayload = JSON.parse(out.trim()); } catch { cliFailPayload = null; }
    check('operator install failure prints the exact output and where the XML was kept',
      cliFailCode === 1 && out.trim().split('\n').length === 1
      && cliFailPayload?.ok === false && cliFailPayload?.code === 'task_create_failed'
      && cliFailPayload?.output === 'ERROR: The task XML is malformed.'
      && cliFailPayload?.failedXmlPath === 'C:\\ProgramData\\easy-devops\\logs\\operator-task-failed.xml'
      && String(cliFailPayload?.error ?? '').includes('operator-task-failed.xml'),
      out.slice(0, 260));
  }

  // ── 11. daemon operator channel ────────────────────────────────────────────
  setGroup('11. daemon helper channel: operator-request -> operator-response; absent helper is harmless');
  {
    const daemon = await import(srcUrl('core/daemon/run.js'));
    const sent = [];
    let listener = null;
    const fakeController = {
      onMessage(cb) { listener = cb; return () => { listener = null; }; },
      send(msg) { sent.push(msg); return true; },
    };
    const channel = daemon.startHelperChannel({
      dataDir: scratch('daemon-channel'),
      deps: {
        getServiceHelper: () => fakeController,
        handleOperatorNginxRequest: async ({ cmd }) => ({ ok: true, output: `did ${cmd}` }),
      },
    });
    check('helper channel subscribes to the controller', channel.ok === true && typeof listener === 'function');
    listener({ type: 'operator-request', reqId: 'req-1', cmd: 'nginx-reload' });
    await sleep(20);
    check('an operator-request is answered with operator-response over the channel',
      sent.length === 1 && sent[0].type === 'operator-response' && sent[0].reqId === 'req-1'
      && sent[0].ok === true && sent[0].output === 'did nginx-reload' && sent[0].code === 'ok',
      JSON.stringify(sent));
    channel.stop();

    sent.length = 0;
    const refuseChannel = daemon.startHelperChannel({
      dataDir: scratch('daemon-channel-refuse'),
      deps: { getServiceHelper: () => fakeController },
    });
    listener({ type: 'operator-request', reqId: 'req-2', cmd: 'nginx-start' });
    await sleep(20);
    check('with no nginx-owner handler the default refuses not_enabled',
      refuseChannel.ok === true && sent[0]?.ok === false && sent[0]?.code === 'not_enabled'
      && /nginx is not managed by the service/.test(sent[0]?.output ?? ''),
      JSON.stringify(sent));
    refuseChannel.stop();

    let absentThrew = false;
    let absentChannel = null;
    try {
      absentChannel = daemon.startHelperChannel({
        dataDir: scratch('daemon-channel-absent'),
        deps: { getServiceHelper: () => null },
      });
    } catch { absentThrew = true; }
    check('a helper absent (controller null) does not throw and daemon start continues',
      absentThrew === false && absentChannel?.ok === false && typeof absentChannel.stop === 'function');

    let throwingThrew = false;
    let throwingChannel = null;
    try {
      throwingChannel = daemon.startHelperChannel({
        dataDir: scratch('daemon-channel-throws'),
        deps: { getServiceHelper: () => { throw new Error('no helper channel'); } },
      });
    } catch { throwingThrew = true; }
    check('a failing helper controller is caught, logged as unavailable, never fatal',
      throwingThrew === false && throwingChannel?.ok === false);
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
