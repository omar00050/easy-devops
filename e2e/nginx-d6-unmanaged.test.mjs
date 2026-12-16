/**
 * 1.4.11 D.6 unmanaged certificates and D.4 served-certificate diagnosis.
 *
 * - listUnmanagedCertificates() finds certs referenced by active nginx files
 *   outside sslDir, with expiry/names/usedBy and error handling.
 * - takeOverUnmanagedCertificate() confirms, issues first, backs up, rewrites
 *   the paths, tests/reloads, and restores byte-exact on any nginx failure.
 * - describeCertificate() served.reason/servingFile: no-https-server-block,
 *   other-file-serves, fingerprint-differs, null when the fingerprint matches.
 *
 * Temp dirs only; issue/test/reload and the TLS probe are injected.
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
const slash = (value) => String(value).replace(/\\/g, '/');

function createCertPair(names, daysLeft, now) {
  const forge = require('node-forge');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const expiry = new Date(now + daysLeft * DAY + DAY / 2);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = crypto.randomBytes(8).toString('hex');
  cert.validity.notBefore = new Date(now - 30 * DAY);
  cert.validity.notAfter = expiry;
  const subject = [{ name: 'commonName', value: names[0] }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return { pem: forge.pki.certificateToPem(cert), key: privateKey };
}

function writeCertAt(file, names, daysLeft, now) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const pair = createCertPair(names, daysLeft, now);
  fs.writeFileSync(file, pair.pem);
  const keyFile = file.replace(/\.pem$/i, '.key');
  fs.writeFileSync(keyFile, pair.key);
  return { certFile: file, keyFile, pem: pair.pem };
}

function fingerprintOf(pem) {
  return new crypto.X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();
}

async function main() {
  const scratch = path.join(TEST_DATA_DIR, 'scratch', 'unmanaged');
  assertInsideTestDataDir(scratch, 'create the unmanaged test scratch');
  fs.mkdirSync(scratch, { recursive: true });

  const { loadConfig, saveConfig } = await import(srcUrl('core/config.js'));
  const { saveDomains } = await import(srcUrl('core/domains-db.js'));
  const { getConfDDir } = await import(srcUrl('core/nginx-conf-generator.js'));
  const { listBackups } = await import(srcUrl('core/nginxBackups.js'));
  const unmanaged = await import(srcUrl('core/unmanaged-certs.js'));
  const renewal = await import(srcUrl('core/cert-renewal.js'));

  const setConfigFor = (nginxDir, sslDir) => saveConfig({
    ...loadConfig(),
    nginxDir,
    sslDir,
    acmeEmail: 'ops@example.com',
    sslChallengeMode: 'proxy',
  });

  setGroup('1. listUnmanagedCertificates');
  {
    const NOW = 1_900_000_000_000;
    const root = path.join(scratch, 'list');
    const nginxDir = path.join(root, 'nginx');
    const sslDir = path.join(root, 'ssl');
    const confDir = getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    fs.mkdirSync(path.join(nginxDir, 'sites-enabled'), { recursive: true });
    fs.mkdirSync(path.join(nginxDir, 'certs'), { recursive: true });
    fs.mkdirSync(sslDir, { recursive: true });

    const legacy = writeCertAt(path.join(nginxDir, 'certs', 'legacy.pem'),
      ['legacy.example.com', 'www.legacy.example.com'], 10, NOW);
    const expired = writeCertAt(path.join(nginxDir, 'certs', 'expired.pem'),
      ['expired.example.com'], -2, NOW);
    const ignored = writeCertAt(path.join(nginxDir, 'certs', 'ignored.pem'),
      ['ignored.example.com'], 5, NOW);
    const commented = writeCertAt(path.join(nginxDir, 'certs', 'commented.pem'),
      ['commented.example.com'], 5, NOW);
    const badPath = path.join(nginxDir, 'certs', 'bad.pem');
    fs.writeFileSync(badPath, 'not a certificate');
    const managed = writeCertAt(path.join(sslDir, 'managed.example.com', 'fullchain.pem'),
      ['managed.example.com'], 20, NOW);

    const legacyConf = path.join(confDir, 'legacy.conf');
    fs.writeFileSync(legacyConf, [
      '# ssl_certificate certs/commented.pem;',
      'server {',
      ' listen 443 ssl;',
      ' server_name legacy.example.com;',
      ' ssl_certificate certs/legacy.pem;',
      ' ssl_certificate_key "certs/legacy.key";',
      '}',
    ].join('\n'));
    const legacyExtra = path.join(nginxDir, 'sites-enabled', 'legacy-extra');
    fs.writeFileSync(legacyExtra, [
      'server {',
      ' listen 443 ssl;',
      ' server_name www.legacy.example.com;',
      ` ssl_certificate ${slash(legacy.certFile)};`,
      ` ssl_certificate_key ${slash(legacy.keyFile)};`,
      '}',
    ].join('\n'));
    const expiredConf = path.join(nginxDir, 'sites-enabled', 'expired-site');
    fs.writeFileSync(expiredConf, [
      'server {',
      ' listen 443 ssl;',
      ` ssl_certificate "${slash(expired.certFile)}";`,
      ` ssl_certificate_key ${slash(expired.keyFile)};`,
      '}',
    ].join('\n'));
    const badConf = path.join(confDir, 'bad.conf');
    fs.writeFileSync(badConf, [
      'server {',
      ' listen 443 ssl;',
      ` ssl_certificate ${slash(badPath)};`,
      '}',
    ].join('\n'));
    const managedConf = path.join(confDir, 'managed.conf');
    fs.writeFileSync(managedConf, [
      'server {',
      ' listen 443 ssl;',
      ` ssl_certificate ${slash(managed.certFile)};`,
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(nginxDir, 'sites-enabled', 'ignored.conf.disabled'), [
      'server {',
      ' listen 443 ssl;',
      ` ssl_certificate ${slash(ignored.certFile)};`,
      '}',
    ].join('\n'));

    let readCalls = 0;
    const deps = {
      now: () => NOW,
      readFile: async (...args) => { readCalls += 1; return fs.promises.readFile(...args); },
    };
    const entries = await unmanaged.listUnmanagedCertificates({ nginxDir, sslDir, warnDays: 14, deps });
    const byName = (certFile) => entries.find((entry) => entry.certFile.toLowerCase().endsWith(certFile));

    check('deps.readFile and deps.now are used', readCalls > 0);
    check('three unmanaged certificates are listed, sorted by daysLeft then null last',
      entries.length === 3
      && entries[0].certFile.toLowerCase().endsWith('expired.pem')
      && entries[1].certFile.toLowerCase().endsWith('legacy.pem')
      && entries[2].certFile.toLowerCase().endsWith('bad.pem'),
      entries.map((entry) => `${entry.certFile}:${entry.daysLeft}`).join(' | '));

    const legacyEntry = byName('legacy.pem');
    check('a relative path resolves against nginxDir and gets its paired key',
      legacyEntry?.certFile === slash(path.resolve(legacy.certFile))
      && legacyEntry?.keyFile === slash(path.resolve(legacy.keyFile)),
      JSON.stringify({ cert: legacyEntry?.certFile, key: legacyEntry?.keyFile }));
    check('names come from the certificate SAN/CN',
      legacyEntry?.names.includes('legacy.example.com')
      && legacyEntry?.names.includes('www.legacy.example.com'),
      JSON.stringify(legacyEntry?.names));
    check('daysLeft, notAfter, expired and nearExpiry are computed from injected now',
      legacyEntry?.daysLeft === 10 && legacyEntry?.expired === false
      && legacyEntry?.nearExpiry === true && typeof legacyEntry?.notAfter === 'string',
      JSON.stringify({ daysLeft: legacyEntry?.daysLeft, notAfter: legacyEntry?.notAfter }));
    check('usedBy lists every active file referencing it',
      legacyEntry?.usedBy.length === 2
      && legacyEntry.usedBy.some((f) => f.toLowerCase().endsWith('legacy.conf'))
      && legacyEntry.usedBy.some((f) => f.toLowerCase().endsWith('legacy-extra')),
      JSON.stringify(legacyEntry?.usedBy));

    const expiredEntry = byName('expired.pem');
    check('an expired certificate is flagged expired and nearExpiry',
      expiredEntry?.expired === true && expiredEntry?.daysLeft === -2 && expiredEntry?.nearExpiry === true,
      JSON.stringify({ daysLeft: expiredEntry?.daysLeft, expired: expiredEntry?.expired }));

    const badEntry = byName('bad.pem');
    check('unreadable/unparseable certificate has an error, daysLeft null and names []',
      typeof badEntry?.error === 'string' && badEntry?.daysLeft === null
      && Array.isArray(badEntry?.names) && badEntry.names.length === 0
      && badEntry?.notAfter === null && badEntry?.expired === false && badEntry?.nearExpiry === false,
      JSON.stringify(badEntry));

    check('a certificate under sslDir is not listed',
      !entries.some((entry) => entry.certFile.toLowerCase().includes('managed.example.com')));
    check('*.disabled and commented references are ignored',
      !entries.some((entry) => /ignored\.pem|commented\.pem/i.test(entry.certFile)),
      entries.map((entry) => entry.certFile).join(', '));
  }

  setGroup('2. takeOverUnmanagedCertificate');
  {
    const NOW = 1_900_000_000_000;
    const root = path.join(scratch, 'takeover');
    const nginxDir = path.join(root, 'nginx');
    const sslDir = path.join(root, 'ssl');
    const confDir = getConfDDir(nginxDir);
    fs.mkdirSync(confDir, { recursive: true });
    fs.mkdirSync(sslDir, { recursive: true });
    setConfigFor(nginxDir, sslDir);

    const cert = writeCertAt(path.join(nginxDir, 'certs', 'legacy.pem'),
      ['legacy.example.com', 'www.legacy.example.com'], 10, NOW);
    const file = path.join(confDir, 'legacy.conf');
    const originalText = [
      'server {',
      ' listen 443 ssl;',
      ' server_name legacy.example.com;',
      ` ssl_certificate ${slash(cert.certFile)};`,
      ` ssl_certificate_key ${slash(cert.keyFile)};`,
      '}',
      'server {',
      ' listen 443 ssl;',
      ' server_name www.legacy.example.com;',
      ' ssl_certificate certs/legacy.pem;',
      ' ssl_certificate_key "certs/legacy.key";',
      '}',
    ].join('\n');
    fs.writeFileSync(file, originalText, 'utf8');
    const originalBytes = fs.readFileSync(file);

    {
      let issueCalls = 0;
      const out = await unmanaged.takeOverUnmanagedCertificate({
        file,
        confirm: false,
        deps: { issue: async () => { issueCalls += 1; return { success: true }; } },
      });
      check('confirm:false returns needs_confirmation with the exact message and changes nothing',
        out.ok === false && out.code === 'needs_confirmation'
        && out.domain === 'legacy.example.com'
        && out.message === `Issue and install a managed certificate for ${out.domain}, then point ${file} at it? Backup, nginx -t, reload, restore on failure.`
        && issueCalls === 0
        && fs.readFileSync(file).equals(originalBytes),
        JSON.stringify({ code: out.code, domain: out.domain, message: out.message }));
    }

    {
      let issueCalls = 0;
      let testCalls = 0;
      let reloadCalls = 0;
      let seenOptions = null;
      const out = await unmanaged.takeOverUnmanagedCertificate({
        file,
        confirm: true,
        deps: {
          issue: async (domain, options) => {
            issueCalls += 1;
            seenOptions = options;
            return { success: false, error: { cause: 'ACME validation failed', fix: 'Point DNS at this server.' } };
          },
          test: async () => { testCalls += 1; return { ok: true, output: '' }; },
          reload: async () => { reloadCalls += 1; return { ok: true, output: '' }; },
        },
      });
      check('issue failure returns issue_failed with cause and fix and changes nothing',
        out.ok === false && out.code === 'issue_failed'
        && /ACME validation failed/.test(out.error ?? '')
        && /Point DNS/.test(out.fix ?? '')
        && issueCalls === 1 && testCalls === 0 && reloadCalls === 0
        && fs.readFileSync(file).equals(originalBytes),
        JSON.stringify({ code: out.code, error: out.error, issueCalls, testCalls, reloadCalls }));
      check('take-over issues through the HTTP issue path with allowStop:false and manageNginx:true',
        seenOptions?.validationMethod === 'http'
        && seenOptions?.allowStop === false
        && seenOptions?.manageNginx === true,
        JSON.stringify({ validationMethod: seenOptions?.validationMethod, allowStop: seenOptions?.allowStop, manageNginx: seenOptions?.manageNginx }));
    }

    {
      let testCalls = 0;
      let reloadCalls = 0;
      const out = await unmanaged.takeOverUnmanagedCertificate({
        file,
        domain: 'legacy.example.com',
        confirm: true,
        deps: {
          issue: async () => ({ success: true, certPath: 'x', keyPath: 'y' }),
          test: async () => { testCalls += 1; return { ok: false, output: 'nginx: [emerg] bad config' }; },
          reload: async () => { reloadCalls += 1; return { ok: true, output: '' }; },
        },
      });
      check('a failed nginx -t restores the file byte-exact and does not reload',
        out.ok === false && out.restored === true
        && /bad config/.test(out.error ?? '')
        && typeof out.backupId === 'string' && out.backupId.length > 0
        && testCalls === 1 && reloadCalls === 0
        && fs.readFileSync(file).equals(originalBytes),
        JSON.stringify({ restored: out.restored, backupId: out.backupId, testCalls, reloadCalls }));
      check('the backup was written into the backup store',
        listBackups(file).some((entry) => entry.id === out.backupId));
    }

    {
      let testCalls = 0;
      let reloadCalls = 0;
      const out = await unmanaged.takeOverUnmanagedCertificate({
        file,
        domain: 'legacy.example.com',
        confirm: true,
        deps: {
          issue: async () => ({ success: true, certPath: 'x', keyPath: 'y' }),
          test: async () => { testCalls += 1; return { ok: true, output: '' }; },
          reload: async () => { reloadCalls += 1; return { ok: false, output: 'reload failed: access denied' }; },
        },
      });
      check('a failed reload restores, re-tests and returns restored:true',
        out.ok === false && out.restored === true
        && /reload failed: access denied/.test(out.error ?? '')
        && /Config test after restoring: ok/.test(out.error ?? '')
        && typeof out.backupId === 'string'
        && testCalls === 2 && reloadCalls === 1
        && fs.readFileSync(file).equals(originalBytes),
        JSON.stringify({ restored: out.restored, testCalls, reloadCalls }));
    }

    {
      let issueCalls = 0;
      let testCalls = 0;
      let reloadCalls = 0;
      const out = await unmanaged.takeOverUnmanagedCertificate({
        file,
        confirm: true,
        deps: {
          issue: async (domain) => {
            issueCalls += 1;
            if (domain !== 'legacy.example.com') throw new Error('wrong domain');
            return { success: true, certPath: 'x', keyPath: 'y' };
          },
          test: async () => { testCalls += 1; return { ok: true, output: '' }; },
          reload: async () => { reloadCalls += 1; return { ok: true, output: '' }; },
        },
      });
      const managedCert = slash(path.resolve(sslDir, 'legacy.example.com', 'fullchain.pem'));
      const managedKey = slash(path.resolve(sslDir, 'legacy.example.com', 'privkey.pem'));
      const text = fs.readFileSync(file, 'utf8');
      const count = (needle) => text.split(needle).length - 1;
      check('success rewrites every matching server block to the managed forward-slash paths',
        out.ok === true && out.domain === 'legacy.example.com'
        && out.certFile === file && out.reloaded === true
        && out.managedCertPath === path.join(sslDir, 'legacy.example.com', 'fullchain.pem')
        && out.keyPath === path.join(sslDir, 'legacy.example.com', 'privkey.pem')
        && count(managedCert) === 2 && count(managedKey) === 2
        && !text.includes(slash(cert.certFile))
        && !text.includes('certs/legacy.pem')
        && !text.includes('certs/legacy.key'),
        JSON.stringify({ ok: out.ok, domain: out.domain, managedCert, managedKey, certCount: count(managedCert), keyCount: count(managedKey) }));
      check('success issues and reloads exactly once', issueCalls === 1 && testCalls === 1 && reloadCalls === 1
        && typeof out.backupId === 'string',
      JSON.stringify({ issueCalls, testCalls, reloadCalls, backupId: out.backupId }));
    }

    {
      const badRoot = path.join(scratch, 'takeover-nodomain');
      const badNginx = path.join(badRoot, 'nginx');
      const badSsl = path.join(badRoot, 'ssl');
      const badConfDir = getConfDDir(badNginx);
      fs.mkdirSync(badConfDir, { recursive: true });
      fs.mkdirSync(badSsl, { recursive: true });
      setConfigFor(badNginx, badSsl);
      const badCert = path.join(badNginx, 'certs', 'bad.pem');
      fs.mkdirSync(path.dirname(badCert), { recursive: true });
      fs.writeFileSync(badCert, 'not a certificate');
      const badFile = path.join(badConfDir, 'bad.conf');
      fs.writeFileSync(badFile, [
        'server {',
        ' listen 443 ssl;',
        ` ssl_certificate ${slash(badCert)};`,
        '}',
      ].join('\n'));
      let issueCalls = 0;
      const out = await unmanaged.takeOverUnmanagedCertificate({
        file: badFile,
        confirm: true,
        deps: {
          issue: async () => { issueCalls += 1; return { success: true }; },
          test: async () => ({ ok: true, output: '' }),
          reload: async () => ({ ok: true, output: '' }),
        },
      });
      check('a certificate with no readable name and no domain param is refused before issuing',
        out.ok === false && out.code === 'no_domain' && issueCalls === 0,
        JSON.stringify({ code: out.code, error: out.error }));
    }
  }

  setGroup('3. describeCertificate served.reason diagnosis');
  {
    const NOW = 1_900_000_000_000;
    const root = path.join(scratch, 'describe');
    const sslDir = path.join(root, 'ssl');
    fs.mkdirSync(sslDir, { recursive: true });
    saveDomains([]);

    const runDescribe = async ({ domain, ownFile, files = [], probeFingerprint, deps = {} }) => {
      const caseRoot = path.join(root, domain);
      const nginxDir = path.join(caseRoot, 'nginx');
      const confDir = getConfDDir(nginxDir);
      fs.mkdirSync(confDir, { recursive: true });
      fs.mkdirSync(path.join(nginxDir, 'sites-enabled'), { recursive: true });
      const cert = writeCertAt(path.join(sslDir, domain, 'fullchain.pem'), [domain], 40, NOW);
      if (ownFile !== null) fs.writeFileSync(path.join(confDir, `${domain}.conf`), ownFile(cert));
      for (const entry of files) {
        const target = path.join(nginxDir, entry.rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, entry.text(cert));
      }
      const fp = typeof probeFingerprint === 'function'
        ? probeFingerprint(cert)
        : (probeFingerprint ?? '00'.repeat(32));
      setConfigFor(nginxDir, sslDir);
      const result = await renewal.describeCertificate(domain, {
        sslDir,
        deps: {
          now: () => NOW,
          probeServed: async () => ({
            notAfter: new Date(NOW + 10 * DAY).toISOString(),
            fingerprint256: fp,
          }),
          ...deps,
        },
      });
      return { result, cert, nginxDir, confDir };
    };

    {
      const { result } = await runDescribe({
        domain: 'match-desc.example.com',
        ownFile: (c) => [
          'server {', ' listen 443 ssl;', ' server_name match-desc.example.com;',
          ` ssl_certificate ${slash(c.certFile)};`, '}',
        ].join('\n'),
        probeFingerprint: (c) => fingerprintOf(c.pem),
      });
      check('a matching served fingerprint has reason null and servingFile null',
        result.served?.fingerprintMatches === true
        && result.served?.reason === null && result.served?.servingFile === null,
        JSON.stringify(result.served));
      check('the diagnosis still leaves served notAfter intact', Boolean(result.served?.notAfter));
    }

    {
      const { result, nginxDir } = await runDescribe({
        domain: 'nohttps-desc.example.com',
        ownFile: (c) => [
          'server {', ' listen 80;', ' server_name nohttps-desc.example.com;',
          ` root /tmp/${c ? 'x' : 'x'};`, '}',
        ].join('\n'),
        files: [{
          rel: path.join('sites-enabled', 'default'),
          text: () => [
            'server {', ' listen 443 ssl default_server;', ' server_name _;',
            ' ssl_certificate /etc/other/other.pem;', '}',
          ].join('\n'),
        }],
      });
      check('own file has no 443 block for the name -> no-https-server-block even with a default elsewhere',
        result.served?.reason === 'no-https-server-block'
        && result.served?.servingFile === null
        && fs.existsSync(path.join(nginxDir, 'sites-enabled', 'default')),
        JSON.stringify(result.served));
    }

    {
      const { result, nginxDir } = await runDescribe({
        domain: 'otherfile-desc.example.com',
        ownFile: () => [
          'server {', ' listen 443 ssl;', ' server_name otherfile-desc.example.com;',
          ' ssl_certificate /etc/stale/old.pem;',
          ' ssl_certificate_key /etc/stale/old.key;', '}',
        ].join('\n'),
        files: [{
          rel: path.join('sites-enabled', 'default'),
          text: () => [
            'server {', ' listen 443 ssl default_server;', ' server_name _;',
            ' ssl_certificate /etc/default/default.pem;', '}',
          ].join('\n'),
        }],
      });
      const expectedOther = path.resolve(nginxDir, 'sites-enabled', 'default');
      check('another file default_server on 443 while own block has a different cert -> other-file-serves',
        result.served?.reason === 'other-file-serves'
        && result.served?.servingFile === expectedOther,
        JSON.stringify({ ...result.served, expectedOther }));
    }

    {
      let readCalls = 0;
      const { result, nginxDir } = await runDescribe({
        domain: 'fp-desc.example.com',
        ownFile: (c) => [
          'server {', ' listen 443 ssl;', ' server_name fp-desc.example.com;',
          ` ssl_certificate ${slash(c.certFile)};`, '}',
        ].join('\n'),
        deps: {
          readFile: async (...args) => { readCalls += 1; return fs.promises.readFile(...args); },
        },
      });
      const ownFile = path.resolve(getConfDDir(nginxDir), 'fp-desc.example.com.conf');
      check('own 443 block points at the stored certificate but fingerprint differs -> fingerprint-differs',
        result.served?.reason === 'fingerprint-differs'
        && result.served?.servingFile === ownFile
        && readCalls > 0,
        JSON.stringify({ ...result.served, ownFile, readCalls }));
    }

    {
      const { result } = await runDescribe({
        domain: 'wilddesc.example.com',
        ownFile: (c) => [
          'server {', ' listen 443 ssl;', ' server_name *.example.com;',
          ` ssl_certificate ${slash(c.certFile)};`, '}',
        ].join('\n'),
      });
      check('a *.wildcard server_name counts as matching the domain',
        result.served?.reason === 'fingerprint-differs',
        JSON.stringify(result.served));
    }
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
