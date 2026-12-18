/**
 * Elevated PowerShell prologue suite (1.4.12, Part B).
 *
 * The elevated PowerShell Easy DevOps opens (windowsElevatedRelaunchCmd) and
 * the elevated service-install body in install.ps1 used to clear the inherited
 * environment and rebuild it from the Machine registry; a null ProgramFiles
 * made every launch print "Join-Path : Cannot bind argument to parameter 'Path'
 * because it is null". This suite runs each generated prologue in a real
 * Windows PowerShell with ProgramFiles, ProgramW6432 and PSModulePath removed
 * from the environment and asserts there is no error.
 *
 * The PowerShell child only changes its own process environment — no service,
 * task, ACL, nginx, PM2 or real data is touched.
 *
 * Run with:  node e2e/run.mjs powershell-prologue
 */

import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';
import { skip } from './lib/report.mjs';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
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

function decodeRelaunchScript(command) {
  const base64 = /-EncodedCommand','([A-Za-z0-9+/=]+)'/.exec(command)?.[1];
  if (!base64) return null;
  return Buffer.from(base64, 'base64').toString('utf16le');
}

function prologueSlice(lines) {
  const start = lines.findIndex((line) => line.startsWith('Get-ChildItem Env:'));
  const end = lines.findIndex((line) => line.startsWith('if ($cwd) { Set-Location'));
  if (start === -1 || end === -1 || end < start) return null;
  return lines.slice(start, end + 1).join('\n');
}

function extractInstallPrologue(source) {
  const bodyStart = source.indexOf('$body = @\'');
  if (bodyStart === -1) return null;
  const contentStart = source.indexOf('\n', bodyStart) + 1;
  const contentEnd = source.indexOf("\n'@", contentStart);
  if (contentEnd === -1) return null;
  const body = source.slice(contentStart, contentEnd).replace(/\r\n/g, '\n');
  return prologueSlice(body.split('\n'));
}

function environmentWithout(keys) {
  const env = {};
  const drop = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(process.env)) {
    if (drop.has(key.toLowerCase())) continue;
    env[key] = value;
  }
  return env;
}

