/**
 * e2e/helper-boot-1418.test.mjs
 *
 * 1.4.18 lane L1 "helper pm2": the operator helper's pm2 environment
 * (operator PM2_HOME + replaceEnv), operator Node selection, daemon-pipe
 * breakaway hidden-console path, resurrect false-success, elevated daemon,
 * collectInfo additions, status.pm2/bootRestore, and boot restore with its own
 * marker, verification, retry and no pm2 save.
 *
 * Everything is fake: injected exec/fs checks, fake host, temp dirs under the
 * suite data dir. Never touches the real PM2 pipe/daemon, a real task, ACL or
 * data directory.
 *
 * Run with:  node e2e/run.mjs helper-boot-1418
 */

// MUST be the first static import (see e2e/run.mjs preflight).
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const TEST_VERSION = '1.4.18';
const OP_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

const results = [];
let group = '';
function setGroup(name) { group = name; process.stdout.write(`\n── ${name}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function skip(label, why) {
  results.push({ group, label, passed: true, skipped: true });
  process.stdout.write(`   SKIP  ${label}  — ${why}\n`);
}

let scratchCounter = 0;
function scratch(name) {
  scratchCounter += 1;
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'helper-boot-1418', `${scratchCounter}-${name}`);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
const bad = (stderr = '') => ({ success: false, stdout: '', stderr, exitCode: 1 });

const ELEVATED_MESSAGE = 'The PM2 daemon was started from an elevated (Administrator) window, so the operator helper cannot reach it.';
const ELEVATED_FIX = 'In that elevated window run pm2 save and then pm2 kill; then run pm2 resurrect from a normal (not elevated) window. The helper starts PM2 non-elevated itself after a reboot.';
const RUNTIME_WARNING = "[operator-helper] pm2: no Node found on the operator's PATH; PM2 runs on the service runtime copy (the runtime folder stays in use while PM2 runs)";
const BREAKAWAY_DENIED_LOG = "[operator-helper] pm2: Windows did not let PM2 leave the helper task's job; ending the helper task may stop PM2";
const behavior1417 = {
  pm2Env: false,
  hiddenBreakaway: false,
  resurrectFalseSuccess: false,
  bootOwnMarkerNoSave: false,
};

function parseWrites(writes) {
  const frames = [];
  for (const chunk of writes) {
    for (const line of String(chunk).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try { frames.push(JSON.parse(trimmed)); } catch { frames.push({ raw: trimmed }); }
    }
  }
  return frames;
}
function messagesTo(writes, connId) {
  return parseWrites(writes)
    .filter((f) => f.conn === connId && typeof f.line === 'string')
    .map((f) => { try { return JSON.parse(f.line); } catch { return { raw: f.line }; } });
}
function readLog(paths) {
  try { return fs.readFileSync(paths.logPath, 'utf8'); } catch { return ''; }
}
function readStatus(paths) {
  try { return JSON.parse(fs.readFileSync(paths.statusPath, 'utf8')); } catch { return null; }
}
function countOccurrences(text, needle) {
  if (!needle) return 0;
  return String(text).split(needle).length - 1;
}

async function main() {
  process.stdout.write('\n1.4.18 helper pm2 + boot restore\n');
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const runMod = await import(srcUrl('core/helper/run.js'));
  const stepEnv = await import(srcUrl('core/helper/stepEnvironment.js'));
  const platform = await import(srcUrl('core/platform.js'));
  const neutral = platform.neutralCwd();

  // ── 1. operatorPm2Environment ──────────────────────────────────────────────
  setGroup('1. operatorPm2Environment: PM2_HOME wins else USERPROFILE\\.pm2');
  {
    const base = { USERPROFILE: 'C:\\Users\\Operator', Path: 'C:\\Windows\\System32', HOME: 'C:\\Users\\Operator' };
    const fromProfile = stepEnv.operatorPm2Environment(base);
    const envKey = Object.keys(fromProfile.env).find((k) => k.toLowerCase() === 'pm2_home');
    check('without PM2_HOME it sets PM2_HOME to USERPROFILE\\.pm2 on a copy',
      fromProfile.pm2Home === 'C:\\Users\\Operator\\.pm2'
      && envKey !== undefined && fromProfile.env[envKey] === 'C:\\Users\\Operator\\.pm2'
      && fromProfile.env.Path === 'C:\\Windows\\System32'
      && base.PM2_HOME === undefined && fromProfile.env !== base,
      JSON.stringify(fromProfile));

    const fromRegistry = stepEnv.operatorPm2Environment({
      USERPROFILE: 'C:\\Users\\Operator',
      PM2_HOME: 'D:\\custom\\pm2-home',
      Path: 'C:\\Windows\\System32',
    });
    check('an existing non-empty PM2_HOME from the collected environment wins',
      fromRegistry.pm2Home === 'D:\\custom\\pm2-home'
      && Object.entries(fromRegistry.env).filter(([k]) => k.toLowerCase() === 'pm2_home').length === 1
      && fromRegistry.env.PM2_HOME === 'D:\\custom\\pm2-home');

    const lower = stepEnv.operatorPm2Environment({ USERPROFILE: 'C:\\Users\\Operator', pm2_home: 'D:\\lower\\pm2' });
    check('PM2_HOME is case-insensitive and stays one key',
      lower.pm2Home === 'D:\\lower\\pm2'
      && Object.entries(lower.env).filter(([k]) => k.toLowerCase() === 'pm2_home').length === 1
      && Object.values(lower.env).includes('D:\\lower\\pm2'),
      JSON.stringify(lower.env));

    const emptyValue = stepEnv.operatorPm2Environment({ USERPROFILE: 'C:\\Users\\Operator', PM2_HOME: '   ' });
    check('an empty PM2_HOME falls back to the profile folder',
      emptyValue.pm2Home === 'C:\\Users\\Operator\\.pm2');

    const s4u = stepEnv.operatorPm2Environment({ USERPROFILE: 'C:\\Users\\Operator' });
    check('an S4U-like env without HOMEDRIVE/HOMEPATH/HOME still gets PM2_HOME',
      !('HOMEDRIVE' in s4u.env) && !('HOMEPATH' in s4u.env) && !('HOME' in s4u.env)
      && s4u.env.PM2_HOME === 'C:\\Users\\Operator\\.pm2',
      JSON.stringify(s4u.env));
  }

  // ── harness ────────────────────────────────────────────────────────────────
  let caseNo = 0;
  function createHarness({
    label,
    wherePath = 'C:\\fake\\pm2.cmd',
    pm2PipeExists = false,
    stepBaseEnv = {},
    deps = {},
    isServerMode = () => false,
    start = true,
  } = {}) {
    caseNo += 1;
    const dataDir = scratch(`ctx-${caseNo}-${label}`);
    const paths = runMod.operatorHelperPaths(dataDir);
    fs.mkdirSync(paths.dir, { recursive: true });
    const keyHex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(paths.keyPath, `${keyHex}\n`);
    fs.writeFileSync(paths.scriptPath, `# EASY_DEVOPS_PIPE_HOST_VERSION: ${TEST_VERSION}\n# fake pipe host\n`);
    const writes = [];
    const execCalls = [];
    const hiddenPayloads = [];
    const handlerRef = { current: null };
    const pm2BaseEnv = {
      PM2_HOME: path.join(dataDir, 'pm2-home'),
      USERPROFILE: path.join(dataDir, 'operator-home'),
      Path: '',
      ...stepBaseEnv,
    };
    const exec = async (file, args = [], options = {}) => {
      execCalls.push({ file, args: [...args], options });
      if (typeof options.input === 'string') {
        let payload = null;
        try { payload = JSON.parse(options.input); } catch { payload = null; }
        const entry = { file, args: [...args], options, payload };
        hiddenPayloads.push(entry);
        if (typeof handlerRef.current === 'function') {
          const custom = await handlerRef.current(file, args, options, payload);
          if (custom !== undefined && custom !== null) return custom;
        }
        return { success: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (path.basename(String(file)).toLowerCase() === 'where.exe') {
        return ok(`${wherePath}\r\n`);
      }
      if (typeof handlerRef.current === 'function') {
        const custom = await handlerRef.current(file, args, options, null);
        if (custom !== undefined && custom !== null) return custom;
      }
      return ok('');
    };
    const depsAll = {
      dataDir,
      version: TEST_VERSION,
      operator: { sid: OP_SID, name: 'TEST\\op', user: 'op' },
      serviceAccount: 'NT AUTHORITY\\SYSTEM',
      serviceIdentity: {
        supported: true,
        ok: true,
        account: 'NT AUTHORITY\\SYSTEM',
        sid: 'S-1-5-18',
        source: 'query',
        configuredAccount: 'NT SERVICE\\EasyDevOps',
        configuredSid: 'S-1-5-80-1-2-3-4-5',
        virtualAccountSid: 'S-1-5-80-1-2-3-4-5',
        serviceSids: ['S-1-5-18', 'S-1-5-80-1-2-3-4-5'],
      },
      serviceProcesses: async () => ({ ok: true, servicePid: 1, daemonPids: [4242] }),
      spawnHost: () => ({
        write: (text) => { writes.push(String(text)); return true; },
        kill: () => {},
        pid: 4321,
        exited: new Promise(() => {}),
      }),
      exec,
      powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      heartbeatMs: 0,
      identityCheckMs: 0,
      isServerMode,
      pm2PipeExists,
      stepBaseEnv: pm2BaseEnv,
      ...deps,
    };
    const helper = runMod.createOperatorHelper({ deps: depsAll });
    return {
      helper,
      paths,
      dataDir,
      keyHex,
      writes,
      execCalls,
      hiddenPayloads,
      stepBaseEnv: pm2BaseEnv,
      setHandler: (fn) => { handlerRef.current = fn; },
      start: () => helper.start(),
      stop: () => helper.stop(),
    };
  }

  async function emit(ctx, obj) {
    await ctx.helper.handleHostLine(JSON.stringify(obj));
  }
  async function authService(ctx) {
    await emit(ctx, { conn: 1, event: 'connected', role: 'service' });
    const hello = messagesTo(ctx.writes, 1).find((m) => m.type === 'hello');
    const nonceS = protocol.generateNonce();
    await emit(ctx, {
      conn: 1,
      line: JSON.stringify({
        type: 'auth',
        version: TEST_VERSION,
        nonceS,
        proof: protocol.clientProof(ctx.keyHex, hello.nonceH, nonceS, TEST_VERSION),
      }),
    });
  }
  async function execVia(ctx, id, cmd, argv, extra = {}) {
    await emit(ctx, { conn: 1, line: JSON.stringify({ type: 'exec', id, cmd, argv, ...extra }) });
    return messagesTo(ctx.writes, 1).filter((m) => m.type === 'result' && m.id === id).pop();
  }
  async function infoVia(ctx, id) {
    await emit(ctx, { conn: 1, line: JSON.stringify({ type: 'info', id }) });
    return messagesTo(ctx.writes, 1).filter((m) => m.type === 'info' && m.id === id).pop();
  }

  // ── 2. pm2 environment, node selection and logs ────────────────────────────
  setGroup('2. pm2 commands: operator env + replaceEnv, Node selection, one summary log');
  {
    const baseDir = scratch('pm2-dir-fixture');
    const pm2Dir = path.join(baseDir, 'npm');
    fs.mkdirSync(pm2Dir, { recursive: true });
    const pm2Cmd = path.join(pm2Dir, 'pm2.cmd');
    const besideNode = path.join(pm2Dir, 'node.exe');
    const pm2Js = path.join(pm2Dir, 'node_modules', 'pm2', 'bin', 'pm2');
    fs.writeFileSync(pm2Cmd, '@echo off\r\n');
    fs.writeFileSync(besideNode, 'node fixture');

    const customHome = path.join(baseDir, 'custom-pm2-home');
    const ctx = createHarness({
      label: 'pm2-dir',
      wherePath: pm2Cmd,
      pm2PipeExists: true,
      stepBaseEnv: {
        PM2_HOME: customHome,
        Path: path.join(baseDir, 'other-bin'),
        SECRET_SHOULD_NOT_LOG: 'top-secret-value',
      },
      deps: { execPath: path.join(baseDir, 'runtime', 'node.exe') },
    });
    await ctx.start();
    await authService(ctx);
    ctx.setHandler(async () => ok('[]'));
    const first = await execVia(ctx, 'p1', 'pm2', ['jlist'], {
      env: { GIT_TERMINAL_PROMPT: '0', EVIL_NAME: 'x' },
    });
    const second = await execVia(ctx, 'p2', 'pm2', ['--version']);
    const plainCalls = ctx.execCalls.filter((c) => path.basename(String(c.file)).toLowerCase() !== 'where.exe');
    const pm2Call = plainCalls.find((c) => c.args.includes('jlist'));
    behavior1417.pm2Env = pm2Call?.options.replaceEnv === true && pm2Call.options.env?.PM2_HOME === customHome;
    check('a pm2 command runs the operator Node beside pm2.cmd with [pm2Js, ...argv], replaceEnv and PM2_HOME',
      first?.ok === true && second?.ok === true
      && pm2Call?.file === besideNode
      && JSON.stringify(pm2Call.args) === JSON.stringify([pm2Js, 'jlist'])
      && pm2Call.options.replaceEnv === true
      && pm2Call.options.env?.PM2_HOME === customHome
      && pm2Call.options.env?.GIT_TERMINAL_PROMPT === '0'
      && pm2Call.options.env?.EVIL_NAME === undefined,
      JSON.stringify({ file: pm2Call?.file, args: pm2Call?.args, env: pm2Call?.options?.env }));
    const logText = readLog(ctx.paths);
    check('the pm2 summary is logged once with PM2_HOME and node source, never other env values',
      countOccurrences(logText, `[operator-helper] pm2: PM2_HOME=${customHome}, node=${besideNode} (pm2-dir)`) === 1
      && !logText.includes('top-secret-value')
      && readStatus(ctx.paths)?.pm2?.home === customHome
      && readStatus(ctx.paths)?.pm2?.node === besideNode
      && readStatus(ctx.paths)?.pm2?.nodeSource === 'pm2-dir'
      && readStatus(ctx.paths)?.pm2?.breakaway === null
      && readStatus(ctx.paths)?.pm2?.elevated === false,
      logText.slice(-400));
    await ctx.stop();

    // PATH Node, skipping the runtime dir and stripping quotes.
    const runtimeDir = path.join(baseDir, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const runtimeNode = path.join(runtimeDir, 'node.exe');
    fs.writeFileSync(runtimeNode, 'runtime node');
    const pathNodeDir = path.join(baseDir, 'operator-node');
    fs.mkdirSync(pathNodeDir, { recursive: true });
    const pathNode = path.join(pathNodeDir, 'node.exe');
    fs.writeFileSync(pathNode, 'operator node');
    const noNodeDir = path.join(baseDir, 'npm-no-node');
    fs.mkdirSync(noNodeDir, { recursive: true });
    const whereNoNode = path.join(noNodeDir, 'pm2.cmd');
    fs.writeFileSync(whereNoNode, '@echo off\r\n');
    const ctxPath = createHarness({
      label: 'path-node',
      wherePath: whereNoNode,
      pm2PipeExists: true,
      stepBaseEnv: {
        PM2_HOME: path.join(baseDir, 'path-home'),
        Path: `"${runtimeDir}";"${pathNodeDir}";relative\\dir`,
      },
      deps: { execPath: runtimeNode },
    });
    await ctxPath.start();
    await authService(ctxPath);
    ctxPath.setHandler(async () => ok('6.0.14\n'));
    await execVia(ctxPath, 'path-1', 'pm2', ['--version']);
    const pathCall = ctxPath.execCalls.find((c) => path.basename(String(c.file)).toLowerCase() !== 'where.exe');
    check('without node beside pm2 the first PATH node.exe outside the runtime dir is used',
      pathCall?.file === pathNode
      && readStatus(ctxPath.paths)?.pm2?.node === pathNode
      && readStatus(ctxPath.paths)?.pm2?.nodeSource === 'path'
      && readLog(ctxPath.paths).includes(`node=${pathNode} (path)`),
      JSON.stringify({ file: pathCall?.file, source: readStatus(ctxPath.paths)?.pm2?.nodeSource }));
    await ctxPath.stop();

    // Runtime fallback, logged once.
    const ctxRuntime = createHarness({
      label: 'runtime-node',
      wherePath: whereNoNode,
      pm2PipeExists: true,
      stepBaseEnv: {
        PM2_HOME: path.join(baseDir, 'runtime-home'),
        Path: runtimeDir,
      },
      deps: { execPath: runtimeNode },
    });
    await ctxRuntime.start();
    await authService(ctxRuntime);
    ctxRuntime.setHandler(async () => ok('6.0.14\n'));
    await execVia(ctxRuntime, 'rt-1', 'pm2', ['--version']);
    await execVia(ctxRuntime, 'rt-2', 'pm2', ['--version']);
    const runtimeLog = readLog(ctxRuntime.paths);
    check('with no operator Node the runtime Node is used, warned once, and reported as runtime',
      readStatus(ctxRuntime.paths)?.pm2?.node === runtimeNode
      && readStatus(ctxRuntime.paths)?.pm2?.nodeSource === 'runtime'
      && countOccurrences(runtimeLog, RUNTIME_WARNING) === 1
      && runtimeLog.includes(`node=${runtimeNode} (runtime)`),
      runtimeLog.slice(-500));
    await ctxRuntime.stop();

    // deps.pm2Context override.
    const ctxOverride = createHarness({
      label: 'pm2-context-override',
      wherePath: whereNoNode,
      pm2PipeExists: true,
      stepBaseEnv: { PM2_HOME: path.join(baseDir, 'ignored-home'), Path: '' },
      deps: {
        pm2Context: {
          env: { PM2_HOME: 'C:\\override\\pm2', PATH: 'C:\\override\\bin' },
          pm2Home: 'C:\\override\\pm2',
          node: 'C:\\override\\node.exe',
          nodeSource: 'override',
        },
      },
    });
    await ctxOverride.start();
    await authService(ctxOverride);
    ctxOverride.setHandler(async () => ok('[]'));
    await execVia(ctxOverride, 'ov-1', 'pm2', ['jlist']);
    const overrideCall = ctxOverride.execCalls.find((c) => path.basename(String(c.file)).toLowerCase() !== 'where.exe');
    check('deps.pm2Context overrides env, node and pm2Home for tests',
      overrideCall?.file === 'C:\\override\\node.exe'
      && overrideCall.options.env?.PM2_HOME === 'C:\\override\\pm2'
      && overrideCall.options.replaceEnv === true);
    await ctxOverride.stop();
  }

  // ── 3. daemon pipe probe, breakaway hidden console, denied marker ──────────
  setGroup('3. pipe probe: absent -> hidden console breakaway without killTree; present -> plain');
  {
    const baseDir = scratch('pipe-fixture');
    const noNodeDir = path.join(baseDir, 'npm');
    fs.mkdirSync(noNodeDir, { recursive: true });
    const wherePath = path.join(noNodeDir, 'pm2.cmd');
    fs.writeFileSync(wherePath, '@echo off\r\n');
    const pm2Js = path.join(noNodeDir, 'node_modules', 'pm2', 'bin', 'pm2');
    const runtimeNode = path.join(baseDir, 'runtime', 'node.exe');

    const ctxAbsent = createHarness({
      label: 'pipe-absent',
      wherePath,
      pm2PipeExists: false,
      stepBaseEnv: { PM2_HOME: path.join(baseDir, 'absent-home'), Path: '' },
      deps: { execPath: runtimeNode },
    });
    await ctxAbsent.start();
    await authService(ctxAbsent);
    ctxAbsent.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      if (typeof options.onData === 'function') options.onData('hidden jlist output\n', 'stdout');
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const absentReply = await execVia(ctxAbsent, 'abs-1', 'pm2', ['jlist']);
    const hidden = ctxAbsent.hiddenPayloads[0];
    behavior1417.hiddenBreakaway = hidden?.options?.killTree === false && hidden?.payload?.breakaway === true;
    check('with no daemon pipe pm2 goes through the hidden-console runner with breakaway:true and killTree:false',
      absentReply?.ok === true
      && ctxAbsent.hiddenPayloads.length === 1
      && hidden.file === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      && hidden.options.killTree === false
      && hidden.options.output === 'stream'
      && hidden.payload?.breakaway === true
      && hidden.payload?.file === runtimeNode
      && JSON.stringify(hidden.payload?.args) === JSON.stringify([pm2Js, 'jlist'])
      && hidden.payload?.cwd === neutral
      && hidden.payload?.env?.PM2_HOME === path.join(baseDir, 'absent-home')
      && String(absentReply?.stdout ?? '').includes('hidden jlist output'),
      JSON.stringify({ options: { killTree: hidden?.options?.killTree, output: hidden?.options?.output }, payload: hidden?.payload }));
    await ctxAbsent.stop();

    const ctxPresent = createHarness({
      label: 'pipe-present',
      wherePath,
      pm2PipeExists: true,
      stepBaseEnv: { PM2_HOME: path.join(baseDir, 'present-home'), Path: '' },
      deps: { execPath: runtimeNode },
    });
    await ctxPresent.start();
    await authService(ctxPresent);
    ctxPresent.setHandler(async () => ok('[]'));
    const presentReply = await execVia(ctxPresent, 'pres-1', 'pm2', ['jlist']);
    const plain = ctxPresent.execCalls.find((c) => path.basename(String(c.file)).toLowerCase() !== 'where.exe');
    check('with the daemon pipe present pm2 uses the plain runInvocation path',
      presentReply?.ok === true
      && ctxPresent.hiddenPayloads.length === 0
      && plain?.file === runtimeNode
      && JSON.stringify(plain.args) === JSON.stringify([pm2Js, 'jlist'])
      && plain.options.replaceEnv === true
      && plain.options.env?.PM2_HOME === path.join(baseDir, 'present-home'),
      JSON.stringify({ file: plain?.file, args: plain?.args }));
    await ctxPresent.stop();

    // EZ_BREAKAWAY=denied marker: stripped, recorded and logged once.
    const ctxDenied = createHarness({
      label: 'breakaway-denied',
      wherePath,
      pm2PipeExists: false,
      stepBaseEnv: { PM2_HOME: path.join(baseDir, 'denied-home'), Path: '' },
      deps: { execPath: runtimeNode },
    });
    await ctxDenied.start();
    await authService(ctxDenied);
    ctxDenied.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      if (typeof options.onData === 'function') {
        options.onData('EZ_BREAKAWAY=denied\n', 'stderr');
        options.onData('it ran\n', 'stdout');
      }
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const deniedReply = await execVia(ctxDenied, 'deny-1', 'pm2', ['jlist']);
    await execVia(ctxDenied, 'deny-2', 'pm2', ['--version']);
    const deniedLog = readLog(ctxDenied.paths);
    check('EZ_BREAKAWAY=denied is stripped from stderr, recorded and logged once',
      deniedReply?.ok === true
      && !String(deniedReply?.stderr ?? '').includes('EZ_BREAKAWAY')
      && String(deniedReply?.stderr ?? '').trim() === ''
      && readStatus(ctxDenied.paths)?.pm2?.breakaway === 'denied'
      && countOccurrences(deniedLog, BREAKAWAY_DENIED_LOG) === 1,
      JSON.stringify({ stderr: deniedReply?.stderr, status: readStatus(ctxDenied.paths)?.pm2 }));
    await ctxDenied.stop();

    const ctxOkBreak = createHarness({
      label: 'breakaway-ok',
      wherePath,
      pm2PipeExists: false,
      stepBaseEnv: { PM2_HOME: path.join(baseDir, 'ok-home'), Path: '' },
      deps: { execPath: runtimeNode },
    });
    await ctxOkBreak.start();
    await authService(ctxOkBreak);
    ctxOkBreak.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      if (typeof options.onData === 'function') options.onData('ok\n', 'stdout');
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    await execVia(ctxOkBreak, 'ok-1', 'pm2', ['jlist']);
    check('without the marker breakaway is recorded as ok and no denied line is logged',
      readStatus(ctxOkBreak.paths)?.pm2?.breakaway === 'ok'
      && !readLog(ctxOkBreak.paths).includes(BREAKAWAY_DENIED_LOG));
    await ctxOkBreak.stop();

    // Steps keep killTree:true and no breakaway field.
    const ctxStep = createHarness({
      label: 'step-hidden-console',
      wherePath,
      pm2PipeExists: false,
      stepBaseEnv: { PM2_HOME: path.join(baseDir, 'step-home'), Path: '' },
      deps: { execPath: runtimeNode },
    });
    const release = scratch('step-release');
    fs.mkdirSync(path.join(release, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(release, 'scripts', 'step.ps1'), 'Write-Output ok\n');
    await ctxStep.start();
    await authService(ctxStep);
    ctxStep.setHandler(async (file, args, options, payload) => {
      if (options.input && payload && payload.file) {
        if (typeof options.onData === 'function') options.onData('step ok\n', 'stdout');
        return { success: true, exitCode: 0, stdout: '', stderr: '' };
      }
      return undefined;
    });
    const stepReply = await execVia(ctxStep, 'step-1', 'powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\\step.ps1',
    ], { stepDir: release });
    const stepHidden = ctxStep.hiddenPayloads[ctxStep.hiddenPayloads.length - 1];
    check('a step still uses the hidden-console runner with killTree:true and no breakaway field',
      stepReply?.ok === true
      && stepHidden?.options?.killTree === true
      && stepHidden?.payload?.breakaway === undefined
      && stepHidden?.payload?.cwd === release
      && String(stepReply?.stdout ?? '').includes('step ok'),
      JSON.stringify({ killTree: stepHidden?.options?.killTree, payload: stepHidden?.payload }));
    await ctxStep.stop();
  }

  // ── 4. resurrect false success, elevated daemon, no auto save ──────────────
  setGroup('4. resurrect false success, elevated daemon, resurrect never auto-saves');
  {
    const baseDir = scratch('resurrect-fixture');
    const pm2Dir = path.join(baseDir, 'npm');
    fs.mkdirSync(pm2Dir, { recursive: true });
    const wherePath = path.join(pm2Dir, 'pm2.cmd');
    fs.writeFileSync(wherePath, '@echo off\r\n');
    const pm2Js = path.join(pm2Dir, 'node_modules', 'pm2', 'bin', 'pm2');
    const pm2Home = path.join(baseDir, 'pm2-home');

    const ctx = createHarness({
      label: 'resurrect-false-success',
      wherePath,
      pm2PipeExists: true,
      stepBaseEnv: { PM2_HOME: pm2Home, Path: '' },
      deps: { execPath: process.execPath },
    });
    await ctx.start();
    await authService(ctx);
    ctx.setHandler(async (file, args) => {
      const sub = args[1];
      if (sub === 'resurrect') {
        return ok("[PM2] Resurrecting\n[PM2] No processes saved; DUMP file doesn't exist\n");
      }
      return ok('');
    });
    const falseSuccess = await execVia(ctx, 'res-1', 'pm2', ['resurrect']);
    const saveCallsAfterFailure = ctx.execCalls.filter((c) => c.args.includes('save')).length;
    behavior1417.resurrectFalseSuccess = falseSuccess?.ok === false && falseSuccess?.code === 'command_failed'
      && saveCallsAfterFailure === 0;
    check('pm2 resurrect "No processes saved" with exit 0 is a failure naming dump.pm2 in PM2_HOME',
      falseSuccess?.ok === false
      && falseSuccess?.code === 'command_failed'
      && String(falseSuccess?.stderr ?? '').includes(`pm2 resurrect found no dump.pm2 in ${pm2Home}`)
      && saveCallsAfterFailure === 0,
      JSON.stringify(falseSuccess));

    ctx.setHandler(async (file, args) => {
      const sub = args[1];
      if (sub === 'resurrect') return ok('[PM2] Resurrecting all processes\n');
      return ok('[]');
    });
    const goodResurrect = await execVia(ctx, 'res-2', 'pm2', ['resurrect']);
    check('a successful resurrect is not followed by pm2 save (resurrect is not in MUTATING_PM2)',
      goodResurrect?.ok === true
      && !ctx.execCalls.some((c) => c.args.length === 2 && c.args[1] === 'save'),
      JSON.stringify(ctx.execCalls.filter((c) => c.args[1] === 'save').map((c) => c.args)));

    ctx.setHandler(async (file, args) => {
      if (args[1] === 'jlist') {
        return {
          success: false,
          stdout: '',
          stderr: 'Error: connect EPERM \\\\.\\pipe\\rpc.sock\n',
          exitCode: 1,
        };
      }
      return ok('');
    });
    const elevated = await execVia(ctx, 'elev-1', 'pm2', ['jlist']);
    check('connect EPERM on rpc.sock replies pm2_elevated with the contract message and fix',
      elevated?.ok === false
      && elevated?.code === 'pm2_elevated'
      && elevated?.stderr === `${ELEVATED_MESSAGE} ${ELEVATED_FIX}`
      && readStatus(ctx.paths)?.pm2?.elevated === true,
      JSON.stringify(elevated));

    ctx.setHandler(async (file, args) => ok('6.0.14\n'));
    const recovered = await execVia(ctx, 'elev-2', 'pm2', ['--version']);
    check('a later successful pm2 call clears status.pm2.elevated',
      recovered?.ok === true && recovered?.code === 'ok'
      && readStatus(ctx.paths)?.pm2?.elevated === false);
    await ctx.stop();
  }

  // ── 5. collectInfo fields ──────────────────────────────────────────────────
  setGroup('5. collectInfo: pm2Home/node/nodeSource/dumpApps and pipe-or-pid daemonRunning');
  {
    const baseDir = scratch('info-fixture');
    const pm2Home = path.join(baseDir, 'pm2home');
    fs.mkdirSync(pm2Home, { recursive: true });
    fs.writeFileSync(path.join(pm2Home, 'dump.pm2'), JSON.stringify([
      { name: 'alpha' }, { name: 'alpha' }, { name: 'beta' },
    ]));
    fs.writeFileSync(path.join(pm2Home, 'pm2.pid'), '0\n');
    const wherePath = path.join(baseDir, 'pm2.cmd');
    const ctx = createHarness({
      label: 'info-fields',
      wherePath,
      pm2PipeExists: false,
      stepBaseEnv: { PM2_HOME: pm2Home, USERPROFILE: path.join(baseDir, 'op-home'), Path: '' },
      deps: { execPath: process.execPath },
    });
    await ctx.start();
    await authService(ctx);
    const info1 = await infoVia(ctx, 'i1');
    check('info adds pm2Home/node/nodeSource/dumpApps with unique dump names and pid fallback',
      info1?.pm2?.pm2Home === pm2Home
      && info1?.pm2?.node === process.execPath
      && info1?.pm2?.nodeSource === 'runtime'
      && JSON.stringify(info1?.pm2?.dumpApps) === JSON.stringify(['alpha', 'beta'])
      && info1?.pm2?.dumpExists === true
      && info1?.pm2?.daemonRunning === false,
      JSON.stringify(info1?.pm2));

    fs.writeFileSync(path.join(pm2Home, 'pm2.pid'), '1234\n');
    fs.writeFileSync(path.join(pm2Home, 'dump.pm2'), 'not json');
    const info2 = await infoVia(ctx, 'i2');
    check('a non-empty pid file makes daemonRunning true and a broken dump parses as []',
      info2?.pm2?.daemonRunning === true
      && JSON.stringify(info2?.pm2?.dumpApps) === JSON.stringify([]),
      JSON.stringify(info2?.pm2));
    await ctx.stop();

    const pipeCtx = createHarness({
      label: 'info-pipe',
      wherePath,
      pm2PipeExists: true,
      stepBaseEnv: { PM2_HOME: pm2Home, Path: '' },
      deps: { execPath: process.execPath },
    });
    await pipeCtx.start();
    await authService(pipeCtx);
    const info3 = await infoVia(pipeCtx, 'i3');
    check('the daemon pipe existing makes daemonRunning true even with no pid file',
      info3?.pm2?.daemonRunning === true);
    await pipeCtx.stop();
  }

  // ── 6. boot restore ────────────────────────────────────────────────────────
  setGroup('6. boot restore: own marker, decision line, verification, retry, no save');
  function makeBootCtx(label, {
    dumpNames = [],
    pm2Home,
    deps = {},
    stepBaseEnv = {},
  } = {}) {
    const dataDir = scratch(`boot-${label}`);
    const home = pm2Home ?? path.join(dataDir, 'pm2home');
    fs.mkdirSync(home, { recursive: true });
    if (dumpNames !== null) {
      fs.writeFileSync(path.join(home, 'dump.pm2'), JSON.stringify(dumpNames.map((name) => ({ name }))));
    }
    const whereDir = scratch(`boot-where-${label}`);
    const wherePath = path.join(whereDir, 'pm2.cmd');
    fs.writeFileSync(wherePath, '@echo off\r\n');
    const ctx = createHarness({
      label: `boot-${label}`,
      wherePath,
      pm2PipeExists: false,
      start: false,
      stepBaseEnv: { PM2_HOME: home, USERPROFILE: path.join(dataDir, 'op-home'), Path: '', ...stepBaseEnv },
      deps: {
        isServerMode: () => true,
        now: () => 1_800_000_000_000,
        uptimeMs: 60_000,
        bootRetryDelayMs: 0,
        execPath: process.execPath,
        ...deps,
      },
    });
    return { ctx, dataDir, home, wherePath };
  }

  {
    const names = Array.from({ length: 20 }, (_, i) => `app-${String(i + 1).padStart(2, '0')}`);
    const { ctx, dataDir, home } = makeBootCtx('twenty', { dumpNames: names });
    const sentinel = path.join(dataDir, 'pm2-boot-marker.json');
    fs.writeFileSync(sentinel, 'data-dir-marker-untouched');
    const outCalls = [];
    ctx.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      const sub = payload.args[1];
      outCalls.push(sub);
      if (typeof options.onData === 'function') {
        if (sub === 'resurrect') options.onData('[PM2] Resurrecting\n', 'stdout');
        else if (sub === 'jlist') {
          options.onData(`${JSON.stringify(names.map((name) => ({ name, pm2_env: { status: 'online' } })))}\n`, 'stdout');
        }
      }
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const result = await ctx.helper.runBootRestoreOnce();
    const logText = readLog(ctx.paths);
    const dumpPath = path.join(home, 'dump.pm2');
    const expectedDecision = `[operator-helper] boot restore: first start since boot=yes (first daemon start since the server booted), PM2 daemon running=no, dump=${dumpPath} (20 apps), setting=on, PM2_HOME=${home}`;
    const ownMarker = path.join(ctx.paths.dir, 'pm2-boot-marker.json');
    const status = readStatus(ctx.paths);
    behavior1417.bootOwnMarkerNoSave = fs.existsSync(ownMarker)
      && fs.readFileSync(sentinel, 'utf8') === 'data-dir-marker-untouched'
      && !outCalls.includes('save');
    check('boot restore uses operator-helper/pm2-boot-marker.json and leaves the data-dir marker untouched',
      fs.existsSync(ownMarker)
      && JSON.parse(fs.readFileSync(ownMarker, 'utf8')).bootTime === 1_800_000_000_000 - 60_000
      && fs.readFileSync(sentinel, 'utf8') === 'data-dir-marker-untouched',
      ownMarker);
    check('the one decision line carries the real gate/daemon/dump/apps/setting/PM2_HOME values',
      countOccurrences(logText, expectedDecision) === 1
      && countOccurrences(logText, 'boot restore: first start since boot=') === 1,
      logText.slice(0, 600));
    check('20 of 20 online succeeds with one resurrect+jlist and no pm2 save',
      result.action === 'resurrected' && result.ok === true && result.reason === 'pm2 resurrect succeeded'
      && result.expected === 20 && result.online === 20
      && JSON.stringify(result.missing) === JSON.stringify([])
      && result.attempts === 1
      && result.final === true
      && result.gate?.firstStart === true
      && result.daemonWasRunning === false
      && result.dumpPath === dumpPath
      && result.pm2Home === home
      && JSON.stringify(outCalls) === JSON.stringify(['resurrect', 'jlist'])
      && !outCalls.includes('save')
      && logText.includes('[operator-helper] boot restore: 20 of 20 apps online'),
      JSON.stringify({ result, outCalls }));
    check('status.json records bootRestore and pm2 fields',
      status?.bootRestore?.action === 'resurrected'
      && status?.bootRestore?.ok === true
      && status?.bootRestore?.final === true
      && status?.bootRestore?.expected === 20
      && status?.bootRestore?.online === 20
      && status?.bootRestore?.pm2Home === home
      && status?.pm2?.home === home
      && status?.pm2?.node === process.execPath
      && status?.pm2?.nodeSource === 'runtime'
      && status?.pm2?.breakaway === 'ok',
      JSON.stringify({ bootRestore: status?.bootRestore, pm2: status?.pm2 }));
  }

  {
    const { ctx } = makeBootCtx('zero-online', {
      dumpNames: ['alpha', 'beta'],
      deps: { bootStartGate: () => ({ firstStart: true, reason: 'first start' }) },
    });
    let resurrectCount = 0;
    let jlistCount = 0;
    const calls = [];
    ctx.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      const sub = payload.args[1];
      calls.push(sub);
      if (sub === 'resurrect') resurrectCount += 1;
      if (sub === 'jlist') jlistCount += 1;
      if (typeof options.onData === 'function' && sub === 'jlist') options.onData('[]\n', 'stdout');
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const result = await ctx.helper.runBootRestoreOnce();
    const logText = readLog(ctx.paths);
    check('0 online retries resurrect once, stays 0 and records failure with the missing names',
      result.action === 'failed' && result.ok === false
      && result.expected === 2 && result.online === 0
      && JSON.stringify(result.missing) === JSON.stringify(['alpha', 'beta'])
      && result.attempts === 2
      && resurrectCount === 2 && jlistCount === 2
      && !calls.includes('save')
      && logText.includes('[operator-helper] boot restore: 0 of 2 apps online')
      && logText.includes('[operator-helper] boot restore: not online: alpha, beta')
      && logText.includes('[operator-helper] boot restore: 0 of 2 apps online (after retry)')
      && logText.includes('[operator-helper] boot restore: not online: alpha, beta (after retry)')
      && readStatus(ctx.paths)?.bootRestore?.action === 'failed'
      && readStatus(ctx.paths)?.bootRestore?.ok === false,
      JSON.stringify({ result, calls }));
  }

  {
    const { ctx } = makeBootCtx('partial-retry', {
      dumpNames: ['alpha', 'beta'],
      deps: { bootStartGate: () => ({ firstStart: true, reason: 'first start' }) },
    });
    let jlistCount = 0;
    const calls = [];
    ctx.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      const sub = payload.args[1];
      calls.push(sub);
      if (typeof options.onData === 'function' && sub === 'jlist') {
        jlistCount += 1;
        const list = jlistCount === 1
          ? [{ name: 'alpha', pm2_env: { status: 'online' } }]
          : [{ name: 'alpha', pm2_env: { status: 'online' } }, { name: 'beta', pm2_env: { status: 'online' } }];
        options.onData(`${JSON.stringify(list)}\n`, 'stdout');
      }
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const result = await ctx.helper.runBootRestoreOnce();
    const logText = readLog(ctx.paths);
    check('a partial first jlist retries resurrect+jlist and succeeds when all apps are online',
      result.action === 'resurrected' && result.ok === true
      && result.expected === 2 && result.online === 2
      && JSON.stringify(result.missing) === JSON.stringify([])
      && result.attempts === 2
      && JSON.stringify(calls) === JSON.stringify(['resurrect', 'jlist', 'resurrect', 'jlist'])
      && logText.includes('[operator-helper] boot restore: 1 of 2 apps online')
      && logText.includes('[operator-helper] boot restore: not online: beta')
      && logText.includes('[operator-helper] boot restore: 2 of 2 apps online (after retry)'),
      JSON.stringify({ result, calls }));
  }

  {
    const { ctx, dataDir } = makeBootCtx('setting-off', {
      dumpNames: ['alpha'],
      deps: { bootRestoreEnabled: () => false },
    });
    const calls = [];
    ctx.setHandler(async (file, args, options, payload) => {
      if (payload) calls.push(payload.args[1]);
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const result = await ctx.helper.runBootRestoreOnce();
    const logText = readLog(ctx.paths);
    const ownMarker = path.join(ctx.paths.dir, 'pm2-boot-marker.json');
    check('setting off still calls the gate, records the boot marker and skips with ok:true',
      result.action === 'skipped' && result.ok === true
      && /turned off/.test(result.reason ?? '')
      && fs.existsSync(ownMarker)
      && fs.existsSync(path.join(dataDir, 'pm2-boot-marker.json')) === false
      && logText.includes('setting=off')
      && logText.includes('boot restore: skipped because turned off')
      && calls.length === 0,
      JSON.stringify({ result, calls }));
  }

  {
    const { ctx, home } = makeBootCtx('daemon-running', {
      dumpNames: ['alpha'],
      deps: { bootStartGate: () => ({ firstStart: true, reason: 'first start' }) },
    });
    fs.writeFileSync(path.join(home, 'pm2.pid'), '9999\n');
    const calls = [];
    ctx.setHandler(async (file, args, options, payload) => {
      if (payload) calls.push(payload.args[1]);
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const result = await ctx.helper.runBootRestoreOnce();
    const logText = readLog(ctx.paths);
    check('a running PM2 daemon skips boot restore and the decision line says running=yes',
      result.action === 'skipped' && result.ok === true
      && result.daemonWasRunning === true
      && /already running/.test(result.reason ?? '')
      && logText.includes('PM2 daemon running=yes')
      && logText.includes('boot restore: skipped because the PM2 daemon is already running')
      && calls.length === 0,
      JSON.stringify({ result, calls }));
  }

  {
    const { ctx } = makeBootCtx('missing-cap', {
      dumpNames: Array.from({ length: 55 }, (_, i) => `m${i + 1}`),
      deps: { bootStartGate: () => ({ firstStart: true, reason: 'first start' }) },
    });
    ctx.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      if (payload.args[1] === 'jlist' && typeof options.onData === 'function') options.onData('[]\n', 'stdout');
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const result = await ctx.helper.runBootRestoreOnce();
    const logText = readLog(ctx.paths);
    const notOnlineLine = logText.split(/\r?\n/).find((line) => line.includes('boot restore: not online:')) ?? '';
    check('missing app names are capped at 50 in the record and log',
      result.action === 'failed' && result.missing.length === 50
      && result.expected === 55
      && notOnlineLine.split(': ').slice(1).join(': ').split(', ').length <= 51,
      JSON.stringify({ missing: result.missing.length, lineLen: notOnlineLine.length }));
  }

  {
    const { ctx } = makeBootCtx('elevated-boot', {
      dumpNames: ['alpha'],
      deps: { bootStartGate: () => ({ firstStart: true, reason: 'first start' }) },
    });
    ctx.setHandler(async (file, args, options, payload) => {
      if (!payload) return undefined;
      if (payload.args[1] === 'resurrect' && typeof options.onData === 'function') {
        options.onData('Error: connect EPERM \\\\.\\pipe\\rpc.sock\n', 'stderr');
      }
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const result = await ctx.helper.runBootRestoreOnce();
    check('an elevated daemon during boot restore is recorded as failed ok:false',
      result.action === 'failed' && result.ok === false
      && /elevated/.test(result.reason ?? '')
      && readStatus(ctx.paths)?.pm2?.elevated === true
      && readStatus(ctx.paths)?.bootRestore?.ok === false,
      JSON.stringify({ result, pm2: readStatus(ctx.paths)?.pm2 }));
  }

  // ── 7. hidden-console.ps1 source + 1.4.17 behaviour summary ───────────────
  setGroup('6b. dump.pm2 is never shrunk: no save after an incomplete restore, backups before every save');
  {
    // A partial and a zero resurrect: dump.pm2 must stay byte for byte, no save, no backup.
    for (const [label, onlineNames] of [['partial', ['app-1', 'app-2']], ['zero', []]]) {
      const dumpNames = ['app-1', 'app-2', 'app-3', 'app-4', 'app-5'];
      const { ctx, home } = makeBootCtx(`dump-safe-${label}`, {
        dumpNames,
        deps: { bootStartGate: () => ({ firstStart: true, reason: 'first start' }) },
      });
      const dumpPath = path.join(home, 'dump.pm2');
      const before = fs.readFileSync(dumpPath);
      const calls = [];
      ctx.setHandler(async (file, args, options, payload) => {
        if (!payload) return undefined;
        const sub = payload.args[1];
        calls.push(sub);
        if (sub === 'jlist' && typeof options.onData === 'function') {
          options.onData(`${JSON.stringify(onlineNames.map((name) => ({ name, pm2_env: { status: 'online' } })))}\n`, 'stdout');
        }
        return { success: true, exitCode: 0, stdout: '', stderr: '' };
      });
      const result = await ctx.helper.runBootRestoreOnce();
      const after = fs.readFileSync(dumpPath);
      const backups = fs.readdirSync(home).filter((name) => name.endsWith('.bak'));
      check(`${label} resurrect (${onlineNames.length} of 5 online after the retry) leaves dump.pm2 byte for byte, runs no pm2 save and writes no backup`,
        result.ok === false && result.action === 'failed'
        && Buffer.compare(before, after) === 0
        && !calls.includes('save')
        && backups.length === 0,
        JSON.stringify({ action: result.action, online: result.online, calls, backups }));
    }

    // After an incomplete boot restore, a later mutating command must not auto-save.
    const baseDir = scratch('dump-safe-after-boot');
    const pm2Home = path.join(baseDir, 'pm2-home');
    fs.mkdirSync(pm2Home, { recursive: true });
    const dumpPath = path.join(pm2Home, 'dump.pm2');
    fs.writeFileSync(dumpPath, JSON.stringify(['a', 'b', 'c'].map((name) => ({ name }))));
    const wherePath = path.join(baseDir, 'pm2.cmd');
    fs.writeFileSync(wherePath, '@echo off\r\n');
    let daemonUp = false;
    const ctx = createHarness({
      label: 'dump-safe-after-boot',
      wherePath,
      pm2PipeExists: () => daemonUp,
      isServerMode: () => true,
      stepBaseEnv: { PM2_HOME: pm2Home, Path: '' },
      deps: {
        execPath: process.execPath,
        bootStartGate: () => ({ firstStart: true, reason: 'first start' }),
        bootRetryDelayMs: 0,
      },
    });
    ctx.setHandler(async (file, args, options, payload) => {
      const sub = payload ? payload.args[1] : args[1];
      if (sub === 'resurrect') { daemonUp = true; return ok('[PM2] Resurrecting\n'); }
      if (sub === 'jlist') return ok(JSON.stringify(daemonUp ? [{ name: 'a', pm2_env: { status: 'online' } }] : []));
      return ok('');
    });
    await ctx.start();
    await ctx.helper.bootRestorePromise;
    await authService(ctx);
    const before = fs.readFileSync(dumpPath);
    const restarted = await execVia(ctx, 'restart-after-partial', 'pm2', ['restart', 'a']);
    const saves = ctx.execCalls.filter((c) => c.args.includes('save')).length;
    check('after an incomplete boot restore (1 of 3), a Hub restart succeeds but does not auto-save, dump.pm2 unchanged, the log says why',
      restarted?.ok === true
      && saves === 0
      && Buffer.compare(before, fs.readFileSync(dumpPath)) === 0
      && readLog(ctx.paths).includes('pm2 save after pm2 restart skipped: the boot restore was incomplete (1 of 3 apps online)'),
      JSON.stringify({ restarted: restarted?.ok, saves }));

    // An explicit save backs dump.pm2 up first and keeps the newest five copies;
    // PM2's own dump.pm2.bak is never touched.
    fs.writeFileSync(path.join(pm2Home, 'dump.pm2.bak'), 'pm2-own-backup');
    for (let i = 0; i < 7; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await execVia(ctx, `save-${i}`, 'pm2', ['save']);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    const ours = fs.readdirSync(pm2Home).filter((name) => /^dump\.pm2\.\d{4}-.*Z\.bak$/.test(name)).sort();
    const newest = ours.length ? fs.readFileSync(path.join(pm2Home, ours[ours.length - 1]), 'utf8') : '';
    check('every pm2 save first copies dump.pm2 to dump.pm2.<timestamp>.bak; only the newest 5 are kept; PM2\'s dump.pm2.bak untouched',
      ours.length === 5
      && newest === before.toString('utf8')
      && fs.readFileSync(path.join(pm2Home, 'dump.pm2.bak'), 'utf8') === 'pm2-own-backup',
      JSON.stringify(ours));

    // A backup that cannot be written refuses the save.
    const roHome = path.join(baseDir, 'pm2-home-missing-dir-for-backup');
    const refuseCtx = createHarness({
      label: 'dump-safe-refuse',
      wherePath,
      pm2PipeExists: true,
      stepBaseEnv: { PM2_HOME: roHome, Path: '' },
      deps: {
        execPath: process.execPath,
        fsApi: {
          ...fs,
          statSync: (p, ...rest) => (String(p) === path.join(roHome, 'dump.pm2')
            ? { isFile: () => true, size: 10 }
            : fs.statSync(p, ...rest)),
        },
        copyFile: () => { const e = new Error('denied'); e.code = 'EACCES'; throw e; },
      },
    });
    await refuseCtx.start();
    await authService(refuseCtx);
    refuseCtx.setHandler(async () => ok(''));
    const refused = await execVia(refuseCtx, 'save-refused', 'pm2', ['save']);
    check('a dump.pm2 backup that fails refuses the save (nothing is run, the saved list is unchanged)',
      refused?.ok === false
      && String(refused?.stderr ?? '').includes('dump.pm2 could not be backed up first (EACCES)')
      && refuseCtx.execCalls.filter((c) => c.args.includes('save')).length === 0,
      JSON.stringify(refused));
  }

  setGroup('7. hidden-console.ps1 breakaway and 1.4.17 behaviour checks');
  {
    const script = fs.readFileSync(path.join(ROOT, 'src', 'core', 'helper', 'hidden-console.ps1'), 'utf8');
    check('hidden-console.ps1 stays ASCII and accepts optional breakaway with CREATE_BREAKAWAY_FROM_JOB',
      /^[\x00-\x7F]*$/.test(script)
      && /\$cfg\.breakaway/.test(script)
      && /0x01000000/.test(script)
      && /CREATE_BREAKAWAY_FROM_JOB/.test(script));
    check('a breakaway access-denied retries once without it and reports EZ_BREAKAWAY=denied on stderr',
      /EZ_BREAKAWAY=denied/.test(script)
      && /firstError\s*!=\s*5/.test(script)
      && /flags\s*&=\s*~CREATE_BREAKAWAY_FROM_JOB/.test(script));
    check('PM2 mode isolates the CLI handles (handle list + temp-file output), step mode is unchanged',
      /PROC_THREAD_ATTRIBUTE_HANDLE_LIST/.test(script)
      && /FILE_FLAG_DELETE_ON_CLOSE|0x04000000/.test(script)
      && /RunIsolated/.test(script)
      && /\[EzHiddenConsole\.Runner2\]::Run\(\$file/.test(script));

    // REAL run (Windows): a child that leaves a detached grandchild running,
    // like `pm2 resurrect` leaves the PM2 daemon. Through PM2 mode the runner
    // must return promptly with the child's output; the step mode would wait for
    // the grandchild (measured 21.8 s for a 20 s grandchild, past its timeout).
    if (process.platform === 'win32') {
      const { runFile } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'shell.js')).href);
      const { windowsPowerShellPath } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'platform.js')).href);
      const code = "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{detached:true,stdio:'ignore',windowsHide:true});c.unref();console.log('GRANDCHILD='+c.pid)";
      const payload = { file: process.execPath, args: ['-e', code], cwd: os.tmpdir(), env: { ...process.env }, breakaway: true };
      let streamed = '';
      const started = Date.now();
      const result = await runFile(windowsPowerShellPath(), [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(ROOT, 'src', 'core', 'helper', 'hidden-console.ps1'),
      ], { timeout: 15_000, input: JSON.stringify(payload), output: 'stream', onData: (text) => { streamed += text; } });
      const elapsed = Date.now() - started;
      const match = /GRANDCHILD=(\d+)/.exec(streamed);
      const grandchild = match ? Number(match[1]) : 0;
      let alive = false;
      try { process.kill(grandchild, 0); alive = grandchild > 0; } catch { alive = false; }
      check('REAL: PM2 mode returns while a detached grandchild lives on, with the child output intact',
        result.success === true && elapsed < 10_000 && grandchild > 0 && alive,
        `elapsed=${elapsed}ms success=${result.success} out=${JSON.stringify(streamed.trim().slice(-120))} grandchildAlive=${alive}`);
      if (grandchild > 0) { try { process.kill(grandchild); } catch { /* already gone */ } }
    } else {
      skip('REAL: PM2 mode returns while a detached grandchild lives on, with the child output intact', 'Windows only');
    }
    check('1.4.17 behaviour: pm2 env/replaceEnv, hidden breakaway, resurrect false-success and own boot marker without save all fail on the old helper',
      Object.values(behavior1417).every(Boolean),
      JSON.stringify(behavior1417));
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(1);
});
