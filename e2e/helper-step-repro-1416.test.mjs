/**
 * e2e/helper-step-repro-1416.test.mjs
 *
 * Reproduction for 1.4.16: a deploy step run through the operator helper's
 * real exec path (npm run <script> → PowerShell → native programs, and a Node
 * build step spawning Node children over TCP/IPC). The release is a temp
 * folder; the helper gets a fake pipe host, a temp data dir and the real
 * shell.runFile. It must FAIL on 1.4.15's helper (spawn with CREATE_NO_WINDOW,
 * open stdin pipe, filtered environment, no script-file steps) and PASS with
 * 1.4.16 (hidden console, NUL stdin, operator + app environment, script steps).
 *
 * Run with: node e2e/run.mjs helper-step-repro-1416
 */

// MUST be the first static import.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import crypto from 'node:crypto';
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

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'repro-1416', name);
  assertInsideTestDataDir(dir, `create ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function findNpmCli() {
  const candidates = [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const dir of String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
    const clean = dir.replace(/^"|"$/g, '');
    if (clean) candidates.push(path.join(clean, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  return candidates.find((file) => fs.existsSync(file)) ?? null;
}

const INSTALL_PS1 = [
  "$ErrorActionPreference = 'Stop'",
  '$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)',
  '$lineTask = [Console]::In.ReadLineAsync()',
  "if (-not $lineTask.Wait(1500)) { throw 'stdin is not NUL/EOF (an open pipe)' }",
  '$v = (node -v)',
  '$nodeSource = (Get-Command node).Source',
  'Write-Host "Using Node $v ($nodeSource)"',
  'if (-not $env:EZ_STEP_SECRET) { throw "EZ_STEP_SECRET missing" }',
  'Write-Host ("app env present: " + ($env:EZ_STEP_SECRET.Length))',
  '$cmdOut = (cmd /c echo hello)',
  'if ($cmdOut -ne "hello") { throw "cmd /c echo returned: $cmdOut" }',
  '$src = Join-Path $root "work\\src"',
  '$dst = Join-Path $root "work\\dst"',
  'New-Item -ItemType Directory -Force -Path $src | Out-Null',
  'Set-Content -Path (Join-Path $src "a.txt") -Value "hello" -Encoding ASCII',
  'if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }',
  '$null = robocopy $src $dst /E /NFL /NDL /NJH /NJS /NP',
  'if ($LASTEXITCODE -ge 8) { throw "robocopy failed with $LASTEXITCODE" }',
  'if (-not (Test-Path (Join-Path $dst "a.txt"))) { throw "robocopy did not copy a.txt" }',
  "Add-Type -Namespace EzRepro -Name Native -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow();'",
  '$cw = [EzRepro.Native]::GetConsoleWindow()',
  'Write-Host ("console window: " + $cw.ToInt64())',
  "if ($cw -eq [IntPtr]::Zero) { throw 'no hidden console window (GetConsoleWindow() == 0)' }",
  'Write-Output "install script done"',
].join('\n') + '\n';

const CONSOLECHECK_PS1 = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -Namespace EzRepro -Name Native -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow();'",
  '$cw = [EzRepro.Native]::GetConsoleWindow()',
  "if ($cw -eq [IntPtr]::Zero) { [Console]::Error.WriteLine('consolecheck: GetConsoleWindow() == 0'); exit 1 }",
  'exit 0',
].join('\n') + '\n';

const WORKER_MJS = [
  "import net from 'node:net';",
  'const port = Number(process.argv[2]);',
  'const id = Number(process.argv[3]);',
  'const socket = net.connect({ host: "127.0.0.1", port });',
  'let got = "";',
  'await new Promise((resolve, reject) => {',
  '  socket.on("connect", () => { socket.write(`ping-${id}`); });',
  '  socket.on("data", (chunk) => { got += chunk; if (got.length >= `ping-${id}`.length) resolve(); });',
  '  socket.on("error", reject);',
  '});',
  'if (got !== `ping-${id}`) { console.error("bad echo", got); process.exit(2); }',
  'if (process.send) process.send({ ok: true, id });',
  'console.log("worker-ok", id);',
  'await new Promise((resolve) => { socket.on("close", resolve); socket.end(); });',
].join('\n') + '\n';

const BUILD_MJS = [
  "import { spawn, fork } from 'node:child_process';",
  "import net from 'node:net';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  'const here = path.dirname(fileURLToPath(import.meta.url));',
  'const worker = path.join(here, "worker.mjs");',
  'if (process.env.EZ_STEP_SECRET !== "top-secret-value") { console.error("app env missing in build step"); process.exit(3); }',
  'const ps = path.join(process.env.SystemRoot ?? "C:\\\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");',
  'await new Promise((resolve, reject) => {',
  '  const c = spawn(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "consolecheck.ps1")], { stdio: ["ignore", "pipe", "pipe"] });',
  '  let err = "";',
  '  c.stderr.on("data", (d) => { err += d; });',
  '  c.on("close", (code) => { if (code !== 0) { console.error("console check failed: " + err); reject(new Error("console check failed")); } else resolve(); });',
  '});',
  'const server = net.createServer((socket) => { socket.on("error", () => {}); socket.on("data", (chunk) => { socket.write(chunk); }); });',
  'await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));',
  'const port = server.address().port;',
  'const children = [];',
  'for (let i = 0; i < 6; i += 1) {',
  '  if (i % 2 === 0) {',
  '    const c = spawn(process.execPath, [worker, String(port), String(i)], { stdio: ["ignore", "pipe", "pipe"] });',
  '    children.push(new Promise((resolve) => { let out = ""; let err = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; }); c.on("close", (code) => resolve({ code, out, err })); }));',
  '  } else {',
  '    const c = fork(worker, [String(port), String(i)], { stdio: ["ignore", "pipe", "pipe", "ipc"] });',
  '    children.push(new Promise((resolve) => { let out = ""; let err = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; }); c.on("message", (m) => { out += JSON.stringify(m); }); c.on("close", (code) => resolve({ code, out, err })); }));',
  '  }',
  '}',
  'const done = await Promise.all(children);',
  'server.close();',
  'for (const r of done) {',
  '  if (r.code !== 0 || !r.out.includes("worker-ok")) { console.error("worker failed: " + JSON.stringify(r)); process.exit(4); }',
  '}',
  'console.log("build ok " + done.length + " workers");',
].join('\n') + '\n';

function prepareRelease() {
  const release = scratch('release');
  writeFile(path.join(release, 'package.json'), JSON.stringify({
    name: 'repro-1416',
    version: '1.0.0',
    private: true,
    scripts: {
      'cst:install': 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1',
      'cst:build': 'node scripts/build.mjs',
    },
  }, null, 2));
  writeFile(path.join(release, 'scripts', 'install.ps1'), INSTALL_PS1);
  writeFile(path.join(release, 'scripts', 'consolecheck.ps1'), CONSOLECHECK_PS1);
  writeFile(path.join(release, 'scripts', 'worker.mjs'), WORKER_MJS);
  writeFile(path.join(release, 'scripts', 'build.mjs'), BUILD_MJS);
  writeFile(path.join(release, 'scripts', 'hello.cmd'), '@echo off\r\necho cmd-script-done\r\n');
  return release;
}

function framesTo(writes, connId) {
  const out = [];
  for (const chunk of writes) {
    for (const raw of String(chunk).split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.conn !== connId || typeof frame.line !== 'string') continue;
      try { out.push(JSON.parse(frame.line)); } catch { /* not json */ }
    }
  }
  return out;
}

async function runHelperExec({ release, npmCli, steps }) {
  const runMod = await import(srcUrl('core/helper/run.js'));
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const shell = await import(srcUrl('core/shell.js'));

  const dataDir = scratch('helper-data');
  const keyHex = crypto.randomBytes(32).toString('hex');
  const paths = runMod.operatorHelperPaths(dataDir);
  fs.mkdirSync(path.dirname(paths.keyPath), { recursive: true });
  fs.writeFileSync(paths.keyPath, `${keyHex}\n`);
  const version = runMod.packageVersion();
  fs.writeFileSync(paths.scriptPath, `# EASY_DEVOPS_PIPE_HOST_VERSION: ${version}\n# fake pipe host for the step reproduction\n`);

  const writes = [];
  const deps = {
    dataDir,
    version,
    operator: { sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001', name: 'REPRO\\operator' },
    serviceAccount: 'NT AUTHORITY\\SYSTEM',
    serviceIdentity: {
      supported: true,
      ok: true,
      account: 'NT AUTHORITY\\SYSTEM',
      sid: 'S-1-5-18',
      configuredSid: null,
      virtualAccountSid: null,
      serviceSids: ['S-1-5-18'],
    },
    serviceProcesses: { ok: false, servicePid: 0, daemonPids: [], error: 'reproduction' },
    spawnHost: () => ({
      write: (text) => { writes.push(String(text)); return true; },
      kill: () => {},
      pid: 4242,
      exited: new Promise(() => {}),
    }),
    runFile: shell.runFile,
    npmCliPath: npmCli,
    heartbeatMs: 0,
    identityCheckMs: 0,
    isServerMode: () => false,
  };
  const helper = runMod.createOperatorHelper({ deps });
  const started = await helper.start();
  if (!started?.ok) throw new Error(`helper did not start: ${JSON.stringify(started)}`);

  const emit = (obj) => helper.handleHostLine(JSON.stringify(obj));
  await emit({ conn: 1, event: 'connected', role: 'service' });
  const hello = framesTo(writes, 1).find((m) => m.type === 'hello');
  if (!hello) throw new Error('helper sent no hello');
  const nonceS = protocol.generateNonce();
  await emit({
    conn: 1,
    line: JSON.stringify({
      type: 'auth',
      version,
      nonceS,
      proof: protocol.clientProof(keyHex, hello.nonceH, nonceS, version),
    }),
  });
  const authOk = framesTo(writes, 1).find((m) => m.type === 'auth-ok');
  if (!authOk) throw new Error('helper did not authenticate the service');

  const replies = [];
  for (const step of steps) {
    await emit({ conn: 1, line: JSON.stringify({ type: 'exec', ...step, timeoutMs: 120_000 }) });
    const reply = framesTo(writes, 1).filter((m) => m.type === 'result' && m.id === step.id).pop();
    replies.push(reply ?? null);
  }
  await helper.stop();
  return replies;
}

async function main() {
  process.stdout.write('\nHelper step reproduction (1.4.16)\n');
  const release = prepareRelease();
  const npmCli = findNpmCli();
  check('temp release has package.json, install.ps1, build.mjs, worker.mjs and hello.cmd',
    Boolean(npmCli) && fs.existsSync(path.join(release, 'package.json'))
    && fs.existsSync(path.join(release, 'scripts', 'install.ps1'))
    && fs.existsSync(path.join(release, 'scripts', 'build.mjs'))
    && fs.existsSync(path.join(release, 'scripts', 'hello.cmd')),
    npmCli ? 'npm-cli.js found' : 'npm-cli.js not found');

  const prefix = release.replace(/\\/g, '/');
  const env = { EZ_STEP_SECRET: 'top-secret-value', EZ_REPRO: '1' };

  setGroup('1. npm run through the helper (PowerShell native programs + hidden console + stdin NUL + app env)');
  {
    const [install] = await runHelperExec({
      release,
      npmCli,
      steps: [{ id: 'npm-install', cmd: 'npm', argv: ['run', `--prefix=${prefix}`, 'cst:install'], env, stepDir: release }],
    });
    const out = `${install?.stdout ?? ''}${install?.stderr ?? ''}`;
    check('npm run cst:install succeeds through the helper', install?.ok === true,
      install?.ok === true ? 'ok' : `code=${install?.code} exit=${install?.exitCode} out=${out.replace(/\s+/g, ' ').slice(-400)}`);
    check('install script ran Write-Host, node -v, Get-Command node, cmd /c echo and robocopy',
      /Using Node v/.test(out) && /\(.*node\.exe\)|node/i.test(out)
      && /app env present: 16/.test(out) && /install script done/.test(out),
      out.replace(/\s+/g, ' ').slice(-500));
    check('install step had a hidden console window and received EZ_STEP_SECRET from the app env',
      install?.ok === true && /console window: \d+/.test(out) && /app env present: 16/.test(out),
      out.replace(/\s+/g, ' ').slice(-400));
    check('install reply carries exitCode 0', install?.exitCode === 0, JSON.stringify(install?.exitCode));
  }

  setGroup('2. Node build step: Node children over TCP/IPC and inherited console');
  {
    const [build] = await runHelperExec({
      release,
      npmCli,
      steps: [{ id: 'npm-build', cmd: 'npm', argv: ['run', `--prefix=${prefix}`, 'cst:build'], env, stepDir: release }],
    });
    const out = `${build?.stdout ?? ''}${build?.stderr ?? ''}`;
    check('npm run cst:build succeeds with 6 Node worker children over TCP/IPC', build?.ok === true,
      build?.ok === true ? 'ok' : `code=${build?.code} exit=${build?.exitCode} out=${out.replace(/\s+/g, ' ').slice(-500)}`);
    check('build output reports all workers and the console check passed', /build ok 6 workers/.test(out), out.replace(/\s+/g, ' ').slice(-400));
    check('build reply carries exitCode 0', build?.exitCode === 0, JSON.stringify(build?.exitCode));
  }

  setGroup('3. direct script-file steps inside the release');
  {
    const replies = await runHelperExec({
      release,
      npmCli,
      steps: [
        { id: 'ps-step', cmd: 'powershell', argv: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/install.ps1'], env, stepDir: release },
        { id: 'cmd-step', cmd: 'cmd', argv: ['/c', 'scripts/hello.cmd'], env, stepDir: release },
      ],
    });
    const [ps, cmd] = replies;
    check('powershell -File scripts/install.ps1 runs directly with the same checks',
      ps?.ok === true && /console window: \d+/.test(ps?.stdout ?? '') && /install script done/.test(ps?.stdout ?? ''),
      JSON.stringify({ ok: ps?.ok, code: ps?.code, exit: ps?.exitCode, stderr: String(ps?.stderr ?? '').slice(-300) }));
    check('cmd /c scripts/hello.cmd runs directly in the release folder',
      cmd?.ok === true && /cmd-script-done/.test(cmd?.stdout ?? ''),
      JSON.stringify({ ok: cmd?.ok, code: cmd?.code, exit: cmd?.exitCode, stderr: String(cmd?.stderr ?? '').slice(-300) }));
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

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(1);
});
