/**
 * 1.4.18 item 9: stale renewal failure.
 *
 * A recorded failure (sslAutoRenewState) is cleared when the certificate on
 * disk was issued after the failed attempt (notBefore, or mtime when notBefore
 * is unavailable). A recent failure on a certificate that is not due is a note
 * ("last attempt failed on <date>: <reason>"), never FAILING; only a due or
 * expired certificate with a failed last attempt is FAILING.
 *
 * Run with:  node e2e/run.mjs ssl-stale-failure-1418
 */

// MUST be the first import: the guard refuses to run unless EZ_TEST and a
// throwaway EASY_DEVOPS_DATA_DIR were set before Node started.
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
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const DAY = 86_400_000;

function writeCert(sslDir, domain, { daysLeft = 84, notBefore = null } = {}) {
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
  cert.validity.notBefore = notBefore ? new Date(notBefore) : new Date(expiry.getTime() - 90 * DAY);
  cert.validity.notAfter = expiry;
  const subject = [{ name: 'commonName', value: domain }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: domain }] }]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());

  const certPath = path.join(dir, 'fullchain.pem');
  fs.writeFileSync(certPath, forge.pki.certificateToPem(cert));
  fs.writeFileSync(path.join(dir, 'privkey.pem'), privateKey);
  // A real certificate file was written when it was issued: its mtime is its
  // notBefore, not "now" (staleness compares either time with the attempt).
  const issued = cert.validity.notBefore;
  fs.utimesSync(certPath, issued, issued);
  return certPath;
}

