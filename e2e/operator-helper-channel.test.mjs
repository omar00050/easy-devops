/**
 * Operator helper channel suite (Part A, 1.4.11):
 * protocol constants/framing/HMAC, command allow-list, pipe client handshake
 * against fake net pipe servers, the helper process dispatch with an
 * in-process fake spawnHost/exec, and pipe-host.ps1 source checks.
 *
 * Everything is fake: no scheduled task, ACL, real helper pipe, real PM2,
 * real nginx or real service is touched. Named pipes used here are unique
 * \\.\pipe\ez-test-<random> fakes.
 *
 * Run with:  node e2e/run.mjs operator-helper-channel
 */

// MUST be the first static import (see e2e/run.mjs preflight).
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const TEST_VERSION = '1.4.11';

const results = [];
let group = '';
function setGroup(name) { group = name; process.stdout.write(`\n── ${name}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function waitFor(predicate, timeoutMs = 2000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return true;
    await delay(10);
  }
  return Boolean(await predicate());
}

function safeSubdir(...parts) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'helper-channel', ...parts);
  assertInsideTestDataDir(dir, `create test directory ${parts.join('/')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function main() {
  const protocol = await import(srcUrl('core/helper/protocol.js'));
  const client = await import(srcUrl('core/helper/client.js'));
  const runMod = await import(srcUrl('core/helper/run.js'));
  const { isWindows } = await import(srcUrl('core/platform.js'));
  const { neutralCwd } = await import(srcUrl('core/platform.js'));
  const { dbSet } = await import(srcUrl('core/db.js'));

  function uniquePipePath() {
    const rand = crypto.randomBytes(8).toString('hex');
    return isWindows
      ? `\\\\.\\pipe\\ez-test-${rand}`
      : path.join(os.tmpdir(), `ez-test-${rand}.sock`);
  }

  function startPipeServer(pipePath, handler) {
    return new Promise((resolve, reject) => {
      const sockets = new Set();
      if (!isWindows) { try { fs.rmSync(pipePath, { force: true }); } catch { /* none */ } }
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        try { handler(socket); } catch { /* test fake */ }
      });
      server.on('error', reject);
      server.listen(pipePath, () => resolve({
        server,
        close: () => new Promise((res) => {
          for (const s of sockets) { try { s.destroy(); } catch { /* gone */ } }
          try { server.close(() => res()); } catch { res(); }
          if (!isWindows) { try { fs.rmSync(pipePath, { force: true }); } catch { /* none */ } }
        }),
      }));
    });
  }

  function writeKeyFile(name, keyHex) {
    const dir = safeSubdir('keys', name);
    const file = path.join(dir, 'helper.key');
    fs.writeFileSync(file, keyHex);
    return file;
  }

  // ── 1. Protocol constants, framing and HMAC ────────────────────────────────
  setGroup('1. Protocol constants, framing and HMAC');
  {
    check('pipe name and path', protocol.HELPER_PIPE_NAME === 'easy-devops-operator-helper'
      && protocol.HELPER_PIPE_PATH === '\\\\.\\pipe\\easy-devops-operator-helper');
    check('protocol version 1 and task/dir/file names',
      protocol.HELPER_PROTOCOL_VERSION === 1
      && protocol.HELPER_TASK_NAME === 'EasyDevOps-OperatorHelper'
      && protocol.HELPER_DIR_NAME === 'operator-helper'
      && protocol.HELPER_KEY_FILE === 'helper.key'
      && protocol.HELPER_STATUS_FILE === 'status.json');
    check('five fixed operator nginx commands, frozen',
      Object.isFrozen(protocol.OPERATOR_NGINX_COMMANDS)
      && JSON.stringify(protocol.OPERATOR_NGINX_COMMANDS)
        === JSON.stringify(['nginx-start', 'nginx-stop', 'nginx-restart', 'nginx-reload', 'nginx-test']));

    const n1 = protocol.generateNonce();
    const n2 = protocol.generateNonce();
    check('generateNonce is 32 hex and random',
      /^[a-f0-9]{32}$/.test(n1) && /^[a-f0-9]{32}$/.test(n2) && n1 !== n2);

    const keyBuf = crypto.randomBytes(32);
    const keyHex = keyBuf.toString('hex');
    check('hmacProof accepts Buffer and hex string identically',
      protocol.hmacProof(keyBuf, 'abc') === protocol.hmacProof(keyHex, 'abc')
      && /^[a-f0-9]{64}$/.test(protocol.hmacProof(keyHex, 'abc')));

    const nonceS = protocol.generateNonce();
    const cp = protocol.clientProof(keyHex, n1, nonceS, TEST_VERSION);
    const hp = protocol.helperProof(keyHex, nonceS, n1, TEST_VERSION);
    check('clientProof is deterministic and role-specific',
      cp === protocol.clientProof(keyHex, n1, nonceS, TEST_VERSION) && cp !== hp);
    check('proofs differ by version and nonce',
      cp !== protocol.clientProof(keyHex, n1, nonceS, '1.4.10')
      && hp !== protocol.helperProof(keyHex, n2, n1, TEST_VERSION));
    check('proofsMatch true only for the same proof',
      protocol.proofsMatch(cp, cp) === true
      && protocol.proofsMatch(cp, hp) === false
      && protocol.proofsMatch(cp, '00'.repeat(32)) === false
      && protocol.proofsMatch(cp, cp.slice(0, 10)) === false
      && protocol.proofsMatch(null, cp) === false);

    const encoded = protocol.encodeLine({ a: 1 });
    check('encodeLine is JSON plus newline', encoded === '{"a":1}\n');

    const parsed = [];
    const errors = [];
    let ended = false;
    const reader = protocol.lineReader((obj) => parsed.push(obj), { onError: (err) => errors.push(err.message) });
    reader.push('{"a":');
    reader.push('1}\r\n{"bad"');
    reader.push('\n');
    reader.push('{"b":"split');
    reader.push('"}');
    reader.end();
    check('lineReader handles split chunks, CRLF and final line without newline',
      parsed.length === 2 && parsed[0]?.a === 1 && parsed[1]?.b === 'split' && errors.length === 1,
      JSON.stringify({ parsed, errors }));
    check('lineReader reports JSON errors and keeps going', errors[0]?.includes('Invalid JSON'));

    const longErrors = [];
    let longLine = null;
    const longReader = protocol.lineReader((obj) => { longLine = obj; }, {
      maxLine: 20,
      onError: (err) => longErrors.push(err.message),
    });
    longReader.push(`{"x":"${'a'.repeat(40)}"}\n{"ok":true}\n`);
    longReader.end();
    check('lineReader drops an oversized line and reports it',
      longErrors.some((e) => e.includes('exceeds')) && longLine?.ok === true);
  }

  // ── 2. Command allow-list ──────────────────────────────────────────────────
  setGroup('2. Fixed command allow-list and simple step parser');
  {
    const accepts = (cmd, argv) => protocol.validateHelperCommand({ cmd, argv });
    const ok = (cmd, argv) => accepts(cmd, argv).ok === true;
    const rejected = (cmd, argv) => accepts(cmd, argv).ok === false
      && accepts(cmd, argv).code === 'command_not_allowed'
      && typeof accepts(cmd, argv).error === 'string';

    check('pm2 basic forms accepted',
      ok('pm2', ['jlist']) && ok('pm2', ['--version']) && ok('pm2', ['save'])
      && ok('pm2', ['resurrect']) && ok('pm2', ['flush'])
      && ok('pm2', ['stop', 'my-app']) && ok('pm2', ['restart', 'my-app'])
      && ok('pm2', ['delete', 'my-app']) && ok('pm2', ['describe', 'my-app'])
      && ok('pm2', ['reload', 'my-app'])
      && ok('pm2', ['reload', 'C:\\apps\\ecosystem.json', '--update-env']));
    check('pm2 start forms accepted',
      ok('pm2', ['start', 'C:\\apps\\server.js'])
      && ok('pm2', ['start', 'C:/apps/server.js', '--name', 'api'])
      && ok('pm2', ['start', 'C:\\apps\\server.js', '--name', 'api', '--', '--port', '3000'])
      && ok('pm2', ['start', 'C:\\apps\\ecosystem.json']));
    check('pm2 logs exact form and extra dash flags accepted',
      ok('pm2', ['logs', 'api', '--lines', '200', '--nostream'])
      && ok('pm2', ['logs', 'api', '--lines', '5000', '--nostream', '--raw']));
    check('pm2 invalid shapes rejected',
      rejected('pm2', ['kill', 'api'])
      && rejected('pm2', ['jlist', 'extra'])
      && rejected('pm2', ['stop'])
      && rejected('pm2', ['stop', '-x'])
      && rejected('pm2', ['start', 'apps\\relative.js'])
      && rejected('pm2', ['start', 'C:\\apps\\..\\evil.js'])
      && rejected('pm2', ['reload', 'relative.json', '--update-env'])
      && rejected('pm2', ['logs', 'api', '--lines', '0', '--nostream'])
      && rejected('pm2', ['logs', 'api', '--lines', '5001', '--nostream'])
      && rejected('pm2', ['logs', 'api', '--nostream'])
      && rejected('pm2', ['logs', 'api', '--lines', '10', '--nostream', 'extra'])
      && rejected('pm2', ['start', '/apps/a.js', '--name', 'api', 'bad']));

    check('npm accepted forms',
      ok('npm', ['--version'])
      && ok('npm', ['view', 'lodash', 'version'])
      && ok('npm', ['view', '@scope/pkg', 'version'])
      && ok('npm', ['install', '-g', 'pm2'])
      && ok('npm', ['install', '--omit=dev'])
      && ok('npm', ['ci', '--no-audit', '--no-fund'])
      && ok('npm', ['i', '--production'])
      && ok('npm', ['run', 'build'])
      && ok('npm', ['run', 'build', '--', '--mode', 'production'])
      && ok('npm', ['run-script', 'start:prod'])
      && ok('npm', ['rebuild'])
      && ok('npm', ['rebuild', 'some-pkg', '--silent'])
      // Deploy steps through the helper: the release directory is named with
      // npm's --prefix (the helper always runs in a neutral cwd).
      && ok('npm', ['ci', '--prefix=C:/deploys/app/releases/r1'])
      && ok('npm', ['install', '--prefix=/srv/deploys/app/releases/r1', '--omit=dev'])
      && ok('npm', ['run', '--prefix=C:/deploys/app/releases/r1', 'build'])
      && ok('npm', ['run', '--prefix=/srv/deploys/app/releases/r1', 'build', '--', '--mode', 'production'])
      && ok('npm', ['run', 'build', '--prefix=/srv/app'])
      && ok('npm', ['run-script', '--prefix=C:/deploys/app/releases/r1', 'start:prod'])
      && ok('npm', ['rebuild', '--prefix=/srv/app', 'better-sqlite3']));
    check('npm --prefix must be an absolute path without ..',
      rejected('npm', ['ci', '--prefix=relative/dir'])
      && rejected('npm', ['ci', '--prefix=C:/deploys/../escape'])
      && rejected('npm', ['run', '--prefix=relative', 'build'])
      && rejected('npm', ['run', '--prefix=C:/a/../b', 'build'])
      && rejected('npm', ['run', '--prefix', 'build'])
      && rejected('npm', ['rebuild', '--prefix=relative']));
    check('npm invalid shapes rejected',
      rejected('npm', ['view', 'lodash', 'latest'])
      && rejected('npm', ['install', '-g', 'other-pkg'])
      && rejected('npm', ['ci', 'bare'])
      && rejected('npm', ['run'])
      && rejected('npm', ['run', 'build', 'extra'])
      && rejected('npm', ['run', 'build', '--'])
      && rejected('npm', ['publish']));

    check('git accepted forms',
      ok('git', ['--version'])
      && ok('git', ['status'])
      && ok('git', ['-C', 'C:\\repos\\app', 'fetch', 'origin'])
      && ok('git', ['-C', '/srv/repos/app', 'checkout', 'main'])
      && ok('git', ['ls-remote', 'https://example.com/repo.git', 'HEAD'])
      && ok('git', ['init'])
      && ok('git', ['remote', 'add', 'origin', 'https://example.com/repo.git'])
      && ok('git', ['config', 'user.email', 'a@b.example'])
      && ok('git', ['log', '-n', '5'])
      && ok('git', ['clone', 'https://example.com/repo.git'])
      && ok('git', ['reset', '--hard'])
      && ok('git', ['rev-parse', 'HEAD'])
      && ok('git', ['clean', '-fd']));
    check('git invalid shapes rejected',
      rejected('git', ['push', 'origin', 'main'])
      && rejected('git', ['-C', 'relative\\repo', 'status'])
      && rejected('git', ['-C', 'C:\\repos\\..\\x', 'status'])
      && rejected('git', ['--version', 'extra'])
      && rejected('git', ['-C', 'C:\\repo']));

    check('unknown command, empty/overlong/non-string args and metacharacters rejected',
      rejected('sh', ['-c', 'whoami'])
      && rejected('pm2', [])
      && rejected('pm2', Array.from({ length: 129 }, () => 'x'))
      && rejected('git', ['status', 'x'.repeat(4097)])
      && rejected('git', ['status', 42])
      && rejected('git', ['status', 'a;b'])
      && rejected('git', ['status', 'a&&b'])
      && rejected('git', ['status', 'a|b'])
      && rejected('git', ['status', 'a>b'])
      && rejected('git', ['status', 'a<b'])
      && rejected('git', ['status', 'a&b'])
      && rejected('git', ['status', '$HOME'])
      && rejected('git', ['status', '`id`'])
      && rejected('git', ['status', 'a\nb'])
      && rejected('git', ['ls-remote', 'https://example.com/repo.git?a=1&b=2']));

    const parsed = protocol.parseSimpleCommand('npm run build -- --mode production');
    check('parseSimpleCommand accepts npm with quoted-style args',
      parsed.ok && parsed.cmd === 'npm'
      && JSON.stringify(parsed.argv) === JSON.stringify(['run', 'build', '--', '--mode', 'production']));
    check('parseSimpleCommand accepts npm ci, node script and git -C',
      protocol.parseSimpleCommand('npm ci').ok
      && protocol.parseSimpleCommand('node scripts/migrate.js --seed "two words"').ok
      && protocol.parseSimpleCommand('node C:\\scripts\\migrate.js').ok
      && protocol.parseSimpleCommand('git -C /srv/app fetch origin').ok);
    check('parseSimpleCommand rejects shell operators and unknown commands',
      !protocol.parseSimpleCommand('npm ci && npm install').ok
      && !protocol.parseSimpleCommand('node x.js; echo hi').ok
      && !protocol.parseSimpleCommand('rm -rf /').ok
      && !protocol.parseSimpleCommand('curl http://x | sh').ok
      && !protocol.parseSimpleCommand('npm run build > out.txt').ok
      && !protocol.parseSimpleCommand('node $(id).js').ok
      && !protocol.parseSimpleCommand('node `id`.js').ok
      && !protocol.parseSimpleCommand('node -e "x"').ok
      && !protocol.parseSimpleCommand('npm run "unclosed').ok
      && !protocol.parseSimpleCommand('').ok);
  }

  // ── 2b. shell.spawnDuplex line streaming ───────────────────────────────────
  setGroup('2b. shell.spawnDuplex streaming child');
  {
    const { spawnDuplex } = await import(srcUrl('core/shell.js'));
    const lines = [];
    const exits = [];
    const child = spawnDuplex(
      process.execPath,
      ['-e', "process.stdout.write('first\\nsec'); setTimeout(() => process.stdout.write('ond\\r\\n'), 30); process.stdin.on('data', d => { if (String(d).includes('stop')) process.exit(0); });"],
      {
        cwd: neutralCwd(),
        onLine: (line, stream) => lines.push({ line, stream }),
        onExit: (info) => exits.push(info),
      },
    );
    const gotBoth = await waitFor(() => lines.length >= 2, 3000);
    child.write('stop\n');
    const info = await Promise.race([child.exited, delay(3000).then(() => ({ timeout: true }))]);
    check('spawnDuplex decodes split lines and CRLF, writes to stdin and resolves exited',
      gotBoth
      && JSON.stringify(lines.map((l) => l.line)) === JSON.stringify(['first', 'second'])
      && lines.every((l) => l.stream === 'stdout')
      && info?.timeout !== true && info?.code === 0
      && exits.length === 1);
    check('spawnDuplex exposes a numeric pid and a kill() function',
      typeof child.kill === 'function' && (child.pid === null || Number.isInteger(child.pid)));
  }

  // ── 3. Pipe client handshake against fake net pipe servers ─────────────────
  setGroup('3. Pipe client against fake helper pipe servers');
  {
    const version = TEST_VERSION;
    const keyHex = crypto.randomBytes(32).toString('hex');
    const wrongKeyHex = crypto.randomBytes(32).toString('hex');
    const keyPath = writeKeyFile('svc-correct', keyHex);
    const wrongKeyPath = writeKeyFile('svc-wrong', wrongKeyHex);

    {
      const pipePath = uniquePipePath();
      const seen = [];
      let serverNonceH = null;
      const srv = await startPipeServer(pipePath, (socket) => {
        const nonceH = protocol.generateNonce();
        serverNonceH = nonceH;
        const send = (obj) => socket.write(protocol.encodeLine(obj));
        send({ type: 'hello', version, proto: 1, nonceH });
        const reader = protocol.lineReader((msg) => {
          seen.push(msg);
          if (msg.type === 'auth') {
            if (msg.proof !== protocol.clientProof(keyHex, nonceH, msg.nonceS, version)) {
              socket.destroy();
              return;
            }
            send({ type: 'auth-ok', proof: protocol.helperProof(keyHex, msg.nonceS, nonceH, version) });
            return;
          }
          if (msg.type === 'ping') { send({ type: 'pong', value: msg.value }); return; }
          if (msg.id === 'req-1') { send({ id: 'req-1', type: 'result', ok: true, stdout: 'hi', stderr: '' }); }
        }, { onError: () => {} });
        socket.on('data', (chunk) => reader.push(chunk));
      });
      const conn = await client.connectHelper({ role: 'service', pipePath, keyPath, version, timeoutMs: 2000 });
      check('service connectHelper succeeds with a good HMAC handshake',
        conn.ok === true && conn.role === 'service' && conn.version === version
        && conn.helperVersion === version && typeof conn.send === 'function'
        && typeof conn.request === 'function' && typeof conn.close === 'function');
      const received = [];
      conn.onMessage((msg) => received.push(msg));
      conn.send({ type: 'ping', value: 7 });
      check('onMessage receives a server message', await waitFor(() => received.some((m) => m.type === 'pong' && m.value === 7)));
      const reply = await conn.request({ id: 'req-1', type: 'exec', cmd: 'pm2', argv: ['jlist'] }, 1000);
      check('request resolves the matching reply', reply.id === 'req-1' && reply.ok === true && reply.stdout === 'hi');
      const authMsg = seen.find((m) => m.type === 'auth');
      check('auth message carries clientProof over nonceH, nonceS and version',
        authMsg !== undefined
        && authMsg.proof === protocol.clientProof(keyHex, serverNonceH, authMsg.nonceS, version));
      conn.close();
      await conn.closed;
      check('close resolves closed promise', true);
      await srv.close();
    }

    {
      const pipePath = uniquePipePath();
      const srv = await startPipeServer(pipePath, (socket) => {
        const nonceH = protocol.generateNonce();
        const send = (obj) => socket.write(protocol.encodeLine(obj));
        send({ type: 'hello', version, proto: 1, nonceH });
        const reader = protocol.lineReader((msg) => {
          if (msg.type === 'auth') {
            if (msg.proof !== protocol.clientProof(keyHex, nonceH, msg.nonceS, version)) socket.destroy();
          }
        }, { onError: () => {} });
        socket.on('data', (chunk) => reader.push(chunk));
      });
      const conn = await client.connectHelper({ role: 'service', pipePath, keyPath: wrongKeyPath, version, timeoutMs: 1000 });
      check('wrong key: helper closes and connectHelper resolves a failure with message/fix',
        conn.ok === false && typeof conn.message === 'string' && typeof conn.fix === 'string',
        JSON.stringify({ code: conn.code, message: conn.message }));
      await srv.close();
    }

    {
      const pipePath = uniquePipePath();
      const srv = await startPipeServer(pipePath, (socket) => {
        const nonceH = protocol.generateNonce();
        const send = (obj) => socket.write(protocol.encodeLine(obj));
        send({ type: 'hello', version, proto: 1, nonceH });
        const reader = protocol.lineReader((msg) => {
          if (msg.type === 'auth') send({ type: 'auth-ok', proof: 'ab'.repeat(32) });
        }, { onError: () => {} });
        socket.on('data', (chunk) => reader.push(chunk));
      });
      const conn = await client.connectHelper({ role: 'service', pipePath, keyPath, version, timeoutMs: 1000 });
      check('bad auth-ok proof is helper_unverified with the exact message/fix',
        conn.ok === false && conn.code === 'helper_unverified'
        && conn.message === 'Another program is answering on the operator helper pipe.'
        && conn.fix === 'Stop it and restart the helper: ezz operator restart.',
        JSON.stringify({ code: conn.code, message: conn.message }));
      await srv.close();
    }

    {
      const pipePath = uniquePipePath();
      const srv = await startPipeServer(pipePath, (socket) => {
        socket.write(protocol.encodeLine({ type: 'hello', version: '1.4.10', proto: 1, nonceH: protocol.generateNonce() }));
      });
      const conn = await client.connectHelper({ role: 'service', pipePath, keyPath, version, timeoutMs: 1000 });
      const expectedMessage = `The operator helper is v1.4.10 but this program is v${version}.`;
      const expectedFix = 'Run ezz service repair from an Administrator PowerShell (it refreshes the operator helper), or reinstall it with ezz operator install.';
      check('hello version mismatch reports version_mismatch with the ezz service repair fix',
        conn.ok === false && conn.code === 'version_mismatch'
        && conn.message === expectedMessage && conn.fix === expectedFix,
        JSON.stringify({ code: conn.code, message: conn.message }));
      await srv.close();
    }

    {
      const pipePath = uniquePipePath();
      const receivedRaw = [];
      const srv = await startPipeServer(pipePath, (socket) => {
        const send = (obj) => socket.write(protocol.encodeLine(obj));
        send({ type: 'hello', version, proto: 1, nonceH: protocol.generateNonce() });
        socket.on('data', (chunk) => { receivedRaw.push(chunk.toString('utf8')); });
        const reader = protocol.lineReader((msg) => {
          if (msg.type === 'operator-request') {
            send({ type: 'operator-response', reqId: msg.reqId, ok: true, output: 'ok', code: 'ok' });
          }
        }, { onError: () => {} });
        socket.on('data', (chunk) => reader.push(chunk));
      });
      const conn = await client.connectHelper({ role: 'operator', pipePath, version, timeoutMs: 1000 });
      check('operator role connects on hello without sending auth', conn.ok === true && conn.role === 'operator');
      await delay(80);
      check('operator sends nothing before its request', receivedRaw.join('').trim() === '');
      const reply = await conn.request({ type: 'operator-request', reqId: 'r1', cmd: 'nginx-test' }, 1000);
      check('operator request gets its operator-response', reply?.ok === true && reply?.output === 'ok');
      conn.close();
      await conn.closed;
      await srv.close();
    }

    {
      const pipePath = uniquePipePath();
      const missing = await client.connectHelper({ role: 'operator', pipePath, version, timeoutMs: 1000 });
      check('missing pipe maps to helper_not_installed with message/fix',
        missing.ok === false && missing.code === 'helper_not_installed'
        && missing.message === 'The operator helper is not running (its pipe does not exist).'
        && missing.fix.includes('ezz operator install'));
    }

    {
      const pipePath = uniquePipePath();
      const srv = await startPipeServer(pipePath, () => { /* accepts and says nothing */ });
      const timedOut = await client.connectHelper({ role: 'operator', pipePath, version, timeoutMs: 150 });
      check('silent helper maps to helper_timeout with message/fix',
        timedOut.ok === false && timedOut.code === 'helper_timeout'
        && timedOut.message.includes('did not answer') && typeof timedOut.fix === 'string');
      await srv.close();
    }

    {
      const fakeSocket = new EventEmitter();
      fakeSocket.destroyed = false;
      fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
      fakeSocket.write = () => true;
      const denied = await client.connectHelper({
        role: 'operator',
        version,
        timeoutMs: 500,
        deps: {
          connect: () => {
            setImmediate(() => {
              const err = new Error('access denied');
              err.code = 'EACCES';
              fakeSocket.emit('error', err);
            });
            return fakeSocket;
          },
        },
      });
      check('EACCES maps to helper_access_denied with message/fix',
        denied.ok === false && denied.code === 'helper_access_denied'
        && typeof denied.message === 'string' && typeof denied.fix === 'string');
    }

    {
      const pipePath = uniquePipePath();
      const srv = await startPipeServer(pipePath, (socket) => {
        const send = (obj) => socket.write(protocol.encodeLine(obj));
        send({ type: 'hello', version, proto: 1, nonceH: protocol.generateNonce() });
        const reader = protocol.lineReader((msg) => {
          if (msg.type === 'operator-request') {
            send({ type: 'operator-response', reqId: msg.reqId, ok: true, output: 'nginx: configuration file ok', code: 'ok' });
          }
        }, { onError: () => {} });
        socket.on('data', (chunk) => reader.push(chunk));
      });
      const result = await client.requestNginxControl('test', { pipePath, version, timeoutMs: 1500 });
      check('requestNginxControl returns ok/output from the service reply',
        result.ok === true && result.output === 'nginx: configuration file ok');
      await srv.close();
    }

    {
      const pipePath = uniquePipePath();
      const srv = await startPipeServer(pipePath, (socket) => {
        socket.write(protocol.encodeLine({ type: 'hello', version, proto: 1, nonceH: protocol.generateNonce() }));
      });
      const result = await client.requestNginxControl('reload', { pipePath, version, timeoutMs: 150 });
      check('requestNginxControl timeout maps to service_unreachable with the exact message/fix',
        result.ok === false && result.code === 'service_unreachable'
        && result.message === 'The Easy DevOps service did not answer through the operator helper.'
        && result.fix === 'Start the Easy DevOps service and the operator helper (ezz operator start), then try again.');
      await srv.close();
    }

    {
      const invalid = await client.requestNginxControl('kill', { version });
      check('requestNginxControl rejects an unknown action',
        invalid.ok === false && invalid.code === 'command_not_allowed'
        && typeof invalid.message === 'string' && typeof invalid.fix === 'string');
      const missing = await client.requestNginxControl('start', {
        pipePath: uniquePipePath(), version, timeoutMs: 500,
      });
      check('requestNginxControl missing pipe maps to helper_not_installed',
        missing.ok === false && missing.code === 'helper_not_installed'
        && missing.message.includes('not running') && missing.fix.includes('ezz operator install'));
    }
  }

  // ── 4. Helper process dispatch with fake host and exec ──────────────────────
  setGroup('4. Helper process: handshake, exec, info, operator forwarding, status');
  const operatorSid = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  dbSet('service-state', { operator: { sid: operatorSid, user: 'operator', name: 'TEST\\operator' } });

  let caseCounter = 0;
  const defaultWherePath = 'C:\\Users\\op\\AppData\\Roaming\\npm\\pm2.cmd';
  const derivedPm2Js = path.join(path.dirname(defaultWherePath), 'node_modules', 'pm2', 'bin', 'pm2');

  function parseWrites(spawnState) {
    const frames = [];
    for (const chunk of spawnState.writes) {
      for (const line of String(chunk).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try { frames.push(JSON.parse(trimmed)); } catch { frames.push({ raw: trimmed }); }
      }
    }
    return frames;
  }
  function messagesTo(spawnState, connId) {
    return parseWrites(spawnState)
      .filter((f) => f.conn === connId && typeof f.line === 'string')
      .map((f) => { try { return JSON.parse(f.line); } catch { return { raw: f.line }; } });
  }
  function closeDirectives(spawnState, connId) {
    return parseWrites(spawnState).filter((f) => f.conn === connId && f.close === true);
  }
  function readStatus(paths) { return JSON.parse(fs.readFileSync(paths.statusPath, 'utf8')); }
  function readLog(paths) { try { return fs.readFileSync(paths.logPath, 'utf8'); } catch { return ''; } }

  async function emitHost(helper, obj) { await helper.handleHostLine(JSON.stringify(obj)); }
  async function emitConnected(helper, connId, role) {
    await emitHost(helper, { conn: connId, event: 'connected', role });
  }
  async function emitClient(helper, connId, msg) {
    await emitHost(helper, { conn: connId, line: JSON.stringify(msg) });
  }
  async function emitClosed(helper, connId) {
    await emitHost(helper, { conn: connId, event: 'closed' });
  }
  async function authService(ctx, { connId = 1, version = TEST_VERSION, nonceS = protocol.generateNonce() } = {}) {
    await emitConnected(ctx.helper, connId, 'service');
    const hello = messagesTo(ctx.spawnState, connId).filter((m) => m.type === 'hello').pop();
    const proof = protocol.clientProof(ctx.keyHex, hello.nonceH, nonceS, version);
    await emitClient(ctx.helper, connId, { type: 'auth', version, nonceS, proof });
    return { hello, nonceS };
  }

  async function makeHelper(overrides = {}) {
    caseCounter += 1;
    const dataDir = safeSubdir('helpers', `case-${caseCounter}-${overrides.name ?? 'case'}`);
    const keyHex = overrides.keyHex ?? crypto.randomBytes(32).toString('hex');
    const paths = runMod.operatorHelperPaths(dataDir);
    fs.mkdirSync(path.dirname(paths.keyPath), { recursive: true });
    if (overrides.writeKey !== false) fs.writeFileSync(paths.keyPath, `${keyHex}\n`);
    if (overrides.writeScript !== false) {
      const helperVersion = overrides.version ?? overrides.deps?.version ?? TEST_VERSION;
      fs.writeFileSync(paths.scriptPath, `# EASY_DEVOPS_PIPE_HOST_VERSION: ${helperVersion}\n# fake pipe-host.ps1 for tests\n`);
    }
    if (typeof overrides.prepare === 'function') overrides.prepare(paths);

    const spawnState = { calls: [], writes: [], killed: 0, options: null };
    const defaultSpawnHost = (opts) => {
      spawnState.calls.push(opts);
      spawnState.options = opts;
      return {
        write: (text) => { spawnState.writes.push(String(text)); return true; },
        kill: () => { spawnState.killed += 1; },
        pid: 4242,
        exited: new Promise(() => {}),
      };
    };
    const execCalls = [];
    let saveCompleted = false;
    const defaultExec = async (file, args, options = {}) => {
      execCalls.push({ file, args: [...args], options: { ...options } });
      if (file === 'where.exe') {
        return overrides.whereResult
          ?? { success: true, stdout: `${defaultWherePath}\r\n`, stderr: '', exitCode: 0 };
      }
      if (typeof overrides.execImpl === 'function') {
        const custom = await overrides.execImpl(file, args, options);
        if (custom) return custom;
      }
      if (args[args.length - 1] === 'save') {
        await delay(15);
        saveCompleted = true;
      }
      return { success: true, stdout: `ran ${args.join(' ')}`, stderr: '', exitCode: 0 };
    };

    const deps = {
      dataDir,
      version: overrides.version ?? TEST_VERSION,
      serviceAccount: 'NT SERVICE\\EasyDevOps',
      spawnHost: overrides.spawnHost ?? defaultSpawnHost,
      exec: overrides.exec ?? defaultExec,
      heartbeatMs: overrides.heartbeatMs ?? 0,
      isServerMode: () => false,
      // 1.4.18: every pm2 command uses the operator environment/PM2_HOME and
      // checks the daemon pipe; keep these fixtures deterministic.
      pm2PipeExists: true,
      stepBaseEnv: {
        PM2_HOME: path.join(dataDir, 'pm2-home'),
        USERPROFILE: path.join(dataDir, 'operator-home'),
        Path: '',
        PATH: '',
      },
      ...(overrides.deps ?? {}),
    };
    if (overrides.operator) deps.operator = overrides.operator;

    const helper = runMod.createOperatorHelper({ deps });
    const startResult = await helper.start();
    return {
      helper, spawnState, execCalls, paths, keyHex, dataDir, startResult,
      saveCompleted: () => saveCompleted,
    };
  }

  {
    const ctx = await makeHelper({ name: 'missing-key', writeKey: false });
    const status = readStatus(ctx.paths);
    check('missing key fails start with key_missing, status.json and a log line, without spawning the host',
      ctx.startResult.ok === false && ctx.startResult.code === 'key_missing'
      && ctx.spawnState.calls.length === 0
      && status.lastError === 'key_missing'
      && readLog(ctx.paths).includes('helper key'));
    await ctx.helper.stop();
  }

  {
    let clock = 1_800_000_000_000;
    const ctx = await makeHelper({
      name: 'spawn-options',
      heartbeatMs: 0,
      deps: {
        now: () => clock,
        custom: 'ignored',
      },
    });
    const opts = ctx.spawnState.options;
    const args = opts?.args ?? [];
    const valueAfter = (flag) => args[args.indexOf(flag) + 1];
    check('startHost spawns the PowerShell host with the documented arguments and neutral cwd',
      opts?.powershell?.toLowerCase().endsWith('powershell.exe') === true
      && valueAfter('-File') === ctx.paths.scriptPath
      && valueAfter('-PipeName') === protocol.HELPER_PIPE_NAME
      && valueAfter('-KeyFile') === ctx.paths.keyPath
      && valueAfter('-OperatorSid') === operatorSid
      && valueAfter('-ServiceAccount') === 'NT SERVICE\\EasyDevOps'
      && valueAfter('-Version') === TEST_VERSION
      && opts.cwd === neutralCwd());
    const status = readStatus(ctx.paths);
    check('status.json heartbeat has the exact shape and is written atomically',
      status.pid === process.pid && status.version === TEST_VERSION
      && typeof status.startedAt === 'string' && typeof status.at === 'string'
      && status.pipeReady === true && status.serviceConnected === false
      && status.serviceVersion === null && status.lastError === null
      && fs.readdirSync(ctx.paths.dir).every((name) => !name.endsWith('.tmp')));
    const firstAt = status.at;
    clock += 5000;
    ctx.helper.writeHeartbeat();
    check('heartbeat rewrites status.json with the current clock',
      readStatus(ctx.paths).at === new Date(clock).toISOString() && firstAt !== readStatus(ctx.paths).at);

    await emitConnected(ctx.helper, 1, 'service');
    const hello = messagesTo(ctx.spawnState, 1).find((m) => m.type === 'hello');
    check('service connected event sends hello with version, proto and a 32-hex nonce',
      hello?.version === TEST_VERSION && hello?.proto === 1 && /^[a-f0-9]{32}$/.test(hello?.nonceH ?? ''));

    // Bad proof is rejected and closed.
    await emitClient(ctx.helper, 1, {
      type: 'auth', version: TEST_VERSION, nonceS: protocol.generateNonce(), proof: '00'.repeat(32),
    });
    check('bad client proof sets auth_failed and closes the connection',
      readStatus(ctx.paths).lastError === 'auth_failed'
      && closeDirectives(ctx.spawnState, 1).length >= 1
      && !messagesTo(ctx.spawnState, 1).some((m) => m.type === 'auth-ok'));

    // Fresh connection authenticates.
    await emitConnected(ctx.helper, 2, 'service');
    const hello2 = messagesTo(ctx.spawnState, 2).find((m) => m.type === 'hello');
    const nonceS = protocol.generateNonce();
    await emitClient(ctx.helper, 2, {
      type: 'auth', version: TEST_VERSION, nonceS,
      proof: protocol.clientProof(ctx.keyHex, hello2.nonceH, nonceS, TEST_VERSION),
    });
    const authOk = messagesTo(ctx.spawnState, 2).find((m) => m.type === 'auth-ok');
    check('good auth proof gets auth-ok with helperProof and clears lastError',
      protocol.proofsMatch(authOk?.proof ?? '', protocol.helperProof(ctx.keyHex, nonceS, hello2.nonceH, TEST_VERSION))
      && readStatus(ctx.paths).serviceConnected === true
      && readStatus(ctx.paths).serviceVersion === TEST_VERSION
      && readStatus(ctx.paths).lastError === null);

    await ctx.helper.stop();
    const stopped = readStatus(ctx.paths);
    check('stop kills the host, clears state and writes lastError null',
      ctx.spawnState.killed === 1 && stopped.pipeReady === false
      && stopped.serviceConnected === false && stopped.lastError === null);
  }

  {
    const ctx = await makeHelper({ name: 'version-mismatch' });
    await emitConnected(ctx.helper, 1, 'service');
    const hello = messagesTo(ctx.spawnState, 1).find((m) => m.type === 'hello');
    const nonceS = protocol.generateNonce();
    const version = '1.4.10';
    await emitClient(ctx.helper, 1, {
      type: 'auth', version, nonceS,
      proof: protocol.clientProof(ctx.keyHex, hello.nonceH, nonceS, version),
    });
    const status = readStatus(ctx.paths);
    check('version mismatch is recorded in status.json lastError and logged, and the connection is closed',
      status.lastError === 'version_mismatch' && status.serviceConnected === false
      && readLog(ctx.paths).includes('version mismatch')
      && closeDirectives(ctx.spawnState, 1).length >= 1
      && !messagesTo(ctx.spawnState, 1).some((m) => m.type === 'auth-ok'));
    await ctx.helper.stop();
  }

  {
    const ctx = await makeHelper({ name: 'exec' });
    await authService(ctx, { connId: 1 });
    const ws = ctx.spawnState;

    await emitClient(ctx.helper, 1, { id: '1', type: 'exec', cmd: 'pm2', argv: ['jlist'] });
    const result1 = messagesTo(ws, 1).filter((m) => m.type === 'result' && m.id === '1').pop();
    const commands = () => ctx.execCalls.filter((c) => c.file !== 'where.exe');
    const jlistCalls = commands();
    check('allowed pm2 jlist runs through node + derived pm2 bin with neutral cwd and returns result',
      result1?.ok === true && result1?.code === 'ok'
      && jlistCalls.length === 1
      && jlistCalls[0].file === process.execPath
      && JSON.stringify(jlistCalls[0].args) === JSON.stringify([derivedPm2Js, 'jlist'])
      && jlistCalls[0].options.cwd === neutralCwd()
      && jlistCalls[0].options.output === 'full');
    check('pm2 jlist does not trigger pm2 save', !ctx.execCalls.some((c) => c.args.includes('save')));

    await emitClient(ctx.helper, 1, { id: '2', type: 'exec', cmd: 'pm2', argv: ['restart', 'myapp'] });
    const result2 = messagesTo(ws, 1).filter((m) => m.type === 'result' && m.id === '2').pop();
    const afterRestart = commands();
    const restartIndex = afterRestart.findIndex((c) => c.args.includes('restart'));
    const saveIndex = afterRestart.findIndex((c) => c.args[0] === derivedPm2Js && c.args[1] === 'save');
    check('mutating pm2 command runs pm2 save before replying',
      result2?.ok === true && restartIndex !== -1 && saveIndex > restartIndex && ctx.saveCompleted() === true
      && afterRestart[restartIndex].args[0] === derivedPm2Js);

    const beforeRejected = commands().length;
    await emitClient(ctx.helper, 1, { id: '3', type: 'exec', cmd: 'pm2', argv: ['kill', 'myapp'] });
    const result3 = messagesTo(ws, 1).filter((m) => m.type === 'result' && m.id === '3').pop();
    check('disallowed command returns command_not_allowed without spawning anything',
      result3?.ok === false && result3?.code === 'command_not_allowed'
      && commands().length === beforeRejected);

    await emitClient(ctx.helper, 1, {
      id: '4', type: 'exec', cmd: 'git', argv: ['--version'],
      env: {
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSH_COMMAND: 'ssh -i "C:\\keys\\deploy"',
        GIT_CONFIG_COUNT: '1',
        GIT_ASKPASS: 'C:\\ask.exe',
        SSH_ASKPASS: 'C:\\ssh-ask.exe',
        EVIL: '1',
        PATH: 'C:\\evil',
        GIT_CONFIG_UNSAFE_THING: 'y',
      },
    });
    const gitCall = ctx.execCalls.filter((c) => c.file === 'git').pop();
    const allowedEnv = gitCall?.options?.env ?? {};
    check('exec env passes only the git allow-listed keys, merged underneath the helper environment',
      gitCall?.args?.join(' ') === '--version'
      && allowedEnv.GIT_TERMINAL_PROMPT === '0'
      && allowedEnv.GIT_SSH_COMMAND === 'ssh -i "C:\\keys\\deploy"'
      && allowedEnv.GIT_ASKPASS === 'C:\\ask.exe'
      && allowedEnv.SSH_ASKPASS === 'C:\\ssh-ask.exe'
      && allowedEnv.GIT_CONFIG_COUNT === '1'
      && allowedEnv.EVIL === undefined && allowedEnv.PATH === undefined);

    const npmDir = safeSubdir('npm-fake');
    const npmCliPath = path.join(npmDir, 'npm-cli.js');
    fs.writeFileSync(npmCliPath, '// fake npm\n');
    const npmCtx = await makeHelper({
      name: 'npm-resolve',
      deps: { npmCliPath },
    });
    await authService(npmCtx, { connId: 1 });
    await emitClient(npmCtx.helper, 1, { id: 'n1', type: 'exec', cmd: 'npm', argv: ['--version'] });
    const npmResult = messagesTo(npmCtx.spawnState, 1).filter((m) => m.type === 'result' && m.id === 'n1').pop();
    const npmCall = npmCtx.execCalls.filter((c) => c.file !== 'where.exe').pop();
    check('npm runs npm-cli.js with process.execPath',
      npmResult?.ok === true && npmCall?.file === process.execPath
      && npmCall.args[0] === npmCliPath
      && npmCall.args[1] === '--version');
    await npmCtx.helper.stop();
    await ctx.helper.stop();
  }

  {
    const home = safeSubdir('info-home');
    const pm2Home = path.join(home, '.pm2');
    fs.mkdirSync(pm2Home, { recursive: true });
    fs.writeFileSync(path.join(pm2Home, 'pm2.pid'), '12345\n');
    fs.writeFileSync(path.join(pm2Home, 'dump.pm2'), '["app"]');
    const ctx = await makeHelper({
      name: 'info',
      whereResult: { success: true, stdout: 'C:\\Tools\\pm2.exe\r\n', stderr: '', exitCode: 0 },
      deps: { home, pm2HomeDir: pm2Home, pm2PipeExists: false, user: 'op-user' },
    });
    await authService(ctx, { connId: 1 });
    const beforeInfoCommands = ctx.execCalls.filter((c) => c.file !== 'where.exe').length;
    await emitClient(ctx.helper, 1, { id: 'info-1', type: 'info' });
    const infoReply = messagesTo(ctx.spawnState, 1).filter((m) => m.id === 'info-1').pop();
    check('info is read-only and reports pm2 state from where.exe + pid/dump files',
      infoReply?.type === 'info' && infoReply?.version === TEST_VERSION && infoReply?.protocol === 1
      && infoReply?.pm2?.installed === true && infoReply?.pm2?.daemonRunning === true
      && infoReply?.pm2?.path === 'C:\\Tools\\pm2.exe' && infoReply?.pm2?.dumpExists === true
      && infoReply?.operator?.user === 'op-user' && infoReply?.operator?.home === home
      && ctx.execCalls.filter((c) => c.file !== 'where.exe').length === beforeInfoCommands);
    fs.writeFileSync(path.join(pm2Home, 'pm2.pid'), '0\n');
    fs.writeFileSync(path.join(pm2Home, 'dump.pm2'), '');
    await emitClient(ctx.helper, 1, { id: 'info-2', type: 'info' });
    const info2 = messagesTo(ctx.spawnState, 1).filter((m) => m.id === 'info-2').pop();
    check('info reports daemonRunning false for a bad pid and dumpExists false for an empty dump',
      info2?.pm2?.daemonRunning === false && info2?.pm2?.dumpExists === false);
    await ctx.helper.stop();
  }

  {
    const ctx = await makeHelper({ name: 'operator-forward' });
    const ws = ctx.spawnState;

    // No service connected yet.
    await emitConnected(ctx.helper, 10, 'operator');
    const opHello = messagesTo(ws, 10).find((m) => m.type === 'hello');
    check('operator connection also receives hello', opHello?.version === TEST_VERSION);
    await emitClient(ctx.helper, 10, { type: 'operator-request', reqId: 'no-svc', cmd: 'nginx-start' });
    const unreachable = messagesTo(ws, 10).find((m) => m.type === 'operator-response' && m.reqId === 'no-svc');
    check('operator request with no service replies service_unreachable',
      unreachable?.ok === false && unreachable?.code === 'service_unreachable'
      && unreachable?.output === 'The Easy DevOps service is not connected to the operator helper.'
      && typeof unreachable?.message === 'string' && typeof unreachable?.fix === 'string');

    await emitClient(ctx.helper, 10, { type: 'operator-request', reqId: 'bad-cmd', cmd: 'nginx-kill' });
    const badCmd = messagesTo(ws, 10).find((m) => m.type === 'operator-response' && m.reqId === 'bad-cmd');
    check('operator unknown cmd replies command_not_allowed',
      badCmd?.ok === false && badCmd?.code === 'command_not_allowed'
      && typeof badCmd?.message === 'string' && typeof badCmd?.fix === 'string');
    await emitClient(ctx.helper, 10, { type: 'exec', id: 'op-exec', cmd: 'pm2', argv: ['jlist'] });
    const badType = messagesTo(ws, 10).filter((m) => m.type === 'operator-response').pop();
    check('operator unknown message type replies command_not_allowed with reqId echoed',
      badType?.ok === false && badType?.code === 'command_not_allowed');

    // Connect and authenticate the service channel.
    await authService(ctx, { connId: 1 });
    await emitClient(ctx.helper, 10, { type: 'operator-request', reqId: 'r1', cmd: 'nginx-reload' });
    const forwarded = messagesTo(ws, 1).filter((m) => m.type === 'operator-request' && m.reqId === 'r1').pop();
    check('operator request is forwarded to the authenticated service connection',
      forwarded?.cmd === 'nginx-reload');
    await emitClient(ctx.helper, 1, {
      type: 'operator-response', reqId: 'r1', ok: true, output: 'reloaded', code: 'ok',
    });
    const delivered = messagesTo(ws, 10).find((m) => m.type === 'operator-response' && m.reqId === 'r1');
    check('service operator-response is forwarded back to the owning operator connection',
      delivered?.ok === true && delivered?.output === 'reloaded' && delivered?.code === 'ok');

    // Pending operator request when the service disconnects fails safe.
    await emitClient(ctx.helper, 10, { type: 'operator-request', reqId: 'r2', cmd: 'nginx-test' });
    await emitClosed(ctx.helper, 1);
    const dropped = messagesTo(ws, 10).find((m) => m.type === 'operator-response' && m.reqId === 'r2');
    check('service disconnect answers a pending operator request with service_unreachable',
      dropped?.ok === false && dropped?.code === 'service_unreachable'
      && readStatus(ctx.paths).serviceConnected === false);
    await ctx.helper.stop();
  }

  {
    const ctx = await makeHelper({
      name: 'log-rotate',
      prepare: (paths) => {
        fs.mkdirSync(path.dirname(paths.logPath), { recursive: true });
        fs.writeFileSync(paths.logPath, 'x'.repeat(1024 * 1024 + 10));
      },
    });
    await ctx.helper.handleHostLine('not json at all');
    check('log over 1 MiB rotates once to .1 and continues logging',
      fs.existsSync(`${ctx.paths.logPath}.1`)
      && fs.statSync(`${ctx.paths.logPath}.1`).size > 1024 * 1024
      && fs.statSync(ctx.paths.logPath).size < 1024 * 1024
      && readLog(ctx.paths).includes('unexpected output'));
    await ctx.helper.stop();
  }

  // ── 5. Boot restore once at start (injected clock/fs/exec) ─────────────────
  setGroup('5. Boot restore');
  {
    const home = safeSubdir('boot-home');
    const pm2Home = path.join(home, '.pm2');
    fs.mkdirSync(pm2Home, { recursive: true });
    fs.writeFileSync(path.join(pm2Home, 'dump.pm2'), '["app"]');
    const calls = [];
    const fakeExec = async (file, args = [], options = {}) => {
      if (typeof options.input === 'string') {
        const payload = JSON.parse(options.input);
        calls.push({ file: payload.file, args: [...payload.args] });
        if (payload.args[1] === 'jlist' && typeof options.onData === 'function') {
          options.onData(JSON.stringify([{ name: 'app', pm2_env: { status: 'online' } }]), 'stdout');
        }
        return { success: true, stdout: '', stderr: '', exitCode: 0 };
      }
      calls.push({ file, args: [...args] });
      if (file === 'where.exe') return { success: true, stdout: `${defaultWherePath}\r\n`, stderr: '', exitCode: 0 };
      if (args[args.length - 1] === 'jlist') {
        return {
          success: true,
          stdout: JSON.stringify([{ name: 'app', pm2_env: { status: 'online' } }]),
          stderr: '',
          exitCode: 0,
        };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    let gateOptions = null;
    const ctx = await makeHelper({
      name: 'boot-resurrect',
      deps: {
        exec: fakeExec,
        isServerMode: () => true,
        bootRestoreEnabled: () => true,
        bootStartGate: (opts) => { gateOptions = opts; return { firstStart: true, reason: 'first start' }; },
        home,
        pm2HomeDir: pm2Home,
        pm2PipeExists: false,
        user: 'op',
        now: () => 1_800_000_000_000,
      },
    });
    const bootResult = await ctx.helper.bootRestorePromise;
    const commandCalls = calls.filter((c) => c.file !== 'where.exe');
    check('boot restore uses the helper marker, runs pm2 resurrect then jlist (no save) and verifies online apps',
      gateOptions?.markerFile === path.join(ctx.dataDir, 'operator-helper', 'pm2-boot-marker.json')
      && gateOptions?.fsApi === fs
      && commandCalls.length === 2
      && commandCalls[0].file === process.execPath
      && JSON.stringify(commandCalls[0].args) === JSON.stringify([derivedPm2Js, 'resurrect'])
      && JSON.stringify(commandCalls[1].args) === JSON.stringify([derivedPm2Js, 'jlist'])
      && !commandCalls.some((c) => c.args.includes('save'))
      && readLog(ctx.paths).includes('boot restore: 1 of 1 apps online')
      && bootResult?.action === 'resurrected' && bootResult?.ok === true,
      JSON.stringify({ commands: commandCalls.map((c) => c.args), result: bootResult }));
    await ctx.helper.stop();
  }

  {
    const home = safeSubdir('boot-running-home');
    const pm2Home = path.join(home, '.pm2');
    fs.mkdirSync(pm2Home, { recursive: true });
    fs.writeFileSync(path.join(pm2Home, 'dump.pm2'), '["app"]');
    fs.writeFileSync(path.join(pm2Home, 'pm2.pid'), '9876');
    const calls = [];
    const ctx = await makeHelper({
      name: 'boot-running',
      deps: {
        exec: async (file, args) => {
          calls.push({ file, args: [...args] });
          if (file === 'where.exe') return { success: true, stdout: `${defaultWherePath}\r\n`, stderr: '', exitCode: 0 };
          return { success: true, stdout: '', stderr: '', exitCode: 0 };
        },
        isServerMode: () => true,
        bootRestoreEnabled: () => true,
        bootStartGate: () => ({ firstStart: true, reason: 'first start' }),
        home,
        pm2HomeDir: pm2Home,
        pm2PipeExists: false,
      },
    });
    await ctx.helper.bootRestorePromise;
    const logText = readLog(ctx.paths);
    check('boot restore skips with one line when the PM2 daemon is already running',
      !calls.some((c) => c.file !== 'where.exe')
      && (logText.match(/boot restore: skipped because/g) ?? []).length === 1
      && logText.includes('already running')
      && logText.includes('boot restore: first start since boot=yes'),
      logText.slice(-400));
    await ctx.helper.stop();
  }

  {
    const calls = [];
    const ctx = await makeHelper({
      name: 'boot-gate-blocked',
      deps: {
        exec: async (file, args) => {
          calls.push({ file, args: [...args] });
          if (file === 'where.exe') return { success: true, stdout: `${defaultWherePath}\r\n`, stderr: '', exitCode: 0 };
          return { success: true, stdout: '', stderr: '', exitCode: 0 };
        },
        isServerMode: () => true,
        bootRestoreEnabled: () => true,
        pm2PipeExists: false,
        bootStartGate: () => ({ firstStart: false, reason: 'could not record this boot (EACCES)' }),
      },
    });
    await ctx.helper.bootRestorePromise;
    check('boot restore does not run when the first-start marker cannot be recorded, and says why once',
      !calls.some((c) => c.file !== 'where.exe')
      && (readLog(ctx.paths).match(/boot restore: skipped because/g) ?? []).length === 1
      && readLog(ctx.paths).includes('could not record this boot'));
    await ctx.helper.stop();
  }

  {
    let gateCalled = false;
    const ctx = await makeHelper({
      name: 'boot-disabled',
      deps: {
        isServerMode: () => true,
        bootRestoreEnabled: () => false,
        pm2PipeExists: false,
        bootStartGate: () => { gateCalled = true; return { firstStart: true, reason: 'first start' }; },
      },
    });
    await ctx.helper.bootRestorePromise;
    check('boot restore records the boot through the gate and skips in one line when the setting is off',
      gateCalled === true
      && (readLog(ctx.paths).match(/boot restore: skipped because/g) ?? []).length === 1
      && readLog(ctx.paths).includes('turned off'));
    await ctx.helper.stop();
  }

  // ── 6. pipe-host.ps1 source checks ─────────────────────────────────────────
  setGroup('6. pipe-host.ps1 source checks');
  {
    const scriptPath = path.join(ROOT, 'src', 'core', 'helper', 'pipe-host.ps1');
    const text = fs.readFileSync(scriptPath, 'utf8');
    check('pipe-host.ps1 is ASCII', /^[\x00-\x7F]*$/.test(text));
    check('uses NamedPipeServerStream and PipeSecurity with an explicit protected ACL',
      /NamedPipeServerStream/.test(text)
      && /PipeSecurity/.test(text)
      && /SetAccessRuleProtection\(\$true,\s*\$false\)/.test(text)
      && /PipeAccessRights\]::FullControl/.test(text)
      && /PipeAccessRights\]::ReadWrite/.test(text));
    check('creates the pipe with the documented direction, byte mode, WriteThrough and instance guard',
      /PipeDirection\]::InOut/.test(text)
      && /PipeTransmissionMode\]::Byte/.test(text)
      && /PipeOptions\]::WriteThrough/.test(text)
      && /PipeOptions\]::FirstPipeInstance/.test(text)
      && text.includes('maxNumberOfServerInstances 1')
      && /\$MaxServerInstances\s*=\s*[2-9]\d*/.test(text));
    check('reads the DACL back with GetAccessControl and exits 2 when it does not match',
      /GetAccessControl\(/.test(text)
      && /GetAccessRules\(/.test(text)
      && /unexpected Allow ACE/.test(text)
      && /missing the Allow ACE/.test(text)
      && /exit 2/.test(text));
    check('identifies clients by SID with GetImpersonationUserName and logs refused clients',
      /GetImpersonationUserName\(/.test(text)
      && /Resolve-ClientSid/.test(text)
      && /Translate\(\[System\.Security\.Principal\.SecurityIdentifier\]\)/.test(text)
      && /\$serviceSidSet\.ContainsKey\(\[string\]\$clientSid\)/.test(text)
      && /-ieq \[string\]\$OperatorSid/.test(text)
      && /refused pipe client /.test(text)
      && !/-ieq \$ServiceAccount/.test(text));
    check('accepts the live service SIDs passed at start in addition to NT SERVICE\\EasyDevOps',
      /-ServiceSids/.test(text)
      && /\[string\]\$ServiceSids -split ';'/.test(text)
      && /NT SERVICE\\EasyDevOps/.test(text)
      && /display name for logs only/.test(text));
    check('supports concurrent connections with a RunspacePool and per-connection reader',
      /RunspacePool/.test(text)
      && /WaitForConnection/.test(text)
      && /StreamReader/.test(text)
      && /AddScript\(\$ReaderScript\)/.test(text));
    check('emits connected/closed/line frames with conn ids and relays stdin lines',
      /ordered\]@\{ conn = \[int\]\$Entry\.Id; line = \[string\]\$line \}/.test(text)
      && /ordered\]@\{ conn = \[int\]\$nextId; event = 'connected'; role = \[string\]\$role; sid = \[string\]\$clientSid; name = \[string\]\$clientName; pid = \$clientPidValue; via = \[string\]\$via \}/.test(text)
      && /ordered\]@\{ conn = \[int\]\$Entry\.Id; event = 'closed' \}/.test(text)
      && /WriteLine\(\[string\]\$msg\.line\)/.test(text));
    check('checks only that the key file exists and never prints it; no shell or expression invocation',
      /Test-Path -LiteralPath \$KeyFile -PathType Leaf/.test(text)
      && !/Get-Content|ReadAllText|ReadAllBytes/.test(text)
      && !/cmd\.exe/i.test(text)
      && !/Invoke-Expression/i.test(text)
      && !/Start-Process/i.test(text));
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

main().catch((e) => {
  process.stderr.write(String(e?.stack || e) + '\n');
  process.exit(1);
});
