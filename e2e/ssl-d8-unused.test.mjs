/**
 * 1.4.11 D.8: unused certificate renewal.
 *
 * certUses() checks enabled domain settings and active nginx config files;
 * renewCertificate() on an unused certificate returns skipped:'unused'
 * without calling prepare/issue/reload/verify or writing state; the automatic
 * job skips it as a note and clears an older failed state; a used certificate
 * still renews and a real failure still alerts.
 */

// MUST be the first import.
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
const UNUSED_MESSAGE = 'not used: SSL is off for this domain (or no file uses it)';

function writeCert(sslDir, domain, names, daysLeft = 40) {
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
  cert.serialNumber = '04';
  cert.validity.notBefore = new Date(expiry.getTime() - 90 * DAY);
  cert.validity.notAfter = expiry;
  const subject = [{ name: 'commonName', value: names[0] }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  fs.writeFileSync(path.join(dir, 'fullchain.pem'), forge.pki.certificateToPem(cert));
  fs.writeFileSync(path.join(dir, 'privkey.pem'), privateKey);
  return dir;
}

async function main() {
  const scratch = path.join(TEST_DATA_DIR, 'scratch', 'ssl-d8');
  const sslDir = path.join(scratch, 'ssl');
  const nginxDir = path.join(scratch, 'nginx');
  assertInsideTestDataDir(sslDir, 'create the test ssl dir');
  fs.mkdirSync(sslDir, { recursive: true });
  fs.mkdirSync(nginxDir, { recursive: true });

  const { loadConfig, saveConfig } = await import(srcUrl('core/config.js'));
  const { dbSet, dbGet } = await import(srcUrl('core/db.js'));
  const { saveDomains, createDomain } = await import(srcUrl('core/domains-db.js'));
  const renewal = await import(srcUrl('core/cert-renewal.js'));

  saveConfig({
    ...loadConfig(),
    sslDir,
    nginxDir,
    acmeEmail: 'ops@example.com',
    sslChallengeMode: 'auto',
    sslAutoRenew: true,
    sslAutoRenewDays: 7,
  });

  const infoFor = (name) => ({
    names: [name], www: false, wildcard: false,
    validationMethod: 'http', source: 'certificate', served: null,
  });
  const sslDomain = (name, { sslEnabled = true, enabled = true, certPath, keyPath } = {}) => createDomain({
    name,
    port: 3000,
    enabled,
    ssl: {
      enabled: sslEnabled,
      certPath: certPath ?? path.join(sslDir, name, 'fullchain.pem'),
      keyPath: keyPath ?? path.join(sslDir, name, 'privkey.pem'),
    },
  });

  setGroup('1. certUses checks domain settings and active nginx files');
  {
    const noDomains = renewal.certUses('a.example.com', { domains: [], sslDir, nginxDir });
    check('no domain and no nginx file -> not used, reason null',
      noDomains.used === false && noDomains.reason === null, JSON.stringify(noDomains));

    const sslOff = renewal.certUses('a.example.com', {
      domains: [sslDomain('a.example.com', { sslEnabled: false })], sslDir, nginxDir,
    });
    check('enabled domain with SSL off does not use it',
      sslOff.used === false && sslOff.reason === null);

    const self = renewal.certUses('a.example.com', {
      domains: [sslDomain('a.example.com')], sslDir, nginxDir,
    });
    check('enabled domain with SSL on uses its own certificate (reason domain)',
      self.used === true && self.reason === 'domain');

    const otherPath = renewal.certUses('a.example.com', {
      domains: [sslDomain('other.example.com', {
        certPath: path.join(sslDir, 'a.example.com', 'fullchain.pem'),
        keyPath: '',
      })],
      sslDir,
      nginxDir,
    });
    check('another enabled domain pointing a path into the directory uses it (reason domain)',
      otherPath.used === true && otherPath.reason === 'domain');

    const backslash = path.join(sslDir, 'a.example.com', 'fullchain.pem').replace(/\//g, '\\');
    const windowsStyle = renewal.certUses('a.example.com', {
      domains: [sslDomain('other.example.com', { certPath: backslash, keyPath: '' })],
      sslDir,
      nginxDir,
    });
    check('Windows-style backslash paths still match',
      windowsStyle.used === true && windowsStyle.reason === 'domain');

    const prefixOnly = renewal.certUses('a.example.com', {
      domains: [sslDomain('other.example.com', {
        certPath: path.join(sslDir, 'a.example.com.evil', 'fullchain.pem'),
        keyPath: '',
      })],
      sslDir,
      nginxDir,
    });
    check('a directory sharing the prefix does not count',
      prefixOnly.used === false);

    const refNginx = path.join(scratch, 'nginx-ref');
    fs.mkdirSync(path.join(refNginx, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(refNginx, 'conf.d', 'file.conf'), [
      'server {',
      ' listen 443 ssl;',
      ' server_name other.example.com;',
      ` ssl_certificate ${path.join(sslDir, 'file.example.com', 'fullchain.pem').replace(/\\/g, '/')};`,
      '}',
    ].join('\n'));
    const byFile = renewal.certUses('file.example.com', { domains: [], sslDir, nginxDir: refNginx });
    check('an active nginx config file referencing the directory uses it (reason file)',
      byFile.used === true && byFile.reason === 'file');

    fs.writeFileSync(path.join(refNginx, 'conf.d', 'file.conf.disabled'), [
      'server {',
      ` ssl_certificate ${path.join(sslDir, 'disabled.example.com', 'fullchain.pem').replace(/\\/g, '/')};`,
      '}',
    ].join('\n'));
    const disabledRef = renewal.certUses('disabled.example.com', { domains: [], sslDir, nginxDir: refNginx });
    check('a *.disabled file is not active', disabledRef.used === false);

    const missing = renewal.certUses('missing.example.com', {
      domains: [], sslDir, nginxDir: path.join(scratch, 'does-not-exist'),
    });
    check('missing directories mean no files', missing.used === false && missing.reason === null);
  }

  setGroup('2. renewCertificate skips an unused certificate without side effects');
  {
    writeCert(sslDir, 'unused.example.com', ['unused.example.com']);
    saveDomains([sslDomain('unused.example.com', { sslEnabled: false })]);
    const initialState = {
      'keep.example.com': { lastAttemptAt: 123, lastResult: 'failed', failures: 1, lastError: 'old' },
    };
    dbSet('sslAutoRenewState', initialState);

    const calls = { issue: 0, prepare: 0, reload: 0, verify: 0, lookup: 0, nginxStatus: 0 };
    const result = await renewal.renewCertificate('unused.example.com', {
      email: 'ops@example.com',
      deps: {
        lookupDomain: () => { calls.lookup += 1; return null; },
        prepare: async () => { calls.prepare += 1; return { ok: true, regenerated: false }; },
        issue: async () => { calls.issue += 1; return { success: true, mode: 'proxy' }; },
        reload: async () => { calls.reload += 1; return { ok: true, output: '' }; },
        verify: async () => { calls.verify += 1; return { ok: true, message: 'ok' }; },
        nginxStatus: async () => { calls.nginxStatus += 1; return { running: true }; },
      },
    });

    check('result is skipped unused with notUsed:true and the exact message',
      result.success === false && result.skipped === 'unused' && result.notUsed === true
      && result.message === UNUSED_MESSAGE && result.error === null,
      JSON.stringify({ success: result.success, skipped: result.skipped, notUsed: result.notUsed, message: result.message, error: result.error }));
    check('prepare, issue, reload, verify and lookupDomain are never called',
      Object.values(calls).every((count) => count === 0), JSON.stringify(calls));
    check('sslAutoRenewState is not written',
      JSON.stringify(dbGet('sslAutoRenewState')) === JSON.stringify(initialState),
      JSON.stringify(dbGet('sslAutoRenewState')));
  }

  {
    writeCert(sslDir, 'used.example.com', ['used.example.com']);
    saveDomains([sslDomain('used.example.com', { sslEnabled: true })]);
    dbSet('sslAutoRenewState', {});
    const calls = { issue: 0, prepare: 0, reload: 0, verify: 0 };
    const result = await renewal.renewCertificate('used.example.com', {
      email: 'ops@example.com',
      deps: {
        lookupDomain: () => null,
        prepare: async () => { calls.prepare += 1; return { ok: true, regenerated: false }; },
        issue: async () => {
          calls.issue += 1;
          return { success: true, mode: 'proxy', certPath: 'c', keyPath: 'k', preflight: {} };
        },
        reload: async () => { calls.reload += 1; return { ok: true, output: '' }; },
        verify: async () => { calls.verify += 1; return { ok: true, message: 'ok' }; },
        nginxStatus: async () => ({ running: true }),
      },
    });
    check('a used certificate still renews with a fake issuer',
      result.success === true && calls.issue === 1 && calls.reload === 1 && calls.verify === 1,
      JSON.stringify(calls));
    check('its result has no skipped/notUsed note',
      result.skipped === null && !result.notUsed);
  }

  {
    writeCert(sslDir, 'fileonly.example.com', ['fileonly.example.com']);
    saveDomains([]);
    const refNginx = path.join(scratch, 'nginx-fileonly');
    fs.mkdirSync(path.join(refNginx, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(refNginx, 'conf.d', 'fileonly.conf'), [
      'server {',
      ' listen 443 ssl;',
      ` ssl_certificate ${path.join(sslDir, 'fileonly.example.com', 'fullchain.pem').replace(/\\/g, '/')};`,
      '}',
    ].join('\n'));
    const previousNginx = loadConfig().nginxDir;
    saveConfig({ ...loadConfig(), nginxDir: refNginx });
    let issued = 0;
    const result = await renewal.renewCertificate('fileonly.example.com', {
      email: 'ops@example.com',
      deps: {
        lookupDomain: () => null,
        prepare: async () => ({ ok: true, regenerated: false }),
        issue: async () => {
          issued += 1;
          return { success: true, mode: 'proxy', certPath: 'c', keyPath: 'k', preflight: {} };
        },
        reload: async () => ({ ok: true, output: '' }),
        verify: async () => ({ ok: true, message: 'ok' }),
        nginxStatus: async () => ({ running: true }),
      },
    });
    check('a certificate referenced only by an active nginx file still renews',
      issued === 1 && result.success === true, `issued=${issued} success=${result.success}`);
    saveConfig({ ...loadConfig(), nginxDir: previousNginx });
  }

  setGroup('3. Auto-renewal treats unused as a note and clears an old failure');
  {
    writeCert(sslDir, 'auto-unused.example.com', ['auto-unused.example.com']);
    const domains = [sslDomain('auto-unused.example.com', { sslEnabled: false })];
    const plan = renewal.autoRenewPlan({
      certDomain: 'auto-unused.example.com',
      info: infoFor('auto-unused.example.com'),
      settings: { enabled: true, days: 7 },
      domains,
      sslDir,
    });
    check('autoRenewPlan returns unused', plan === 'unused', plan);

    dbSet('sslAutoRenewState', {
      'auto-unused.example.com': {
        lastAttemptAt: Date.now(), lastResult: 'failed', lastError: 'old failure', failures: 2,
      },
    });
    const emitted = [];
    let renewCalls = 0;
    const out = await renewal.runAutoRenewal({
      now: 1_800_000_000_000,
      onEvent: async (event, domain) => { emitted.push({ event, domain }); },
      deps: {
        listCerts: async () => [{ domain: 'auto-unused.example.com', daysLeft: 3 }],
        describe: async () => infoFor('auto-unused.example.com'),
        listDomains: () => domains,
        renew: async () => { renewCalls += 1; return { success: true, mode: 'proxy', nginxReloaded: true }; },
        bumpRevision: () => {},
      },
    });
    const item = out.results[0];
    check('the job reports skipped with the exact reason',
      item?.action === 'skipped' && item?.reason === UNUSED_MESSAGE,
      JSON.stringify(item));
    check('renew is never called and no failure notification is emitted',
      renewCalls === 0 && emitted.length === 0,
      `renew=${renewCalls} events=${emitted.length}`);
    const stateEntry = renewal.getAutoRenewState()['auto-unused.example.com'];
    check('an older failed state is cleared to unused with zero failures',
      stateEntry?.lastResult === 'unused' && stateEntry?.failures === 0
      && stateEntry?.lastError === null,
      JSON.stringify(stateEntry));
    check('failingRenewals() no longer lists it',
      renewal.failingRenewals().length === 0, JSON.stringify(renewal.failingRenewals()));
  }

  {
    writeCert(sslDir, 'auto-fresh.example.com', ['auto-fresh.example.com']);
    const domains = [sslDomain('auto-fresh.example.com', { sslEnabled: false })];
    dbSet('sslAutoRenewState', {});
    let renewCalls = 0;
    await renewal.runAutoRenewal({
      now: 1_800_000_000_000,
      onEvent: async () => { throw new Error('no event expected'); },
      deps: {
        listCerts: async () => [{ domain: 'auto-fresh.example.com', daysLeft: 2 }],
        describe: async () => infoFor('auto-fresh.example.com'),
        listDomains: () => domains,
        renew: async () => { renewCalls += 1; return { success: true }; },
        bumpRevision: () => {},
      },
    });
    const state = renewal.getAutoRenewState();
    check('a freshly unused certificate writes no failure entry and calls no renew',
      renewCalls === 0 && !('auto-fresh.example.com' in state)
      && renewal.failingRenewals().length === 0,
      JSON.stringify(state));
  }

  {
    writeCert(sslDir, 'auto-failing.example.com', ['auto-failing.example.com'], 3);
    const domains = [sslDomain('auto-failing.example.com', { sslEnabled: true })];
    dbSet('sslAutoRenewState', {});
    const emitted = [];
    const out = await renewal.runAutoRenewal({
      now: 1_800_000_000_000,
      onEvent: async (event, domain) => { emitted.push({ event, domain }); },
      deps: {
        listCerts: async () => [{ domain: 'auto-failing.example.com', daysLeft: 3 }],
        describe: async () => infoFor('auto-failing.example.com'),
        listDomains: () => domains,
        renew: async () => ({ success: false, error: { cause: 'ACME boom' } }),
        bumpRevision: () => {},
      },
    });
    const state = renewal.getAutoRenewState()['auto-failing.example.com'];
    check('a used certificate failure still records failed and emits a failure event',
      out.results[0]?.action === 'failed'
      && state?.lastResult === 'failed' && state?.failures === 1
      && emitted.length === 1 && emitted[0].event?.subtype === 'renew_failed',
      JSON.stringify({ action: out.results[0]?.action, state, events: emitted.length }));
    check('failingRenewals() lists the used failing certificate',
      renewal.failingRenewals().some((entry) => entry.domain === 'auto-failing.example.com'));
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
