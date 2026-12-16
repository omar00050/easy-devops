/**
 * Tests for Part C of 1.4.11: neutral cwd, the shared detached Windows update
 * worker, package-folder blockers and the EBUSY failure message.
 *
 * Run with:  npm run test:e2e -- update-ebusy
 *
 * npm is never run, no process is killed and no real worker is spawned: every
 * side effect (npm, spawn, pid probe, PowerShell query, dashboard start) is a
 * fake injected through the public entry points.
 */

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
  results.push({ group, label, passed, detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const PACKAGE_FOLDER = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\easy-devops';
const NPM_SOURCE = {
  kind: 'npm',
  root: PACKAGE_FOLDER,
  npmUpdatable: true,
  reason: 'an npm-installed package',
  howToUpdate: [],
};

function serviceStub({ from = '1.4.10', to = '1.4.11' } = {}) {
  const calls = [];
  return {
    calls,
    async status() { calls.push('status'); return { service: { installed: true }, mode: 'personal' }; },
    async stop() { calls.push('stop'); return { ok: true }; },
    async start() { calls.push('start'); return { ok: true }; },
    async waitForDaemon() {
      calls.push('wait');
      return { alive: true, waitedMs: 10, lock: { version: to ?? from } };
    },
    recordedState() { return { nodeExe: null }; },
  };
}

function transactionDeps(overrides = {}) {
  return {
    captureUpdateState: async () => ({ ok: true, root: 'snapshot-root' }),
    restoreUpdateState: async () => ({ ok: true, restored: true }),
    commitUpdateState: async () => ({ ok: true, warnings: [] }),
    runPostUpdate: async (opts) => ({ ok: true, step: 'definition', version: opts.version }),
    ...overrides,
  };
}

// ─── 1. Neutral working directory ───────────────────────────────────────────

async function testNeutralCwd() {
  setGroup('1. neutral cwd on every npm spawn and the detached worker spawn');

  const updater = await import(srcUrl('core/updater.js'));
  const platform = await import(srcUrl('core/platform.js'));
  const workers = await import(srcUrl('core/updateWorker.js'));
  const neutral = platform.neutralCwd();

  const viewCalls = [];
  const viewExec = async (file, args, options) => {
    viewCalls.push({ file, args, options });
    return { success: true, stdout: '1.4.11\n', stderr: '', exitCode: 0 };
  };
  await updater.checkForUpdate({
    deps: { runFile: viewExec, currentVersion: () => '1.4.10' },
  });
  check('npm view runs with cwd neutralCwd()',
    viewCalls.length === 1 && viewCalls[0].options?.cwd === neutral,
    String(viewCalls[0]?.options?.cwd));

  const installCalls = [];
  const installExec = async (file, args, options) => {
    installCalls.push({ file, args, options });
    return { success: true, stdout: 'installed', stderr: '', exitCode: 0 };
  };
  const service = serviceStub({ from: '1.4.10', to: '1.4.11' });
  const result = await updater.performUpdate({
    version: '1.4.11',
    dataDir: scratch('neutral-cwd-install'),
    deps: {
      runFile: installExec,
      service,
      detectInstallSource: () => NPM_SOURCE,
      currentVersion: () => '1.4.10',
      ...transactionDeps(),
    },
  });
  check('the update succeeds with the fake npm', result.ok === true, result.reason ?? '');
  check('npm install runs with cwd neutralCwd()',
    installCalls.length === 1 && installCalls[0].options?.cwd === neutral,
    String(installCalls[0]?.options?.cwd));

  // Spawn options are inspected through an injected spawn; no child starts.
  const spawnCalls = [];
  const dataDir = scratch('neutral-cwd-spawn');
  const spawned = workers.spawnDetachedUpdateWorker({
    runId: 'spawn-cwd-1',
    dataDir,
    from: '1.4.10',
    to: '1.4.11',
    mode: 'cli',
    callerPid: 4242,
    deps: {
      spawn: (file, args, options) => {
        spawnCalls.push({ file, args, options });
        return { pid: 8888, unref() {} };
      },
    },
  });
  check('the worker spawn returns its pid', spawned.spawned === true && spawned.pid === 8888);
  const spawn = spawnCalls[0] ?? {};
  check('the detached worker spawn uses cwd neutralCwd()', spawn.options?.cwd === neutral,
    String(spawn.options?.cwd));
  check('the detached worker is detached, hidden and ignores stdio',
    spawn.options?.detached === true
      && spawn.options?.stdio === 'ignore'
      && spawn.options?.windowsHide === true,
    JSON.stringify({ detached: spawn.options?.detached, stdio: spawn.options?.stdio, hide: spawn.options?.windowsHide }));
  check('the worker argv carries the run id and data directory',
    spawn.args?.[0] === path.join(ROOT, 'src', 'core', 'updateWorker.js')
      && spawn.args?.includes('--run-id') && spawn.args?.includes('spawn-cwd-1')
      && spawn.args?.includes('--data-dir') && spawn.args?.includes(dataDir),
    JSON.stringify(spawn.args));
}

// ─── 2. Detached flow ───────────────────────────────────────────────────────

async function testDetachedFlow() {
  setGroup('2. the detached worker claims, waits, installs, verifies and finishes');

  const workers = await import(srcUrl('core/updateWorker.js'));
  const status = await import(srcUrl('core/updateStatus.js'));
  const platform = await import(srcUrl('core/platform.js'));
  const dataDir = scratch('detached-cli');
  const runId = 'detached-cli-1';
  const calls = { exec: [], post: [], blockers: 0, starts: [] };

  const exec = async (file, args, options) => {
    calls.exec.push({ file, args, options });
    return { success: true, stdout: 'installed', stderr: '', exitCode: 0 };
  };
  const service = {
    async start() { calls.starts.push('start'); return { ok: true }; },
    async waitForDaemon() {
      calls.starts.push('wait');
      return { alive: true, waitedMs: 5, lock: { version: '1.4.11' } };
    },
  };

  const spawned = workers.spawnDetachedUpdateWorker({
    runId,
    dataDir,
    from: '1.4.10',
    to: '1.4.11',
    mode: 'cli',
    callerPid: 424242,
    deps: { spawn: () => ({ pid: 5555, unref() {} }) },
    serviceSteps: true,
    serverNotRegistered: false,
    mechanism: 'startup-supervisor',
    installedMode: 'personal',
    sourceRoot: PACKAGE_FOLDER,
    sourceKind: 'npm',
    transaction: { ok: true, root: null },
  });
  check('the caller writes the handoff record first',
    spawned.spawned === true
      && status.readStatus(dataDir)?.phase === 'handoff'
      && status.readStatus(dataDir)?.workerPid === null
      && status.readStatus(dataDir)?.mode === 'cli');

  let aliveChecks = 0;
  const code = await workers.runUpdateWorker(['--run-id', runId, '--data-dir', dataDir], {
    runFile: exec,
    service,
    detectInstallSource: () => NPM_SOURCE,
    detectPackageFolderHolders: async () => { calls.blockers += 1; return []; },
    loadConfig: () => ({ dashboardPort: 6443 }),
    commitUpdateState: async () => ({ ok: true, warnings: [] }),
    runPostUpdate: async (opts) => {
      calls.post.push(opts);
      return { ok: true, step: 'definition', version: opts.version };
    },
    restoreUpdateState: async () => ({ ok: true, restored: true }),
    isPidAlive: () => { aliveChecks += 1; return aliveChecks < 2; },
    sleep: async () => {},
  });

  const record = status.readStatus(dataDir);
  check('the worker waits for the caller pid to exit', aliveChecks >= 2, String(aliveChecks));
  check('the worker returns success', code === 0, String(code));
  check('the final record is done with from/to and a finish time',
    record?.phase === 'done' && record?.from === '1.4.10' && record?.to === '1.4.11'
      && typeof record?.finishedAt === 'number',
    JSON.stringify(record).slice(0, 160));
  check('the worker ran npm once with the target and neutral cwd',
    calls.exec.length === 1
      && calls.exec[0].args.join(' ').includes('easy-devops@1.4.11')
      && calls.exec[0].options?.cwd === platform.neutralCwd(),
    JSON.stringify(calls.exec[0]?.args));
  check('the worker ran the post-update hand-off and verification',
    calls.post.length === 1 && calls.starts.join(',') === 'start,wait',
    calls.starts.join(' -> '));
  check('the worker checked for package-folder holders before npm',
    calls.blockers === 1, String(calls.blockers));
  check('progress lines were appended to logs/update.log',
    fs.readFileSync(path.join(dataDir, 'logs', 'update.log'), 'utf8')
      .includes('Installing easy-devops@1.4.11...'));

  // Dashboard-mode record restarts the dashboard on the recorded port.
  const dashDir = scratch('detached-dashboard');
  const dashRunId = 'detached-dash-1';
  const dashStarts = [];
  workers.spawnDetachedUpdateWorker({
    runId: dashRunId,
    dataDir: dashDir,
    from: '1.4.10',
    to: '1.4.11',
    mode: 'dashboard',
    callerPid: 424243,
    dashboard: { pid: 1234, port: 7788 },
    dashboardPort: 7788,
    deps: { spawn: () => ({ pid: 6666, unref() {} }) },
    serviceSteps: false,
    serverNotRegistered: false,
    sourceRoot: PACKAGE_FOLDER,
    sourceKind: 'npm',
    transaction: { ok: true, root: null },
  });
  const dashCode = await workers.runUpdateWorker(['--run-id', dashRunId, '--data-dir', dashDir], {
    runFile: async () => ({ success: true, stdout: 'installed', stderr: '', exitCode: 0 }),
    service: {},
    detectInstallSource: () => NPM_SOURCE,
    detectPackageFolderHolders: async () => [],
    loadConfig: () => ({ dashboardPort: 6443 }),
    startDashboard: async (port) => { dashStarts.push(port); return { success: true, pid: 777, port }; },
    isPidAlive: () => false,
    sleep: async () => {},
  });
  const dashRecord = status.readStatus(dashDir);
  check('a dashboard-mode run restarts the dashboard on the recorded port',
    dashCode === 0 && dashStarts.length === 1 && dashStarts[0] === 7788,
    JSON.stringify(dashStarts));
  check('and the record says the dashboard came back on that port',
    dashRecord?.phase === 'done'
      && dashRecord?.dashboardRestarted === true
      && dashRecord?.dashboardPort === 7788,
    JSON.stringify({ phase: dashRecord?.phase, restarted: dashRecord?.dashboardRestarted, port: dashRecord?.dashboardPort }));

  // CLI caller: claimed worker means the CLI returns 0 and never runs npm.
  const cliDir = scratch('detached-cli-caller');
  const cliRunId = 'cli-caller-1';
  const updateMenu = await import(srcUrl('cli/menus/update.js'));
  let prepared = 0;
  let performed = 0;
  const cliCode = await updateMenu.updateCommand({
    yes: true,
    heading: false,
    deps: {
      dataDir: cliDir,
      skipDashboard: true,
      forceDetached: true,
      isServerMode: () => false,
      serverServiceLooksRegistered: () => false,
      checkForUpdate: async () => ({ reachable: true, current: '1.4.10', latest: '1.4.11', updateAvailable: true }),
      detectInstallSource: () => NPM_SOURCE,
      prepareUpdate: async () => {
        prepared += 1;
        return {
          ok: true,
          plan: {
            from: '1.4.10',
            source: NPM_SOURCE,
            serviceSteps: false,
            serverNotRegistered: false,
            mechanism: null,
            installed: { mode: 'personal' },
            transaction: { ok: true, root: null },
            recorded: {},
          },
        };
      },
      performUpdate: async () => { performed += 1; return { ok: true, from: '1.4.10', to: '1.4.11' }; },
      runId: cliRunId,
      workerDeps: {
        spawn: () => {
          status.writeStatus({ phase: 'waiting', workerPid: 7777 }, { dataDir: cliDir });
          return { pid: 7777, unref() {} };
        },
      },
      claimTimeoutMs: 200,
      claimPollMs: 10,
    },
  });
  check('the CLI caller returns 0 after the handoff is claimed',
    cliCode === 0 && prepared === 1, `code=${cliCode} prepared=${prepared}`);
  check('the CLI caller did not run npm/performUpdate in-process', performed === 0, String(performed));
  check('the handoff record still belongs to the detached worker',
    status.readStatus(cliDir)?.phase === 'waiting'
      && status.readStatus(cliDir)?.workerPid === 7777,
    JSON.stringify({ phase: status.readStatus(cliDir)?.phase, pid: status.readStatus(cliDir)?.workerPid }));
}

// ─── 3. Caller fallback when the worker cannot start ────────────────────────

async function testCallerFallback() {
  setGroup('3. a broken worker spawn falls back to the in-process update');

  const workers = await import(srcUrl('core/updateWorker.js'));
  const status = await import(srcUrl('core/updateStatus.js'));
  const updateMenu = await import(srcUrl('cli/menus/update.js'));
  const dataDir = scratch('caller-fallback');
  let performed = 0;
  const code = await updateMenu.updateCommand({
    yes: true,
    heading: false,
    deps: {
      dataDir,
      skipDashboard: true,
      forceDetached: true,
      isServerMode: () => false,
      serverServiceLooksRegistered: () => false,
      checkForUpdate: async () => ({ reachable: true, current: '1.4.10', latest: '1.4.11', updateAvailable: true }),
      detectInstallSource: () => NPM_SOURCE,
      prepareUpdate: async () => ({
        ok: true,
        plan: {
          from: '1.4.10',
          source: NPM_SOURCE,
          serviceSteps: false,
          serverNotRegistered: false,
          mechanism: null,
          installed: { mode: 'personal' },
          transaction: { ok: true, root: null },
          recorded: {},
        },
      }),
      performUpdate: async () => {
        performed += 1;
        return { ok: true, from: '1.4.10', to: '1.4.11', serviceInstalled: false, versionConfirmed: false };
      },
      runId: 'fallback-cli-1',
      workerDeps: {
        spawn: () => { throw new Error('spawn failed'); },
      },
      claimTimeoutMs: 50,
      claimPollMs: 5,
    },
  });
  check('a spawn error falls back to the in-process update and succeeds',
    code === 0 && performed === 1, `code=${code} performed=${performed}`);
  check('no handoff record is left behind for the in-process fallback',
    status.readStatus(dataDir) === null, JSON.stringify(status.readStatus(dataDir)));
  check('the worker module is reachable for the caller handoff',
    typeof workers.spawnDetachedUpdateWorker === 'function');
}

// ─── 4. Worker pre-npm fallback ─────────────────────────────────────────────

async function testWorkerPreNpmFallback() {
  setGroup('4. a worker failure before npm runs the in-process path itself');

  const workers = await import(srcUrl('core/updateWorker.js'));
  const status = await import(srcUrl('core/updateStatus.js'));

  // Missing npm-cli.js.
  const dirMissing = scratch('worker-missing-npm');
  const runIdMissing = 'missing-npm-1';
  workers.spawnDetachedUpdateWorker({
    runId: runIdMissing,
    dataDir: dirMissing,
    from: '1.4.10',
    to: '1.4.11',
    mode: 'cli',
    callerPid: 424244,
    deps: { spawn: () => ({ pid: 9001, unref() {} }) },
    serviceSteps: false,
    serverNotRegistered: false,
    sourceRoot: PACKAGE_FOLDER,
    sourceKind: 'npm',
    transaction: { ok: true, root: null },
  });
  const fallbackCalls = [];
  const codeMissing = await workers.runUpdateWorker(['--run-id', runIdMissing, '--data-dir', dirMissing], {
    performUpdate: async (opts) => {
      fallbackCalls.push(opts);
      return { ok: true, from: '1.4.10', to: '1.4.11', serviceInstalled: false, versionConfirmed: false };
    },
    findNpmCli: () => null,
    loadConfig: () => ({ dashboardPort: 6443 }),
    detectInstallSource: () => NPM_SOURCE,
    detectPackageFolderHolders: async () => [],
    service: {},
    isPidAlive: () => false,
    sleep: async () => {},
  });
  check('missing npm-cli.js falls back to performUpdate and succeeds',
    codeMissing === 0 && fallbackCalls.length === 1 && fallbackCalls[0].version === '1.4.11',
    `code=${codeMissing} calls=${fallbackCalls.length}`);
  check('the fallback is logged as such',
    fs.readFileSync(path.join(dirMissing, 'logs', 'update.log'), 'utf8')
      .includes('fell back to the in-process updater'));
  check('the record is finished as done after the fallback',
    status.readStatus(dirMissing)?.phase === 'done',
    status.readStatus(dirMissing)?.phase);

  // Record read error.
  const dirRead = scratch('worker-read-error');
  const readCalls = [];
  const codeRead = await workers.runUpdateWorker(['--run-id', 'read-error-1', '--data-dir', dirRead], {
    readStatus: () => { throw new Error('simulated record read error'); },
    performUpdate: async (opts) => {
      readCalls.push(opts);
      return { ok: true, from: '1.4.10', to: '1.4.11', serviceInstalled: false, versionConfirmed: false };
    },
    loadConfig: () => ({ dashboardPort: 6443 }),
    detectInstallSource: () => NPM_SOURCE,
    detectPackageFolderHolders: async () => [],
    service: {},
    isPidAlive: () => false,
    sleep: async () => {},
  });
  check('an unreadable record falls back to performUpdate and succeeds',
    codeRead === 0 && readCalls.length === 1,
    `code=${codeRead} calls=${readCalls.length}`);
  check('the read-error fallback is logged',
    fs.readFileSync(path.join(dirRead, 'logs', 'update.log'), 'utf8')
      .includes('fell back to the in-process updater'));
}

// ─── 5. Package-folder holders ──────────────────────────────────────────────

async function testPackageFolderHolders() {
  setGroup('5. detectPackageFolderHolders lists PM2 and other holders without killing');

  const blockers = await import(srcUrl('core/updateBlockers.js'));
  const processes = [
    {
      pid: 101,
      name: 'node.exe',
      commandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\pm2\\Daemon.js',
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      cwd: PACKAGE_FOLDER,
      modules: ['C:\\Program Files\\nodejs\\node.exe'],
    },
    {
      pid: 202,
      name: 'node.exe',
      commandLine: 'node app.js',
      executable: path.join(PACKAGE_FOLDER, 'node_modules', 'helper.exe'),
      cwd: 'C:\\Users\\me\\project',
      modules: ['C:\\Windows\\System32\\ntdll.dll'],
    },
    {
      pid: 203,
      name: 'node.exe',
      commandLine: 'node other.js',
      executable: 'C:\\Program Files\\nodejs\\node.exe',
      cwd: 'C:\\Users\\me\\project',
      modules: [path.join(PACKAGE_FOLDER, 'node_modules', 'native.node')],
    },
    {
      pid: 303,
      name: 'cmd.exe',
      commandLine: 'cmd.exe',
      executable: 'C:\\Windows\\System32\\cmd.exe',
      cwd: 'C:\\Windows',
      modules: ['C:\\Windows\\System32\\cmd.exe'],
    },
    {
      pid: process.pid,
      name: 'node.exe',
      commandLine: 'node test',
      executable: process.execPath,
      cwd: PACKAGE_FOLDER,
      modules: [],
    },
  ];

  let kills = 0;
  const realKill = process.kill;
  let runners = 0;
  let holders;
  process.kill = () => { kills += 1; };
  try {
    holders = await blockers.detectPackageFolderHolders({
      packageFolder: PACKAGE_FOLDER,
      deps: {
        query: JSON.stringify(processes),
        runFile: async () => { runners += 1; return { success: true, stdout: '[]' }; },
      },
    });
  } finally {
    process.kill = realKill;
  }

  const pm2 = holders.find((entry) => entry.pid === 101);
  const exe = holders.find((entry) => entry.pid === 202);
  const mod = holders.find((entry) => entry.pid === 203);
  check('the PM2 daemon whose cwd is the package folder is listed',
    Boolean(pm2) && pm2.reasons.includes('cwd'),
    JSON.stringify(pm2));
  check('its fix is the PM2 command with the restart note',
    pm2?.fix.includes('cd C:\\ && pm2 save && pm2 update')
      && pm2?.fix.includes('apps restart for a few seconds'),
    pm2?.fix);
  check('a process whose executable is inside the folder is listed',
    Boolean(exe) && exe.reasons.includes('executable')
      && exe.fix === 'Close this process (node.exe, pid 202) and retry.',
    JSON.stringify(exe));
  check('a process with a loaded module inside the folder is listed',
    Boolean(mod) && mod.reasons.includes('module'), JSON.stringify(mod));
  check('an unrelated process is excluded', !holders.some((entry) => entry.pid === 303));
  check('the worker\'s own pid is excluded', !holders.some((entry) => entry.pid === process.pid));
  check('no process is killed and no query runner is spawned',
    kills === 0 && runners === 0, `kills=${kills} runners=${runners}`);
}

// ─── 6. EBUSY failure message ──────────────────────────────────────────────

async function testEbusyMessage() {
  setGroup('6. EBUSY failure says nothing changed when the copy is intact');

  const updater = await import(srcUrl('core/updater.js'));
  const ebusyResult = {
    success: false,
    stdout: '',
    stderr: 'npm ERR! code EBUSY\nnpm ERR! errno -4082\nnpm ERR! EBUSY: resource busy or locked, rename ...',
    exitCode: 1,
  };
  const pm2Holder = {
    pid: 101,
    name: 'node.exe',
    commandLine: 'node ... pm2 Daemon.js',
    executable: 'C:\\Program Files\\nodejs\\node.exe',
    cwd: PACKAGE_FOLDER,
    reasons: ['cwd'],
    fix: 'cd C:\\ && pm2 save && pm2 update (apps restart for a few seconds)',
  };

  const oldInstalls = [];
  const npm = async (file, args) => {
    const command = [file, ...args].join(' ');
    if (command.includes('easy-devops@1.4.11')) return ebusyResult;
    if (command.includes('easy-devops@1.4.10')) oldInstalls.push(command);
    return { success: true, stdout: 'installed', stderr: '', exitCode: 0 };
  };
  const service = serviceStub({ from: '1.4.10', to: '1.4.10' });
  const dataDir = scratch('ebusy-unchanged');
  const result = await updater.performUpdate({
    version: '1.4.11',
    dataDir,
    deps: {
      runFile: npm,
      service,
      detectInstallSource: () => NPM_SOURCE,
      currentVersion: () => '1.4.10',
      npmInstalledVersionOnDisk: async () => '1.4.10',
      detectPackageFolderHolders: async () => [pm2Holder],
      ...transactionDeps(),
    },
  });

  const message = [result.reason, ...(result.lines ?? [])].join('\n');
  check('the failed install is reported as unchanged', result.ok === false && result.unchanged === true,
    String(result.unchanged));
  check('it says nothing changed and the package is intact',
    message.includes('Nothing changed: easy-devops@1.4.10 is intact.'), message.slice(0, 240));
  check('it reports the service state',
    /The service is running again/i.test(message), message.slice(0, 240));
  check('it gives the manual steps for the target and repair',
    message.includes('npm install -g easy-devops@1.4.11')
      && /ezz service repair/.test(message)
      && message.includes(path.join(dataDir, 'logs', 'update.log')),
    message.slice(0, 400));
  check('it includes the blocking process list and PM2 fix',
    result.blockingProcesses?.length === 1
      && message.includes('Blocking processes:')
      && message.includes('cd C:\\ && pm2 save && pm2 update')
      && message.includes('apps restart for a few seconds'),
    message.slice(0, 400));
  check('it never advises reinstalling the old version',
    !message.includes('Next: npm install -g easy-devops@1.4.10'),
    result.next);
  check('it did not re-run npm for the intact old version', oldInstalls.length === 0,
    oldInstalls.join(' | '));

  // A genuinely partial change still advises reinstalling the old version.
  const partialNpm = async (file, args) => {
    const command = [file, ...args].join(' ');
    if (command.includes('easy-devops@1.4.11')) return ebusyResult;
    if (command.includes('easy-devops@1.4.10')) {
      return { success: false, stdout: '', stderr: 'permission denied', exitCode: 1 };
    }
    return { success: true, stdout: 'installed', stderr: '', exitCode: 0 };
  };
  const partial = await updater.performUpdate({
    version: '1.4.11',
    dataDir: scratch('ebusy-partial'),
    deps: {
      runFile: partialNpm,
      service: serviceStub({ from: '1.4.10', to: '1.4.10' }),
      detectInstallSource: () => NPM_SOURCE,
      currentVersion: () => '1.4.10',
      npmInstalledVersionOnDisk: async () => '1.4.11',
      detectPackageFolderHolders: async () => [pm2Holder],
      ...transactionDeps(),
    },
  });
  check('a partial-change failure still advises reinstalling the old version',
    partial.ok === false
      && partial.reinstallFailed === true
      && /Next: npm install -g easy-devops@1\.4\.10/.test(partial.reason),
    partial.reason);
  check('and it does not claim nothing changed',
    !/is intact/.test([partial.reason, ...(partial.lines ?? [])].join('\n')));
}

// ─── 7. reportFinishedUpdate ────────────────────────────────────────────────

async function testReportFinishedUpdate() {
  setGroup('7. reportFinishedUpdate prints once and persists cliReportedAt');

  const workers = await import(srcUrl('core/updateWorker.js'));
  const status = await import(srcUrl('core/updateStatus.js'));
  const dataDir = scratch('report-finished');
  const logPath = path.join(dataDir, 'logs', 'update.log');
  status.writeStatus({
    id: 'cli-done-1',
    phase: 'done',
    mode: 'cli',
    from: '1.4.10',
    to: '1.4.11',
    logPath,
    startedAt: Date.now() - 1000,
    finishedAt: Date.now(),
  }, { dataDir, replace: true });

  let first = '';
  const printed = workers.reportFinishedUpdate({ dataDir, write: (text) => { first += text; } });
  check('the first call prints the summary once', printed === true, String(printed));
  check('the summary names from/to, success and the log path',
    first.includes('1.4.10') && first.includes('1.4.11')
      && /succeeded/i.test(first) && first.includes(logPath),
    first.replace(/\n/g, ' | '));
  check('cliReportedAt is persisted in the record',
    typeof status.readStatus(dataDir)?.cliReportedAt === 'number',
    String(status.readStatus(dataDir)?.cliReportedAt));

  let second = '';
  const again = workers.reportFinishedUpdate({ dataDir, write: (text) => { second += text; } });
  check('the second call is silent', again === false && second === '',
    `returned=${again} printed=${JSON.stringify(second)}`);
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  process.stdout.write('\nUpdate EBUSY: neutral cwd, detached worker, blockers\n');
  process.stdout.write(`data dir: ${TEST_DATA_DIR}\n`);

  await testNeutralCwd();
  await testDetachedFlow();
  await testCallerFallback();
  await testWorkerPreNpmFallback();
  await testPackageFolderHolders();
  await testEbusyMessage();
  await testReportFinishedUpdate();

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
