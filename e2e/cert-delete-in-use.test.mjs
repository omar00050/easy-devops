/**
 * Tests for deleting a certificate in use (1.4.10, G.10):
 * core/cert-usage.js deleteCertificate(domain, { inUse, replacement, deps }).
 *
 * Run with:  npm run test:e2e -- cert-delete-in-use
 *
 * Plain Node, no framework. Fake nginx test/reload are injected; real X.509
 * certificates are generated into a temporary sslDir (node-forge, the same
 * way cert-renewal.test.mjs builds them) so the SAN coverage check reads real
 * certificates. No ACME request, no real nginx, no real data directory.
 */

// MUST be the first import: EZ_TEST and a throwaway EASY_DEVOPS_DATA_DIR must
// already be in the environment before any module reaches core/db.js.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const forward = (p) => String(p).replace(/\\/g, '/');
const DAY = 86_400_000;

// ─── Scratch layout (outside TEST_DATA_DIR so recordManagedArtifacts accepts it) ──

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ez-cert-delete-in-use-'));

function assertInsideScratch(file, what) {
  const candidate = path.resolve(file);
  const root = path.resolve(scratchRoot);
  const norm = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  const relative = norm(candidate).startsWith(`${norm(root)}${path.sep}`) || norm(candidate) === norm(root);
  if (!relative) throw new Error(`Refusing to ${what}: ${file} is outside ${scratchRoot}`);
}