function capture(deps = {}) {
  const out = [];
  const err = [];
  return {
    deps: {
      ...deps,
      stdout: (text) => out.push(String(text)),
      stderr: (text) => err.push(String(text)),
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

function parseJson(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length !== 1) return null;
  try { return JSON.parse(lines[0]); } catch { return null; }
}

async function main() {
  const scratch = path.join(TEST_DATA_DIR, 'scratch', 'ssl-stale-1418');
  const sslDir = path.join(scratch, 'ssl');
  const nginxDir = path.join(scratch, 'nginx');
  assertInsideTestDataDir(sslDir, 'create the test ssl dir');
  assertInsideTestDataDir(nginxDir, 'create the test nginx dir');
  fs.mkdirSync(sslDir, { recursive: true });
  fs.mkdirSync(nginxDir, { recursive: true });

  const { loadConfig, saveConfig } = await import(srcUrl('core/config.js'));
  const { dbGet, dbSet } = await import(srcUrl('core/db.js'));
  const renewal = await import(srcUrl('core/cert-renewal.js'));
  const { sslCommand } = await import(srcUrl('cli/commands/ssl.js'));

  saveConfig({
    ...loadConfig(),
    sslDir,
    nginxDir,
    acmeEmail: 'ops@example.com',
    sslAutoRenew: true,
    sslAutoRenewDays: 7,
  });

  const now = Date.now();

  // ── 1. A failure older than the certificate on disk is stale ──────────────
  setGroup('1. renewed after a failure clears the stale state');
  {
    const domain = 'renewed.example.com';
    const attemptAt = now - 10 * DAY;
    writeCert(sslDir, domain, { daysLeft: 84 });
    dbSet('sslAutoRenewState', {
      [domain]: {
        lastAttemptAt: attemptAt,
        lastResult: 'failed',
        lastError: "Cloudflare 'Always Use HTTPS' validation failed",
        failures: 1,
      },
    });

    const state = renewal.getAutoRenewState();
    const entry = state[domain];
    check('stale failure is cleared to failures 0 and lastError null, keeping lastAttemptAt',
      entry?.failures === 0 && entry?.lastError === null && entry?.lastAttemptAt === attemptAt,
      JSON.stringify(entry));
    check('the cleared state is persisted',
      dbGet('sslAutoRenewState')?.[domain]?.failures === 0
      && dbGet('sslAutoRenewState')?.[domain]?.lastError === null,
      JSON.stringify(dbGet('sslAutoRenewState')?.[domain]));
    check('failingRenewals() does not list the cleared certificate',
      !renewal.failingRenewals().some((e) => e.domain === domain),
      JSON.stringify(renewal.failingRenewals()));

    // Let's Encrypt backdates notBefore by about an hour: a certificate renewed
    // 10 minutes after the failed attempt has notBefore BEFORE the attempt, and
    // only its file time is newer. It is still stale.
    const soonDomain = 'renewed-soon.example.com';
    const soonAttempt = now - 2 * DAY;
    const soonPath = writeCert(sslDir, soonDomain, { daysLeft: 89, notBefore: soonAttempt - 60 * 60 * 1000 });
    const written = new Date(soonAttempt + 10 * 60 * 1000);
    fs.utimesSync(soonPath, written, written);
    dbSet('sslAutoRenewState', {
      ...dbGet('sslAutoRenewState'),
      [soonDomain]: { lastAttemptAt: soonAttempt, lastResult: 'failed', lastError: 'challenge failed', failures: 1 },
    });
    const soonEntry = renewal.getAutoRenewState()[soonDomain];
    check('renewed soon after a failure (backdated notBefore, newer file) is cleared too',
      soonEntry?.failures === 0 && soonEntry?.lastError === null,
      JSON.stringify(soonEntry));

    const jsonCap = capture();
    await sslCommand('list', [], { flags: new Set(['json']), deps: jsonCap.deps });
    const json = parseJson(jsonCap.stdout());
    const item = json?.certificates?.find((c) => c.domain === domain);
    check('CLI JSON does not mark the renewed certificate FAILING or note it',
      item?.failing === false && item?.lastFailureNote === null,
      JSON.stringify(item));

    const humanCap = capture();
    await sslCommand('list', [], { flags: new Set(), deps: humanCap.deps });
    const human = humanCap.stdout();
    check('CLI text has no FAILING RENEWALS line, no FAILING tag and no note',
      !/FAILING RENEWALS/.test(human)
      && !/renewed\.example\.com.*FAILING/.test(human)
      && !/note: last attempt failed/.test(human),
      human.split('\n').filter((l) => l.includes(domain)).join(' | '));
  }

  // ── 2. A recent failure on a not-due certificate is a note ────────────────
  setGroup('2. failure on a not-due certificate is a note, not FAILING');
  {
    const domain = 'notdue.example.com';
    const attemptAt = now - 1 * DAY;
    writeCert(sslDir, domain, { daysLeft: 84 });
    dbSet('sslAutoRenewState', {
      [domain]: {
        lastAttemptAt: attemptAt,
        lastResult: 'failed',
        lastError: "Cloudflare 'Always Use HTTPS' validation failed\nsecond line",
        failures: 1,
      },
    });

    const failing = renewal.failingRenewals();
    check('failingRenewals() excludes a not-due certificate',
      !failing.some((e) => e.domain === domain), JSON.stringify(failing));

    const state = renewal.getAutoRenewState();
    check('a failure on a certificate issued before the attempt is not stale',
      state?.[domain]?.failures === 1 && state?.[domain]?.lastError !== null,
      JSON.stringify(state?.[domain]));

    const jsonCap = capture();
    await sslCommand('list', [], { flags: new Set(['json']), deps: jsonCap.deps });
    const json = parseJson(jsonCap.stdout());
    const item = json?.certificates?.find((c) => c.domain === domain);
    const note = item?.lastFailureNote ?? '';
    check('CLI JSON exposes lastFailureNote with date and first-line reason',
      item?.failing === false
      && new RegExp(`^last attempt failed on \\d{4}-\\d{2}-\\d{2}: Cloudflare 'Always Use HTTPS' validation failed$`).test(note)
      && !note.includes('second line'),
      `failing=${item?.failing} note=${JSON.stringify(note)}`);
    check('CLI JSON failingRenewals stays empty',
      Array.isArray(json?.failingRenewals) && json.failingRenewals.length === 0,
      JSON.stringify(json?.failingRenewals));

    const humanCap = capture();
    await sslCommand('list', [], { flags: new Set(), deps: humanCap.deps });
    const human = humanCap.stdout();
    check('CLI text prints the note line under the not-due certificate and no FAILING',
      !/FAILING RENEWALS/.test(human)
      && new RegExp(`note: last attempt failed on \\d{4}-\\d{2}-\\d{2}: Cloudflare 'Always Use HTTPS' validation failed`).test(human)
      && !/notdue\.example\.com.*FAILING/.test(human),
      human.split('\n').filter((l) => l.includes(domain) || l.includes('note:')).join(' | '));
  }

  // ── 3. Due (or expired) + failed is FAILING ───────────────────────────────
  setGroup('3. due certificate with a failed last attempt is FAILING');
  {
    const domain = 'due.example.com';
    writeCert(sslDir, domain, { daysLeft: 3 });
    dbSet('sslAutoRenewState', {
      [domain]: {
        lastAttemptAt: now - 1 * DAY,
        lastResult: 'failed',
        lastError: 'port 80 busy',
        failures: 2,
      },
    });

    const failing = renewal.failingRenewals();
    const entry = failing.find((e) => e.domain === domain);
    check('failingRenewals() lists the due faulty certificate',
      Boolean(entry) && entry.lastError === 'port 80 busy' && entry.failures === 2,
      JSON.stringify(failing));

    const jsonCap = capture();
    await sslCommand('list', [], { flags: new Set(['json']), deps: jsonCap.deps });
    const json = parseJson(jsonCap.stdout());
    const item = json?.certificates?.find((c) => c.domain === domain);
    check('CLI JSON marks it failing and has no note',
      item?.failing === true && item?.lastFailureNote === null
      && json?.failingRenewals?.length === 1,
      JSON.stringify({ failing: item?.failing, note: item?.lastFailureNote, list: json?.failingRenewals }));

    const humanCap = capture();
    await sslCommand('list', [], { flags: new Set(), deps: humanCap.deps });
    const human = humanCap.stdout();
    check('CLI text shows FAILING RENEWALS: 1, the FAILING tag and no note line',
      /FAILING RENEWALS: 1/.test(human)
      && /due\.example\.com\s+expiring.*FAILING/.test(human)
      && /due\.example\.com: port 80 busy/.test(human)
      && !/note: last attempt failed/.test(human),
      human.split('\n').filter((l) => l.includes(domain) || l.includes('FAILING')).join(' | '));
  }

  // ── 4. mtime fallback when notBefore is unavailable ───────────────────────
  setGroup('4. file mtime fallback clears a stale failure');
  {
    const domain = 'mtime.example.com';
    const dir = path.join(sslDir, domain);
    assertInsideTestDataDir(dir, `write the mtime test cert for ${domain}`);
    fs.mkdirSync(dir, { recursive: true });
    const certPath = path.join(dir, 'fullchain.pem');
    fs.writeFileSync(certPath, 'not a parseable certificate\n');
    const attemptAt = now - 5 * DAY;
    const mtime = new Date(now - 1 * DAY);
    fs.utimesSync(certPath, mtime, mtime);
    dbSet('sslAutoRenewState', {
      [domain]: {
        lastAttemptAt: attemptAt,
        lastResult: 'failed',
        lastError: 'old failure',
        failures: 1,
      },
    });
    const state = renewal.getAutoRenewState();
    check('mtime after the attempt clears the failure',
      state?.[domain]?.failures === 0 && state?.[domain]?.lastError === null
      && state?.[domain]?.lastAttemptAt === attemptAt,
      JSON.stringify(state?.[domain]));

    const olderDomain = 'mtime-old.example.com';
    const olderDir = path.join(sslDir, olderDomain);
    assertInsideTestDataDir(olderDir, `write the mtime-old cert for ${olderDomain}`);
    fs.mkdirSync(olderDir, { recursive: true });
    const olderPath = path.join(olderDir, 'fullchain.pem');
    fs.writeFileSync(olderPath, 'still not a parseable certificate\n');
    const oldMtime = new Date(now - 5 * DAY);
    fs.utimesSync(olderPath, oldMtime, oldMtime);
    dbSet('sslAutoRenewState', {
      [olderDomain]: {
        lastAttemptAt: now - 1 * DAY,
        lastResult: 'failed',
        lastError: 'fresh failure',
        failures: 1,
      },
    });
    const olderState = renewal.getAutoRenewState();
    check('mtime before the attempt leaves the failure in place',
      olderState?.[olderDomain]?.failures === 1 && olderState?.[olderDomain]?.lastError === 'fresh failure',
      JSON.stringify(olderState?.[olderDomain]));
    // lastFailedAt takes precedence when present.
    dbSet('sslAutoRenewState', {
      [olderDomain]: {
        lastAttemptAt: now - 1 * DAY,
        lastFailedAt: now - 10 * DAY,
        lastResult: 'failed',
        lastError: 'older failed attempt',
        failures: 1,
      },
    });
    const withLastFailed = renewal.getAutoRenewState();
    check('lastFailedAt is used when present',
      withLastFailed?.[olderDomain]?.failures === 0 && withLastFailed?.[olderDomain]?.lastError === null,
      JSON.stringify(withLastFailed?.[olderDomain]));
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
