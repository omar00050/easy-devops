/**
 * e2e/helper-turbopack-1417.test.mjs
 *
 * 1.4.17: Turbopack builds (and other large or long steps) through the
 * operator helper.
 *
 * A real Next.js app with an @svgr/webpack rule importing .svg files is
 * created in a new temp folder outside the repo (packages installed there from
 * the npm registry with npm install in that folder only), and `next build
 * --turbo` is run through the operator helper's exact step exec path (npm
 * with a `stepDir` → hidden console). The group is skipped with a clear reason
 * only when the npm registry is unreachable.
 *
 * The 1.4.16 helper channel had two limits that broke real builds:
 *   - a helper reply line over 2 MiB was silently dropped by the service
 *     client (the step then hung until its timeout, its release folder —
 *     with the project's own logs — was deleted);
 *   - a step printing more than 8 MiB was killed by the full-capture cap, and
 *     a step timeout above 15 minutes was clamped (the engine allows 20).
 *
 * Run with: node e2e/run.mjs helper-turbopack-1417
 */

// MUST be the first static import.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';
import { skip } from './lib/report.mjs';

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const IS_WINDOWS = process.platform === 'win32';

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'helper-turbopack-1417', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function findNpmCli() {
  const candidates = [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const dir of String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
    const clean = dir.replace(/^"|"$/g, '');
    if (clean) candidates.push(path.join(clean, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  return candidates.find((file) => fs.existsSync(file)) ?? null;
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

/** Runs helper exec messages over the real helper exec path (fake host, real shell). */
async function runHelperExec({ steps, extraDeps = {} }) {
  const runMod = await import(srcUrl('core/helper/run.js'));
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const shell = await import(srcUrl('core/shell.js'));

  const dataDir = scratch(`helper-data-${crypto.randomBytes(4).toString('hex')}`);
  const keyHex = crypto.randomBytes(32).toString('hex');
  const paths = runMod.operatorHelperPaths(dataDir);
  fs.mkdirSync(path.dirname(paths.keyPath), { recursive: true });
  fs.writeFileSync(paths.keyPath, `${keyHex}\n`);
  const version = runMod.packageVersion();
  fs.writeFileSync(paths.scriptPath, `# EASY_DEVOPS_PIPE_HOST_VERSION: ${version}\n# fake pipe host for tests\n`);

  const writes = [];
  const deps = {
    dataDir,
    version,
    operator: { sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001', name: 'TEST\\operator' },
    serviceAccount: 'NT AUTHORITY\\SYSTEM',
    serviceIdentity: {
      supported: true, ok: true, account: 'NT AUTHORITY\\SYSTEM', sid: 'S-1-5-18',
      configuredSid: null, virtualAccountSid: null, serviceSids: ['S-1-5-18'],
    },
    serviceProcesses: { ok: false, servicePid: 0, daemonPids: [], error: 'test' },
    spawnHost: () => ({
      write: (text) => { writes.push(String(text)); return true; },
      kill: () => {},
      pid: 4242,
      exited: new Promise(() => {}),
    }),
    runFile: shell.runFile,
    npmCliPath: findNpmCli(),
    heartbeatMs: 0,
    identityCheckMs: 0,
    isServerMode: () => false,
    ...extraDeps,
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
      type: 'auth', version, nonceS,
      proof: protocol.clientProof(keyHex, hello.nonceH, nonceS, version),
    }),
  });
  if (!framesTo(writes, 1).find((m) => m.type === 'auth-ok')) {
    throw new Error('helper did not authenticate the service');
  }

  const replies = [];
  for (const step of steps) {
    const startedAt = Date.now();
    const limit = (Number(step.timeoutMs) || 120000) + 30000;
    await emit({ conn: 1, line: JSON.stringify({ type: 'exec', ...step }) });
    let reply = null;
    while (!reply && Date.now() - startedAt < limit) {
      reply = framesTo(writes, 1).filter((m) => m.type === 'result' && m.id === step.id).pop() ?? null;
      if (!reply) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    replies.push(reply ?? null);
  }
  await helper.stop();
  return replies;
}

function uniquePipePath() {
  return `\\\\.\\pipe\\ez-test-turbo-${crypto.randomBytes(8).toString('hex')}`;
}

function startPipeServer(pipePath, handler) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      try { handler(socket); } catch { /* test fake */ }
    });
    server.on('error', reject);
    server.listen(pipePath, () => resolve({
      close: () => new Promise((res) => {
        for (const s of sockets) { try { s.destroy(); } catch { /* gone */ } }
        try { server.close(() => res()); } catch { res(); }
      }),
    }));
  });
}

