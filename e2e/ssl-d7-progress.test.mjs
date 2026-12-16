/**
 * 1.4.11 D.7: issuance progress order.
 *
 * Progress layer invariants (auto-close earlier running stages, ignore an
 * earlier running event after a later terminal stage, throttled events leave
 * in stage order) and the issueCertificate flow when acme-client skips
 * challengeCreateFn (cached valid authorization).
 *
 * Run with:  node e2e/run.mjs ssl-d7-progress
 *
 * No real DNS, HTTP, TLS, ACME or nginx is touched: every collaborator is
 * injected and files stay under the runner's temporary data directory.
 */

// MUST be the first import: guard refuses to run without EZ_TEST and a
// throwaway EASY_DEVOPS_DATA_DIR set before Node started.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n== ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const DAY = 86_400_000;

function validStubCertificatePair(domain) {
  const forge = require('node-forge');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = '03';
  cert.validity.notBefore = new Date(Date.now() - DAY);
  cert.validity.notAfter = new Date(Date.now() + 30 * DAY);
  const subject = [{ name: 'commonName', value: domain }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: domain }] }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return {
    privateKey,
    certificate: forge.pki.certificateToPem(cert),
  };
}

/** Fake acme-client; when skipChallenge is true the cached-authz case occurs. */
function acmeStub({ skipChallenge = false } = {}) {
  const pair = validStubCertificatePair('stage.example.com');
  return {
    directory: {
      letsencrypt: {
        staging: 'https://acme-staging.invalid/directory',
        production: 'https://acme.invalid/directory',
      },
    },
    crypto: {
      createPrivateKey: () => 'stub-account-key',
      createCsr: async () => [Buffer.from(pair.privateKey), Buffer.from('stub-csr')],
    },
    Client: class {
      constructor(options) { this.options = options; }
      auto(args) {
        return (async () => {
          if (!skipChallenge && typeof args.challengeCreateFn === 'function') {
            await args.challengeCreateFn({}, { token: 'tok' }, 'tok.keyauth');
            if (typeof args.challengeRemoveFn === 'function') {
              await args.challengeRemoveFn({}, { token: 'tok' });
            }
          }
          return pair.certificate;
        })();
      }
    },
  };
}

const fakeRun = async (cmd) => {
  if (/pgrep|tasklist|Get-Process/i.test(cmd)) {
    return { success: true, stdout: process.platform === 'win32' ? 'nginx.exe 123' : '123', stderr: '', exitCode: 0 };
  }
  return { success: true, stdout: '', stderr: '', exitCode: 0 };
};