function runPrologue(name, prologue) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'powershell-prologue');
  assertInsideTestDataDir(dir, 'create the powershell prologue scratch dir');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.ps1`);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    prologue,
    'Write-Output ("PROLOGUE-OK|" + $env:ProgramFiles + "|" + $env:ProgramW6432 + "|" + $env:PSModulePath)',
    '',
  ].join('\n');
  fs.writeFileSync(file, script, 'utf8');
  const child = spawnSync(
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
    {
      env: environmentWithout(['ProgramFiles', 'ProgramW6432', 'PSModulePath']),
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    },
  );
  return {
    status: child.status,
    stdout: String(child.stdout ?? ''),
    stderr: String(child.stderr ?? ''),
    error: child.error ?? null,
  };
}

function joinPathLinesUnguarded(prologue) {
  const lines = prologue.split('\n');
  const unguarded = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/Join-Path\s+\$env:\w+/i.test(line)) continue;
    const sameLineGuard = /if\s*\([^)]*\)\s*\{[^}]*Join-Path\s+\$env:/i.test(line)
      || /if\s*\([^)]*\)\s*\{[^}]*Join-Path\s+\$env:/.test(line);
    const prevLine = i > 0 ? lines[i - 1].trim() : '';
    const prevGuard = /\{\s*$/.test(prevLine)
      && /if\s*\(.+/.test(prevLine)
      && !/Join-Path\s+\$env:/.test(prevLine) === false
      ? true
      : /\{\s*$/.test(prevLine) && /if\s*\(/.test(prevLine);
    if (!sameLineGuard && !prevGuard) unguarded.push(line.trim());
  }
  return unguarded;
}

async function main() {
  const isWindowsHost = process.platform === 'win32';
  const powershellExists = isWindowsHost
    && fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');

  setGroup('1. generated prologues exist in both elevated scripts');
  const platform = await import(srcUrl('core/platform.js'));
  const command = platform.windowsElevatedRelaunchCmd({
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    script: 'C:\\npm\\node_modules\\easy-devops\\src\\cli\\index.js',
    args: ['service', 'repair'],
    cwd: 'C:\\Windows\\Temp',
    env: {},
  });
  const relaunchScript = decodeRelaunchScript(command);
  const relaunchPrologue = relaunchScript ? prologueSlice(relaunchScript.split('\n')) : null;
  check('the elevated relaunch script contains the exported prologue lines',
    Boolean(relaunchPrologue)
      && relaunchPrologue.split('\n').every((line) => platform.elevatedPowerShellPrologueLines().includes(line)));

  const installSource = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
  const installPrologue = extractInstallPrologue(installSource);
  check('install.ps1 carries the same prologue in its elevated service-install body',
    Boolean(installPrologue)
      && installPrologue.includes('Set-EzProcessEnv')
      && installPrologue.includes('GetFolderPath([Environment+SpecialFolder]::ProgramFiles)')
      && installPrologue.includes("Set-EzProcessEnv 'PSModulePath'")
      && installPrologue.includes('if ($cwd) { Set-Location -LiteralPath $cwd -ErrorAction Stop }'),
    installPrologue ? `${installPrologue.split('\n').length} lines` : 'not found');

  setGroup('2. prologues never call Join-Path on an unchecked variable');
  for (const [name, prologue] of [['relaunch', relaunchPrologue], ['install.ps1', installPrologue]]) {
    if (!prologue) {
      check(`${name} prologue present`, false);
      continue;
    }
    const unguarded = joinPathLinesUnguarded(prologue);
    check(`${name} guards every Join-Path $env: line`, unguarded.length === 0, unguarded.join(' | '));
    check(`${name} resolves ProgramFiles through GetFolderPath and guards PSModulePath`,
      prologue.includes('[Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)')
        && /if \(\$psModulePaths\.Count -gt 0\) \{ Set-EzProcessEnv 'PSModulePath'/.test(prologue)
        && prologue.includes("if ($name -match '^(?i)(NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_PATH|ELECTRON_RUN_AS_NODE)$') { continue }"));
  }

  setGroup('3. run each prologue with ProgramFiles, ProgramW6432 and PSModulePath removed');
  if (!isWindowsHost || !powershellExists) {
    skip('elevated prologue execution', 'Windows PowerShell 5.1 is only available on Windows');
  } else {
    for (const [name, prologue] of [['relaunch', relaunchPrologue], ['install', installPrologue]]) {
      if (!prologue) {
        check(`${name} prologue extracted`, false);
        continue;
      }
      const run = runPrologue(name, prologue);
      const noErrorText = !/Join-Path|Cannot bind|PROLOGUE-ERROR|At line:|Exception/i.test(`${run.stdout}\n${run.stderr}`);
      check(`${name} prologue exits 0 with no error records`, run.status === 0 && run.error === null && noErrorText,
        JSON.stringify({ status: run.status, stderr: run.stderr.slice(0, 300), error: run.error?.message ?? null }));
      const line = run.stdout.split(/\r?\n/).find((entry) => entry.startsWith('PROLOGUE-OK|'));
      const parts = line ? line.split('|') : [];
      const [, programFiles, programW6432, psModulePath] = parts;
      check(`${name} prologue resolves ProgramFiles and PSModulePath without the environment variables`,
        Boolean(line)
          && typeof programFiles === 'string' && programFiles.length > 0
          && /^[A-Za-z]:\\/.test(programFiles)
          && typeof psModulePath === 'string'
          && psModulePath.includes('WindowsPowerShell\\Modules'),
        line ?? run.stdout.slice(0, 300));
      if (os.arch() !== 'ia32') {
        check(`${name} prologue resolves ProgramW6432 on 64-bit Windows`,
          typeof programW6432 === 'string' && programW6432.length > 0 && programW6432 === programFiles,
          `${programW6432} vs ${programFiles}`);
      }
    }
  }

  setGroup('4. audit: no unguarded $env:TEMP path in the generated nginx download commands');
  const nginxManager = fs.readFileSync(path.join(ROOT, 'src', 'cli', 'managers', 'nginx-manager.js'), 'utf8');
  check('nginx-manager derives a local $t with a GetTempPath fallback and never uses $env:TEMP directly in a path',
    !/\$env:TEMP\\\\/.test(nginxManager)
      && (nginxManager.match(/\$t = \$env:TEMP; if \(-not \$t\) \{ \$t = \[IO\.Path\]::GetTempPath\(\) \}/g) ?? []).length >= 2,
    String((nginxManager.match(/\$env:TEMP/g) ?? []).length));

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
