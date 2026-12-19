/**
 * e2e/repair-1414.test.mjs
 *
 * Hotfix 1.4.14: the PowerShell resolver, the real Windows PowerShell spawn,
 * and the helper-stop fallback that lets repair/update/uninstall continue.
 *
 * Everything is fake except the Windows real-path group, which runs the real
 * Windows PowerShell 5.1 executable with a harmless version command.
 *
 * Run with:  node e2e/run.mjs repair-1414
 */

// MUST be the first static import (see e2e/run.mjs preflight).
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';
import { skip } from './lib/report.mjs';

import fs from 'fs';
import path from 'path';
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

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'repair-1414', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
const bad = (stderr = '') => ({ success: false, stdout: '', stderr, exitCode: 1 });

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

async function main() {
  const platform = await import(srcUrl('core/platform.js'));
  const shell = await import(srcUrl('core/shell.js'));
  const helperControl = await import(srcUrl('core/service/helperControl.js'));
  const runMod = await import(srcUrl('core/helper/run.js'));

  // ── 1. One PowerShell resolver ─────────────────────────────────────────────
  setGroup('1. windowsPowerShellPath resolves SystemRoot then fixed fallbacks, else PATH');
  {
    const custom = platform.windowsPowerShellPath({
      env: { SystemRoot: 'D:\\WinRoot' },
      existsSync: (file) => file === 'D:\\WinRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      realpathSync: null,
    });
    check('SystemRoot from the environment wins when that path exists',
      custom === 'D:\\WinRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', custom);

    const windir = platform.windowsPowerShellPath({
      env: { WINDIR: 'E:\\WinDir' },
      existsSync: (file) => file === 'E:\\WinDir\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      realpathSync: null,
    });
    check('WINDIR is the next environment root', windir.startsWith('E:\\WinDir\\'), windir);

    const fallback = platform.windowsPowerShellPath({
      env: { USERPROFILE: 'C:\\Users\\someone' },
      existsSync: (file) => file === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      realpathSync: null,
    });
    check('with SystemRoot absent the fixed C:\\Windows fallback is used (no homedir dependence)',
      fallback === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', fallback);

    const bare = platform.windowsPowerShellPath({ env: {}, existsSync: () => false, realpathSync: null });
    check('when no candidate exists it falls back to powershell.exe on PATH', bare === 'powershell.exe', bare);

    const fromPath = platform.windowsPowerShellPath({
      env: { SystemRoot: 'Z:\\NoSuchRoot' },
      existsSync: (file) => file === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      realpathSync: null,
    });
    check('a non-existent SystemRoot root falls through to C:\\Windows',
      fromPath === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', fromPath);
  }

  // ── 2. Static audit: every spawn uses the resolver ─────────────────────────
  setGroup('2. static audit of every PowerShell spawn in src/');
  {
    const files = walkFiles(path.join(ROOT, 'src'));
    const bad = [];
    for (const file of files) {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      if (/System32[\\/]+powershell\.exe/i.test(text)
        || /systemTool\(\s*['"]powershell\.exe['"]\s*\)/i.test(text)) {
        bad.push(path.relative(ROOT, file));
      }
    }
    check('no file in src/ contains System32\\powershell.exe, System32/powershell.exe or systemTool(powershell.exe)',
      bad.length === 0, bad.join(', '));

    const spawnSites = [
      'src/core/platform.js',
      'src/core/shell.js',
      'src/core/helper/run.js',
      'src/core/service/helperControl.js',
      'src/core/service/identity.js',
      'src/core/nginx-owner.js',
      'src/core/service/acl.js',
      'src/core/service/operator.js',
      'src/core/ssl/private-keys.js',
      'src/core/service/windowsPersonal.js',
    ];
    const missing = spawnSites.filter((rel) => !fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('windowsPowerShellPath'));
    check('every PowerShell spawn module uses windowsPowerShellPath', missing.length === 0, missing.join(', '));

    const shellText = fs.readFileSync(path.join(ROOT, 'src/core/shell.js'), 'utf8');
    const helperRunText = fs.readFileSync(path.join(ROOT, 'src/core/helper/run.js'), 'utf8');
    const nginxOwnerText = fs.readFileSync(path.join(ROOT, 'src/core/nginx-owner.js'), 'utf8');
    const privateKeysText = fs.readFileSync(path.join(ROOT, 'src/core/ssl/private-keys.js'), 'utf8');
    check('shell.getShell, helper spawn, nginx-owner queries and private keys no longer hard-code or use bare powershell',
      shellText.includes('shell: windowsPowerShellPath()')
      && !/getShell\(\)\.shell/.test(helperRunText)
      && !/defaultRunFile\('powershell\.exe'/.test(nginxOwnerText)
      && !/runFile\('powershell\.exe'/.test(nginxOwnerText)
      && !/path\.win32\.join\(\s*WINDOWS_SYSTEM_ROOT/.test(privateKeysText));
  }

  // ── 3. Real Windows PowerShell spawn (Windows only; runs here) ─────────────
  setGroup('3. real Windows PowerShell 5.1 path and version command (Windows only)');
  if (!IS_WINDOWS) {
    skip('real Windows PowerShell path and version command', 'Windows only');
  } else {
    const psPath = platform.windowsPowerShellPath();
    check('resolved path exists on this Windows machine',
      fs.existsSync(psPath) && /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i.test(psPath),
      psPath);
    check('shell.getShell uses the resolved PowerShell path',
      shell.getShell().shell === psPath, shell.getShell().shell);
    const version = await shell.runFile(psPath, [
      '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major',
    ], { timeout: 20_000 });
    check('running the version command through shell.runFile reports Windows PowerShell 5',
      version.success === true && String(version.stdout ?? '').trim() === '5'
      && Number(version.exitCode) === 0,
      JSON.stringify({ success: version.success, stdout: String(version.stdout ?? '').trim(), stderr: version.stderr }));
    const forgot = await shell.run(platform.windowsElevationCheckCmd(), { timeout: 20_000 });
    check('shell.run executes PowerShell commands through the resolved path',
      forgot.success === true && /^(true|false)$/i.test(String(forgot.stdout ?? '').trim()),
      JSON.stringify({ success: forgot.success, stdout: String(forgot.stdout ?? '').trim() }));
  }

  // ── 4. Listing failure falls back to schtasks + recorded PIDs ──────────────
  setGroup('4. helper listing fails: /End + status.json PIDs, runtime node.exe replaceable, helper comes back');
  {
    const pkgVersion = runMod.packageVersion();
    const dataDir = scratch('fallback');
    const paths = helperControl.helperProcessPaths(dataDir);
    fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
    fs.mkdirSync(paths.dir, { recursive: true });
    const runtimeNode = path.join(dataDir, 'runtime', 'node.exe');
    fs.writeFileSync(runtimeNode, 'fixture node.exe');
    let clock = 1_800_000_000_000;
    const alive = new Set([5101, 5102]);
    const calls = [];
    const logs = [];
    let taskRunning = true;
    const statusNow = (patch = {}) => fs.writeFileSync(paths.statusPath, JSON.stringify({
      pid: 5101,
      pipeHostPid: 5102,
      version: pkgVersion,
      startedAt: new Date(clock).toISOString(),
      at: new Date(clock).toISOString(),
      pipeReady: true,
      serviceConnected: false,
      serviceVersion: null,
      serviceReason: null,
      lastError: null,
      ...patch,
    }, null, 2));
    statusNow();
    const deps = {
      isWindows: true,
      version: pkgVersion,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      helperStopTimeoutMs: 60,
      pollMs: 10,
      isPidAlive: (pid) => alive.has(pid),
      findHelperProcesses: async () => ({
        ok: false,
        processes: [],
        error: 'spawn C:\\Windows\\System32\\powershell.exe ENOENT',
      }),
      runFile: async (file, args = []) => {
        calls.push({ file: String(file), args: [...args] });
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'schtasks.exe') {
          if (args[0] === '/Query') return ok(`Status: ${taskRunning ? 'Running' : 'Ready'}\r\n`);
          if (args[0] === '/End') { taskRunning = false; return ok(''); }
          if (args[0] === '/Run') {
            taskRunning = true;
            statusNow({ at: new Date(clock).toISOString() });
            return ok('');
          }
          return ok('');
        }
        if (base === 'taskkill.exe') {
          const pid = Number(args[args.indexOf('/PID') + 1]);
          alive.delete(pid);
          return ok('');
        }
        return bad(`unexpected ${file}`);
      },
    };

    const suspended = await helperControl.suspendOperatorHelper({
      dataDir,
      log: (line) => logs.push(String(line)),
      deps,
    });
    const killed = calls.filter((c) => /taskkill\.exe$/i.test(c.file))
      .map((c) => Number(c.args[c.args.indexOf('/PID') + 1]));
    check('listing failure is a logged warning and suspend still succeeds via /End + recorded PIDs',
      suspended.ok === true && suspended.wasRunning === true
      && typeof suspended.warning === 'string'
      && /could not list the operator helper processes/.test(suspended.warning)
      && logs.some((line) => /^warning: could not list the operator helper processes/.test(line))
      && !logs.some((line) => /Repair failed/.test(line)),
      JSON.stringify({ ok: suspended.ok, wasRunning: suspended.wasRunning, warning: suspended.warning }));
    check('the fallback calls schtasks /End and kills both recorded PIDs (node + pipe host)',
      calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End')
      && killed.includes(5101) && killed.includes(5102) && alive.size === 0,
      JSON.stringify(killed));
    check('suspend marks the helper stopped and remembers it was running',
      helperControl.isHelperSuspended(dataDir, { deps }) === true
      && JSON.parse(fs.readFileSync(paths.statusPath, 'utf8')).pipeReady === false
      && JSON.parse(fs.readFileSync(paths.statusPath, 'utf8')).pid === null,
      fs.readFileSync(paths.statusPath, 'utf8'));

    // What repair does next: move the runtime copy aside. It succeeds only if node.exe is not locked.
    let renamed = false;
    try {
      fs.renameSync(path.join(dataDir, 'runtime'), path.join(dataDir, 'runtime.prev'));
      renamed = true;
      fs.renameSync(path.join(dataDir, 'runtime.prev'), path.join(dataDir, 'runtime'));
    } catch { renamed = false; }
    check('runtime\\node.exe is replaceable after the fallback (a repair rename succeeds)',
      renamed === true && fs.existsSync(runtimeNode));

    const resumed = await helperControl.resumeOperatorHelper({
      dataDir,
      log: (line) => logs.push(String(line)),
      deps,
    });
    check('the helper is started again afterwards and the marker is cleared',
      resumed.ok === true && resumed.started === true
      && calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Run')
      && logs.some((line) => line === 'The operator helper was started again.')
      && helperControl.isHelperSuspended(dataDir, { deps }) === false,
      JSON.stringify({ resumed, logs }));

    // verifyRuntimeNodeReplaceable itself: real file ok; a simulated lock fails.
    const checkDir = scratch('verify-runtime');
    const checkNode = path.join(checkDir, 'runtime', 'node.exe');
    fs.mkdirSync(path.dirname(checkNode), { recursive: true });
    fs.writeFileSync(checkNode, 'node');
    const replaceable = await helperControl.verifyRuntimeNodeReplaceable({ dataDir: checkDir });
    check('verifyRuntimeNodeReplaceable accepts a free node.exe (open for write + rename round trip)',
      replaceable.ok === true && fs.existsSync(checkNode), JSON.stringify(replaceable));
    const missing = await helperControl.verifyRuntimeNodeReplaceable({ dataDir: scratch('verify-missing') });
    check('a missing runtime\\node.exe is trivially replaceable', missing.ok === true && missing.missing === true);
  }

  // ── 5. Still locked runtime fails with the exact holder and fix ────────────
  setGroup('5. listing fails and runtime\\node.exe is still locked: fail with holder and fix');
  {
    const pkgVersion = runMod.packageVersion();
    const dataDir = scratch('locked');
    const paths = helperControl.helperProcessPaths(dataDir);
    fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'runtime', 'node.exe'), 'node');
    fs.writeFileSync(paths.statusPath, JSON.stringify({
      pid: 5201, pipeHostPid: 5202, version: pkgVersion, pipeReady: true,
      at: new Date().toISOString(), lastError: null,
    }));
    let clock = 1_800_000_000_000;
    const calls = [];
    const logs = [];
    const deps = {
      isWindows: true,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      helperStopTimeoutMs: 30,
      pollMs: 10,
      isPidAlive: (pid) => pid === 5201 || pid === 5202,
      findHelperProcesses: async () => ({ ok: false, processes: [], error: 'spawn C:\\Windows\\System32\\powershell.exe ENOENT' }),
      fsApi: {
        statSync: () => ({ isFile: () => true }),
        openSync: () => { const error = new Error('EPERM: operation not permitted, open runtime\\node.exe'); error.code = 'EPERM'; throw error; },
        closeSync: () => {},
        renameSync: () => { throw new Error('should not rename a locked file'); },
      },
      runFile: async (file, args = []) => {
        calls.push({ file: String(file), args: [...args] });
        const base = path.basename(String(file)).toLowerCase();
        if (base === 'schtasks.exe') return ok(args[0] === '/Query' ? 'Status: Running\r\n' : '');
        if (base === 'taskkill.exe') return ok('');
        return bad(`unexpected ${file}`);
      },
    };
    const suspended = await helperControl.suspendOperatorHelper({
      dataDir,
      log: (line) => logs.push(String(line)),
      deps,
    });
    check('a still-locked runtime\\node.exe fails with runtime_locked, not a generic helper error',
      suspended.ok === false && suspended.code === 'runtime_locked'
      && /runtime\\node\.exe is still locked/.test(suspended.reason ?? '')
      && /5201/.test(suspended.reason ?? '')
      && /ezz operator stop/.test(suspended.reason ?? '')
      && /ezz service repair/.test(suspended.reason ?? '')
      && Array.isArray(suspended.remaining) && suspended.remaining.some((p) => p.pid === 5201),
      JSON.stringify({ code: suspended.code, reason: suspended.reason, remaining: suspended.remaining }));
    check('the listing failure is still warned about and the /End + PIDs fallback ran',
      logs.some((line) => /^warning: could not list the operator helper processes/.test(line))
      && calls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End')
      && calls.some((c) => /taskkill\.exe$/i.test(c.file)),
      JSON.stringify(logs));
    // The marker stays for the next attempt; clear it so the shared files end clean.
    helperControl.clearHelperSuspension(dataDir, { deps });
  }

  // ── 6. Resume not-ready reports the real reason from status/log ────────────
  setGroup('6. resume not ready: status lastError and helper log detail, not a generic warning');
  {
    const pkgVersion = runMod.packageVersion();
    const writeMarker = (dataDir) => {
      const paths = helperControl.helperProcessPaths(dataDir);
      fs.mkdirSync(paths.dir, { recursive: true });
      fs.writeFileSync(paths.suspendedPath, JSON.stringify({ wasRunning: true, at: new Date().toISOString(), pid: 1 }));
      return paths;
    };

    const statusDir = scratch('notready-status');
    const statusPaths = writeMarker(statusDir);
    let clock = 1_800_000_002_000;
    fs.writeFileSync(statusPaths.statusPath, JSON.stringify({
      pid: 6001, pipeHostPid: null, version: pkgVersion, pipeReady: false,
      serviceConnected: false, lastError: 'key_missing', serviceReason: null,
      at: new Date(clock).toISOString(),
    }));
    fs.mkdirSync(path.dirname(statusPaths.logPath), { recursive: true });
    fs.writeFileSync(statusPaths.logPath, [
      `[${new Date(clock).toISOString()}] [operator-helper] the helper key C:\\ProgramData\\easy-devops\\operator-helper\\helper.key is missing or unreadable; run ezz operator install from an Administrator PowerShell to create it, then start the helper again.`,
      '',
    ].join('\n'));
    const statusLogs = [];
    const statusRun = await helperControl.resumeOperatorHelper({
      dataDir: statusDir,
      log: (line) => statusLogs.push(String(line)),
      deps: {
        isWindows: true,
        version: pkgVersion,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        helperReadyTimeoutMs: 25,
        pollMs: 5,
        runFile: async (file, args = []) => (path.basename(String(file)).toLowerCase() === 'schtasks.exe' && args[0] === '/Run' ? ok('') : ok('')),
      },
    });
    check('not ready within 15s names the status lastError, the helper log reason and the tailored fix',
      statusRun.ok === false
      && /did not become ready again within/.test(statusRun.reason ?? '')
      && /status lastError: key_missing/.test(statusRun.reason ?? '')
      && /helper log: the helper key/.test(statusRun.reason ?? '')
      && statusLogs.some((line) => /^warning: the operator helper did not become ready again/.test(line) && /Fix: run ezz operator install/.test(line)),
      JSON.stringify({ reason: statusRun.reason, logs: statusLogs }));
    helperControl.clearHelperSuspension(statusDir);

    const logDir = scratch('notready-log');
    const logPaths = writeMarker(logDir);
    clock = 1_800_000_003_000;
    fs.mkdirSync(path.dirname(logPaths.logPath), { recursive: true });
    fs.writeFileSync(logPaths.logPath, [
      `[${new Date(clock).toISOString()}] [operator-helper] the PowerShell pipe host exited (exit code 1); restarting it in 2s.`,
      '',
    ].join('\n'));
    const logLogs = [];
    const logRun = await helperControl.resumeOperatorHelper({
      dataDir: logDir,
      log: (line) => logLogs.push(String(line)),
      deps: {
        isWindows: true,
        version: pkgVersion,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        helperReadyTimeoutMs: 25,
        pollMs: 5,
        runFile: async () => ok(''),
      },
    });
    check('with no status reason the helper log line is reported instead of a generic warning',
      logRun.ok === false
      && /helper log: the PowerShell pipe host exited/.test(logRun.reason ?? '')
      && logLogs.some((line) => /^warning: .*helper log: the PowerShell pipe host exited/.test(line)),
      JSON.stringify({ reason: logRun.reason, logs: logLogs }));
    helperControl.clearHelperSuspension(logDir);

    const emptyDir = scratch('notready-empty');
    writeMarker(emptyDir);
    clock = 1_800_000_004_000;
    const emptyRun = await helperControl.resumeOperatorHelper({
      dataDir: emptyDir,
      deps: {
        isWindows: true,
        version: pkgVersion,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        helperReadyTimeoutMs: 15,
        pollMs: 5,
        runFile: async () => ok(''),
      },
    });
    check('with no status and no log it says no ready status or log reason was written',
      emptyRun.ok === false
      && /no ready status\.json or helper log reason was written/.test(emptyRun.reason ?? ''),
      emptyRun.reason);
  }

  // ── 7. windowsService.repair continues and brings the helper back ──────────
  setGroup('7. windowsService.repair with a failing lister: repair succeeds and starts the helper again');
  {
    const windowsService = await import(srcUrl('core/service/windowsService.js'));
    const pkgVersion = runMod.packageVersion();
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
      let clock = 1_800_000_010_000;
      const alive = new Set([5301, 5302]);
      const helperCalls = [];
      const writeHelperStatus = (patch = {}) => fs.writeFileSync(helperPaths.statusPath, JSON.stringify({
        pid: 5301,
        pipeHostPid: 5302,
        version: pkgVersion,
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
      let taskRunning = true;
      const helperDeps = {
        isWindows: true,
        version: pkgVersion,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        helperStopTimeoutMs: 60,
        pollMs: 10,
        isPidAlive: (pid) => alive.has(pid),
        findHelperProcesses: async () => ({
          ok: false,
          processes: [],
          error: 'spawn C:\\Windows\\System32\\powershell.exe ENOENT',
        }),
        runFile: async (file, args = []) => {
          helperCalls.push({ file: String(file), args: [...args] });
          const base = path.basename(String(file)).toLowerCase();
          if (base === 'schtasks.exe') {
            if (args[0] === '/Query') return ok(`Status: ${taskRunning ? 'Running' : 'Ready'}\r\n`);
            if (args[0] === '/End') { taskRunning = false; return ok(''); }
            if (args[0] === '/Run') {
              taskRunning = true;
              writeHelperStatus({ pid: 5399, pipeHostPid: null, at: new Date(clock).toISOString() });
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
        },
      };

      let serviceRunning = true;
      const run = async (cmd) => {
        const text = String(cmd);
        if (/IsInRole/.test(text)) return ok('True\r\n');
        if (/^sc\.exe query/i.test(text)) {
          return ok(serviceRunning ? 'STATE : 4 RUNNING\r\n' : 'STATE : 1 STOPPED\r\n');
        }
        if (/^sc\.exe stop/i.test(text)) { serviceRunning = false; return ok(''); }
        if (/^sc\.exe start/i.test(text)) { serviceRunning = true; return ok(''); }
        return ok('');
      };
      const runFile = async (file, args = [], options = {}) => {
        const base = path.basename(String(file)).toLowerCase();
        const output = base === 'icacls.exe'
          ? 'Successfully processed 1 files; Failed processing 0 files\r\n'
          : '';
        if (typeof options?.onData === 'function' && output) options.onData(output, 'stdout');
        return ok(output);
      };
      const logs = [];
      const repaired = await windowsService.repair({
        dataDir,
        appRoot: path.join(pdRoot, 'app'),
        config: {},
        operator: { sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001', name: 'TEST\\op' },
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
            record: { sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001', name: 'TEST\\op' },
            protection: { ok: true, failed: [] },
            notes: [],
          }),
          refreshServiceDefinition: () => {},
          helperControlDeps: helperDeps,
        },
      });
      const helperKilled = helperCalls.filter((c) => /taskkill\.exe$/i.test(c.file))
        .map((c) => Number(c.args[c.args.indexOf('/PID') + 1]));
      const finalHelperStatus = JSON.parse(fs.readFileSync(helperPaths.statusPath, 'utf8'));
      check('repair succeeds although the process list failed (warning, not "Repair failed")',
        repaired.ok === true
        && logs.some((line) => /^warning: could not list the operator helper processes/.test(line))
        && !logs.some((line) => /Repair failed/.test(line)),
        JSON.stringify({ ok: repaired.ok, reason: repaired.reason, logs: logs.slice(0, 6) }));
      check('repair replaced the runtime copy after stopping the recorded helper PIDs',
        fs.readFileSync(path.join(runtimeDir, 'node.exe'), 'utf8') === 'new node'
        && helperKilled.includes(5301) && helperKilled.includes(5302)
        && helperCalls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/End'),
        JSON.stringify(helperKilled));
      check('the helper comes back after repair: task /Run, ready status, marker cleared',
        helperCalls.some((c) => /schtasks\.exe$/i.test(c.file) && c.args[0] === '/Run')
        && logs.some((line) => line === 'The operator helper was started again.')
        && finalHelperStatus.pipeReady === true && finalHelperStatus.version === pkgVersion
        && helperControl.isHelperSuspended(dataDir, { deps: helperDeps }) === false,
        JSON.stringify({ status: finalHelperStatus, logs: logs.slice(-4) }));
    } finally {
      if (previousProgramData === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = previousProgramData;
      platform.resetDataDirCache();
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
