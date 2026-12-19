/**
 * e2e/helper-steps-1416.test.mjs
 *
 * 1.4.16: Windows Server deploy steps through the operator helper.
 *   - allow-list additions: powershell -File / cmd /c script files inside the
 *     release, and refusals (.., absolute, other drives, shell operators);
 *   - step script path containment (lexical + real path), no escape;
 *   - operator full environment + app env merging, essentials, expansion;
 *   - hidden-console step runner timeout kills the child tree; stdin is NUL;
 *   - deploy engine: every step gets app env + stepDir through the helper and
 *     direct mode; script-file steps run; refusals name the step and command;
 *     failed steps show command + exit code + last output lines; full output in
 *     the log; build step logs memory; .env option writes before steps and is
 *     restricted to the app account (POSIX/Windows), never logged.
 *
 * Run with: node e2e/run.mjs helper-steps-1416
 */

// MUST be the first static import.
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
function setGroup(name) { group = name; process.stdout.write(`\n── ${name}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

let scratchCounter = 0;
function scratch(name) {
  scratchCounter += 1;
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'helper-steps-1416', `${scratchCounter}-${name}`);
  assertInsideTestDataDir(dir, `create ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

const okResult = (stdout = '') => ({
  success: true, stdout, stderr: '', exitCode: 0, command: '', truncated: { stdout: 0, stderr: 0 },
});
const badResult = (stderr = '', exitCode = 1) => ({
  success: false, stdout: '', stderr, exitCode, command: '', truncated: { stdout: 0, stderr: 0 },
});

async function main() {
  process.stdout.write('\n1.4.16 helper steps\n');
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const stepScript = await import(srcUrl('core/helper/stepScript.js'));
  const stepEnvMod = await import(srcUrl('core/helper/stepEnvironment.js'));
  const runMod = await import(srcUrl('core/helper/run.js'));
  const execMod = await import(srcUrl('core/helper/exec.js'));
  const envFileMod = await import(srcUrl('core/deploy/envFile.js'));

  // ── 1. parseSimpleCommand / validateHelperCommand: script forms ───────────
  setGroup('1. allow-list: powershell -File and cmd /c script steps');
  {
    const parse = protocol.parseSimpleCommand;
    const ps1 = parse('powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1');
    check('powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1 parses',
      ps1.ok === true && ps1.cmd === 'powershell'
      && JSON.stringify(ps1.argv) === JSON.stringify(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/install.ps1']),
      JSON.stringify(ps1));
    const ps2 = parse('powershell.exe -noprofile -noninteractive -executionpolicy bypass -file ".\\scripts\\build.ps1" -Mode fast --out dist');
    check('optional -NonInteractive, .exe, case-insensitive flags and args are canonicalized',
      ps2.ok === true && ps2.cmd === 'powershell'
      && JSON.stringify(ps2.argv) === JSON.stringify(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', '.\\scripts\\build.ps1', '-Mode', 'fast', '--out', 'dist']),
      JSON.stringify(ps2));
    check('validateHelperCommand accepts the canonical powershell form',
      protocol.validateHelperCommand({ cmd: 'powershell', argv: ps1.argv }).ok === true
      && protocol.validateHelperCommand({ cmd: 'powershell', argv: ps2.argv }).ok === true);
    const cmd1 = parse('cmd /c scripts\\activate.bat');
    check('cmd /c scripts\\activate.bat parses', cmd1.ok === true && cmd1.cmd === 'cmd'
      && JSON.stringify(cmd1.argv) === JSON.stringify(['/c', 'scripts\\activate.bat']), JSON.stringify(cmd1));
    const cmd2 = parse('CMD.EXE /C scripts/run.cmd --flag value');
    check('cmd.exe /C with a .cmd script and args parses', cmd2.ok === true
      && JSON.stringify(cmd2.argv) === JSON.stringify(['/c', 'scripts/run.cmd', '--flag', 'value']), JSON.stringify(cmd2));
    check('validateHelperCommand accepts the canonical cmd form',
      protocol.validateHelperCommand({ cmd: 'cmd', argv: cmd1.argv }).ok === true);

    const refused = [
      ['powershell -File ..\\evil.ps1', 'parent path'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File C:\\evil.ps1', 'absolute windows path'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File /evil.ps1', 'absolute posix path'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File D:\\other\\x.ps1', 'other drive'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File scripts/x.exe', 'wrong extension'],
      ['powershell -NoProfile -File scripts/x.ps1', 'missing ExecutionPolicy Bypass'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File "scripts/x.ps1" && echo hi', 'shell &&'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File scripts/x.ps1 | out-file x', 'shell pipe'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File scripts/x.ps1 > out.txt', 'redirection'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File scripts/x.ps1 $(whoami)', 'substitution'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -File scripts/x.ps1 `whoami`', 'backtick'],
      ['powershell -NoProfile -ExecutionPolicy Bypass -Command whoami', 'not -File'],
      ['cmd /c ..\\evil.bat', 'cmd parent path'],
      ['cmd /c C:\\evil.bat', 'cmd absolute path'],
      ['cmd /c \\\\server\\share\\x.bat', 'cmd UNC path'],
      ['cmd /c scripts/x.exe', 'cmd wrong extension'],
      ['cmd /c scripts/x.bat && echo hi', 'cmd &&'],
      ['cmd /c scripts/x.bat > out.txt', 'cmd redirect'],
      ['cmd /c scripts/x.bat %SECRET%', 'cmd variable expansion'],
      ['cmd /c scripts/x.bat ^& echo hi', 'cmd caret'],
      ['cmd /s /c scripts/x.bat', 'cmd extra flag'],
      ['cmd /c', 'cmd without script'],
    ];
    for (const [command, label] of refused) {
      const parsed = parse(command);
      check(`${label} is refused (${command.slice(0, 46)})`, parsed.ok === false, parsed.error ?? JSON.stringify(parsed.argv));
    }
    check('node parses for compatibility but is refused by the engine (see section 9)',
      parse('node scripts/build.js').ok === true && parse('node scripts/build.js').cmd === 'node');
    check('validateHelperCommand refuses a non-canonical powershell argv',
      protocol.validateHelperCommand({ cmd: 'powershell', argv: ['-ExecutionPolicy', 'Bypass', '-File', 'scripts/x.ps1'] }).ok === false);
    check('validateHelperCommand refuses a script path with a stray .. in helper argv',
      protocol.validateHelperCommand({ cmd: 'powershell', argv: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/../evil.ps1'] }).ok === false
      && protocol.validateHelperCommand({ cmd: 'cmd', argv: ['/c', 'scripts\\..\\evil.bat'] }).ok === false);
    check('npm/node/git parsing is unchanged',
      parse('npm run build -- --mode production').ok
      && parse('node scripts/migrate.js --seed "two words"').ok
      && parse('git -C /srv/app fetch origin').ok
      && !parse('npm run build && npm test').ok);
  }

  // ── 2. away from the release: path resolution and real paths ──────────────
  setGroup('2. script path resolution stays inside the release');
  {
    const release = scratch('release-scripts');
    writeFile(path.join(release, 'scripts', 'build.ps1'), 'Write-Output ok\n');
    writeFile(path.join(release, 'scripts', 'run.cmd'), '@echo ok\r\n');
    const inside = stepScript.resolveReleaseScriptPath(release, 'scripts/build.ps1', ['.ps1']);
    check('a missing or relative path inside the release resolves to an absolute real path',
      inside.ok === true && path.isAbsolute(inside.path) && inside.path.toLowerCase().endsWith('scripts\\build.ps1'), inside.path ?? inside.error);
    check('mustExist:false accepts a path that an earlier step will create',
      stepScript.resolveReleaseScriptPath(release, 'scripts/later.ps1', ['.ps1'], { mustExist: false }).ok === true);
    check('a missing script is refused when the step runs',
      stepScript.resolveReleaseScriptPath(release, 'scripts/later.ps1', ['.ps1']).ok === false);
    check('absolute, parent and wrong-extension paths are refused',
      !stepScript.resolveReleaseScriptPath(release, 'C:\\Windows\\x.ps1', ['.ps1']).ok
      && !stepScript.resolveReleaseScriptPath(release, '..\\outside.ps1', ['.ps1']).ok
      && !stepScript.resolveReleaseScriptPath(release, 'scripts/run.cmd', ['.ps1']).ok);

    const outsideDir = scratch('outside-target');
    const outsideFile = path.join(outsideDir, 'escape.ps1');
    writeFile(outsideFile, 'Write-Output escaped\n');
    let linkMade = false;
    try {
      fs.symlinkSync(outsideFile, path.join(release, 'scripts', 'link.ps1'), 'file');
      linkMade = true;
    } catch {
      try {
        fs.symlinkSync(outsideDir, path.join(release, 'scripts', 'linkdir'), 'junction');
        linkMade = true;
      } catch { linkMade = false; }
    }
    if (linkMade) {
      const viaLink = path.join(release, 'scripts', fs.existsSync(path.join(release, 'scripts', 'link.ps1')) ? 'link.ps1' : 'linkdir\\escape.ps1');
      const resolved = stepScript.resolveReleaseScriptPath(release, viaLink, ['.ps1']);
      check('a symlink/junction leaving the release is refused', resolved.ok === false, resolved.error ?? resolved.path);
    } else {
      check('a symlink/junction leaving the release is refused (skipped: cannot create links here)', true, 'skipped');
    }
    const stepCmd = stepScript.stepCommandScript('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/build.ps1']);
    check('stepCommandScript finds the -File path', stepCmd?.script === 'scripts/build.ps1' && stepCmd.index === 4);
  }

  // ── 3. operator environment merging ───────────────────────────────────────
  setGroup('3. operator full environment: essentials, PATH and app env');
  {
    const answer = {
      machine: {
        SystemRoot: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\system32\\cmd.exe',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        Path: 'C:\\Windows\\system32;C:\\Program Files\\nodejs;%SystemRoot%\\System32\\WindowsPowerShell\\v1.0',
        TEMP: 'C:\\Windows\\TEMP',
        NUMBER_OF_PROCESSORS: '8',
      },
      user: {
        Path: '%USERPROFILE%\\AppData\\Roaming\\npm',
        TEMP: 'C:\\Users\\op\\AppData\\Local\\Temp',
        TMP: 'C:\\Users\\op\\AppData\\Local\\Temp',
        APP_VAR: 'from-user',
      },
      profileDir: 'C:\\Users\\op',
      identity: 'SERVER\\op',
    };
    const env = stepEnvMod.environmentFromQuery(answer, { processEnv: { SystemRoot: 'C:\\Windows' } });
    const get = (name) => env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())];
    check('essentials are filled from Machine + User + profile',
      get('SystemRoot') === 'C:\\Windows'
      && get('ComSpec') === 'C:\\Windows\\system32\\cmd.exe'
      && get('PATHEXT') === '.COM;.EXE;.BAT;.CMD'
      && get('USERPROFILE') === 'C:\\Users\\op'
      && get('APPDATA') === 'C:\\Users\\op\\AppData\\Roaming'
      && get('LOCALAPPDATA') === 'C:\\Users\\op\\AppData\\Local'
      && get('TEMP') === 'C:\\Users\\op\\AppData\\Local\\Temp'
      && get('USERNAME') === 'op' && get('USERDOMAIN') === 'SERVER',
      JSON.stringify({ profile: get('USERPROFILE'), temp: get('TEMP'), appdata: get('APPDATA'), user: get('USERNAME') }));
    const pathValue = get('Path') ?? get('PATH');
    check('PATH combines Machine then User, expands %VAR%, and keeps node/PowerShell dirs',
      /C:\\Windows\\system32/i.test(pathValue || '')
      && /C:\\Program Files\\nodejs/i.test(pathValue || '')
      && /AppData\\Roaming\\npm/i.test(pathValue || '')
      && /C:\\Users\\op\\AppData\\Roaming\\npm/i.test(pathValue || '')
      && !/%SystemRoot%/i.test(pathValue || '')
      && env.APP_VAR === 'from-user',
      String(pathValue).slice(0, 260));

    const systemProfile = stepEnvMod.environmentFromQuery({
      machine: { SystemRoot: 'C:\\Windows', Path: 'C:\\Windows\\system32' },
      user: { USERPROFILE: 'C:\\Windows\\system32\\config\\systemprofile', APPDATA: 'C:\\Windows\\system32\\config\\systemprofile\\AppData\\Roaming', TEMP: 'C:\\Windows\\TEMP' },
      profileDir: 'C:\\Windows\\system32\\config\\systemprofile',
      identity: 'SERVER\\operator',
    }, { processEnv: {} });
    const sp = (name) => systemProfile[Object.keys(systemProfile).find((k) => k.toLowerCase() === name.toLowerCase())];
    check('a SYSTEM-profile environment is replaced by the operator profile when the identity is a user',
      sp('USERPROFILE') === 'C:\\Users\\operator'
      && sp('APPDATA') === 'C:\\Users\\operator\\AppData\\Roaming'
      && sp('LOCALAPPDATA') === 'C:\\Users\\operator\\AppData\\Local'
      && sp('TEMP') === 'C:\\Users\\operator\\AppData\\Local\\Temp',
      JSON.stringify({ profile: sp('USERPROFILE'), appdata: sp('APPDATA') }));

    const merged = stepEnvMod.mergeStepEnvironment({ PATH: 'C:\\a', Path: 'C:\\a', APP_X: 'base', KEEP: '1' }, { Path: 'C:\\b', APP_X: 'override', NEW: '2' });
    const mpath = merged[Object.keys(merged).find((k) => k.toLowerCase() === 'path')];
    check('app env overrides case-insensitively (Path/PATH and APP_X) without duplicates',
      mpath === 'C:\\b' && merged.APP_X === 'override' && merged.NEW === '2' && merged.KEEP === '1'
      && Object.keys(merged).filter((k) => k.toLowerCase() === 'path').length === 1,
      JSON.stringify(merged));

    const fallback = stepEnvMod.fallbackWindowsEnvironment({ processEnv: { SystemRoot: 'C:\\Windows' } });
    const fb = (name) => fallback[Object.keys(fallback).find((k) => k.toLowerCase() === name.toLowerCase())];
    check('fallback environment still provides SystemRoot, ComSpec, PATHEXT, TEMP and a system PATH',
      Boolean(fb('SystemRoot') && fb('ComSpec') && fb('PATHEXT') && fb('TEMP') && /System32/i.test(fb('Path') ?? fb('PATH') ?? '')));

    if (process.platform === 'win32') {
      const shell = await import(srcUrl('core/shell.js'));
      const collected = await stepEnvMod.collectOperatorEnvironment({ runFile: shell.runFile });
      const cget = (name) => collected.env[Object.keys(collected.env).find((k) => k.toLowerCase() === name.toLowerCase())];
      const required = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
      const missing = required.filter((name) => !String(cget(name) ?? '').trim());
      check('the real PowerShell query returns the operator environment with every essential variable',
        collected.ok === true && collected.source === 'query' && missing.length === 0
        && /nodejs|node|WindowsPowerShell/i.test(cget('PATH') || ''),
        missing.length ? `missing ${missing.join(', ')}` : `profile=${cget('USERPROFILE')}`);
    } else {
      check('the real PowerShell query returns the operator environment with every essential variable (skipped: not Windows)', true, 'skipped');
    }
  }

  // ── 4. helper env filter + step env allow-list ────────────────────────────
  setGroup('4. helper exec env allow-list: GIT-only for ordinary commands, app env for steps');
  {
    const ordinary = runMod.filterExecEnv({ GIT_TERMINAL_PROMPT: '0', APP_SECRET: 'x', PATH: 'C:\\evil' });
    check('ordinary helper exec keeps only GIT_*/SSH_ASKPASS env', ordinary?.GIT_TERMINAL_PROMPT === '0'
      && ordinary.APP_SECRET === undefined && ordinary.PATH === undefined);
    const step = runMod.filterExecEnv({ GIT_TERMINAL_PROMPT: '0', APP_SECRET: 'x', PORT: '3000', 'bad-name': 'y', BIG: 'z'.repeat(20000), NUL: 'a\0b' }, { step: true });
    check('step env keeps safe app names and drops invalid, oversized or NUL values',
      step?.APP_SECRET === 'x' && step.PORT === '3000' && step['bad-name'] === undefined
      && step.BIG === undefined && step.NUL === undefined);
    check('step env names are validated by isStepEnvName',
      protocol.isStepEnvName('NODE_ENV') && protocol.isStepEnvName('_X1') && !protocol.isStepEnvName('1BAD')
      && !protocol.isStepEnvName('A-B') && !protocol.isStepEnvName('X'.repeat(129)));
  }

  // ── 5. helperExecCommand maps exitCode ────────────────────────────────────
  setGroup('5. helper exec reply carries exitCode');
  {
    const failed = await execMod.helperExecCommand({
      cmd: 'npm', argv: ['run', 'build'],
      deps: { exec: async () => ({ ok: false, code: 'command_failed', stdout: 'out', stderr: 'bad thing', exitCode: 7 }) },
    });
    check('a failed helper command maps exitCode 7 into CommandResult.exitCode',
      failed.success === false && failed.exitCode === 7 && failed.stderr.includes('bad thing'));
    const passed = await execMod.helperExecCommand({
      cmd: 'npm', argv: ['ci'],
      deps: { exec: async () => ({ ok: true, code: 'ok', stdout: 'done', stderr: '', exitCode: null }) },
    });
    check('a successful helper command without exitCode reports 0', passed.success === true && passed.exitCode === 0);
    const captured = [];
    const stepResult = await execMod.helperExecCommand({
      cmd: 'powershell', argv: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/x.ps1'],
      env: { APP_A: '1' }, stepDir: 'C:\\apps\\demo\\releases\\r1',
      deps: { exec: async (opts) => { captured.push(opts); return { ok: true, code: 'ok', stdout: '', stderr: '', exitCode: 0 }; } },
    });
    check('helperExecCommand passes stepDir and env through to the controller',
      stepResult.success === true && captured[0]?.stepDir === 'C:\\apps\\demo\\releases\\r1'
      && captured[0]?.env?.APP_A === '1');
  }

  // ── 6. hidden-console runner: stdin NUL, hidden console, timeout kills tree
  if (process.platform === 'win32') {
    setGroup('6. hidden-console runner behaviour');
    const shell = await import(srcUrl('core/shell.js'));
    const platform = await import(srcUrl('core/platform.js'));
    const dir = scratch('runner');
    const ps = platform.windowsPowerShellPath();
    const runner = path.join(ROOT, 'src', 'core', 'helper', 'hidden-console.ps1');
    const info = path.join(dir, 'info.txt');
    const payload = {
      file: ps,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `Add-Type -Namespace Ez -Name N -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'; $cw=[Ez.N]::GetConsoleWindow(); $lineTask=[Console]::In.ReadLineAsync(); $atEof=$lineTask.Wait(1500); Set-Content -Path '${info.replace(/'/g, "''")}' -Value ("cw=$($cw.ToInt64()) eof=$atEof"); Write-Output "runner-ok"`],
      cwd: dir,
      env: { ...process.env, RUNNER_TEST_VAR: 'yes' },
    };
    const run = await shell.runFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner], {
      cwd: dir, timeout: 30000, input: JSON.stringify(payload), output: 'full',
    });
    const infoText = fs.existsSync(info) ? fs.readFileSync(info, 'utf8').trim() : '';
    check('runner starts the child with a hidden console window and stdin at NUL/EOF',
      run.success === true && /runner-ok/.test(run.stdout) && /eof=True/.test(infoText) && /cw=\d+/.test(infoText) && !/cw=0\b/.test(infoText),
      JSON.stringify({ exit: run.exitCode, stdout: run.stdout.trim().slice(0, 120), stderr: run.stderr.trim().slice(0, 120), info: infoText }));

    const pidFile = path.join(dir, 'child.pid');
    const sleeper = path.join(dir, 'sleeper.mjs');
    writeFile(sleeper, [
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      `const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'fs.writeFileSync("child2.pid", String(child.pid));',
      'setTimeout(() => {}, 30000);',
    ].join('\n'));
    const timeoutPayload = { file: process.execPath, args: [sleeper], cwd: dir, env: { ...process.env } };
    const timed = await shell.runFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner], {
      cwd: dir, timeout: 1800, input: JSON.stringify(timeoutPayload), killTree: true, output: 'full',
    });
    await new Promise((r) => setTimeout(r, 600));
    const pids = [pidFile, path.join(dir, 'child2.pid')]
      .map((f) => { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch { return 0; } })
      .filter((n) => Number.isInteger(n) && n > 0);
    const alive = pids.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    if (alive.length) for (const pid of alive) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
    check('a timed-out hidden-console step kills the runner and its child tree',
      timed.success === false && pids.length >= 2 && alive.length === 0,
      JSON.stringify({ exit: timed.exitCode, pids, alive, stderr: timed.stderr.slice(0, 120) }));
  } else {
    setGroup('6. hidden-console runner behaviour (skipped: Windows only)');
    check('hidden-console runner tests need Windows', true, 'skipped');
  }

  // ── 7. optional .env file serialization and restricted permissions ────────
  setGroup('7. .env file: serialization and restricted permissions');
  {
    const text = envFileMod.serializeEnvFile({
      ZED: 'last', ALPHA: 'plain', SPACED: 'two words', QUOTED: 'say "hi"', MULTI: 'a\nb', EMPTY: '', HASH: 'a#b',
    });
    const lines = text.split('\n').filter(Boolean);
    check('.env content is sorted NAME=value with dotenv quoting and a trailing newline',
      text.endsWith('\n') && lines[0] === 'ALPHA=plain'
      && lines.includes('SPACED="two words"') && lines.includes('QUOTED="say \\"hi\\""')
      && lines.includes('MULTI="a\\nb"') && lines.includes('EMPTY=""') && lines.includes('HASH="a#b"')
      && lines[lines.length - 1] === 'ZED=last',
      text.replace(/'/g, ''));

    const dir = scratch('envfile-dir');
    fs.mkdirSync(path.join(dir, '.env'));
    let dirRefused = false;
    try { await envFileMod.writeDeployEnvFile({ dir, appEnv: { A: '1' } }); } catch { dirRefused = true; }
    check('an existing directory at .env is refused before writing', dirRefused);

    if (process.platform === 'win32') {
      const shell = await import(srcUrl('core/shell.js'));
      const platform = await import(srcUrl('core/platform.js'));
      const sidRun = await shell.runFile(platform.windowsPowerShellPath(), [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', platform.windowsCurrentUserCmd(),
      ], { timeout: 20000 });
      const sid = String(sidRun.stdout || '').trim().split('|')[0];
      const release = scratch('envfile-release');
      const secret = 's3cret-value-not-in-logs';
      const written = await envFileMod.writeDeployEnvFile({
        dir: release,
        appEnv: { SECRET_TOKEN: secret, PLAIN: 'yes' },
        deps: { appAccountSid: sid, runFile: shell.runFile, isWindows: true },
      });
      const content = fs.readFileSync(written.path, 'utf8');
      const acl = await shell.runFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [written.path], { timeout: 20000 });
      const aclText = String(acl.stdout || '');
      check('Windows .env is restricted by icacls to the app account, SYSTEM and Administrators only',
        /^S-1-/.test(sid) && acl.success === true
        && aclText.includes('NT AUTHORITY\\SYSTEM:(F)')
        && aclText.includes('BUILTIN\\Administrators:(F)')
        && !/BUILTIN\\Users/i.test(aclText) && !/Everyone/i.test(aclText)
        && (aclText.match(/\(F\)/g) ?? []).length === 3,
        aclText.replace(/\r?\n/g, ' | ').slice(0, 260));
      check('.env content matches the serialized Environment tab values',
        content === envFileMod.serializeEnvFile({ SECRET_TOKEN: secret, PLAIN: 'yes' }) && /SECRET_TOKEN=/.test(content));
      check('the written file result reports the variable count only, not the values',
        written.ok === true && written.variables === 2 && Object.keys(written).sort().join(',') === 'ok,path,variables');

      const failingDir = scratch('envfile-icacls-fails');
      let failed = false;
      try {
        await envFileMod.writeDeployEnvFile({
          dir: failingDir,
          appEnv: { SECRET_TOKEN: secret },
          deps: {
            appAccountSid: sid,
            isWindows: true,
            runFile: async () => ({ success: false, stdout: '', stderr: 'Access is denied.', exitCode: 5 }),
          },
        });
      } catch (error) {
        failed = /Could not restrict \.env permissions/.test(error.message);
      }
      const leftover = fs.existsSync(path.join(failingDir, '.env')) ? fs.readFileSync(path.join(failingDir, '.env'), 'utf8') : '';
      check('an icacls failure fails the write and leaves no .env containing secrets',
        failed && leftover === '', `failed=${failed} leftoverLen=${leftover.length}`);
    } else {
      const release = scratch('envfile-release-posix');
      const written = await envFileMod.writeDeployEnvFile({ dir: release, appEnv: { A: '1' }, deps: { isWindows: false } });
      const st = fs.statSync(written.path);
      check('POSIX .env is mode 0600', (st.mode & 0o777) === 0o600, (st.mode & 0o777).toString(8));
    }

    const savedDb = [];
    const { dbGet, dbSet } = await import(srcUrl('core/db.js'));
    const before = dbGet('service-state');
    dbSet('service-state', { ...(before ?? {}), operator: { sid: 'S-1-5-21-1-2-3-1001', name: 'OP' } });
    const serverResolved = await envFileMod.resolveAppAccountSid({ deps: { isWindows: true, isServerMode: () => true } });
    dbSet('service-state', before ?? {});
    void savedDb;
    check('Windows Server resolves the app account from the recorded operator SID',
      serverResolved.ok === true && serverResolved.sid === 'S-1-5-21-1-2-3-1001' && serverResolved.source === 'operator');
    dbSet('service-state', {});
    const missing = await envFileMod.resolveAppAccountSid({ deps: { isWindows: true, isServerMode: () => true } });
    dbSet('service-state', before ?? {});
    check('Windows Server without a recorded operator refuses to guess the account',
      missing.ok === false && /no recorded operator account/.test(missing.error || ''));
  }

  // ── 8. deploy engine: direct mode env on every step ───────────────────────
  setGroup('8. engine direct mode: app env reaches pre, install, build, migrate, custom, post');
  {
    const apps = await import(srcUrl('core/deploy/apps.js'));
    const db = await import(srcUrl('core/db.js'));
    const engine = await import(srcUrl('core/deploy/engine.js'));
    const store = await import(srcUrl('core/deploy/store.js'));
    const appEnv = { API_TOKEN: 'direct-secret-123', NODE_ENV: 'production' };
    db.dbSet('deployApps', []);
    const id = 'steps-direct';
    const created = apps.createApp({
      id, repoUrl: 'https://github.com/me/app.git', branch: 'main',
      env: appEnv, settings: {}, notifyChannelIds: [],
    });
    if (!created.ok) throw new Error(created.errors.join('; '));
    const dirFor = (rid) => store.releaseDir(id, rid);
    const files = {
      'ez.json': JSON.stringify({
        steps: [
          { run: 'npm ci', kind: 'install' },
          { run: 'npm run build', kind: 'build' },
          { run: 'npm run migrate', kind: 'migrate' },
          { run: 'node scripts/extra.js', kind: 'custom' },
        ],
        hooks: { pre: 'npm run pre', post: 'npm run post' },
        start: 'node server.js', port: 3000, health: { path: '/healthz', timeout: 1 },
      }),
      'package.json': JSON.stringify({ name: 'demo', scripts: { start: 'node server.js', build: 'echo', migrate: 'echo', pre: 'echo', post: 'echo', extra: 'echo' } }),
    };
    const stepsSeen = [];
    const cmdCalls = [];
    let clock = Date.UTC(2026, 11, 19, 12, 0, 0);
    const deps = {
      run: async () => okResult('git version 2.43.0'),
      runFile: async (file, args) => {
        if (args?.[0] === 'init') {
          const dir = args[args.length - 1];
          fs.mkdirSync(dir, { recursive: true });
          for (const [rel, body] of Object.entries(files)) writeFile(path.join(dir, rel), body);
        }
        return okResult(args?.includes('rev-parse') ? `${'a'.repeat(40)}\n` : '');
      },
      runCommandLine: async (command, options) => {
        cmdCalls.push({ command, options });
        const env = options.env ?? {};
        stepsSeen.push({ command, cwd: options.cwd, replaceEnv: options.replaceEnv, env });
        if (options.onData) options.onData(`ran ${command}\n`);
        return okResult(`ran ${command}\n`);
      },
      runner: {
        pm2Access: () => ({ ok: true }),
        detect: async () => ({ installed: true, version: '6.0.14', path: 'C:\\pm2\\pm2.cmd', error: null }),
        statusAll: async () => ({ ok: true, apps: [{ name: `ez-${id}`, status: 'online', restarts: 0, pmId: 1 }], daemonRunning: true, error: null }),
        list: async () => ({ ok: true, apps: [{ name: `ez-${id}`, status: 'online', restarts: 0, pmId: 1 }], error: null }),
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
    const run = started.ok ? await started.done : null;
    check('direct deploy with pre, install, build, migrate, custom and post succeeds',
      run?.status === 'success', JSON.stringify({ status: run?.status, error: run?.error }));
    const expected = ['npm run pre', 'npm ci', 'npm run build', 'npm run migrate', 'node scripts/extra.js', 'npm run post'];
    check('every step (pre, install, build, migrate, custom, post) runs in the release with replaceEnv',
      stepsSeen.length === expected.length && expected.every((cmd, i) => stepsSeen[i]?.command === cmd && stepsSeen[i]?.replaceEnv === true
        && stepsSeen[i]?.cwd?.startsWith(TEST_DATA_DIR)),
      JSON.stringify(stepsSeen.map((s) => s.command)));
    check('every direct step receives the app env, PORT, EZ_APP, EZ_RELEASE and GIT_TERMINAL_PROMPT',
      stepsSeen.every((s) => s.env.API_TOKEN === appEnv.API_TOKEN && s.env.NODE_ENV === 'production'
        && s.env.PORT === '3000' && s.env.EZ_APP === id && /^[0-9]{8}-[0-9]+/.test(s.env.EZ_RELEASE || '')
        && s.env.GIT_TERMINAL_PROMPT === '0'),
      JSON.stringify(stepsSeen.map((s) => ({ cmd: s.command, has: Boolean(s.env.API_TOKEN), port: s.env.PORT }))));
    const parsedCfg = store.readEngineJson(id, run.releaseId, 'ez.pm2.json');
    check('the started app PM2 config carries the same app environment',
      parsedCfg?.apps?.[0]?.env?.API_TOKEN === appEnv.API_TOKEN && parsedCfg.apps[0].env.PORT === '3000'
      && parsedCfg.apps[0].env.EZ_APP === id);
    const logText = fs.readFileSync(store.logFile(id, run.id), 'utf8');
    check('the build step logs available memory at its start',
      /\d+ MiB free of \d+ MiB \(\d+% used\)/.test(logText), (logText.match(/\d+ MiB free of [^\n]+/) ?? [''])[0]);
    check('full step output stays in the deploy log', (logText.match(/ran npm run build/g) ?? []).length >= 1);
  }

  // ── 9. deploy engine helper mode: env, stepDir, script steps, refusals ────
  setGroup('9. engine helper mode: step env + stepDir, script-file steps, named refusals');
  {
    const apps = await import(srcUrl('core/deploy/apps.js'));
    const db = await import(srcUrl('core/db.js'));
    const engine = await import(srcUrl('core/deploy/engine.js'));
    db.dbSet('deployApps', []);
    const id = 'steps-helper';
    const appEnv = { HELPER_APP_TOKEN: 'helper-secret-456' };
    const created = apps.createApp({
      id, repoUrl: 'https://github.com/me/app.git', branch: 'main',
      env: appEnv, settings: {}, notifyChannelIds: [],
    });
    if (!created.ok) throw new Error(created.errors.join('; '));

    const filesFor = (ezJson) => ({
      'ez.json': ezJson,
      'package.json': JSON.stringify({ name: 'demo', scripts: { start: 'node server.js', build: 'echo' } }),
    });

    async function runDeployHelper(tag, ezJson, helperImpl) {
      const localId = `${id}-${tag}`;
      const createdLocal = apps.createApp({
        id: localId, repoUrl: 'https://github.com/me/app.git', branch: 'main',
        env: appEnv, settings: {}, notifyChannelIds: [],
      });
      if (!createdLocal.ok) throw new Error(createdLocal.errors.join('; '));
      const helperCalls = [];
      let clock = Date.UTC(2026, 11, 19, 12, 0, 0);
      const files = filesFor(ezJson);
      let releaseDirSeen = null;
      const helperExec = async (opts) => {
        helperCalls.push({ ...opts, argv: [...(opts.argv ?? [])], env: opts.env ? { ...opts.env } : undefined });
        if (opts.cmd === 'git') {
          const argv = opts.argv;
          if (argv[0] === '--version') return okResult('git version 2.43.0');
          if (argv[0] === 'init') {
            const dir = argv[argv.length - 1];
            releaseDirSeen = dir;
            fs.mkdirSync(dir, { recursive: true });
            for (const [rel, body] of Object.entries(files)) writeFile(path.join(dir, rel), body);
            return okResult('');
          }
          if (argv.includes('rev-parse')) return okResult(`${'b'.repeat(40)}\n`);
          return okResult('');
        }
        if (typeof helperImpl === 'function') return helperImpl(opts);
        return okResult(`ran ${opts.cmd} ${opts.argv.join(' ')}\n`);
      };
      const deps = {
        run: async () => { throw new Error('direct run must not be used in helper mode'); },
        runFile: async () => { throw new Error('direct runFile must not be used in helper mode'); },
        runCommandLine: async () => { throw new Error('direct runCommandLine must not be used in helper mode'); },
        helperExec,
        runner: {
          pm2Access: () => ({ ok: true, via: 'helper' }),
          detect: async () => ({ installed: true, version: '6.0.14', path: 'C:\\pm2\\pm2.cmd', error: null }),
          statusAll: async () => ({ ok: true, apps: [{ name: `ez-${localId}`, status: 'online', restarts: 0, pmId: 1 }], daemonRunning: true, error: null }),
          list: async () => ({ ok: true, apps: [{ name: `ez-${localId}`, status: 'online', restarts: 0, pmId: 1 }], error: null }),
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
      const startedDeploy = engine.startDeployment(localId, { deps });
      const run = startedDeploy.ok ? await startedDeploy.done : null;
      return { run, helperCalls, releaseDirSeen, started: startedDeploy };
    }

    const okJson = JSON.stringify({
      steps: [
        { run: 'npm ci', kind: 'install' },
        { run: 'npm run build', kind: 'build' },
        { run: 'npm run migrate', kind: 'migrate' },
        { run: 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\make.ps1 -Mode fast', kind: 'custom' },
      ],
      hooks: { pre: 'cmd /c scripts\\pre.cmd', post: 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File scripts/post.ps1' },
      start: 'node server.js', port: 3000, health: { path: '/healthz', timeout: 1 },
    });
    const { run, helperCalls, releaseDirSeen } = await runDeployHelper('ok', okJson);
    const stepCalls = helperCalls.filter((c) => c.stepDir);
    const expectedSteps = [
      ['cmd', ['/c', 'scripts\\pre.cmd'], 'Pre-deploy hook'],
      ['npm', null, 'Install'],
      ['npm', null, 'Build'],
      ['npm', null, 'Migrate'],
      ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\\make.ps1', '-Mode', 'fast'], 'Custom'],
      ['powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/post.ps1'], 'Post'],
    ];
    check('helper deploy with npm, PowerShell and cmd script steps succeeds',
      run?.status === 'success', JSON.stringify({ status: run?.status, error: run?.error }));
    check('every helper step call carries the release stepDir and the app env (plus PORT/EZ_*)',
      stepCalls.length === 6
      && stepCalls.every((c) => c.stepDir === releaseDirSeen
        && c.env?.HELPER_APP_TOKEN === appEnv.HELPER_APP_TOKEN
        && c.env?.PORT === '3000' && c.env?.EZ_APP === id + '-ok'
        && c.env?.GIT_TERMINAL_PROMPT === '0' && /^[0-9]{8}-[0-9]+/.test(c.env?.EZ_RELEASE || ''))
      && !stepCalls.some((c) => c.cmd === 'git' && c.argv[0] === '--version' && c.stepDir),
      JSON.stringify(stepCalls.map((c) => ({ cmd: c.cmd, argv: c.argv.slice(0, 3), stepDir: Boolean(c.stepDir), env: c.env?.HELPER_APP_TOKEN }))));
    check('the script commands are passed in their canonical allowed forms',
      stepCalls[0]?.argv.join(' ') === expectedSteps[0][1].join(' ')
      && stepCalls[0]?.cmd === 'cmd'
      && stepCalls[4]?.cmd === 'powershell' && stepCalls[4].argv.join(' ') === expectedSteps[4][1].join(' ')
      && stepCalls[5]?.cmd === 'powershell' && stepCalls[5].argv.join(' ') === expectedSteps[5][1].join(' '),
      JSON.stringify(stepCalls.map((c) => `${c.cmd}:${c.argv.join(' ')}`)));
    check('npm steps keep the --prefix=<release> rewrite',
      stepCalls[1]?.cmd === 'npm' && stepCalls[1].argv[0] === 'ci' && stepCalls[1].argv[1] === `--prefix=${releaseDirSeen.replace(/\\/g, '/')}`
      && stepCalls[2]?.argv[0] === 'run' && stepCalls[2].argv[2] === 'build'
      && stepCalls[3]?.argv[0] === 'run' && stepCalls[3].argv[2] === 'migrate',
      JSON.stringify(stepCalls.slice(1, 4).map((c) => c.argv)));

    const refusalCases = [
      ['script parent', JSON.stringify({ install: 'powershell -NoProfile -ExecutionPolicy Bypass -File ..\\evil.ps1', start: 'node server.js', port: 3000 }), 'Install', 'powershell -NoProfile -ExecutionPolicy Bypass -File ..\\evil.ps1'],
      ['script absolute', JSON.stringify({ build: 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\\evil.ps1', start: 'node server.js', port: 3000 }), 'Build', 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\\evil.ps1'],
      ['other drive', JSON.stringify({ build: 'cmd /c D:\\other\\x.bat', start: 'node server.js', port: 3000 }), 'Build', 'cmd /c D:\\other\\x.bat'],
      ['shell operator', JSON.stringify({ build: 'npm run build && echo hi', start: 'node server.js', port: 3000 }), 'Build', 'npm run build && echo hi'],
      ['node direct', JSON.stringify({ build: 'node build.js', start: 'node server.js', port: 3000 }), 'Build', 'node build.js'],
      ['cmd escape', JSON.stringify({ steps: [{ run: 'npm ci', kind: 'install' }, { run: 'cmd /c scripts\\..\\..\\x.cmd', kind: 'custom' }], start: 'node server.js', port: 3000 }), 'Step 2', 'cmd /c scripts\\..\\..\\x.cmd'],
    ];
    for (const [tag, ezJson, stepLabel, command] of refusalCases) {
      const denied = await runDeployHelper(`deny-${tag.replace(/\s+/g, '-')}`, ezJson);
      const error = denied.run?.error ?? '';
      const hasAdvice = /Wrap it in an npm script/i.test(error) && /script file inside the release folder/i.test(error);
      const mentionsOldOnly = /run the deploy from the account['’]s own terminal/i.test(error);
      check(`${tag}: refused before any step runs, naming step, exact command and the npm/script advice`,
        denied.run?.status === 'failed'
        && error.includes(`${stepLabel} step refused:`)
        && error.includes(`"${command}"`)
        && hasAdvice && !mentionsOldOnly
        && !denied.helperCalls.some((c) => c.stepDir),
        error.split('\n')[0]);
    }

    const customRefusal = await runDeployHelper('deny-custom-hook', JSON.stringify({
      hooks: { pre: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\x.ps1 && echo hi` },
      start: 'node server.js', port: 3000,
    }));
    check('a refused pre hook is named Pre-deploy hook, with the exact command and advice',
      /Pre-deploy hook step refused: "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\x\.ps1 && echo hi"/.test(customRefusal.run?.error ?? '')
      && /Wrap it in an npm script/i.test(customRefusal.run?.error ?? '')
      && !customRefusal.helperCalls.some((c) => c.stepDir),
      (customRefusal.run?.error ?? '').split('\n')[0]);

    // failure output: readable command, exit code, last lines; full log; redaction
    const failEz = JSON.stringify({
      install: 'npm ci', build: 'npm run build',
      start: 'node server.js', port: 3000, health: { path: '/healthz', timeout: 1 },
    });
    const secret = 'helper-secret-456';
    const buildFail = await runDeployHelper('fail-build', failEz, async (opts) => {
      if (opts.cmd === 'npm' && opts.argv.includes('build')) {
        return {
          success: false, exitCode: 7, stdout: 'line one\nline two\n',
          stderr: `Building...\nProgram 'Write-Host' failed to run: The operation attempted is not supported\n  at scripts\\_common.ps1:37\n  secret=${secret}\nlast line\n`,
        };
      }
      return okResult('ok\n');
    });
    const err = buildFail.run?.error ?? '';
    const store = await import(srcUrl('core/deploy/store.js'));
    const logText = fs.readFileSync(store.logFile(`steps-helper-fail-build`, buildFail.run.id), 'utf8');
    check('a failed helper step reports the command, exit code 7 and its last output lines readably',
      buildFail.run?.status === 'failed'
      && err.includes('Build failed: "npm run build"')
      && err.includes('Exit code: 7')
      && err.includes('Last output lines:')
      && err.includes("\n  Building...")
      && err.includes("\n  Program 'Write-Host' failed to run: The operation attempted is not supported")
      && err.includes('\n  last line')
      && !err.includes(secret),
      err.split('\n').slice(0, 6).join(' | '));
    check('the full output stays in the deploy log and the app secret is redacted there',
      logText.includes('line one') && logText.includes('line two') && logText.includes('Building...')
      && logText.includes("Program 'Write-Host' failed to run")
      && !logText.includes(secret),
      `logLen=${logText.length}`);
  }

  // ── 10. engine .env option ────────────────────────────────────────────────
  setGroup('10. engine envFile option: off by default, writes before steps when on, never logged');
  {
    const apps = await import(srcUrl('core/deploy/apps.js'));
    const db = await import(srcUrl('core/db.js'));
    const engine = await import(srcUrl('core/deploy/engine.js'));
    const store = await import(srcUrl('core/deploy/store.js'));
    db.dbSet('deployApps', []);
    const id = 'envfile-engine';
    const secret = 'env-file-secret-789';
    const created = apps.createApp({
      id, repoUrl: 'https://github.com/me/app.git', branch: 'main',
      env: { DATABASE_URL: secret, NODE_ENV: 'production' }, settings: {}, notifyChannelIds: [],
    });
    if (!created.ok) throw new Error(created.errors.join('; '));

    async function runWithEnvFile(ezJson) {
      const calls = [];
      const order = [];
      const files = {
        'ez.json': ezJson,
        'package.json': JSON.stringify({ name: 'demo', scripts: { start: 'node server.js' } }),
      };
      let clock = Date.UTC(2026, 11, 19, 13, 0, 0);
      const helperExec = async (opts) => {
        if (opts.cmd === 'git') {
          if (opts.argv[0] === 'init') {
            const dir = opts.argv[opts.argv.length - 1];
            fs.mkdirSync(dir, { recursive: true });
            for (const [rel, body] of Object.entries(files)) writeFile(path.join(dir, rel), body);
            return okResult('');
          }
          if (opts.argv.includes('rev-parse')) return okResult(`${'c'.repeat(40)}\n`);
          return okResult('');
        }
        order.push(`step:${opts.argv.join(' ')}`);
        return okResult('ok\n');
      };
      const deps = {
        run: async () => { throw new Error('no direct run'); },
        runFile: async () => { throw new Error('no direct runFile'); },
        runCommandLine: async () => { throw new Error('no direct runCommandLine'); },
        helperExec,
        writeEnvFile: async (opts) => {
          calls.push(opts);
          order.push('env');
          const result = await envFileMod.writeDeployEnvFile({ ...opts, deps: { isWindows: false } });
          return result;
        },
        runner: {
          pm2Access: () => ({ ok: true, via: 'helper' }),
          detect: async () => ({ installed: true, version: '6.0.14', path: 'C:\\pm2\\pm2.cmd', error: null }),
          statusAll: async () => ({ ok: true, apps: [{ name: `ez-${id}-${calls.length}`, status: 'online', restarts: 0, pmId: 1 }], daemonRunning: true, error: null }),
          list: async () => ({ ok: true, apps: [], error: null }),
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
      const run = started.ok ? await started.done : null;
      const logText = run ? fs.readFileSync(store.logFile(id, run.id), 'utf8') : '';
      return { run, calls, order, logText };
    }

    const off = await runWithEnvFile(JSON.stringify({ build: 'npm run build', start: 'node server.js', port: 3000, health: { path: '/', timeout: 1 } }));
    check('envFile is off by default: no .env write happens',
      off.run?.status === 'success' && off.calls.length === 0 && !off.logText.includes('env file'));

    const on = await runWithEnvFile(JSON.stringify({ envFile: true, build: 'npm run build', start: 'node server.js', port: 3000, health: { path: '/', timeout: 1 } }));
    check('envFile:true writes <release>/.env from the Environment tab before the build step',
      on.run?.status === 'success' && on.calls.length === 1
      && on.calls[0].appEnv?.DATABASE_URL === secret && on.calls[0].appEnv?.NODE_ENV === 'production'
      && on.calls[0].dir?.includes('envfile-engine')
      && on.order[0] === 'env' && on.order.some((x) => x.startsWith('step:')),
      JSON.stringify({ status: on.run?.status, calls: on.calls.length, order: on.order }));
    const writtenFile = on.calls.length ? path.join(on.calls[0].dir, '.env') : '';
    check('the .env file exists in the release with the app values and the log never shows the secret',
      Boolean(writtenFile) && fs.existsSync(writtenFile)
      && fs.readFileSync(writtenFile, 'utf8').includes(`DATABASE_URL=${secret}`)
      && !on.logText.includes(secret)
      && !String(on.run?.error ?? '').includes(secret));
    check('the deploy log mentions the env file without values',
      /env file\s+\.env written \(2 variable\(s\), values not logged\)/.test(on.logText));

    check('ez.json envFile must be a boolean',
      !ezJsonOk(await import(srcUrl('core/deploy/ezfile.js')), '"envFile": "yes"')
      && ezJsonOk(await import(srcUrl('core/deploy/ezfile.js')), '"envFile": true')
      && (await import(srcUrl('core/deploy/ezfile.js'))).resolveSettings({ ez: { start: 'node x.js', envFile: true } }).settings.envFile === true);
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` — ${f.detail}` : ''}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

function ezJsonOk(ezfile, extra) {
  const text = `{ "start": "node x.js", ${extra} }`;
  return ezfile.parseEzFile(text).ok;
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(1);
});
