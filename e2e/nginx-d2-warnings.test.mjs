/**
 * Part D.2 — nginx -t warnings never fail; the exit code decides; warnings are
 * shown separately. Windows command strings return nginx's own exit code.
 *
 * No real nginx process is started: deps.run/deps.reload are injected fakes.
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SELF = fileURLToPath(import.meta.url);
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
let skipped = 0;
function setGroup(name) {
  group = name;
  process.stdout.write(`\n── ${name}\n`);
}
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}
function skip(label, why) {
  skipped += 1;
  process.stdout.write(`   SKIP  ${label}  (${why})\n`);
}

function fakeRunner(handler) {
  const calls = [];
  const run = async (cmd, options) => {
    calls.push({ cmd, options });
    if (/^which nginx\b/.test(cmd)) {
      return { success: true, stdout: '/usr/sbin/nginx\n', stderr: '', exitCode: 0 };
    }
    return handler(cmd, options);
  };
  return { run, calls };
}

async function main() {
  const plat = await import(srcUrl('core/platform.js'));
  const svc = await import(srcUrl('core/nginx-service.js'));

  const dir = path.join(TEST_DATA_DIR, 'scratch', 'd2-warnings');
  assertInsideTestDataDir(dir, 'create the d2 scratch dir');
  fs.mkdirSync(dir, { recursive: true });

  // ── 1. runNginxTest: warnings are additive, never fatal ─────────────────
  setGroup('1. runNginxTest exit code decides; warnings are kept separately');
  {
    const warnLine = 'nginx: [warn] conflicting server name "x" on 0.0.0.0:443, ignored';
    const fake = fakeRunner(() => ({
      success: true,
      stdout: 'nginx: the configuration file /x/nginx.conf syntax is ok\nnginx: configuration file /x/nginx.conf test is successful',
      stderr: `  ${warnLine}  `,
      exitCode: 0,
    }));
    const result = await svc.runNginxTest(dir, { run: fake.run });
    check('exit 0 with a [warn] line is ok true',
      result.ok === true, JSON.stringify({ ok: result.ok, warnings: result.warnings }));
    check('warnings holds exactly the trimmed [warn] line',
      Array.isArray(result.warnings) && result.warnings.length === 1
      && result.warnings[0] === warnLine,
      JSON.stringify(result.warnings));
    check('output keeps the raw combined output including warnings and syntax text',
      result.output.includes('[warn] conflicting server name "x"')
      && result.output.includes('syntax is ok'));
  }

  {
    const fake = fakeRunner(() => ({
      success: false,
      stdout: '',
      stderr: 'nginx: [emerg] unknown directive "bogus" in /x/nginx.conf:3',
      exitCode: 1,
    }));
    const result = await svc.runNginxTest(dir, { run: fake.run });
    check('exit 1 with [emerg] is ok false and has no warnings',
      result.ok === false && Array.isArray(result.warnings) && result.warnings.length === 0
      && result.output.includes('[emerg]'),
      JSON.stringify({ ok: result.ok, warnings: result.warnings }));
  }

  {
    const fake = fakeRunner(() => ({
      success: false,
      stdout: '',
      stderr: 'nginx: [warn] something minor\nnginx: [emerg] unknown directive',
      exitCode: 1,
    }));
    const result = await svc.runNginxTest(dir, { run: fake.run });
    check('warnings plus [emerg] is ok false, with the warning still listed',
      result.ok === false && result.warnings.length === 1
      && /\[warn\] something minor/.test(result.warnings[0])
      && result.output.includes('[emerg]'),
      JSON.stringify({ ok: result.ok, warnings: result.warnings }));
  }

  {
    const nonRoot = {
      success: false,
      stdout: '',
      stderr: 'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: [alert] could not open error log file\n(11: Resource temporarily unavailable)\nnginx: configuration file /etc/nginx/nginx.conf test failed\nopen() "/run/nginx.pid" failed (13: Permission denied)',
      exitCode: 1,
    };
    check('isNginxTestOk accepts Linux non-root "syntax is ok" without [emerg]',
      plat.isNginxTestOk(nonRoot) === true);
    check('isNginxTestOk refuses "syntax is ok" when [emerg] is present',
      plat.isNginxTestOk({
        success: false,
        stdout: 'syntax is ok',
        stderr: 'nginx: [emerg] something failed',
        exitCode: 1,
      }) === false);
    if (!plat.isWindows) {
      const fake = fakeRunner(() => nonRoot);
      const result = await svc.runNginxTest(dir, { run: fake.run });
      check('on Linux, non-root syntax-is-ok exits 1 but ok is true',
        result.ok === true);
    }
  }

  // ── 2. runNginxReload carries warnings too ────────────────────────────────
  setGroup('2. runNginxReload returns warnings and keeps output');
  {
    const result = await svc.runNginxReload(dir, {
      reload: async () => ({ ok: true, output: 'nginx: [warn] reload note\nreloaded' }),
    });
    check('runNginxReload extracts [warn] lines and keeps the raw output',
      result.ok === true && result.warnings.length === 1
      && /\[warn\] reload note/.test(result.warnings[0])
      && result.output.includes('reloaded'));
  }
  {
    const fake = fakeRunner(() => ({
      success: true,
      stdout: '',
      stderr: 'nginx: [warn] run-mode reload warning',
      exitCode: 0,
    }));
    const result = await svc.runNginxReload(dir, { run: fake.run });
    check('runNginxReload with deps.run extracts warnings from the command result',
      result.ok === true && result.warnings.length === 1
      && /run-mode reload warning/.test(result.warnings[0]));
  }

  // ── 3. Windows command strings carry the exit code ────────────────────────
  // A missing nginx.exe leaves $LASTEXITCODE unset; `exit $LASTEXITCODE` alone
  // exited 0 and made a missing nginx look like a passing `nginx -t`. The guard
  // exits non-zero when the executable never ran.
  const EXIT_SUFFIX = '; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }';
  setGroup('3. Windows nginx command strings exit with the real exit code (non-zero when nginx never ran)');
  if (plat.isWindows) {
    const testCmd = plat.nginxTestCmd('C:\\nginx');
    const reloadCmd = plat.nginxReloadCmd('C:\\nginx');
    const serviceReloadCmd = plat.nginxServiceReloadCmd('C:\\nginx');
    check('Windows nginxTestCmd ends with the exit-code guard',
      testCmd.endsWith(EXIT_SUFFIX), testCmd);
    check('Windows nginxReloadCmd ends with the exit-code guard',
      reloadCmd.endsWith(EXIT_SUFFIX), reloadCmd);
    check('Windows nginxServiceReloadCmd ends with the exit-code guard',
      serviceReloadCmd.endsWith(EXIT_SUFFIX), serviceReloadCmd);
  } else {
    const child = spawnSync(process.execPath, [SELF], {
      cwd: ROOT,
      env: {
        ...process.env,
        EZ_D2_WIN_CHILD: '1',
        EZ_TEST: '1',
        EASY_DEVOPS_DATA_DIR: process.env.EASY_DEVOPS_DATA_DIR,
      },
      encoding: 'utf8',
      windowsHide: true,
    });
    const marker = '@@D2WIN@@';
    const at = String(child.stdout ?? '').indexOf(marker);
    if (at === -1) {
      skip('Windows command strings on a non-Windows host', 'child could not load the platform module');
    } else {
      const parsed = JSON.parse(String(child.stdout).slice(at + marker.length));
      check('Windows nginxTestCmd ends with the exit-code guard',
        String(parsed.testCmd).endsWith(EXIT_SUFFIX), parsed.testCmd);
      check('Windows nginxReloadCmd ends with the exit-code guard',
        String(parsed.reloadCmd).endsWith(EXIT_SUFFIX), parsed.reloadCmd);
      check('Windows nginxServiceReloadCmd ends with the exit-code guard',
        String(parsed.serviceReloadCmd).endsWith(EXIT_SUFFIX), parsed.serviceReloadCmd);
    }
  }

  // ─── Summary ────────────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}   SKIP ${skipped}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

if (process.env.EZ_D2_WIN_CHILD === '1') {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const plat = await import(srcUrl('core/platform.js'));
  process.stdout.write('@@D2WIN@@' + JSON.stringify({
    testCmd: plat.nginxTestCmd('C:\\nginx'),
    reloadCmd: plat.nginxReloadCmd('C:\\nginx'),
    serviceReloadCmd: plat.nginxServiceReloadCmd('C:\\nginx'),
  }));
  process.exit(0);
} else {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
