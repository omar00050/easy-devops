/**
 * 1.4.10 SSL renewal: preflight diagnosis (G.5), served-certificate success
 * (G.6), urgent alerts and failingRenewals (G.7), unattended/manual stop rules
 * (G.8) and the renewal window (G.9).
 *
 * Run with:  node e2e/run.mjs ssl-renewal-1410
 *
 * No real DNS, HTTP, TLS, ACME, nginx or PM2 is touched: every collaborator is
 * injected and everything written stays under the runner's temporary area.
 */

// MUST be the first import: the guard refuses to run unless EZ_TEST and a
// throwaway EASY_DEVOPS_DATA_DIR were set before Node started.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const DAY = 86_400_000;

function writeCert(sslDir, domain, names, daysLeft = 30) {
  const forge = require('node-forge');
  const dir = path.join(sslDir, domain);
  assertInsideTestDataDir(dir, `write the test certificate for ${domain}`);
  fs.mkdirSync(dir, { recursive: true });

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const expiry = new Date(Date.now() + daysLeft * DAY + DAY / 2);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(expiry.getTime() - 90 * DAY);
  cert.validity.notAfter = expiry;
  const subject = [{ name: 'commonName', value: names[0] }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());

  const certPath = path.join(dir, 'fullchain.pem');
  const pem = forge.pki.certificateToPem(cert);
  fs.writeFileSync(certPath, pem);
  fs.writeFileSync(path.join(dir, 'privkey.pem'), privateKey);
  return { dir, certPath, pem };
}

function certFingerprint(pem) {
  return new crypto.X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();
}

function dnsMock({ a = [], aaaa = [], any = [], aErr = null } = {}) {
  const make = (values, err) => async () => {
    if (err) {
      const error = new Error(err);
      error.code = err;
      throw error;
    }
    return values;
  };
  return { resolve4: make(a, aErr), resolve6: make(aaaa), resolveAny: make(any) };
}

/** Challenge listener stand-in that records the served token. */
function challengeMock({ onGet }) {
  const served = new Map();
  const calls = [];
  return {
    served,
    calls,
    deps: {
      serveChallenge: async (port, token, expected, fn) => {
        served.set(token, expected);
        return fn();
      },
      httpGet: async (url, opts = {}) => {
        calls.push({ url, opts });
        const token = new URL(url).pathname.split('/').pop();
        const expected = served.get(token) ?? '';
        return onGet({ url, opts, token, expected });
      },
    },
  };
}

const isLoopbackUrl = (url) => /^http:\/\/(127\.0\.0\.1|\[::1\]):/.test(url);