const NEXT_FILES = {
  'package.json': JSON.stringify({
    name: 'ez-turbopack-1417',
    version: '1.0.0',
    private: true,
    scripts: { build: 'next build --turbo' },
    dependencies: {
      '@svgr/webpack': '8.1.0',
      next: '15.5.31',
      react: '19.2.4',
      'react-dom': '19.2.4',
    },
  }, null, 2),
  'next.config.mjs': `/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    turbo: {
      rules: {
        '*.svg': { loaders: ['@svgr/webpack'], as: '*.js' },
      },
    },
  },
};
export default nextConfig;
`,
  'app/layout.jsx': `export const metadata = { title: 'ez turbopack 1417' };
export default function RootLayout({ children }) {
  return (<html lang="en"><body>{children}</body></html>);
}
`,
  'app/page.jsx': `import Logo from './logo.svg';
import Icon1 from './icon1.svg';
import Icon2 from './icon2.svg';

export default function Page() {
  return (
    <main>
      <Logo width={48} height={48} />
      <Icon1 width={24} height={24} />
      <Icon2 width={24} height={24} />
      <h1>Turbopack through the helper</h1>
    </main>
  );
}
`,
  'app/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48"><circle cx="24" cy="24" r="20" fill="#2563eb"/></svg>\n',
  'app/icon1.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><rect x="2" y="2" width="20" height="20" fill="#0ea5e9"/></svg>\n',
  'app/icon2.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="12" r="9" fill="#f59e0b"/></svg>\n',
};