async function main() {
  // Keep certificates beside the temporary data directory: Easy DevOps
  // refuses an sslDir inside the dataDir (private key ownership check).
  const scratch = path.join(path.dirname(TEST_DATA_DIR), 'ssl-d7');
  const sslDir = path.join(scratch, 'ssl');
  const nginxDir = path.join(scratch, 'nginx');
  assertInsideTestDataDir(sslDir, 'create the test ssl dir');
  fs.mkdirSync(sslDir, { recursive: true });
  fs.mkdirSync(nginxDir, { recursive: true });

  const { loadConfig, saveConfig } = await import(srcUrl('core/config.js'));
  saveConfig({
    ...loadConfig(),
    sslDir,
    nginxDir,
    acmeEmail: 'ops@example.com',
    sslChallengeMode: 'proxy',
  });

  const progressModule = await import(srcUrl('core/ssl/progress.js'));
  const issuer = await import(srcUrl('core/ssl-issuer.js'));

  setGroup('1. Progress stage order invariant');
  {
    check('PROGRESS_STAGE_ORDER matches ISSUANCE_STAGES strings in order',
      JSON.stringify(progressModule.PROGRESS_STAGE_ORDER) === JSON.stringify(issuer.ISSUANCE_STAGES)
      && Object.isFrozen(progressModule.PROGRESS_STAGE_ORDER));

    const events = [];
    const p = progressModule.createSslProgress({
      opId: 'order-01',
      domain: 'order.example.com',
      onEvent: (event) => events.push(event),
      now: () => 1000,
      windowMs: 0,
    });
    p.report('challenge ready', 'running', 'listening');
    p.report('waiting for validation', 'ok', "Let's Encrypt accepted the challenge");

    const sequence = events.map((event) => `${event.stage}:${event.status}`);
    check('running challenge ready then waiting ok emits challenge ready ok first',
      JSON.stringify(sequence) === JSON.stringify([
        'challenge ready:running',
        'challenge ready:ok',
        'waiting for validation:ok',
      ]), sequence.join(', '));
    check('the auto-closed stage says why it finished',
      /finished before the next stage started/.test(events[1]?.detail ?? ''), events[1]?.detail);
    check('no stage is left running after a later stage finished',
      events.filter((event) => event.status === 'running').every((event) => {
        const later = events.slice(events.indexOf(event) + 1)
          .find((other) => other.stage === event.stage && other.status !== 'running');
        return Boolean(later);
      }));
  }

  {
    const events = [];
    const p = progressModule.createSslProgress({
      opId: 'order-02',
      domain: 'late-running.example.com',
      onEvent: (event) => events.push(event),
      now: () => 1000,
      windowMs: 0,
    });
    p.report('challenge ready', 'running');
    p.report('waiting for validation', 'ok');
    const before = events.length;
    p.report('challenge ready', 'running', 'late heartbeat');
    check('an earlier stage reported running after a later terminal stage is ignored',
      events.length === before
      && !events.some((event) => event.stage === 'challenge ready' && event.status === 'running' && event.detail === 'late heartbeat'),
      events.map((event) => `${event.stage}:${event.status}`).join(', '));

    const beforeTerminal = events.length;
    p.report('waiting for validation', 'running', 'terminal tried to go back to running');
    check('a terminal stage cannot go back to running',
      events.length === beforeTerminal);
  }

  setGroup('2. Throttled events keep stage order');
  {
    let now = 2_000_000;
    const sent = [];
    const scheduled = [];
    const p = progressModule.createSslProgress({
      opId: 'throttle-order-01',
      domain: 'throttle-order.example.com',
      onEvent: (event) => sent.push(event),
      now: () => now,
      schedule: (fn) => { scheduled.push(fn); return { unref() {} }; },
      cancel: () => {},
    });

    p.report('preflight', 'running');
    p.report('preflight', 'ok');
    p.report('account and order', 'running');
    p.report('account and order', 'ok');
    p.report('challenge ready', 'running');
    p.report('challenge ready', 'ok', 'token served');
    p.report('waiting for validation', 'running');
    p.report('waiting for validation', 'ok', 'validated');
    p.report('certificate received', 'ok', 'issued');

    check('the budget still holds five events and queues the rest', sent.length === 5, String(sent.length));
    now += 1000;
    p.flush();

    const after = sent.slice(5).map((event) => `${event.stage}:${event.status}`);
    check('flush emits earlier stages before later ones',
      JSON.stringify(after) === JSON.stringify([
        'challenge ready:ok',
        'waiting for validation:ok',
        'certificate received:ok',
      ]), after.join(', '));

    const finalByStage = new Map();
    for (const event of sent) finalByStage.set(event.stage, event.status);
    check('no stage stays running in the final state',
      [...finalByStage.values()].every((status) => status !== 'running'),
      JSON.stringify([...finalByStage.entries()]));
  }

  {
    let now = 3_000_000;
    const sent = [];
    const p = progressModule.createSslProgress({
      opId: 'throttle-terminal-01',
      domain: 'throttle-terminal.example.com',
      onEvent: (event) => sent.push(event),
      now: () => now,
      schedule: () => ({ unref() {} }),
      cancel: () => {},
    });
    for (const [stage, status, detail] of [
      ['preflight', 'running', ''],
      ['preflight', 'ok', ''],
      ['account and order', 'running', ''],
      ['account and order', 'ok', ''],
      ['challenge ready', 'running', 'listening'],
    ]) {
      p.report(stage, status, detail);
    }
    p.report('challenge ready', 'failed', 'real failure');
    p.report('challenge ready', 'running', 'late heartbeat must not replace failure');
    check('a pending terminal event is not replaced by a running one', p.pendingCount() === 1);
    now += 1000;
    p.flush();
    const challengeEvents = sent.filter((event) => event.stage === 'challenge ready');
    check('the failed state survives the throttled running event',
      challengeEvents.some((event) => event.status === 'failed')
      && !challengeEvents.some((event) => event.status === 'running' && event.detail === 'late heartbeat'),
      challengeEvents.map((event) => `${event.status}:${event.detail ?? ''}`).join(' | '));
  }

  setGroup('3. issueCertificate reports challenge ready ok when the ACME callback is skipped');
  {
    const events = [];
    const result = await issuer.issueCertificate('stage.example.com', {
      email: 'ops@example.com',
      mode: 'proxy',
      staging: true,
      opId: 'skip-challenge-01',
      onEvent: (event) => events.push(event),
      run: fakeRun,
      deps: {
        acme: acmeStub({ skipChallenge: true }),
        preflight: async () => ({
          ok: true,
          results: [{ id: 'dns:stage.example.com', status: 'ok', message: 'ok', fix: '' }],
          proxied: false,
        }),
        withChallengeServer: async (port, fn) => fn({ setToken() {}, removeToken() {} }),
        verifyHttps: async () => ({ ok: true, message: 'ok' }),
        progress: { maxPerWindow: 1000, windowMs: 0 },
      },
    });

    const sequence = events.map((event) => `${event.stage}:${event.status}`);
    const challengeOk = events.find((event) => event.stage === 'challenge ready' && event.status === 'ok');
    const waitingOk = events.find((event) => event.stage === 'waiting for validation' && event.status === 'ok');
    check('the issuance succeeds', result.success === true);
    check('challenge ready is reported ok with the already-validated detail',
      challengeOk?.detail === 'Challenge already validated', challengeOk?.detail);
    check('challenge ready ok comes before waiting for validation ok',
      sequence.indexOf('challenge ready:ok') !== -1
      && sequence.indexOf('challenge ready:ok') < sequence.indexOf('waiting for validation:ok'),
      sequence.join(', '));
    check('waiting for validation is still ok after it', Boolean(waitingOk));
    const finalByStage = new Map();
    for (const event of events) finalByStage.set(event.stage, event.status);
    check('no stage is left running in the full issue flow',
      [...finalByStage.values()].every((status) => status !== 'running'),
      JSON.stringify([...finalByStage.entries()]));
  }

  {
    const events = [];
    const result = await issuer.issueCertificate('stage.example.com', {
      email: 'ops@example.com',
      mode: 'standalone',
      allowStop: true,
      staging: true,
      opId: 'skip-challenge-02',
      onEvent: (event) => events.push(event),
      run: fakeRun,
      deps: {
        acme: acmeStub({ skipChallenge: true }),
        preflight: async () => ({
          ok: true,
          results: [{ id: 'dns:stage.example.com', status: 'ok', message: 'ok', fix: '' }],
          proxied: false,
        }),
        withChallengeServer: async (port, fn) => fn({ setToken() {}, removeToken() {} }),
        verifyHttps: async () => ({ ok: true, message: 'ok' }),
        progress: { maxPerWindow: 1000, windowMs: 0 },
      },
    });
    const challengeOk = events.find((event) => event.stage === 'challenge ready' && event.status === 'ok');
    const sequence = events.map((event) => `${event.stage}:${event.status}`);
    check('standalone flow also reports challenge ready ok when the callback is skipped',
      challengeOk?.detail === 'Challenge already validated'
      && sequence.indexOf('challenge ready:ok') < sequence.indexOf('waiting for validation:ok'),
      `${challengeOk?.detail}: ${sequence.join(', ')}`);
    check('standalone skip still succeeds', result.success === true);
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'='.repeat(60)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  process.stderr.write(String(e.stack || e) + '\n');
  process.exit(1);
});