function cleanupScratch() {
  const resolved = path.resolve(scratchRoot);
  const parent = path.resolve(os.tmpdir());
  const norm = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  if (norm(path.dirname(resolved)) !== norm(parent)
      || !path.basename(resolved).startsWith('ez-cert-delete-in-use-')) {
    throw new Error(`Refusing to remove unexpected scratch directory: ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ─── Certificate fixtures ─────────────────────────────────────────────────────

/**
 * Writes a self-signed certificate for `names` into `<sslDir>/<domain>/`.
 * Nothing is recorded as managed here; makeManagedCert() records it after.
 */
function writeCert(sslDir, domain, names, daysLeft = 60) {
  const forge = require('node-forge');
  const dir = path.join(sslDir, domain);
  assertInsideScratch(dir, `write the test certificate for ${domain}`);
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
  fs.writeFileSync(certPath, forge.pki.certificateToPem(cert));
  fs.writeFileSync(path.join(dir, 'privkey.pem'), privateKey);
  const mtime = new Date(expiry.getTime() - 90 * DAY);
  fs.utimesSync(certPath, mtime, mtime);
  return dir;
}

// ─── Helpers filled in main() ─────────────────────────────────────────────────

let managed = null;
let config = null;
let db = null;
let domainsDb = null;
let generator = null;
let usage = null;

async function makeManagedCert(sslDir, domain, names, daysLeft = 60) {
  const rootCreated = !fs.existsSync(sslDir);
  const dir = writeCert(sslDir, domain, names, daysLeft);
  await managed.recordManagedArtifacts({
    dataDir: TEST_DATA_DIR,
    sslDir,
    rootCreated,
    files: [`${domain}/fullchain.pem`, `${domain}/privkey.pem`],
    directories: [domain],
  });
  return dir;
}

async function setupScenario(label) {
  const root = path.join(scratchRoot, label);
  const sslDir = path.join(root, 'ssl');
  const nginxDir = path.join(root, 'nginx');
  assertInsideScratch(sslDir, `create the test ssl dir for ${label}`);
  assertInsideScratch(nginxDir, `create the test nginx dir for ${label}`);
  fs.mkdirSync(sslDir, { recursive: true });
  fs.mkdirSync(nginxDir, { recursive: true });
  config.saveConfig({
    ...config.loadConfig(),
    sslDir,
    nginxDir,
    acmeEmail: 'ops@example.com',
  });
  domainsDb.saveDomains([]);
  return { root, sslDir, nginxDir };
}

function sslDomain(name, sslDir, { certName = name, ...overrides } = {}) {
  return domainsDb.createDomain({
    name,
    port: 3000,
    ...overrides,
    ssl: {
      enabled: true,
      certPath: path.join(sslDir, certName, 'fullchain.pem'),
      keyPath: path.join(sslDir, certName, 'privkey.pem'),
      ...(overrides.ssl ?? {}),
    },
  });
}

async function seedDomains(records) {
  for (const record of records) {
    await generator.generateConf(record);
  }
  domainsDb.saveDomains(records);
}

/** Every file under `dir`, relative path -> exact Buffer. */
function snapshotTree(dir) {
  const files = new Map();
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.set(path.relative(dir, full), fs.readFileSync(full));
    }
  };
  walk(dir);
  return files;
}

function treeMatches(before, after) {
  if (before.size !== after.size) return false;
  for (const [key, bytes] of before) {
    const other = after.get(key);
    if (!other || !Buffer.isBuffer(other) || !bytes.equals(other)) return false;
  }
  return true;
}

function treeDiff(before, after) {
  const changed = [];
  for (const [key, bytes] of before) {
    const other = after.get(key);
    if (!other) changed.push(`${key}: removed`);
    else if (!bytes.equals(other)) changed.push(`${key}: changed`);
  }
  for (const key of after.keys()) {
    if (!before.has(key)) changed.push(`${key}: added`);
  }
  return changed.join(', ');
}

function domainsBytes() {
  const raw = db.dbGet('domains');
  return raw === undefined ? '<absent>' : JSON.stringify(raw);
}

function fakeNginx({ testOk = true, reloadOk = true } = {}) {
  const state = { test: 0, reload: 0, testOk, reloadOk };
  const deps = {
    test: async () => {
      state.test += 1;
      return {
        success: state.testOk,
        output: state.testOk ? 'syntax is ok' : 'nginx: [emerg] invalid configuration',
      };
    },
    reload: async () => {
      state.reload += 1;
      return { success: state.reloadOk, output: state.reloadOk ? '' : 'nginx: reload failed' };
    },
  };
  return { state, deps };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  assertInsideTestDataDir(TEST_DATA_DIR, 'use the suite data directory');
  managed = await import(srcUrl('core/ssl/managed-artifacts.js'));
  config = await import(srcUrl('core/config.js'));
  db = await import(srcUrl('core/db.js'));
  domainsDb = await import(srcUrl('core/domains-db.js'));
  generator = await import(srcUrl('core/nginx-conf-generator.js'));
  usage = await import(srcUrl('core/cert-usage.js'));

  // ── 1. Refuse shape ───────────────────────────────────────────────────────
  setGroup('1. In use without a choice: refuse with the choices');
  {
    const { sslDir, nginxDir } = await setupScenario('refuse');
    await makeManagedCert(sslDir, 'used.example.com', ['used.example.com']);
    const domain = sslDomain('used.example.com', sslDir);
    await seedDomains([domain]);

    const treeBefore = snapshotTree(nginxDir);
    const recordBefore = domainsBytes();
    const fake = fakeNginx();
    const outcome = await usage.deleteCertificate('used.example.com', { deps: fake.deps });

    check('an in-use certificate is refused with code in_use',
      outcome.ok === false && outcome.code === 'cert_in_use' && Array.isArray(outcome.usedBy), JSON.stringify({ ok: outcome.ok, code: outcome.code }));
    check('the refusal names the domains using it',
      Array.isArray(outcome.domains) && outcome.domains.includes('used.example.com'),
      JSON.stringify(outcome.domains));
    check('the refusal offers renew, replace and remove-https',
      JSON.stringify(outcome.choices) === JSON.stringify(['renew', 'replace', 'remove-https']),
      JSON.stringify(outcome.choices));
    check('the refusal reports that no domain changed',
      Array.isArray(outcome.changedDomains) && outcome.changedDomains.length === 0,
      JSON.stringify(outcome.changedDomains));
    check('refusing leaves every conf byte-identical',
      treeMatches(treeBefore, snapshotTree(nginxDir)), treeDiff(treeBefore, snapshotTree(nginxDir)));
    check('refusing leaves the domains record byte-identical',
      domainsBytes() === recordBefore);
    check('refusing keeps the certificate on disk',
      fs.existsSync(path.join(sslDir, 'used.example.com', 'fullchain.pem')));
    check('refusing runs neither nginx -t nor a reload',
      fake.state.test === 0 && fake.state.reload === 0,
      `test=${fake.state.test} reload=${fake.state.reload}`);

    const explicitRefuse = await usage.deleteCertificate('used.example.com', { inUse: 'refuse', deps: fake.deps });
    check('explicit inUse:refuse gives the same refusal',
      explicitRefuse.ok === false && explicitRefuse.code === 'cert_in_use'
      && Array.isArray(explicitRefuse.choices) && explicitRefuse.choices.length === 3);
  }

  // ── 2. remove-https success ───────────────────────────────────────────────
  setGroup('2. remove-https: detach the domains, test, reload, delete');
  {
    const { sslDir, nginxDir } = await setupScenario('remove-https');
    await makeManagedCert(sslDir, 'shared.example.com',
      ['shared.example.com', 'www.shared.example.com', 'alias.example.com']);
    const main = sslDomain('shared.example.com', sslDir, { www: true, certName: 'shared.example.com' });
    const alias = sslDomain('alias.example.com', sslDir, { certName: 'shared.example.com' });
    await seedDomains([main, alias]);
    const keyBefore = fs.readFileSync(path.join(sslDir, 'shared.example.com', 'privkey.pem'));
    const chainBefore = fs.readFileSync(path.join(sslDir, 'shared.example.com', 'fullchain.pem'));

    const fake = fakeNginx();
    const outcome = await usage.deleteCertificate('shared.example.com', {
      inUse: 'remove-https',
      deps: fake.deps,
    });

    check('remove-https succeeds', outcome.ok === true, JSON.stringify({ ok: outcome.ok, error: outcome.error }));
    check('the outcome lists both changed domains',
      Array.isArray(outcome.changedDomains)
      && outcome.changedDomains.includes('shared.example.com')
      && outcome.changedDomains.includes('alias.example.com'),
      JSON.stringify(outcome.changedDomains));
    check('nginx -t ran once and reload ran once',
      fake.state.test === 1 && fake.state.reload === 1,
      `test=${fake.state.test} reload=${fake.state.reload}`);
    check('the certificate directory was deleted',
      !fs.existsSync(path.join(sslDir, 'shared.example.com', 'fullchain.pem'))
      && !fs.existsSync(path.join(sslDir, 'shared.example.com', 'privkey.pem')));

    const after = domainsDb.getDomains();
    check('ssl.enabled is false on every affected domain',
      after.length === 2 && after.every((entry) => entry.ssl?.enabled === false),
      JSON.stringify(after.map((entry) => ({ name: entry.name, ssl: entry.ssl?.enabled }))));
    const confTexts = after.map((entry) => ({ name: entry.name, text: fs.readFileSync(entry.configFile, 'utf8') }));
    check('no regenerated config references the deleted certificate',
      confTexts.every(({ text }) => !/ssl_certificate\b/.test(text)
        && !text.includes('shared.example.com/fullchain.pem')
        && !text.includes('shared.example.com/privkey.pem')),
      confTexts.map(({ name, text }) => `${name}:${/ssl_certificate\b/.test(text)}`).join(', '));
    check('the managed header was written on the regenerated configs',
      confTexts.every(({ text }) => text.startsWith(generator.MANAGED_HEADER_PREFIX)));
    const refs = await usage.findCertReferences('shared.example.com');
    check('findCertReferences finds nothing after remove-https', refs.length === 0, JSON.stringify(refs));
    check('a verified backup of the deleted certificate and key exists, byte for byte',
      typeof outcome.backup === 'string'
      && fs.readFileSync(path.join(outcome.backup, 'privkey.pem')).equals(keyBefore)
      && fs.readFileSync(path.join(outcome.backup, 'fullchain.pem')).equals(chainBefore),
      String(outcome.backup));
  }

  setGroup('2b. no backup, no deletion');
  {
    const { sslDir } = await setupScenario('backup-fails');
    await makeManagedCert(sslDir, 'lonely.example.com', ['lonely.example.com']);
    const dataDir = path.join(scratchRoot, 'backup-fails', 'data-as-file');
    fs.writeFileSync(dataDir, 'a file where the data directory should be');
    const fake = fakeNginx();
    const lifecycleOutcome = await usage.withCertificateLifecycleLock(
      (lifecycle) => usage.deleteCertificateUnderLock('lonely.example.com', lifecycle, { dataDir }),
    ).catch((error) => ({ ok: false, code: 'threw', detail: error.message }));
    check('a backup that cannot be written refuses the deletion and keeps the certificate',
      lifecycleOutcome.ok === false && lifecycleOutcome.code === 'backup_failed'
      && fs.existsSync(path.join(sslDir, 'lonely.example.com', 'privkey.pem')),
      JSON.stringify(lifecycleOutcome));
    void fake;
  }

  // ── 3. nginx -t failure restores everything ───────────────────────────────
  setGroup('3. nginx -t failure restores every byte and keeps the certificate');
  {
    const { sslDir, nginxDir } = await setupScenario('test-fail');
    await makeManagedCert(sslDir, 'tf.example.com', ['tf.example.com', 'www.tf.example.com']);
    const domain = sslDomain('tf.example.com', sslDir, { www: true });
    await seedDomains([domain]);

    const treeBefore = snapshotTree(nginxDir);
    const recordBefore = domainsBytes();
    const fake = fakeNginx({ testOk: false });
    const outcome = await usage.deleteCertificate('tf.example.com', {
      inUse: 'remove-https',
      deps: fake.deps,
    });

    check('an nginx -t failure is reported as not ok and restored',
      outcome.ok === false && outcome.restored === true,
      JSON.stringify({ ok: outcome.ok, restored: outcome.restored, code: outcome.code }));
    check('the error says what happened',
      typeof outcome.error === 'string' && /nginx rejected/i.test(outcome.error), outcome.error);
    check('every conf file is byte-identical after the test failure',
      treeMatches(treeBefore, snapshotTree(nginxDir)), treeDiff(treeBefore, snapshotTree(nginxDir)));
    check('the domains record is byte-identical after the test failure',
      domainsBytes() === recordBefore);
    check('the certificate is still present after the test failure',
      fs.existsSync(path.join(sslDir, 'tf.example.com', 'fullchain.pem'))
      && fs.existsSync(path.join(sslDir, 'tf.example.com', 'privkey.pem')));
    check('the restored config was reloaded once',
      fake.state.reload === 1, `reload=${fake.state.reload}`);
    check('the outcome reports no changed domains',
      Array.isArray(outcome.changedDomains) && outcome.changedDomains.length === 0);
  }

  // ── 4. reload failure restores everything ─────────────────────────────────
  setGroup('4. reload failure restores every byte and keeps the certificate');
  {
    const { sslDir, nginxDir } = await setupScenario('reload-fail');
    await makeManagedCert(sslDir, 'rf.example.com', ['rf.example.com']);
    const domain = sslDomain('rf.example.com', sslDir);
    await seedDomains([domain]);

    const treeBefore = snapshotTree(nginxDir);
    const recordBefore = domainsBytes();
    const fake = fakeNginx({ reloadOk: false });
    const outcome = await usage.deleteCertificate('rf.example.com', {
      inUse: 'remove-https',
      deps: fake.deps,
    });

    check('a reload failure is reported as not ok and restored',
      outcome.ok === false && outcome.restored === true,
      JSON.stringify({ ok: outcome.ok, restored: outcome.restored, code: outcome.code }));
    check('the error mentions the reload',
      typeof outcome.error === 'string' && /reload/i.test(outcome.error), outcome.error);
    check('every conf file is byte-identical after the reload failure',
      treeMatches(treeBefore, snapshotTree(nginxDir)), treeDiff(treeBefore, snapshotTree(nginxDir)));
    check('the domains record is byte-identical after the reload failure',
      domainsBytes() === recordBefore);
    check('the certificate is still present after the reload failure',
      fs.existsSync(path.join(sslDir, 'rf.example.com', 'fullchain.pem')));
    check('reload was retried after restoring',
      fake.state.reload === 2, `reload=${fake.state.reload}`);
  }

  // ── 5. replace success ────────────────────────────────────────────────────
  setGroup('5. replace: point the domains at the replacement, then delete');
  {
    const { sslDir } = await setupScenario('replace-ok');
    await makeManagedCert(sslDir, 'old.example.com', ['old.example.com', 'www.old.example.com']);
    await makeManagedCert(sslDir, 'new.example.com',
      ['old.example.com', 'www.old.example.com', 'new.example.com']);
    const domain = sslDomain('old.example.com', sslDir, { www: true, certName: 'old.example.com' });
    await seedDomains([domain]);

    const fake = fakeNginx();
    const outcome = await usage.deleteCertificate('old.example.com', {
      inUse: 'replace',
      replacement: 'new.example.com',
      deps: fake.deps,
    });

    check('replace succeeds', outcome.ok === true, JSON.stringify({ ok: outcome.ok, error: outcome.error }));
    check('the outcome names the changed domain',
      Array.isArray(outcome.changedDomains) && outcome.changedDomains.includes('old.example.com'),
      JSON.stringify(outcome.changedDomains));
    check('nginx -t and reload each ran once',
      fake.state.test === 1 && fake.state.reload === 1,
      `test=${fake.state.test} reload=${fake.state.reload}`);
    check('the old certificate was deleted',
      !fs.existsSync(path.join(sslDir, 'old.example.com', 'fullchain.pem')));
    check('the replacement certificate is kept',
      fs.existsSync(path.join(sslDir, 'new.example.com', 'fullchain.pem'))
      && fs.existsSync(path.join(sslDir, 'new.example.com', 'privkey.pem')));

    const stored = domainsDb.findDomain('old.example.com');
    check('the domain still has SSL on and points at the replacement',
      stored?.ssl?.enabled === true
      && path.resolve(stored.ssl.certPath) === path.resolve(path.join(sslDir, 'new.example.com', 'fullchain.pem'))
      && path.resolve(stored.ssl.keyPath) === path.resolve(path.join(sslDir, 'new.example.com', 'privkey.pem')),
      JSON.stringify(stored?.ssl));
    const text = fs.readFileSync(stored.configFile, 'utf8');
    check('the regenerated config references the replacement and not the old certificate',
      text.includes('new.example.com/fullchain.pem')
      && text.includes('new.example.com/privkey.pem')
      && !text.includes('old.example.com/fullchain.pem')
      && !text.includes('old.example.com/privkey.pem'));
    check('the old certificate path is no longer referenced anywhere',
      (await usage.findCertReferences('old.example.com')).length === 0);
    check('forward-slash path check is stable on Windows',
      forward(stored.ssl.certPath).endsWith('/new.example.com/fullchain.pem'));
  }

  // ── 6. replace with a certificate that does not cover www ─────────────────
  setGroup('6. replace with an incomplete certificate is refused, nothing changed');
  {
    const { sslDir, nginxDir } = await setupScenario('replace-mismatch');
    await makeManagedCert(sslDir, 'wwwsite.example.com',
      ['wwwsite.example.com', 'www.wwwsite.example.com']);
    await makeManagedCert(sslDir, 'nowww.example.com', ['wwwsite.example.com']);
    const domain = sslDomain('wwwsite.example.com', sslDir, { www: true });
    await seedDomains([domain]);

    const treeBefore = snapshotTree(nginxDir);
    const recordBefore = domainsBytes();
    const fake = fakeNginx();
    const outcome = await usage.deleteCertificate('wwwsite.example.com', {
      inUse: 'replace',
      replacement: 'nowww.example.com',
      deps: fake.deps,
    });

    check('a replacement missing a name is refused with replacement_mismatch',
      outcome.ok === false && outcome.code === 'replacement_mismatch',
      JSON.stringify({ ok: outcome.ok, code: outcome.code }));
    check('the refusal names the uncovered www domain',
      Array.isArray(outcome.uncovered) && outcome.uncovered.includes('www.wwwsite.example.com'),
      JSON.stringify(outcome.uncovered));
    check('nothing changed on the mismatch refusal',
      treeMatches(treeBefore, snapshotTree(nginxDir)) && domainsBytes() === recordBefore,
      treeDiff(treeBefore, snapshotTree(nginxDir)));
    check('the certificate was kept and no nginx call ran',
      fs.existsSync(path.join(sslDir, 'wwwsite.example.com', 'fullchain.pem'))
      && fake.state.test === 0 && fake.state.reload === 0);
    check('the outcome reports no changed domains',
      Array.isArray(outcome.changedDomains) && outcome.changedDomains.length === 0);

    const missing = await usage.deleteCertificate('wwwsite.example.com', {
      inUse: 'replace',
      replacement: 'ghost.example.com',
      deps: fake.deps,
    });
    check('a missing replacement certificate is refused the same way',
      missing.ok === false && missing.code === 'replacement_mismatch'
      && treeMatches(treeBefore, snapshotTree(nginxDir))
      && domainsBytes() === recordBefore
      && fake.state.test === 0 && fake.state.reload === 0,
      JSON.stringify({ ok: missing.ok, code: missing.code }));
  }

  // ── 7. hand-edited config is refused, nothing changed ─────────────────────
  setGroup('7. A hand-edited config is refused with hand_edited, nothing changed');
  {
    const { sslDir, nginxDir } = await setupScenario('hand-edited');
    await makeManagedCert(sslDir, 'hand.example.com', ['hand.example.com']);
    const domain = sslDomain('hand.example.com', sslDir);
    await seedDomains([domain]);

    const confFile = domain.configFile;
    fs.appendFileSync(confFile, '\n# edited by hand\n');
    const treeBefore = snapshotTree(nginxDir);
    const recordBefore = domainsBytes();
    const fake = fakeNginx();
    const outcome = await usage.deleteCertificate('hand.example.com', {
      inUse: 'remove-https',
      deps: fake.deps,
    });

    check('a hand-edited conf is refused with code hand_edited',
      outcome.ok === false && outcome.code === 'hand_edited',
      JSON.stringify({ ok: outcome.ok, code: outcome.code }));
    check('the hand_edited refusal lists the file',
      Array.isArray(outcome.files)
      && outcome.files.some((file) => path.resolve(file) === path.resolve(confFile)),
      JSON.stringify(outcome.files));
    check('nothing changed after the hand_edited refusal',
      treeMatches(treeBefore, snapshotTree(nginxDir)) && domainsBytes() === recordBefore,
      treeDiff(treeBefore, snapshotTree(nginxDir)));
    check('the certificate was kept and no nginx call ran',
      fs.existsSync(path.join(sslDir, 'hand.example.com', 'fullchain.pem'))
      && fake.state.test === 0 && fake.state.reload === 0);
    check('the outcome reports no changed domains',
      Array.isArray(outcome.changedDomains) && outcome.changedDomains.length === 0);
  }

  // ── 8. Not in use keeps the 1.4.9 behaviour ───────────────────────────────
  setGroup('8. A certificate nobody uses is still deleted directly');
  {
    const { sslDir } = await setupScenario('unused');
    await makeManagedCert(sslDir, 'unused.example.com', ['unused.example.com']);
    const fake = fakeNginx();
    const outcome = await usage.deleteCertificate('unused.example.com', { deps: fake.deps });
    check('an unused certificate is deleted without detaching domains',
      outcome.ok === true && outcome.domain === 'unused.example.com'
      && Array.isArray(outcome.changedDomains) && outcome.changedDomains.length === 0
      && outcome.domains.length === 0,
      JSON.stringify({ ok: outcome.ok, code: outcome.code }));
    check('the unused certificate directory is gone',
      !fs.existsSync(path.join(sslDir, 'unused.example.com', 'fullchain.pem')));
    check('deleting an unused certificate runs neither nginx -t nor reload',
      fake.state.test === 0 && fake.state.reload === 0,
      `test=${fake.state.test} reload=${fake.state.reload}`);
  }

  // ─── Reference detection: errs towards "in use" (orchestrator review) ────
  {
    const { nginxDir } = await setupScenario('refs');
    const confD = generator.getConfDDir(nginxDir);
    fs.mkdirSync(confD, { recursive: true });
    fs.writeFileSync(path.join(confD, 'redirect.conf'),
      'server {\n listen 80;\n server_name refs.example.com;\n location / { return 301 https://refs.example.com$request_uri; }\n}\n');
    const urlOnly = await usage.findCertReferences('refs.example.com', config.loadConfig());
    check('a redirect URL containing the domain is not a certificate reference',
      urlOnly.length === 0, JSON.stringify(urlOnly));
    fs.writeFileSync(path.join(confD, 'dynamic.conf'),
      'server {\n listen 443 ssl;\n ssl_certificate /elsewhere/refs.example.com/$ssl_server_name.pem;\n}\n');
    const dynamic = await usage.findCertReferences('refs.example.com', config.loadConfig());
    check('a hand-written dynamic path naming the domain still counts as a reference (1.4.9 rule)',
      dynamic.length === 1 && /dynamic\.conf$/.test(dynamic[0].file), JSON.stringify(dynamic));
  }

  // ─── Summary ──────────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.passed);
  cleanupScratch();
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  process.stderr.write(String(err.stack || err) + '\n');
  try { cleanupScratch(); } catch { /* best effort */ }
  process.exit(1);
});