async function main() {
  const scratch = path.join(TEST_DATA_DIR, 'scratch', 'ssl-1410');
  const sslDir = path.join(scratch, 'ssl');
  const nginxDir = path.join(scratch, 'nginx');
  assertInsideTestDataDir(sslDir, 'create the test ssl dir');
  assertInsideTestDataDir(nginxDir, 'create the test nginx dir');
  fs.mkdirSync(sslDir, { recursive: true });
  fs.mkdirSync(nginxDir, { recursive: true });

  const { loadConfig, saveConfig } = await import(srcUrl('core/config.js'));
  const { dbSet } = await import(srcUrl('core/db.js'));
  const preflight = await import(srcUrl('core/ssl/preflight.js'));
  const issuer = await import(srcUrl('core/ssl-issuer.js'));
  const renewal = await import(srcUrl('core/cert-renewal.js'));
  const events = await import(srcUrl('core/events.js'));
  const monitors = await import(srcUrl('core/jobs/monitors.js'));
  const dispatch = await import(srcUrl('core/notifications/dispatch.js'));
  const domainNotifier = await import(srcUrl('core/domainNotifier.js'));

  const setConfig = (overrides = {}) => saveConfig({
    ...loadConfig(),
    sslDir,
    nginxDir,
    acmeEmail: 'ops@example.com',
    sslChallengeMode: 'auto',
    sslAutoRenew: true,
    sslAutoRenewDays: 7,
    ...overrides,
  });
  const resetRenewalState = () => {
    dbSet('sslAutoRenewState', {});
    domainNotifier.clearAllNotificationState();
  };

  // ── 1. G.5 preflight: redirect follow + loopback diagnosis ─────────────────
  setGroup('1. G.5 preflight — HTTPS redirect and loopback diagnosis');
  setConfig();

  {
    const httpsCalls = [];
    const challenge = challengeMock({
      onGet: ({ url }) => {
        if (isLoopbackUrl(url)) return { ok: true, status: 404, body: 'loopback?', headers: {} };
        const parsed = new URL(url);
        return {
          ok: true,
          status: 301,
          body: '',
          headers: { location: `https://${parsed.hostname}${parsed.pathname}` },
        };
      },
    });
    const outcome = await preflight.runPreflight('redirect.example.com', {
      httpPort: 8080,
      deps: {
        ...dnsMock({ a: ['10.0.0.5'] }),
        ...challenge.deps,
        localAddresses: ['10.0.0.5'],
        httpsGet: async (url, opts) => {
          httpsCalls.push({ url, opts });
          const parsed = new URL(url);
          const token = parsed.pathname.split('/').pop();
          return { ok: true, status: 200, body: challenge.served.get(token) ?? '', headers: {} };
        },
      },
    });
    const http = outcome.results.find((r) => r.id === 'http:redirect.example.com');
    check('a 3xx to https://<candidate> is followed once over TLS with SNI',
      httpsCalls.length === 1
      && httpsCalls[0].opts.servername === 'redirect.example.com'
      && httpsCalls[0].opts.hostHeader === 'redirect.example.com');
    check('the token through the HTTPS redirect makes the check ok',
      outcome.ok === true && http?.status === 'ok'
      && /reaches this server through the HTTPS redirect/.test(http?.message ?? ''),
      http?.message);
    check('reachesUs is recorded for a redirect-served token', outcome.reachesUs === true);
  }

  // The incident shape before regeneration: Cloudflare redirects to https,
  // port 80 on this machine DOES route the challenge, but 443 does not. This
  // must be "this nginx does not route it" on 443, never "another server".
  for (const local443Serves of [false, true]) {
    const challenge = challengeMock({
      onGet: ({ url, expected }) => {
        if (isLoopbackUrl(url)) return { ok: true, status: 200, body: expected, headers: {} };
        const parsed = new URL(url);
        return { ok: true, status: 301, body: '', headers: { location: `https://${parsed.hostname}${parsed.pathname}` } };
      },
    });
    const outcome = await preflight.runPreflight('cfhttps.example.com', {
      httpPort: 8080,
      deps: {
        ...dnsMock({ a: ['10.0.0.5'] }),
        ...challenge.deps,
        localAddresses: ['10.0.0.5'],
        locateServerBlock: async () => ({ file: 'conf.d/cfhttps.example.com.conf', reason: 'no challenge location' }),
        httpsGet: async (url) => {
          const parsed = new URL(url);
          const token = parsed.pathname.split('/').pop();
          if (parsed.hostname === '127.0.0.1') {
            return local443Serves
              ? { ok: true, status: 200, body: challenge.served.get(token) ?? '', headers: {} }
              : { ok: true, status: 404, body: 'nginx 404', headers: {} };
          }
          return { ok: true, status: 404, body: 'edge 404', headers: {} };
        },
      },
    });
    const http = outcome.results.find((r) => r.id === 'http:cfhttps.example.com');
    if (!local443Serves) {
      check('redirect + local 443 not routing -> "this nginx does not route" on 443, with the fix id',
        http?.status === 'fail' && /does not route the challenge/.test(http?.message ?? '')
        && http?.fixId === 'add-challenge-location' && http?.reason === 'no challenge location on port 443'
        && !/another server/.test(http?.message ?? ''), http?.message);
    } else {
      check('redirect + local 443 routing but public https not -> names the public HTTPS path, never "another server"',
        http?.status === 'fail' && /does not reach this server's challenge/.test(http?.message ?? '')
        && !/another server/.test(http?.message ?? ''), http?.message);
    }
  }

  {
    const challenge = challengeMock({
      onGet: ({ url, expected }) => (isLoopbackUrl(url)
        ? { ok: true, status: 200, body: expected, headers: {} }
        : { ok: true, status: 404, body: 'other', headers: {} }),
    });
    const outcome = await preflight.runPreflight('other.example.com', {
      httpPort: 8080,
      deps: {
        ...dnsMock({ a: ['10.0.0.5'] }),
        ...challenge.deps,
        localAddresses: ['10.0.0.5'],
      },
    });
    const http = outcome.results.find((r) => r.id === 'http:other.example.com');
    check('loopback serves the token → another server answers (HTTP <status>)',
      outcome.ok === false && http?.status === 'fail'
      && http?.message === 'another server answers for other.example.com (HTTP 404)',
      http?.message);
    check('the loopback probe used 127.0.0.1 with Host: candidate',
      challenge.calls.some((call) => call.url.startsWith('http://127.0.0.1:8080/')
        && call.opts?.hostHeader === 'other.example.com'));
  }

  {
    const challenge = challengeMock({
      onGet: ({ url }) => (isLoopbackUrl(url)
        ? { ok: true, status: 404, body: 'not the token', headers: {} }
        : { ok: true, status: 404, body: 'not the token', headers: {} }),
    });
    const outcome = await preflight.runPreflight('nottoken.example.com', {
      httpPort: 8080,
      deps: {
        ...dnsMock({ a: ['10.0.0.5'] }),
        ...challenge.deps,
        localAddresses: ['10.0.0.5'],
        locateServerBlock: async () => ({
          file: '/etc/nginx/conf.d/nottoken.example.com.conf',
          reason: 'no challenge location',
        }),
      },
    });
    const http = outcome.results.find((r) => r.id === 'http:nottoken.example.com');
    check('this nginx answered but did not route the challenge → new fail',
      outcome.ok === false && http?.status === 'fail'
      && http?.message === "this server's nginx answered but does not route the challenge for nottoken.example.com (config: /etc/nginx/conf.d/nottoken.example.com.conf, reason: no challenge location)",
      http?.message);
    check('the new result carries fixId, file and reason (old fields unchanged)',
      http?.fixId === 'add-challenge-location'
      && http?.file === '/etc/nginx/conf.d/nottoken.example.com.conf'
      && http?.reason === 'no challenge location'
      && typeof http?.fix === 'string' && /one-click fix/.test(http.fix),
      JSON.stringify({ fixId: http?.fixId, file: http?.file, reason: http?.reason }));
  }

  {
    // Default locateServerBlock scans conf.d for server_name and classifies
    // the block; hand-edited can be supplied by an injected classify().
    const scanNginx = path.join(scratch, 'nginx-scan');
    const confDir = path.join(scanNginx, 'conf', 'conf.d');
    fs.mkdirSync(confDir, { recursive: true });
    fs.writeFileSync(path.join(confDir, 'route.conf'), [
      'server {',
      ' listen 80;',
      ' server_name route.test;',
      ' location / { return 301 https://route.test$request_uri; }',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(confDir, 'before.conf'), [
      'server {',
      ' listen 80;',
      ' server_name before.test;',
      ' return 301 https://before.test$request_uri;',
      ' location ^~ /.well-known/acme-challenge/ { proxy_pass http://127.0.0.1:8089; }',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(confDir, 'hand.conf'), [
      'server {',
      ' listen 80;',
      ' server_name hand.test;',
      ' location ^~ /.well-known/acme-challenge/ { proxy_pass http://127.0.0.1:8089; }',
      '}',
    ].join('\n'));

    const noToken = challengeMock({
      onGet: ({ url }) => (isLoopbackUrl(url)
        ? { ok: true, status: 200, body: 'not token', headers: {} }
        : { ok: true, status: 404, body: 'not token', headers: {} }),
    });
    const common = {
      httpPort: 8080,
      deps: {
        ...dnsMock({ a: ['10.0.0.5'] }),
        ...noToken.deps,
        localAddresses: ['10.0.0.5'],
        nginxDir: scanNginx,
      },
    };
    const route = await preflight.runPreflight('route.test', common);
    const routeHttp = route.results.find((r) => r.id === 'http:route.test');
    check('default locator finds the conf.d file and reports no challenge location',
      routeHttp?.reason === 'no challenge location'
      && /route\.conf$/.test(routeHttp?.file ?? ''), JSON.stringify(routeHttp));

    const before = await preflight.runPreflight('before.test', common);
    const beforeHttp = before.results.find((r) => r.id === 'http:before.test');
    check('a server-level return before locations is reported as such',
      beforeHttp?.reason === 'redirect or return before locations',
      beforeHttp?.reason);

    const none = await preflight.runPreflight('missing.test', common);
    const noneHttp = none.results.find((r) => r.id === 'http:missing.test');
    check('no matching server block names the default server and the reason',
      noneHttp?.reason === 'no server block for this name'
      && noneHttp?.file === 'none: the default server answered',
      JSON.stringify({ file: noneHttp?.file, reason: noneHttp?.reason }));

    const hand = await preflight.runPreflight('hand.test', {
      ...common,
      deps: { ...common.deps, classify: () => 'hand-edited' },
    });
    const handHttp = hand.results.find((r) => r.id === 'http:hand.test');
    check('an injected classify() can mark the reason hand-edited',
      handHttp?.reason === 'hand-edited' && /hand\.conf$/.test(handHttp?.file ?? ''),
      JSON.stringify({ file: handHttp?.file, reason: handHttp?.reason }));
  }

  // ── 2. G.6 served certificate is what makes a renewal succeed ──────────────
  setGroup('2. G.6 served certificate — local handshake, success gating');
  setConfig();

  {
    const fixture = writeCert(sslDir, 'verify.example.com', ['verify.example.com'], 40);
    const hosts = [];
    const connect = (opts) => {
      hosts.push(opts);
      const socket = new EventEmitter();
      socket.destroy = () => {};
      socket.getPeerCertificate = () => ({ raw: Buffer.from(fixture.pem) });
      process.nextTick(() => {
        if (opts.host === '127.0.0.1') {
          const err = new Error('connect ECONNREFUSED');
          err.code = 'ECONNREFUSED';
          socket.emit('error', err);
        } else {
          socket.emit('secureConnect');
        }
      });
      return socket;
    };
    const verified = await issuer.verifyServedCertificate(
      'verify.example.com', fixture.certPath, { deps: { tlsConnect: connect } },
    );
    check('verifyServedCertificate tries 127.0.0.1:443 then ::1 with SNI',
      verified.ok === true
      && hosts.map((h) => h.host).join(',') === '127.0.0.1,::1'
      && hosts.every((h) => h.servername === 'verify.example.com' && h.port === 443),
      hosts.map((h) => `${h.host}:${h.port}/${h.servername}`).join(', '));
  }

  {
    const fixture = writeCert(sslDir, 'wrongfp.example.com', ['wrongfp.example.com'], 40);
    const other = writeCert(sslDir, 'otherfp.example.com', ['otherfp.example.com'], 40);
    const connect = () => {
      const socket = new EventEmitter();
      socket.destroy = () => {};
      socket.getPeerCertificate = () => ({ raw: Buffer.from(other.pem) });
      process.nextTick(() => socket.emit('secureConnect'));
      return socket;
    };
    const verified = await issuer.verifyServedCertificate(
      'wrongfp.example.com', fixture.certPath, { deps: { tlsConnect: connect } },
    );
    check('a served certificate with a different fingerprint fails verification',
      verified.ok === false && /not serving the new certificate/.test(verified.message ?? ''),
      verified.message);
  }

  {
    const harness = ({ verifyOk = true, reloadOk = true, behindCloudflare = false } = {}) => {
      const calls = { verify: 0, reload: 0 };
      return {
        calls,
        deps: {
          describe: async () => ({
            names: ['cf.example.com'], www: false, wildcard: false,
            validationMethod: 'http', source: 'certificate', served: null,
          }),
          lookupDomain: () => null,
          prepare: async () => ({ ok: true, regenerated: false }),
          issue: async () => ({
            success: true, mode: 'proxy', certPath: 'c', keyPath: 'k',
            preflight: { proxied: behindCloudflare },
          }),
          reload: async () => {
            calls.reload += 1;
            return { ok: reloadOk, output: reloadOk ? '' : 'nginx: [emerg] bad' };
          },
          nginxStatus: async () => ({ running: true }),
          verify: async () => {
            calls.verify += 1;
            return verifyOk
              ? { ok: true, message: 'the server is serving the new certificate' }
              : { ok: false, message: 'the server is not serving the new certificate yet' };
          },
        },
      };
    };

    const cf = harness({ behindCloudflare: true });
    const cfResult = await renewal.renewCertificate('cf.example.com', {
      behindCloudflare: true, deps: cf.deps,
    });
    check('a Cloudflare-proxied domain is verified locally too',
      cf.calls.verify === 1 && cfResult.httpsVerified === true && cfResult.success === true,
      `verify=${cf.calls.verify} success=${cfResult.success}`);

    const cfBad = harness({ behindCloudflare: true, verifyOk: false });
    const cfBadResult = await renewal.renewCertificate('cf.example.com', {
      behindCloudflare: true, deps: cfBad.deps,
    });
    check('a proxied domain whose local listener serves the old cert fails',
      cfBad.calls.verify === 1 && cfBadResult.success === false
      && cfBadResult.error?.step === 'served certificate');

    const failedReload = harness({ reloadOk: false });
    const reloadResult = await renewal.renewCertificate('cf.example.com', { deps: failedReload.deps });
    check('renewal with reload failed → success false, step served certificate, files kept',
      reloadResult.success === false
      && reloadResult.error?.step === 'served certificate'
      && /reload failed/.test(reloadResult.error?.cause ?? '')
      && reloadResult.certPath === 'c',
      `${reloadResult.error?.step}: ${reloadResult.error?.cause}`);
  }

  {
    const sslDirRetry = path.join(scratch, 'ssl-retry');
    fs.mkdirSync(sslDirRetry, { recursive: true });
    writeCert(sslDirRetry, 'mismatch.example.com', ['mismatch.example.com'], 20);
    setConfig({ sslDir: sslDirRetry });
    resetRenewalState();
    const info = {
      names: ['mismatch.example.com'], www: false, wildcard: false,
      validationMethod: 'http', source: 'certificate', served: null,
    };
    const t0 = 1_800_000_000_000;
    let attempts = 0;
    const runPass = (now) => renewal.runAutoRenewal({
      now,
      onEvent: async () => {},
      deps: {
        listCerts: async () => [{ domain: 'mismatch.example.com', daysLeft: 6 }],
        describe: async () => info,
        listDomains: () => [{
          name: 'mismatch.example.com', enabled: true,
          ssl: {
            enabled: true,
            certPath: path.join(sslDirRetry, 'mismatch.example.com', 'fullchain.pem'),
            keyPath: '',
          },
        }],
        renew: async (domain, options) => {
          attempts += 1;
          return renewal.renewCertificate(domain, {
            ...options,
            deps: {
              describe: async () => info,
              lookupDomain: () => null,
              prepare: async () => ({ ok: true, regenerated: false }),
              issue: async () => ({
                success: true, mode: 'proxy', certPath: 'c', keyPath: 'k', preflight: {},
              }),
              reload: async () => ({ ok: true, output: '' }),
              nginxStatus: async () => ({ running: true }),
              verify: async () => ({
                ok: false, message: 'the server is not serving the new certificate yet (nginx may not have reloaded)',
              }),
            },
          });
        },
        bumpRevision: () => {},
      },
    });

    const first = await runPass(t0);
    const state1 = renewal.getAutoRenewState()['mismatch.example.com'];
    check('a served fingerprint mismatch fails the renewal and records state failed',
      first.results[0]?.action === 'failed' && state1?.lastResult === 'failed'
      && /not serving the new certificate/.test(state1?.lastError ?? ''),
      JSON.stringify(state1));

    const tooSoon = await runPass(t0 + 60_000);
    check('it is not retried inside RENEW_RETRY_MS',
      attempts === 1 && tooSoon.results[0]?.action === 'skipped');

    const retried = await runPass(t0 + renewal.RENEW_RETRY_MS);
    check('it is retried on the next run after RENEW_RETRY_MS',
      attempts === 2 && retried.results[0]?.action === 'failed', `attempts=${attempts}`);
    setConfig({ sslDir });
    resetRenewalState();
  }

  {
    // describeCertificate adds served { notAfter, fingerprintMatches } from a
    // cached 10-minute local handshake; null when unreachable; never throws.
    const fixture = writeCert(sslDir, 'described.example.com', ['described.example.com'], 45);
    const fp = certFingerprint(fixture.pem);
    const notAfter = new Date(Date.now() + 12 * DAY).toISOString();
    let probeCalls = 0;
    let clock = 1_000_000;
    const probeServed = async () => {
      probeCalls += 1;
      return { notAfter, fingerprint256: fp };
    };
    const one = await renewal.describeCertificate('described.example.com', {
      sslDir, deps: { probeServed, now: () => clock },
    });
    const two = await renewal.describeCertificate('described.example.com', {
      sslDir, deps: { probeServed, now: () => clock + 60_000 },
    });
    check('describeCertificate reports served notAfter and fingerprintMatches',
      one.served?.notAfter === notAfter && one.served?.fingerprintMatches === true
      && two.served?.fingerprintMatches === true,
      JSON.stringify(one.served));
    check('the served handshake is cached for 10 minutes',
      probeCalls === 1, `probe calls=${probeCalls}`);
    await renewal.describeCertificate('described.example.com', {
      sslDir, deps: { probeServed, now: () => clock + renewal.SERVED_CERT_CACHE_MS + 1 },
    });
    check('after 10 minutes it is probed again', probeCalls === 2, `probe calls=${probeCalls}`);

    writeCert(sslDir, 'mismatched.example.com', ['mismatched.example.com'], 45);
    const mismatch = await renewal.describeCertificate('mismatched.example.com', {
      sslDir,
      deps: {
        probeServed: async () => ({ notAfter, fingerprint256: '00'.repeat(32) }),
        now: () => clock,
      },
    });
    check('a different served fingerprint has fingerprintMatches false',
      mismatch.served?.fingerprintMatches === false && typeof mismatch.served?.notAfter === 'string');

    writeCert(sslDir, 'unreachable.example.com', ['unreachable.example.com'], 45);
    const down = await renewal.describeCertificate('unreachable.example.com', {
      sslDir,
      deps: {
        probeServed: async () => { throw new Error('ECONNREFUSED'); },
        now: () => clock,
      },
    });
    check('an unreachable handshake never throws and yields served: null',
      down.served === null && down.names.includes('unreachable.example.com'));
  }

  // ── 3. G.7 alerts and failingRenewals + G.9 window ─────────────────────────
  setGroup('3. G.7 urgent alerts, failingRenewals, G.9 window');
  setConfig();

  {
    const urgent = events.createCertRenewFailedEvent('urgent.example.com', 3, 'boom', { now: 111 });
    const urgentAgain = events.createCertRenewFailedEvent('urgent.example.com', 3, 'boom', { now: 222 });
    const notUrgent = events.createCertRenewFailedEvent('later.example.com', 4, 'boom', { now: 111 });
    const notUrgentAgain = events.createCertRenewFailedEvent('later.example.com', 4, 'boom', { now: 222 });
    check('3 days left is urgent with severity danger',
      urgent.urgent === true && urgent.severity === 'danger');
    check('4 days left is not urgent', notUrgent.urgent === false);
    check('the urgent dedupe key includes the run time',
      urgent.dedupeKey !== urgentAgain.dedupeKey
      && urgent.id !== urgentAgain.id);
    check('every failure gets a per-run dedupe key, urgent or not (every failed renewal notifies)',
      notUrgent.dedupeKey !== notUrgentAgain.dedupeKey);
  }

  {
    resetRenewalState();
    const sslDirAlerts = path.join(scratch, 'ssl-alerts');
    fs.mkdirSync(sslDirAlerts, { recursive: true });
    setConfig({ sslDir: sslDirAlerts });
    const info = {
      names: ['urgent.example.com'], www: false, wildcard: false,
      validationMethod: 'http', source: 'certificate', served: null,
    };
    const makeDeps = (domain) => ({
      listCerts: async () => [{ domain, daysLeft: 3 }],
      describe: async () => info,
      listDomains: () => [{
        name: domain, enabled: true,
        ssl: { enabled: true, certPath: path.join(sslDirAlerts, domain, 'fullchain.pem'), keyPath: '' },
      }],
      renew: async () => ({ success: false, error: { cause: 'ACME validation failed' } }),
      bumpRevision: () => {},
    });

    const t0 = 1_800_000_000_000;
    const urgentSends = [];
    const send = async (event) => {
      urgentSends.push(event);
      return { attempted: 1, delivered: 1, failed: [], ok: true };
    };
    for (const now of [t0, t0 + renewal.RENEW_RETRY_MS]) {
      await monitors.checkCertRenewal({
        now, deps: makeDeps('urgent.example.com'), send,
      });
    }
    check('an urgent failure (3 days) is sent on two consecutive runs',
      urgentSends.length === 2 && urgentSends.every((e) => e.subtype === 'renew_failed' && e.urgent === true),
      `sends=${urgentSends.length}`);

    // A duplicate with the same run key inside one run is still sent once.
    const withinRun = [];
    const sameEvent = events.createCertRenewFailedEvent('urgent.example.com', 3, 'boom', { now: t0 });
    domainNotifier.clearNotificationState('urgent.example.com', dispatch.eventStateType(sameEvent));
    const firstDispatch = await dispatch.dispatchEvent({
      event: sameEvent, domain: 'urgent.example.com',
      channelIds: ['ch1'], send: async (e) => { withinRun.push(e); return { ok: true, attempted: 1, delivered: 1, failed: [] }; },
    });
    const secondDispatch = await dispatch.dispatchEvent({
      event: { ...sameEvent }, domain: 'urgent.example.com',
      channelIds: ['ch1'], send: async (e) => { withinRun.push(e); return { ok: true, attempted: 1, delivered: 1, failed: [] }; },
    });
    check('within one run the claim/dedupe sends the urgent event once',
      firstDispatch.sent === true && secondDispatch.sent === false
      && secondDispatch.deduped === true && withinRun.length === 1,
      `sends=${withinRun.length}`);

    resetRenewalState();
    const nonUrgentInfo = { ...info, names: ['later.example.com'] };
    const nonUrgentDeps = {
      ...makeDeps('later.example.com'),
      listCerts: async () => [{ domain: 'later.example.com', daysLeft: 5 }],
      describe: async () => nonUrgentInfo,
    };
    const nonUrgentSends = [];
    const sendLater = async (event) => {
      nonUrgentSends.push(event);
      return { attempted: 1, delivered: 1, failed: [], ok: true };
    };
    let attempts = 0;
    nonUrgentDeps.renew = async () => {
      attempts += 1;
      return { success: false, error: { cause: 'ACME validation failed' } };
    };
    for (const now of [t0, t0 + renewal.RENEW_RETRY_MS]) {
      await monitors.checkCertRenewal({ now, deps: nonUrgentDeps, send: sendLater });
    }
    check('a non-urgent failure is sent on each failed run (as in 1.4.9), not marked urgent',
      nonUrgentSends.length === 2 && attempts === 2
      && nonUrgentSends.every((e) => e.urgent === false),
      `sends=${nonUrgentSends.length} attempts=${attempts}`);
  }

  {
    // No channel / delivery failing: the dashboard still hears about it.
    resetRenewalState();
    const bus = await import(srcUrl('core/jobs/bus.js'));
    const seen = [];
    const off = bus.subscribe('notification:new', (payload) => seen.push(payload));
    const failingSend = async () => ({ attempted: 0, delivered: 0, failed: [], ok: false });
    await monitors.checkCertRenewal({
      now: 1_900_000_000_000,
      send: failingSend,
      deps: {
        listCerts: async () => [{ domain: 'nochannel.example.com', daysLeft: 5 }],
        describe: async () => ({ names: ['nochannel.example.com'], www: false, wildcard: false, validationMethod: 'http', source: 'certificate', served: null }),
        listDomains: () => [{ name: 'nochannel.example.com', enabled: true, ssl: { enabled: true } }],
        renew: async () => ({ success: false, error: { cause: 'boom' } }),
        bumpRevision: () => {},
      },
    });
    if (typeof off === 'function') off();
    check('a failed renewal reaches the dashboard even when no channel delivers',
      seen.some((e) => e?.subtype === 'renew_failed' && e?.domain === 'nochannel.example.com'),
      JSON.stringify(seen.map((e) => e?.subtype)));
  }

  {
    dbSet('sslAutoRenewState', {
      'b.example.com': { lastAttemptAt: 20, lastResult: 'failed', lastError: 'boom b', failures: 2 },
      'a.example.com': { lastAttemptAt: 10, lastResult: 'failed', lastError: 'boom a', failures: 1 },
      'ok.example.com': { lastAttemptAt: 30, lastResult: 'renewed', lastError: null, failures: 0 },
    });
    const failing = renewal.failingRenewals();
    check('failingRenewals returns only failed certificates with the documented fields',
      failing.length === 2
      && failing[0].domain === 'a.example.com'
      && failing[0].lastError === 'boom a'
      && failing[0].failures === 1
      && failing[0].lastAttemptAt === 10
      && failing[0].lastResult === 'failed'
      && failing.every((entry) => Object.keys(entry).sort().join(',') === 'domain,failures,lastAttemptAt,lastError,lastResult'),
      JSON.stringify(failing));
  }

  {
    check('the default renewal window stays 7 and bounds stay 1–30',
      renewal.DEFAULT_AUTO_RENEW_DAYS === 7
      && renewal.MIN_AUTO_RENEW_DAYS === 1
      && renewal.MAX_AUTO_RENEW_DAYS === 30);
    check('a stored 10 is honoured by the settings',
      renewal.getAutoRenewSettings({ sslAutoRenew: true, sslAutoRenewDays: 10 }).days === 10);
    check('0 and 31 are outside the bounds',
      renewal.normalizeAutoRenewDays(0) === null
      && renewal.normalizeAutoRenewDays(31) === null
      && renewal.getAutoRenewSettings({ sslAutoRenew: true, sslAutoRenewDays: 0 }).days === 7
      && renewal.getAutoRenewSettings({ sslAutoRenew: true, sslAutoRenewDays: 31 }).days === 7);
  }

  {
    setConfig({ sslAutoRenewDays: 10 });
    resetRenewalState();
    const sslDirWindow = path.join(scratch, 'ssl-window');
    fs.mkdirSync(sslDirWindow, { recursive: true });
    const info = {
      names: ['x'], www: false, wildcard: false,
      validationMethod: 'http', source: 'certificate', served: null,
    };
    const renewed = [];
    const out = await renewal.runAutoRenewal({
      now: 1_800_000_000_000,
      onEvent: async () => {},
      deps: {
        listCerts: async () => [
          { domain: 'nine.example.com', daysLeft: 9 },
          { domain: 'eleven.example.com', daysLeft: 11 },
        ],
        describe: async () => info,
        listDomains: () => ['nine.example.com', 'eleven.example.com'].map((name) => ({
          name, enabled: true,
          ssl: { enabled: true, certPath: path.join(sslDirWindow, name, 'fullchain.pem'), keyPath: '' },
        })),
        renew: async (domain) => {
          renewed.push(domain);
          return { success: true, mode: 'proxy', nginxReloaded: true };
        },
        bumpRevision: () => {},
      },
    });
    check('a stored 10-day window renews 9 days left and waits on 11',
      out.days === 10 && renewed.length === 1 && renewed[0] === 'nine.example.com',
      `days=${out.days} renewed=${renewed.join(',')}`);
    setConfig();
    resetRenewalState();
  }

  // ── 4. G.8 unattended never stops nginx; manual needs allowStop ────────────
  setGroup('4. G.8 unattended never stops nginx; manual needs allowStop');
  setConfig();

  {
    const calls = [];
    const recordingRun = async (cmd) => {
      calls.push(cmd);
      // "is nginx running" probes: report running so a stop would happen if allowed.
      if (/pgrep|tasklist|Get-Process/i.test(cmd)) {
        return {
          success: true,
          stdout: process.platform === 'win32' ? 'nginx.exe 123' : '123',
          stderr: '',
          exitCode: 0,
        };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const stopOrRestart = () => calls.filter((cmd) => (
      /systemctl\s+(stop|restart|start)\s+nginx/i.test(cmd)
      || /taskkill[^\n]*nginx/i.test(cmd)
      || /Start-Process[^\n]*nginx/i.test(cmd)
      || /nginx[^\n]*-s\s+(stop|reload)/i.test(cmd)
    ));

    setConfig({ sslChallengeMode: 'standalone' });
    let seenIssueOptions = null;
    const issued = await renewal.renewCertificate('unattended.example.com', {
      unattended: true,
      deps: {
        describe: async () => ({
          names: ['unattended.example.com'], www: false, wildcard: false,
          validationMethod: 'http', source: 'certificate', served: null,
        }),
        lookupDomain: () => null,
        prepare: async () => ({ ok: true, regenerated: false }),
        nginxStatus: async () => ({ running: true }),
        issue: async (domain, options) => {
          seenIssueOptions = options;
          return issuer.issueCertificate(domain, {
            ...options,
            email: 'ops@example.com',
            staging: true,
            run: recordingRun,
            deps: {
              preflight: async (name, preOpts) => {
                seenIssueOptions.preflightMode = preOpts.mode;
                return {
                  ok: false,
                  results: [{
                    id: `http:${name}`,
                    status: 'fail',
                    message: "this server's nginx answered but does not route the challenge",
                    fix: 'Use the one-click fix to add the ACME challenge location, then retry.',
                  }],
                };
              },
            },
          });
        },
        verify: async () => ({ ok: true, message: 'ok' }),
      },
    });
    check('unattended + nginx running + config standalone still uses proxy',
      seenIssueOptions?.mode === 'proxy'
      && seenIssueOptions?.allowStandaloneFallback === false
      && seenIssueOptions?.preflightMode === 'proxy',
      JSON.stringify({
        mode: seenIssueOptions?.mode,
        allowStandaloneFallback: seenIssueOptions?.allowStandaloneFallback,
        preflightMode: seenIssueOptions?.preflightMode,
      }));
    check('proxy issuance failure under unattended returns success false',
      issued.success === false);
    check('nginx stop/start/restart are NEVER called, even when proxy issuance fails',
      stopOrRestart().length === 0, stopOrRestart().join(' | ') || 'none');
    check('the failure cause explains automatic renewal never stops nginx, with the preflight fix',
      /automatic renewal does not stop nginx; renew by hand \(SSL page → Renew, confirm the brief stop\) or fix: Use the one-click fix/.test(issued.error?.cause ?? ''),
      issued.error?.cause);

    // issueCertificate directly with allowStandaloneFallback:false and a
    // standalone setting never even reaches preflight (nothing stops nginx).
    let preflightRan = 0;
    calls.length = 0;
    const direct = await issuer.issueCertificate('direct.example.com', {
      email: 'ops@example.com',
      staging: true,
      mode: 'standalone',
      allowStandaloneFallback: false,
      run: recordingRun,
      deps: {
        preflight: async () => { preflightRan += 1; return { ok: true, results: [] }; },
      },
    });
    check('issueCertificate honours allowStandaloneFallback:false before stopping anything',
      direct.success === false
      && /automatic renewal does not stop nginx; renew by hand \(SSL page → Renew, confirm the brief stop\) or fix:/.test(direct.error?.cause ?? '')
      && preflightRan === 1
      && stopOrRestart().length === 0,
      `preflight=${preflightRan} stopCalls=${stopOrRestart().length}`);
    setConfig();
  }

  {
    setConfig({ sslChallengeMode: 'standalone' });
    const calls = [];
    const recordingRun = async (cmd) => {
      calls.push(cmd);
      if (/pgrep|tasklist|Get-Process/i.test(cmd)) {
        return {
          success: true,
          stdout: process.platform === 'win32' ? 'nginx.exe 123' : '123',
          stderr: '',
          exitCode: 0,
        };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    };
    const stopCommands = () => calls.filter((cmd) => (
      /systemctl\s+(stop|restart)\s+nginx/i.test(cmd)
      || /taskkill[^\n]*nginx/i.test(cmd)
    ));

    let preflightRan = 0;
    const manual = await issuer.issueCertificate('manual.example.com', {
      email: 'ops@example.com',
      staging: true,
      run: recordingRun,
      deps: {
        preflight: async () => { preflightRan += 1; return { ok: true, results: [] }; },
      },
    });
    check('manual standalone without allowStop → needs_stop_confirmation and never stops',
      manual.success === false
      && manual.code === 'needs_stop_confirmation'
      && /Standalone mode stops nginx/.test(manual.reason ?? '')
      && manual.error?.step === 'challenge mode'
      && stopCommands().length === 0
      && preflightRan === 1,
      JSON.stringify({ code: manual.code, reason: manual.reason, stops: stopCommands().length }));

    const allowed = await issuer.issueCertificate('manual.example.com', {
      email: 'ops@example.com',
      staging: true,
      allowStop: true,
      run: recordingRun,
      deps: {
        preflight: async () => {
          preflightRan += 1;
          return { ok: false, results: [{ id: 'dns:manual.example.com', status: 'fail', message: 'no DNS', fix: 'Add an A record.' }] };
        },
      },
    });
    check('allowStop:true lets the manual standalone attempt reach preflight',
      allowed.success === false && preflightRan === 2 && allowed.code !== 'needs_stop_confirmation');
    setConfig();
  }

  // ─── Summary ────────────────────────────────────────────────────────────────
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
  process.stderr.write(String(e.stack || e) + '\n');
  process.exit(1);
});
