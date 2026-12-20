/**
 * e2e/repair-holders-1418.test.mjs
 *
 * 1.4.18 item 8: `ezz service repair` lists processes holding the runtime
 * folder, waits for its own daemon/helper to exit, taskkills only those when
 * they refuse, and stops before changing anything when PM2 or another program
 * holds the folder. Every subprocess and holder list is injected.
 *
 * Run with:  node e2e/run.mjs repair-holders-1418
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

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'repair-holders-1418', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
const bad = (stderr = '') => ({ success: false, stdout: '', stderr, exitCode: 1 });

const DAEMON_CMD = '"C:\\ProgramData\\easy-devops\\runtime\\node.exe" '
  + '"C:\\ProgramData\\easy-devops\\runtime\\app\\src\\cli\\index.js" daemon';
const PM2_FIX = "PM2 runs on the Easy DevOps runtime copy. In the operator's PowerShell run: "
  + "pm2 save; pm2 kill — then ezz service repair (Administrator PowerShell), then pm2 resurrect "
  + "from a normal window. 1.4.18's operator helper starts PM2 with your own Node, so this does not come back.";

async function createWorld({ platform, helperControl, windowsService, pkgVersion, name }) {
  const pdRoot = scratch(name);
  const previousProgramData = process.env.ProgramData;
  process.env.ProgramData = pdRoot;
  platform.resetDataDirCache();
  const dataDir = platform.programDataDir();
  const runtimeDir = path.join(dataDir, 'runtime');
  const prevDir = `${runtimeDir}.prev`;
  const binDir = path.join(dataDir, 'bin');
  fs.mkdirSync(path.join(runtimeDir, 'app', 'src', 'cli'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, 'node.exe'), 'old node');
  fs.writeFileSync(path.join(runtimeDir, 'marker.txt'), 'old');
  fs.writeFileSync(path.join(runtimeDir, 'app', 'package.json'), '{}');
  fs.writeFileSync(path.join(runtimeDir, 'app', 'src', 'cli', 'index.js'), '// old');
  fs.writeFileSync(path.join(binDir, 'EasyDevOps.exe'), 'wrapper');
  fs.writeFileSync(path.join(binDir, 'EasyDevOps.xml'), '<service><id>EasyDevOps</id></service>');

  const helperPaths = helperControl.helperProcessPaths(dataDir);
  fs.mkdirSync(helperPaths.dir, { recursive: true });
  let clock = 1_800_000_000_000;
  const alive = new Set([5301, 5302]);
  const logs = [];
  const runCalls = [];
  const runFileCalls = [];
  let serviceRunning = true;
  let taskRunning = true;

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

  let holderFn = async () => ({ ok: true, holders: [] });
  let taskkillHook = null;

  const run = async (cmd) => {
    const text = String(cmd);
    runCalls.push(text);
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
    runFileCalls.push({ file: String(file), args: [...args] });
    if (base === 'taskkill.exe') {
      const pid = Number(args[args.indexOf('/PID') + 1]);
      if (taskkillHook) taskkillHook(pid, args);
      return ok('');
    }
    if (base === 'icacls.exe') {
      const output = 'Successfully processed 1 files; Failed processing 0 files\r\n';
      if (typeof options?.onData === 'function') options.onData(output, 'stdout');
      return ok(output);
    }
    return ok('');
  };

  const deps = {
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
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    pollMs: 1000,
    runtimeHolders: async (args) => holderFn(args),
  };

  return {
    dataDir,
    runtimeDir,
    prevDir,
    logs,
    runCalls,
    runFileCalls,
    helperPaths,
    alive,
    deps,
    get clock() { return clock; },
    get serviceRunning() { return serviceRunning; },
    setRuntimeHolders(fn) { holderFn = fn; },
    setTaskkillHook(fn) { taskkillHook = fn; },
    taskkillCalls() {
      return runFileCalls.filter((call) => /taskkill\.exe$/i.test(path.basename(call.file)));
    },
    async repair({ renameWithRetry } = {}) {
      if (renameWithRetry) deps.renameWithRetry = renameWithRetry;
      return windowsService.repair({
        dataDir,
        appRoot: path.join(pdRoot, 'app'),
        config: {},
        operator: { sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001', name: 'TEST\\op' },
        log: (line) => logs.push(String(line)),
        run,
        runFile,
        waitForStart: async () => ({ alive: true }),
        deps,
      });
    },
    cleanup() {
      if (previousProgramData === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = previousProgramData;
      platform.resetDataDirCache();
    },
  };
}

async function main() {
  const platform = await import(srcUrl('core/platform.js'));
  const helperControl = await import(srcUrl('core/service/helperControl.js'));
  const runMod = await import(srcUrl('core/helper/run.js'));
  const windowsService = await import(srcUrl('core/service/windowsService.js'));
  const pkgVersion = runMod.packageVersion();

  // ── 1. runtimeHolders: one CIM query, parsed defensively, kinds classified ─
  setGroup('1. runtimeHolders queries Win32_Process once with argv and classifies rows');
  {
    const queries = [];
    const longCommand = `node.exe "C:\\ProgramData\\easy-devops\\runtime\\app\\src\\cli\\index.js" daemon ${'x'.repeat(200)}`;
    const rows = [
      { ProcessId: 101, Name: 'node.exe', User: 'DOMAIN\\op', CommandLine: longCommand },
      { ProcessId: 102, Name: 'node.exe', User: null, CommandLine: 'node.exe C:\\x\\_operator-helper.js' },
      { ProcessId: 103, Name: 'node.exe', User: 'DOMAIN\\op', CommandLine: 'node.exe C:\\Users\\op\\pm2\\lib\\God\\Daemon.js' },
      { ProcessId: 104, Name: 'notepad.exe', User: null, CommandLine: 'notepad.exe something' },
      { ProcessId: 105, Name: 'node.exe', User: 'DOMAIN\\op', CommandLine: 'node.exe C:\\x\\ProcessContainer.js' },
    ];
    const result = await windowsService.runtimeHolders({
      dir: 'C:\\ProgramData\\easy-devops\\runtime',
      powershellPath: 'C:\\Fake\\PowerShell\\powershell.exe',
      runFile: async (file, args = [], options = {}) => {
        queries.push({ file, args, options });
        return ok(`${JSON.stringify(rows)}\r\n`);
      },
    });
    const script = queries[0]?.args?.[queries[0].args.indexOf('-Command') + 1] ?? '';
    check('one PowerShell CIM query runs through runFile with argv, never a shell string',
      queries.length === 1
      && queries[0].file === 'C:\\Fake\\PowerShell\\powershell.exe'
      && Array.isArray(queries[0].args)
      && queries[0].args.includes('-Command')
      && /Get-CimInstance\s+Win32_Process/.test(script)
      && script.includes("C:\\ProgramData\\easy-devops\\runtime\\")
      && script.includes('GetOwner')
      && script.includes('ConvertTo-Json'),
      JSON.stringify({ file: queries[0]?.file, argCount: queries[0]?.args?.length }));
    check('rows are classified daemon/helper/pm2/other, user null kept, commandLine cut to 160',
      result.ok === true
      && result.holders.length === 5
      && result.holders.map((h) => h.kind).join(',') === 'daemon,helper,pm2,other,pm2'
      && result.holders[0].commandLine.length === 160
      && result.holders[1].user === null
      && result.holders[0].pid === 101 && result.holders[0].name === 'node.exe',
      JSON.stringify(result.holders.map((h) => ({ pid: h.pid, kind: h.kind, len: h.commandLine.length, user: h.user }))));

    const failed = await windowsService.runtimeHolders({
      dir: 'C:\\ProgramData\\easy-devops\\runtime',
      powershellPath: 'C:\\Fake\\powershell.exe',
      runFile: async () => bad('CIM access denied'),
    });
    check('a failed query returns { ok:false, error }',
      failed.ok === false && /CIM access denied/.test(failed.error ?? ''),
      JSON.stringify(failed));
  }

  // ── 2. daemon exits within the wait: repair proceeds ─────────────────────
  setGroup('2. daemon holder exits within the wait: repair proceeds');
  {
    const world = await createWorld({ platform, helperControl, windowsService, pkgVersion, name: 'daemon-exits' });
    try {
      let queries = 0;
      world.setRuntimeHolders(async () => {
        queries += 1;
        return {
          ok: true,
          holders: queries === 1 ? [{
            pid: 6101, name: 'node.exe', user: 'DOMAIN\\op',
            commandLine: DAEMON_CMD, kind: 'daemon',
          }] : [],
        };
      });
      const repaired = await world.repair();
      check('repair succeeds once the daemon holder exits',
        repaired.ok === true && fs.readFileSync(path.join(world.runtimeDir, 'node.exe'), 'utf8') === 'new node',
        JSON.stringify({ ok: repaired.ok, reason: repaired.reason, queries }));
      check('the wait logs the Easy DevOps pids once and never taskkills a holder',
        world.logs.includes('  waiting for the Easy DevOps process(es) to exit: 6101')
        && queries >= 2 && world.taskkillCalls().length === 0,
        JSON.stringify({ logs: world.logs.slice(0, 5), taskkill: world.taskkillCalls() }));
    } finally {
      world.cleanup();
    }
  }

  // ── 3. daemon never exits: taskkill that pid only, then repair proceeds ──
  setGroup('3. daemon holder never exits: taskkill /PID /T /F then repair proceeds');
  {
    const world = await createWorld({ platform, helperControl, windowsService, pkgVersion, name: 'daemon-stuck' });
    try {
      let alive = true;
      world.setRuntimeHolders(async () => ({
        ok: true,
        holders: alive ? [{
          pid: 6102, name: 'node.exe', user: 'DOMAIN\\op',
          commandLine: DAEMON_CMD, kind: 'daemon',
        }] : [],
      }));
      world.setTaskkillHook((pid) => { if (pid === 6102) alive = false; });
      const repaired = await world.repair();
      const kills = world.taskkillCalls();
      check('repair succeeds after taskkill stops the daemon holder',
        repaired.ok === true
        && fs.readFileSync(path.join(world.runtimeDir, 'node.exe'), 'utf8') === 'new node',
        JSON.stringify({ ok: repaired.ok, reason: repaired.reason }));
      check('taskkill runs only for that pid with /PID <pid> /T /F and the stop is logged',
        kills.length === 1
        && /taskkill\.exe$/i.test(path.basename(kills[0].file))
        && kills[0].args.join(' ') === '/PID 6102 /T /F'
        && world.logs.includes('  stopped daemon process 6102 that did not exit'),
        JSON.stringify({ kills: kills.map((k) => ({ file: k.file, args: k.args })), logs: world.logs.slice(0, 12) }));
    } finally {
      world.cleanup();
    }
  }

  // ── 4. PM2 holder: never touched, nothing renamed, named with PM2 fix ────
  setGroup('4. PM2 holder stops repair before anything is renamed');
  {
    const world = await createWorld({ platform, helperControl, windowsService, pkgVersion, name: 'pm2-holder' });
    try {
      const holder = {
        pid: 7100, name: 'node.exe', user: 'DOMAIN\\Admin',
        commandLine: 'node.exe C:\\Users\\Admin\\pm2\\lib\\God\\Daemon.js',
        kind: 'pm2',
      };
      world.setRuntimeHolders(async () => ({ ok: true, holders: [holder] }));
      const repaired = await world.repair();
      const reason = repaired.reason ?? '';
      check('repair refuses with ok:false and names pid, name, user and command line',
        repaired.ok === false
        && reason.includes(`the runtime folder ${world.runtimeDir} is still in use, so nothing was changed:`)
        && reason.includes('  pid 7100 node.exe (DOMAIN\\Admin): node.exe C:\\Users\\Admin\\pm2\\lib\\God\\Daemon.js'),
        JSON.stringify({ ok: repaired.ok, reason }));
      check('the message carries the PM2 save/kill/repair/resurrect fix and service status',
        reason.includes(PM2_FIX)
        && /The service is running again\./.test(reason)
        && !/Close the programs above/.test(reason),
        reason);
      check('nothing was renamed or killed and the service was started again',
        fs.existsSync(path.join(world.runtimeDir, 'marker.txt'))
        && fs.readFileSync(path.join(world.runtimeDir, 'node.exe'), 'utf8') === 'old node'
        && !fs.existsSync(world.prevDir)
        && world.taskkillCalls().length === 0
        && world.serviceRunning === true
        && world.runCalls.some((line) => /^sc\.exe start/i.test(line)),
        JSON.stringify({
          marker: fs.existsSync(path.join(world.runtimeDir, 'marker.txt')),
          prev: fs.existsSync(world.prevDir),
          kills: world.taskkillCalls().length,
          running: world.serviceRunning,
        }));
    } finally {
      world.cleanup();
    }
  }

  // ── 5. Other holder: generic fix, never killed ───────────────────────────
  setGroup('5. other holder stops repair with the generic fix');
  {
    const world = await createWorld({ platform, helperControl, windowsService, pkgVersion, name: 'other-holder' });
    try {
      world.setRuntimeHolders(async () => ({
        ok: true,
        holders: [{
          pid: 7200, name: 'some.exe', user: null,
          commandLine: 'some.exe --hold-folder', kind: 'other',
        }],
      }));
      const repaired = await world.repair();
      const reason = repaired.reason ?? '';
      check('the holder is listed with unknown user and the generic fix',
        repaired.ok === false
        && reason.includes('  pid 7200 some.exe (unknown user): some.exe --hold-folder')
        && reason.includes('Close the programs above, then run ezz service repair again.')
        && !/PM2 runs on the Easy DevOps runtime copy/.test(reason)
        && /The service is running again\./.test(reason),
        reason);
      check('an other-kind holder is not killed and the folder was not touched',
        world.taskkillCalls().length === 0
        && fs.existsSync(path.join(world.runtimeDir, 'marker.txt'))
        && !fs.existsSync(world.prevDir)
        && world.serviceRunning === true,
        JSON.stringify({ kills: world.taskkillCalls().length, running: world.serviceRunning }));
    } finally {
      world.cleanup();
    }
  }

  // ── 6. rename EPERM after an empty list: re-query names holders + hint ───
  setGroup('6. rename EPERM after an empty holder list names the re-queried holders');
  {
    const world = await createWorld({ platform, helperControl, windowsService, pkgVersion, name: 'rename-eperm' });
    try {
      let queries = 0;
      world.setRuntimeHolders(async () => {
        queries += 1;
        return {
          ok: true,
          holders: queries === 1 ? [] : [{
            pid: 7300, name: 'node.exe', user: 'DOMAIN\\op',
            commandLine: 'node.exe C:\\tools\\holder.js', kind: 'other',
          }],
        };
      });
      const repaired = await world.repair({
        renameWithRetry: () => {
          const error = new Error('EPERM: operation not permitted, rename');
          error.code = 'EPERM';
          throw error;
        },
      });
      const reason = repaired.reason ?? '';
      check('the old message keeps its prefix and adds the re-queried holder and Resource Monitor hint',
        repaired.ok === false
        && reason.includes('could not set the current runtime copy aside (EPERM), so nothing was changed')
        && reason.includes('  pid 7300 node.exe (DOMAIN\\op): node.exe C:\\tools\\holder.js')
        && reason.includes('If no program is listed: Resource Monitor → CPU → Associated Handles, search for runtime.')
        && reason.includes('; the service is running again.')
        && queries >= 2,
        JSON.stringify({ reason, queries }));
      check('the failed rename left the folder in place and restarted the service',
        fs.existsSync(path.join(world.runtimeDir, 'marker.txt'))
        && !fs.existsSync(world.prevDir)
        && world.serviceRunning === true,
        JSON.stringify({ marker: fs.existsSync(path.join(world.runtimeDir, 'marker.txt')), running: world.serviceRunning }));
    } finally {
      world.cleanup();
    }
  }

  // ── 7. holder query failure: old path continues and repair succeeds ──────
  setGroup('7. a failed holder query never blocks repair (old path)');
  {
    const world = await createWorld({ platform, helperControl, windowsService, pkgVersion, name: 'query-failure' });
    try {
      world.setRuntimeHolders(async () => ({ ok: false, error: 'CIM query failed' }));
      const repaired = await world.repair();
      check('repair proceeds when the diagnostic query fails',
        repaired.ok === true
        && fs.readFileSync(path.join(world.runtimeDir, 'node.exe'), 'utf8') === 'new node'
        && !world.logs.some((line) => /still in use/.test(line)),
        JSON.stringify({ ok: repaired.ok, reason: repaired.reason, logs: world.logs.slice(0, 6) }));
    } finally {
      world.cleanup();
    }
  }

  // ── 8. query failure + rename failure includes the listing error ─────────
  setGroup('8. query failure and a failing rename include "(could not list ...)"');
  {
    const world = await createWorld({ platform, helperControl, windowsService, pkgVersion, name: 'query-failure-rename' });
    try {
      world.setRuntimeHolders(async () => ({ ok: false, error: 'CIM query failed' }));
      const repaired = await world.repair({
        renameWithRetry: () => {
          const error = new Error('EPERM: operation not permitted, rename');
          error.code = 'EPERM';
          throw error;
        },
      });
      const reason = repaired.reason ?? '';
      check('the rename failure names the query error and the Resource Monitor hint',
        repaired.ok === false
        && reason.includes('could not set the current runtime copy aside (EPERM), so nothing was changed')
        && reason.includes('(could not list the processes using the folder: CIM query failed)')
        && reason.includes('If no program is listed: Resource Monitor → CPU → Associated Handles, search for runtime.'),
        reason);
    } finally {
      world.cleanup();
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