async function registryReachable() {
  try {
    const response = await fetch('https://registry.npmjs.org/next/15.5.31', {
      signal: AbortSignal.timeout(10_000),
      headers: { Accept: 'application/json' },
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function main() {
  process.stdout.write('\nTurbopack and large steps through the operator helper (1.4.17)\n');
  const runMod = await import(srcUrl('core/helper/run.js'));
  const client = await import(srcUrl('core/helper/client.js'));
  const protocol = await import(srcUrl('core/helper/protocol.js'));

  // ── 1. Timeout cap matches the engine's 20-minute step timeout ─────────────
  setGroup('1. helper timeout accepts the engine step timeout (20 min)');
  {
    const stepTimeout = 20 * 60 * 1000;
    const normalized = runMod.normalizeTimeout(stepTimeout);
    check('normalizeTimeout keeps a 20-minute step timeout instead of clamping it to 15 minutes',
      normalized === stepTimeout, `${normalized} vs ${stepTimeout}`);
    check('normalizeTimeout still caps anything larger and defaults when absent',
      runMod.normalizeTimeout(10 * 60 * 60 * 1000) === 20 * 60 * 1000
      && runMod.normalizeTimeout(undefined) === 60_000);
  }

  if (!IS_WINDOWS) {
    skip('service client accepts a large helper reply line', 'Windows only (operator helper pipe)');
    skip('helper step exec keeps a noisy build\'s output tail instead of killing it', 'Windows only (hidden console step runner)');
    skip('real Next.js Turbopack build through the helper', 'Windows only (operator helper)');
  } else {
    // ── 2. A helper reply line over 2 MiB is accepted ────────────────────────
    setGroup('2. service client accepts a helper reply line larger than 2 MiB');
    {
      const keyDir = scratch('client-key');
      const keyHex = crypto.randomBytes(32).toString('hex');
      const keyPath = path.join(keyDir, 'helper.key');
      fs.writeFileSync(keyPath, keyHex);
      const version = runMod.packageVersion();
      const pipePath = uniquePipePath();
      const bigStdout = 'z'.repeat(3 * 1024 * 1024);
      const srv = await startPipeServer(pipePath, (socket) => {
        const nonceH = protocol.generateNonce();
        const send = (obj) => socket.write(protocol.encodeLine(obj));
        send({ type: 'hello', version, proto: 1, nonceH });
        const reader = protocol.lineReader((msg) => {
          if (msg.type === 'auth') {
            send({ type: 'auth-ok', proof: protocol.helperProof(keyHex, msg.nonceS, nonceH, version) });
            return;
          }
          if (msg.id === 'req-big') {
            send({ id: 'req-big', type: 'result', ok: true, stdout: bigStdout, stderr: '', exitCode: 0 });
          }
        }, { onError: () => {} });
        socket.on('data', (chunk) => reader.push(chunk));
      });
      const conn = await client.connectHelper({ role: 'service', pipePath, keyPath, version, timeoutMs: 2000 });
      let reply = null;
      let error = null;
      try {
        reply = await conn.request({ id: 'req-big', type: 'exec', cmd: 'npm', argv: ['--version'] }, 2500);
      } catch (err) {
        error = err;
      }
      check('a 3 MiB result line is delivered intact instead of being dropped and timing out',
        conn.ok === true && reply?.ok === true && reply?.stdout?.length === bigStdout.length,
        error ? error.message : `got ${reply?.stdout?.length ?? 0} bytes`);
      if (conn.ok) conn.close();
      await srv.close();
    }

    // ── 3. A noisy step keeps its output tail instead of being killed ───────
    setGroup('3. a noisy step through the helper keeps its tail instead of being killed at 8 MiB');
    {
      const release = scratch('noisy-release');
      fs.mkdirSync(path.join(release, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(release, 'scripts', 'noisy.cmd'), [
        '@echo off',
        'node -e "const line=String.fromCharCode(121).repeat(1000); const nl=String.fromCharCode(10); for (let i=0;i<9500;i++) process.stdout.write(line+nl); process.stdout.write(\'NOISY-END-MARKER\'+nl);"',
        '',
      ].join('\r\n'));
      const [reply] = await runHelperExec({
        steps: [{
          id: 'noisy-step',
          cmd: 'cmd',
          argv: ['/c', 'scripts/noisy.cmd'],
          env: {},
          stepDir: release,
          timeoutMs: 180000,
        }],
      });
      const out = String(reply?.stdout ?? '');
      check('a step printing about 9.5 MiB succeeds (1.4.16 killed it at the 8 MiB full-capture cap)',
        reply?.ok === true && reply?.exitCode === 0,
        JSON.stringify({ ok: reply?.ok, code: reply?.code, exitCode: reply?.exitCode, stderr: String(reply?.stderr ?? '').slice(-200) }));
      check('the reply keeps a bounded tail (> 2 MiB, <= 4 MiB) ending with the final marker',
        out.length > 2 * 1024 * 1024 && out.length <= 4 * 1024 * 1024
        && out.trimEnd().endsWith('NOISY-END-MARKER'),
        `length=${out.length}`);
    }

    // ── 4. A real Next.js app with @svgr/webpack built with Turbopack ────────
    setGroup('4. real Next.js Turbopack build through the helper step exec path');
    if (!(await registryReachable())) {
      skip('real Next.js app with @svgr/webpack built with Turbopack through the helper', 'the npm registry is not reachable');
    } else {
      const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ez-turbopack-1417-'));
      let cleaned = false;
      try {
        for (const [rel, content] of Object.entries(NEXT_FILES)) {
          const file = path.join(appDir, rel);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content, 'utf8');
        }
        const shell = await import(srcUrl('core/shell.js'));
        const installed = await shell.run('npm install --no-audit --no-fund --loglevel=error', {
          cwd: appDir,
          timeout: 8 * 60_000,
          output: 'tail',
        });
        check('the temp app\'s packages installed in the temp folder only',
          installed.success === true && fs.existsSync(path.join(appDir, 'node_modules', 'next')),
          installed.success ? 'ok' : `${installed.stderr ?? ''}`.slice(-300));
        if (installed.success) {
          const prefix = appDir.replace(/\\/g, '/');
          const [build] = await runHelperExec({
            steps: [{
              id: 'next-turbo-build',
              cmd: 'npm',
              argv: ['run', `--prefix=${prefix}`, 'build'],
              env: { EZ_APP: 'ez-turbopack-1417' },
              stepDir: appDir,
              timeoutMs: 300000,
            }],
          });
          const out = `${build?.stdout ?? ''}\n${build?.stderr ?? ''}`;
          check('next build --turbo with @svgr/webpack .svg imports succeeds through the helper',
            build?.ok === true && build?.exitCode === 0,
            build?.ok === true ? 'ok' : `code=${build?.code} exit=${build?.exitCode} out=${out.replace(/\s+/g, ' ').slice(-500)}`);
          check('Turbopack compiled and emitted the build',
            /Turbopack/.test(out) && /Compiled successfully/.test(out)
            && fs.existsSync(path.join(appDir, '.next', 'BUILD_ID')),
            out.replace(/\s+/g, ' ').slice(-300));
        }
        if (installed.success && results.filter((r) => !r.passed).length === 0) {
          fs.rmSync(appDir, { recursive: true, force: true });
          cleaned = true;
        }
      } finally {
        if (!cleaned) process.stdout.write(`   (kept temp folder for inspection: ${appDir})\n`);
      }
    }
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
