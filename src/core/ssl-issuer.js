/**
 * core/ssl-issuer.js
 *
 * The one place certificates are issued. The CLI, the dashboard API and the
 * Hub command path all call issueCertificate(), so the challenge strategy,
 * the preflight gate and the nginx-state guarantees cannot drift apart.
 *
 * Proxy mode (the default) keeps nginx running: each port-80 server block
 * proxies /.well-known/acme-challenge/ to a loopback listener this process
 * starts for the duration of the issuance. Only a graceful reload is used.
 *
 * Standalone mode is the fallback for machines where nginx is not installed
 * or not running. It stops nginx, and a finally block always restores nginx
 * to the state it was found in.
 *
 * The choice between them is made from a LOCAL preflight only, never from a
 * Let's Encrypt failure, so a misconfiguration cannot burn rate limits.
 */

import fs from 'fs/promises';
import path from 'path';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import * as acme from 'acme-client';

import { loadConfig } from './config.js';
import { runPreflight, summarizePreflight, fixForAcmeError } from './ssl/preflight.js';
import {
  PROGRESS_STAGE_ORDER,
  createSslProgress,
  isValidOpId,
  newOpId,
  sanitizeDetail,
} from './ssl/progress.js';
import { run as defaultRun } from './shell.js';
import {
  isDevDataDir,
  getDataDir,
  nginxServiceStartCmd,
  nginxServiceStopCmd,
  nginxServiceReloadCmd,
  nginxIsRunningCmd,
  isNginxRunning,
  nginxTestCmd,
  isNginxTestOk,
  combineOutput,
} from './platform.js';
import {
  runNginxControl,
  describeNginxAccessDenied,
  describeNginxAccessDeniedFor,
  resolveNginxOwnerForDiagnosis,
  serviceManagedNginx,
  isServiceProcess,
} from './nginx-owner.js';
import { clearPendingApply } from './nginx-pending.js';
import {
  getConfDDir,
  hasChallengeLocation,
  DEFAULT_ACME_CHALLENGE_PORT,
} from './nginx-conf-generator.js';
import { protectKeyDirectory, loadAccountKey } from './ssl/private-keys.js';
import { recordManagedArtifacts } from './ssl/managed-artifacts.js';
import { publishCertificateFiles } from './ssl/certificate-transaction.js';
import { withChallengeServer } from './acme-challenge.js';
import {
  acquireArtifactLock,
  SSL_ARTIFACT_LIFECYCLE_LOCK,
} from './ssl/artifact-lock.js';

/**
 * Written next to fullchain.pem after every successful issuance. It records
 * HOW the certificate was obtained, which the certificate itself cannot say:
 * a single-name certificate validated over DNS-01 looks exactly like one
 * validated over HTTP-01. core/cert-renewal.js reads it to decide whether a
 * certificate can be renewed unattended.
 */
export const CERT_META_FILE = 'ez-cert.json';

export const CHALLENGE_MODES = Object.freeze({
  AUTO: 'auto',
  PROXY: 'proxy',
  STANDALONE: 'standalone',
});

/**
 * One-line human summary of how an issuance went, for the CLI, the dashboard
 * toast and the Hub command result — so all three report the same thing.
 *
 * @param {Object} result Value returned by issueCertificate()
 * @returns {string}
 */
export function describeIssuance(result) {
  if (!result) return '';

  const parts = [];
  if (result.staging) parts.push('Let\'s Encrypt STAGING (not a trusted certificate)');

  if (result.mode === CHALLENGE_MODES.PROXY) {
    parts.push('nginx kept running (proxy challenge)');
  } else if (result.mode === CHALLENGE_MODES.STANDALONE) {
    const secs = (result.nginxDownMs / 1000).toFixed(1);
    parts.push(
      result.fellBack
        ? `fell back to standalone — nginx was stopped for ${secs}s`
        : `standalone mode — nginx was stopped for ${secs}s`
    );
    if (result.nginxRestored === false) parts.push('nginx did NOT come back up');
  } else if (result.mode === 'dns-01') {
    parts.push('DNS-01 challenge (nginx untouched)');
  }

  if (result.configRegenerated) parts.push('the nginx config was regenerated to add the challenge location');

  return parts.join('; ');
}

/** ACME directory for the configured environment. */
function directoryUrl(staging, acmeLib = acme) {
  return staging ? acmeLib.directory.letsencrypt.staging : acmeLib.directory.letsencrypt.production;
}

/**
 * Staging is used when explicitly enabled, and always in dev data mode, so
 * development and testing can never consume production rate limits.
 *
 * Exported so the decision can be asserted directly. That matters more than it
 * looks: `isDevDataDir()` used to be true whenever `EASY_DEVOPS_DATA_DIR` was
 * set, and every installed service sets it — so a real install silently issued
 * **staging certificates**, which browsers reject, on the user's real domains.
 * A test that pins "service data directory ⇒ production ACME" is the guard
 * against that coming back.
 *
 * @param {Object} config
 * @param {boolean} [override]
 * @returns {boolean}
 */
export function useStaging(config, override) {
  if (typeof override === 'boolean') return override;
  if (isDevDataDir()) return true;
  return Boolean(config.acmeStaging);
}

async function nginxRunning(run) {
  try {
    return isNginxRunning(await run(nginxIsRunningCmd()));
  } catch {
    return false;
  }
}

/** Reads the current config file for a domain, or null when absent. */
async function readDomainConf(nginxDir, domainName) {
  const confPath = path.join(getConfDDir(nginxDir), `${domainName}.conf`);
  try {
    return { confPath, text: await fs.readFile(confPath, 'utf8') };
  } catch {
    return { confPath, text: null };
  }
}

async function describeReloadFailureOutput(output, deps = {}) {
  const text = String(output ?? '');
  if (!/Access is denied|OpenEvent\(.*\) failed/i.test(text)) return text;
  if (/is owned by .*not the Easy DevOps service/.test(text) && /one-click owner fix/.test(text)) return text;
  let owner = deps?.owner ?? deps?.nginxOwner ?? null;
  if (owner === null || owner === undefined) {
    try { owner = await resolveNginxOwnerForDiagnosis({ deps }); } catch { owner = null; }
  }
  const described = await describeNginxAccessDeniedFor(text, { deps, owner });
  return described ?? describeNginxAccessDenied(text, owner) ?? text;
}

/**
 * Graceful reload. Never stops nginx; validity is checked with isNginxTestOk().
 * On Windows Server with nginxManagedByService on and a non-service caller,
 * both test and reload go through the service (Part B); otherwise the exact
 * 1.4.10 commands run.
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function reloadNginx(run = defaultRun, deps = {}) {
  const { nginxDir } = loadConfig();

  if (serviceManagedNginx(loadConfig(), deps) && !isServiceProcess(deps)) {
    const tested = await runNginxControl('test', { deps });
    if (tested) {
      if (!tested.ok) return { ok: false, output: tested.output };
      const reloaded = await runNginxControl('reload', { deps });
      if (reloaded) {
        if (reloaded.ok) {
          try { clearPendingApply({ dataDir: deps?.dataDir }); } catch { /* never fail a reload */ }
          return { ok: true, output: reloaded.output };
        }
        const described = await describeReloadFailureOutput(reloaded.output, deps);
        return { ok: false, output: described };
      }
    }
  }

  const testResult = await run(nginxTestCmd(nginxDir), { cwd: nginxDir });
  if (!isNginxTestOk(testResult)) {
    return { ok: false, output: combineOutput(testResult) };
  }

  const result = await run(nginxServiceReloadCmd(nginxDir), { cwd: nginxDir });
  const rawOutput = combineOutput(result);
  if (!result.success) {
    const described = await describeReloadFailureOutput(rawOutput, deps);
    return { ok: false, output: described };
  }
  try { clearPendingApply({ dataDir: deps?.dataDir }); } catch { /* never fail a reload */ }
  return { ok: true, output: rawOutput };
}

/**
 * Ensures the certificate directory exists.
 *
 * No sudo: the directory is created and handed to this account ONCE by the
 * setup script in core/permissions.js (`Settings -> Linux permissions`), so
 * there is no standing grant for mkdir or chown to abuse. If the directory
 * was never handed over, the failure names that setup rather than looking
 * like an unexplained issuance error.
 *
 * @param {string} sslDir
 * @param {string} domainName
 */
async function ensureCertDir(sslDir, domainName) {
  try {
    await protectKeyDirectory(sslDir, domainName);
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw new Error(
        `Cannot create the certificate directory ${path.join(sslDir, domainName)}: permission denied. `
        + 'Run the one-time setup from a terminal so this account owns it '
        + '(dashboard: Settings -> Linux permissions; CLI: Settings -> Linux Permissions), '
        + 'then try again.',
      );
    }
    throw err;
  }
}

async function pathIsPresentNoFollow(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function buildError(step, cause, consequence, extra = {}) {
  return { step, cause, consequence, ...extra };
}

/**
 * Makes sure nginx can answer an HTTP-01 challenge for a domain before any
 * certificate is requested.
 *
 * Covers both flows:
 *  - new domain: no config exists yet, so an HTTP-only one is written first
 *    (there is no certificate to reference yet, so a 443 block would fail
 *    `nginx -t`)
 *  - existing domain whose config predates this feature and therefore has no
 *    challenge location: it is regenerated
 *
 * In both cases the config is written through writeConfWithTest(), so a bad
 * config is rolled back, and nginx is only ever reloaded — never stopped.
 *
 * @param {Object} domain Domain object (v2 schema)
 * @param {Function} [run] Injected shell runner (testing only)
 * @returns {Promise<{ ok: boolean, regenerated: boolean, reason: string, error: string|null }>}
 */
export async function prepareDomainForHttpChallenge(domain, run = defaultRun, deps = {}) {
  const { nginxDir } = loadConfig();
  const { confPath, text } = await readDomainConf(nginxDir, domain.name);
  const applyDeps = { ...deps, run };

  if (text === null) {
    // Write an HTTP-only variant: at this point the certificate may not exist,
    // and a 443 block pointing at a missing certificate fails nginx -t.
    const httpOnly = { ...domain, ssl: { ...(domain.ssl ?? {}), enabled: false } };

    const { writeConfWithTest } = await import('./nginx-apply.js');
    const applied = await writeConfWithTest(httpOnly, { reload: true, deps: applyDeps });

    if (!applied.ok) {
      const reloadFailed = applied.code === 'reload_failed';
      const error = reloadFailed
        ? (await describeReloadFailureOutput(applied.output ?? applied.error, deps)) ?? applied.error
        : (applied.error ?? `nginx rejected the temporary HTTP config for ${domain.name}`);
      return {
        ok: false,
        regenerated: reloadFailed && applied.saved === true,
        reason: reloadFailed ? 'config written but nginx reload failed' : 'no config existed',
        error,
        ...(reloadFailed ? {
          code: 'reload_failed',
          fix: 'add-challenge-location',
          fixId: 'add-challenge-location',
          pendingApply: applied.pendingApply ?? { reason: 'reload_failed' },
        } : {}),
      };
    }

    if (applied.applied === false || applied.reloaded === false) {
      return {
        ok: true,
        regenerated: true,
        applied: false,
        reloaded: false,
        pendingApply: applied.pendingApply ?? { reason: 'nginx_stopped' },
        note: applied.message ?? 'Saved; nginx is not running, it will use this when it starts',
        reason: `wrote a temporary HTTP-only config for ${domain.name} (${confPath})`,
        error: null,
      };
    }

    return {
      ok: true,
      regenerated: true,
      applied: true,
      reloaded: true,
      pendingApply: null,
      reason: `wrote a temporary HTTP-only config for ${domain.name} (${confPath})`,
      error: null,
    };
  }

  const apply = await import('./nginx-apply.js');

  // 1.4.10: the challenge location is required on port 443 as well as 80.
  const servedOn80 = hasChallengeLocation(text);
  const servesOn443 = apply.confServes443Challenge(text, {
    require443: domain?.ssl?.enabled === true,
  });
  if (servedOn80 && servesOn443) {
    return { ok: true, regenerated: false, reason: 'config already serves the challenge', error: null };
  }

  // Port 80 already routes the challenge, which is all 1.4.9 needed. The 443
  // location is an improvement (Cloudflare "Always Use HTTPS"); failing to add
  // it must never block a renewal that 1.4.9 would have attempted.
  const proceedOn80 = (why) => ({
    ok: true,
    regenerated: false,
    reason: `port 80 serves the challenge; ${why}`,
    error: null,
    note443: why,
    fixId: 'add-challenge-location',
  });

  const verdict = apply.confStatusForDomain(domain);
  if (verdict.status === 'hand-edited' && servedOn80) {
    return proceedOn80('the config was edited by hand, so the port-443 challenge location was not added automatically');
  }
  if (verdict.status === 'hand-edited') {
    const error = `The nginx config for ${domain.name} (${confPath}) was edited by hand, `
      + 'so Easy DevOps will not rewrite it. Use the one-click fix '
      + '(add-challenge-location) to insert the ACME challenge location, or add it '
      + 'yourself, then try again.';
    return {
      ok: false,
      regenerated: false,
      reason: 'hand-edited',
      fix: 'add-challenge-location',
      fixId: 'add-challenge-location',
      error,
    };
  }

  const regenerated = await apply.regenerateManagedConfs({
    reason: 'http-challenge',
    domains: [domain],
    deps: applyDeps,
  });

  if (servedOn80 && (!regenerated.ok || regenerated.skippedHandEdited?.some((entry) => entry.domain === domain.name))) {
    const why = regenerated.code === 'reload_failed'
      ? await describeReloadFailureOutput(regenerated.output ?? regenerated.error, deps)
      : (regenerated.error ?? 'edited by hand');
    const proceeded = proceedOn80(`the port-443 challenge location could not be added (${firstLine(why)})`);
    return {
      ...proceeded,
      ...(regenerated.code === 'reload_failed'
        ? { applied: false, reloaded: false, pendingApply: regenerated.pendingApply ?? { reason: 'reload_failed' } }
        : {}),
    };
  }

  if (regenerated.skippedHandEdited?.some((entry) => entry.domain === domain.name)) {
    const error = `The nginx config for ${domain.name} (${confPath}) was edited by hand, `
      + 'so Easy DevOps will not rewrite it. Use the one-click fix '
      + '(add-challenge-location) to insert the ACME challenge location, then try again.';
    return {
      ok: false,
      regenerated: false,
      reason: 'hand-edited',
      fix: 'add-challenge-location',
      fixId: 'add-challenge-location',
      error,
    };
  }

  if (!regenerated.ok) {
    const reloadFailed = regenerated.code === 'reload_failed';
    const error = reloadFailed
      ? (await describeReloadFailureOutput(regenerated.output ?? regenerated.error, deps)) ?? regenerated.error
      : (regenerated.error ?? `nginx rejected the regenerated configuration for ${domain.name}`);
    return {
      ok: false,
      regenerated: false,
      ...(reloadFailed ? { code: 'reload_failed' } : {}),
      reason: servedOn80 ? 'config had no challenge location on port 443' : 'config had no challenge location',
      fix: 'add-challenge-location',
      fixId: 'add-challenge-location',
      ...(reloadFailed ? { pendingApply: regenerated.pendingApply ?? { reason: 'reload_failed' } } : {}),
      error,
    };
  }

  const changed = Array.isArray(regenerated.regenerated) && regenerated.regenerated.length > 0;
  if (changed && regenerated.applied === false) {
    return {
      ok: true,
      regenerated: true,
      applied: false,
      reloaded: false,
      pendingApply: regenerated.pendingApply ?? { reason: 'nginx_stopped' },
      note: regenerated.message ?? 'Saved; nginx is not running, it will use this when it starts',
      reason: `regenerated ${confPath} to add the ACME challenge location`,
      error: null,
    };
  }
  return {
    ok: true,
    regenerated: changed,
    ...(changed ? { applied: regenerated.applied !== false, reloaded: regenerated.reloaded !== false, pendingApply: regenerated.pendingApply ?? null } : {}),
    reason: changed
      ? `regenerated ${confPath} to add the ACME challenge location`
      : 'config already serves the challenge',
    error: null,
  };
}

/** The whole operation is bounded, so a stuck ACME server cannot hang a job. */
export const ISSUANCE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The stages every certificate operation reports, in order. Exported so the
 * tests and the documentation cannot drift from the implementation.
 */
export const ISSUANCE_STAGES = PROGRESS_STAGE_ORDER;

function firstLine(value) {
  return String(value ?? '').split('\n')[0].trim();
}

function timeoutError(ms, stage) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const err = new Error(`The certificate operation timed out after ${seconds}s while ${stage}.`);
  err.code = 'EZ_TIMEOUT';
  err.stage = stage;
  return err;
}

/**
 * Rejects if `promise` does not settle in time. The stage may be a function so
 * the message names the stage that was actually running when the clock ran out.
 *
 * The timer is deliberately NOT unref'd: this bound is the only thing an
 * awaited, never-settling ACME/validation promise depends on. Unref'd in 1.4.7,
 * a CLI run with nothing else on the event loop exited 0 mid-issuance instead
 * of rejecting with the timeout error, so the operator saw neither result nor
 * error. It is cleared when the promise settles, so it never outlives the
 * operation it bounds.
 */
function withTimeout(promise, ms, stage) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  const stageName = () => (typeof stage === 'function' ? stage() : stage);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError(ms, stageName()));
    }, ms);

    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** A one-second-granularity "still waiting" heartbeat, throttled downstream. */
function startValidationHeartbeat(report) {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    report(
      'waiting for validation',
      'running',
      `Waiting for Let's Encrypt validation (${seconds}s)`,
    );
  }, 2000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

function stopHeartbeat(timer) {
  if (timer) clearInterval(timer);
}

/**
 * Opens a TLS handshake to the local listener for `domainName` with SNI set to
 * the domain, trying 127.0.0.1 first and ::1 when the IPv4 listener fails.
 * `deps.host` pins a single host (tests, or an explicit target).
 */
async function fetchPeerCertificate(domainName, { timeoutMs = 5000, deps = {} } = {}) {
  const connect = deps.tlsConnect ?? tls.connect;
  const port = deps.port ?? 443;
  const hosts = deps.host ? [deps.host] : ['127.0.0.1', '::1'];
  let lastError = null;

  for (const host of hosts) {
    try {
      const peer = await new Promise((resolve, reject) => {
        let settled = false;
        const socket = connect({
          host,
          port,
          servername: domainName,
          timeout: timeoutMs,
          rejectUnauthorized: false,
        });
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          try { socket.destroy(); } catch { /* already gone */ }
          if (err) reject(err);
          else resolve(value);
        };
        socket.once('secureConnect', () => finish(null, socket.getPeerCertificate(true)));
        socket.once('timeout', () => finish(new Error('timed out')));
        socket.once('error', (err) => finish(err));
      });
      if (peer?.raw) return peer;
      lastError = new Error('the server did not present a certificate');
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error('could not connect');
}

/**
 * Compares the certificate the local nginx serves with the file just written.
 *
 * A missing file, a refused connection or a timeout fails the verification;
 * callers decide whether that fails the operation.
 *
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function verifyServedCertificate(domainName, certPath, { timeoutMs = 5000, deps = {}, reloadOutput, reloadError } = {}) {
  const readFile = deps.readFile ?? fs.readFile;

  try {
    const localPem = deps.localCertificate ?? await readFile(certPath, 'utf8');
    const local = new X509Certificate(localPem);
    const expected = local.fingerprint256.replace(/:/g, '').toLowerCase();

    const peer = await fetchPeerCertificate(domainName, { timeoutMs, deps });
    const served = new X509Certificate(peer.raw);
    const actual = served.fingerprint256.replace(/:/g, '').toLowerCase();
    if (actual !== expected) {
      const failureOutput = reloadOutput ?? reloadError ?? deps.reloadOutput ?? deps.reloadError ?? null;
      const accessText = failureOutput === null
        ? null
        : await describeReloadFailureOutput(failureOutput, deps);
      const message = accessText && /Access is denied|OpenEvent\(.*\) failed/i.test(String(failureOutput))
        ? accessText
        : 'the server is not serving the new certificate yet (nginx may not have reloaded)';
      return { ok: false, message };
    }
    return { ok: true, message: 'the server is serving the new certificate' };
  } catch (err) {
    return { ok: false, message: `could not verify HTTPS: ${firstLine(err.message)}` };
  }
}

/**
 * Read-only handshake for display: what certificate the local listener serves
 * for a domain. Never throws; returns null when unreachable.
 *
 * @returns {Promise<{ notAfter: string|null, fingerprint256: string }|null>}
 */
export async function probeServedCertificate(domainName, { timeoutMs = 5000, deps = {} } = {}) {
  try {
    const peer = await fetchPeerCertificate(domainName, { timeoutMs, deps });
    if (!peer?.raw) return null;
    const served = new X509Certificate(peer.raw);
    const validTo = new Date(served.validTo);
    return {
      notAfter: Number.isNaN(validTo.getTime()) ? null : validTo.toISOString(),
      fingerprint256: served.fingerprint256.replace(/:/g, '').toLowerCase(),
    };
  } catch {
    return null;
  }
}

/**
 * The stages after the certificate files exist: test, reload, and verify.
 * Failures here are reported but do not turn a certificate that was issued
 * into "no certificate": the files are already on disk for the next retry.
 */
async function applyNginxAndVerify({
  report, run, domainName, certPath, mode, preflightInfo, behindCloudflare,
  manageNginx, remaining, deps,
}) {
  let nginxReloaded = null;
  let httpsVerified = null;
  let reloadFailureOutput = null;
  let accessDeniedText = null;

  if (mode === 'dns-01') {
    report('nginx config test', 'skipped', 'DNS-01 leaves nginx untouched');
    report('nginx reload', 'skipped', 'DNS-01 leaves nginx untouched');
  } else if (manageNginx) {
    report('nginx config test', 'running');

    let reloaded;
    try {
      reloaded = await withTimeout(reloadNginx(run, deps), remaining(), 'nginx reload');
    } catch (err) {
      reloaded = { ok: false, output: err.message };
    }

    if (!reloaded.ok) {
      reloadFailureOutput = String(reloaded.output ?? '');
      accessDeniedText = await describeReloadFailureOutput(reloadFailureOutput, deps);
    }
    const detail = reloaded.ok
      ? undefined
      : firstLine(accessDeniedText || reloaded.output) || 'nginx did not reload';
    report('nginx config test', reloaded.ok ? 'ok' : 'failed', detail);
    report('nginx reload', 'running');
    report('nginx reload', reloaded.ok ? 'ok' : 'failed', detail);
    nginxReloaded = Boolean(reloaded.ok);
  }

  // Cloudflare-proxied domains are verified locally too: nginx's own listener
  // is what must serve the new certificate before a renewal counts as done.
  let verifyMessage = null;
  if (!certPath) {
    report('https verified', 'skipped', 'no certificate file to compare');
  } else {
    report('https verified', 'running');
    let verified;
    try {
      const verify = deps.verifyHttps ?? verifyServedCertificate;
      const httpsOptions = {
        ...(deps.https ?? {}),
        ...(reloadFailureOutput !== null ? { reloadOutput: reloadFailureOutput } : {}),
      };
      verified = await withTimeout(
        verify(domainName, certPath, httpsOptions),
        remaining(),
        'https verified',
      );
    } catch (err) {
      verified = { ok: false, message: firstLine(err.message) };
    }
    if (!verified?.ok && accessDeniedText
      && /Access is denied|OpenEvent\(.*\) failed/i.test(reloadFailureOutput ?? '')) {
      verified = { ...verified, message: accessDeniedText };
    }
    httpsVerified = Boolean(verified?.ok);
    verifyMessage = verified?.ok ? null : (verified?.message ?? null);
    report('https verified', verified?.ok ? 'ok' : 'failed', verified?.ok ? undefined : verified?.message);
  }

  let error = null;
  const cause = verifyMessage || accessDeniedText || (nginxReloaded === false ? reloadFailureOutput : null);
  if (nginxReloaded === false || (certPath && httpsVerified === false)) {
    error = buildError(
      'served certificate',
      String(cause || 'the server is not serving the new certificate yet'),
      'The certificate files are on disk, but this server is not serving them yet. Nothing was rolled back.',
      { nginxRunning: true, configSaved: false },
    );
  }

  return { nginxReloaded, httpsVerified, ...(error ? { error } : {}) };
}

/**
 * Issues or renews a certificate.
 *
 * @param {string} domainName
 * @param {Object} [options]
 * @param {boolean} [options.www]
 * @param {boolean} [options.wildcard]
 * @param {'http'|'dns'} [options.validationMethod]
 * @param {string|null} [options.email]
 * @param {Function|null} [options.onDnsChallenge]
 * @param {'auto'|'proxy'|'standalone'} [options.mode] Overrides sslChallengeMode
 * @param {boolean} [options.staging] Overrides the staging setting
 * @param {Function} [options.run] Injected shell runner (testing only)
 * @param {string} [options.opId] Client operation id (validated, generated when absent)
 * @param {(event: Object) => void} [options.onEvent] Full progress payload
 * @param {(stage: string, status: string, detail?: string) => void} [options.onProgress]
 * @param {boolean} [options.manageNginx] Run the test/reload/verify stages here
 * @param {boolean} [options.allowStandaloneFallback] Allow choosing standalone (default true)
 * @param {boolean} [options.allowStop] Confirm that standalone may stop a running nginx
 * @param {boolean} [options.unattended] Background renewal: never stop nginx
 * @param {number} [options.timeoutMs] Overall bound (testing only)
 * @param {Object} [options.deps] Injected collaborators (testing only)
 * @returns {Promise<{
 *   success: boolean,
 *   opId: string,
 *   certPath: string|null,
 *   keyPath: string|null,
 *   mode: string|null,
 *   fellBack: boolean,
 *   nginxDownMs: number,
 *   staging: boolean,
 *   preflight: { ok: boolean, detail: string, results?: Array<Object>, proxied?: boolean }|null,
 *   configRegenerated: boolean,
 *   nginxReloaded: boolean|null,
 *   httpsVerified: boolean|null,
 *   error: object|null
 * }>}
 */
export async function issueCertificate(domainName, options = {}) {
  const lifecycle = await acquireArtifactLock({
    dataDir: getDataDir(),
    key: SSL_ARTIFACT_LIFECYCLE_LOCK,
    timeoutMs: 6 * 60_000,
  });
  try {
    return await issueCertificateLocked(domainName, options);
  } finally {
    lifecycle.release();
  }
}

async function issueCertificateLocked(domainName, options = {}) {
  const {
    www = false,
    wildcard = false,
    validationMethod = 'http',
    email = null,
    onDnsChallenge = null,
    mode: modeOverride = null,
    staging: stagingOverride,
    run = defaultRun,
    opId: rawOpId = null,
    onEvent = null,
    onProgress = null,
    manageNginx = true,
    allowStandaloneFallback = true,
    allowStop = false,
    unattended = false,
    timeoutMs = ISSUANCE_TIMEOUT_MS,
    deps = {},
  } = options;

  const acmeLib = deps.acme ?? acme;
  const preflightFn = deps.preflight ?? runPreflight;
  const challengeServer = deps.withChallengeServer ?? withChallengeServer;
  const recordArtifacts = deps.recordManagedArtifacts ?? recordManagedArtifacts;
  const now = deps.now ?? Date.now;
  const opId = isValidOpId(rawOpId) ? rawOpId : newOpId();
  const progress = createSslProgress({
    opId, domain: domainName, onEvent, onProgress, now,
    ...(deps.progress ?? {}),
  });

  const startedAt = now();
  const deadlineAt = Number.isFinite(timeoutMs) && timeoutMs > 0 ? startedAt + timeoutMs : Infinity;
  const remaining = () => (deadlineAt === Infinity ? Infinity : Math.max(1, deadlineAt - now()));

  let currentStage = 'preflight';
  const report = (stage, status, detail) => {
    currentStage = stage;
    progress.report(stage, status, detail);
  };

  const config = loadConfig();
  const sslDir = config.sslDir;
  const nginxDir = config.nginxDir;
  const certDir = path.join(sslDir, domainName);
  const challengePort = Number(config.acmeChallengePort) || DEFAULT_ACME_CHALLENGE_PORT;
  const staging = useStaging(config, stagingOverride);

  const base = {
    success: false,
    opId,
    domain: domainName,
    certPath: null,
    keyPath: null,
    mode: null,
    fellBack: false,
    nginxDownMs: 0,
    staging,
    preflight: null,
    configRegenerated: false,
    nginxReloaded: null,
    httpsVerified: null,
    error: null,
  };

  const fail = (stage, err, consequence, extra = {}) => {
    const cause = sanitizeDetail(err?.message || String(err ?? 'Certificate request failed.'));
    return {
      ...base,
      ...extra,
      error: buildError(stage, cause, consequence, {
        stage,
        fix: fixForAcmeError(cause, domainName),
        nginxRunning: true,
        configSaved: false,
        ...extra,
      }),
    };
  };

  const acmeEmail = email || config.acmeEmail;
  if (!acmeEmail) {
    return {
      ...base,
      error: buildError(
        'email configuration',
        "No email address configured. Let's Encrypt requires an email for account creation.",
        'No certificate was issued. Set acmeEmail in Settings or pass an email.',
        { nginxRunning: true, configSaved: false }
      ),
    };
  }

  if (wildcard && validationMethod === 'http') {
    return {
      ...base,
      error: buildError(
        'validation method',
        'Wildcard certificates require DNS-01 validation, not HTTP-01.',
        'No certificate was issued. Use the DNS validation method.',
        { nginxRunning: true, configSaved: false }
      ),
    };
  }

  // ─── Preflight: nothing below this may run if a check fails ────────────────
  let nginxUp = false;
  if (validationMethod !== 'dns') {
    try { nginxUp = await nginxRunning(run); } catch { nginxUp = false; }
  }
  let requestedMode = modeOverride || config.sslChallengeMode || CHALLENGE_MODES.AUTO;
  // An unattended run may never stop a running nginx, whatever the stored
  // setting says — including an explicit 'standalone'.
  if (validationMethod !== 'dns' && unattended && nginxUp) {
    requestedMode = CHALLENGE_MODES.PROXY;
  }
  const wantProxy = validationMethod !== 'dns'
    && (requestedMode === CHALLENGE_MODES.PROXY
      || (requestedMode === CHALLENGE_MODES.AUTO && nginxUp));
  const preflightMode = validationMethod === 'dns'
    ? 'dns'
    : (wantProxy ? CHALLENGE_MODES.PROXY : CHALLENGE_MODES.STANDALONE);

  report('preflight', 'running', 'Checking DNS and port 80');

  let pre;
  try {
    pre = await withTimeout(
      preflightFn(domainName, {
        www: Boolean(www),
        validationMethod,
        mode: preflightMode,
        challengePort,
        deps: deps.preflightDeps ?? {},
      }),
      remaining(),
      'preflight',
    );
  } catch (err) {
    report('preflight', 'failed', firstLine(err.message));
    return {
      ...base,
      mode: validationMethod === 'dns' ? 'dns-01' : preflightMode,
      preflight: { ok: false, detail: firstLine(err.message), results: [] },
      error: buildError('preflight', err.message, "No certificate was requested, so Let's Encrypt rate limits are untouched.", {
        stage: 'preflight',
        fix: fixForAcmeError(err.message, domainName),
        nginxRunning: true,
        configSaved: false,
      }),
    };
  }

  const preflightInfo = {
    ok: Boolean(pre?.ok),
    detail: summarizePreflight(pre),
    results: Array.isArray(pre?.results) ? pre.results : [],
    proxied: Boolean(pre?.proxied),
    reachesUs: Boolean(pre?.reachesUs),
  };

  if (!preflightInfo.ok) {
    const summary = preflightInfo.detail || 'A preflight check failed.';
    const failedCheck = preflightInfo.results.find((entry) => entry.status === 'fail');
    const fix = failedCheck?.fix || fixForAcmeError(summary, domainName);
    const cause = allowStandaloneFallback === false
      ? `automatic renewal does not stop nginx; renew by hand (SSL page → Renew, confirm the brief stop) or fix: ${fix}`
      : summary;
    report('preflight', 'failed', firstLine(summary));
    return {
      ...base,
      mode: validationMethod === 'dns' ? 'dns-01' : preflightMode,
      preflight: preflightInfo,
      error: buildError('preflight', cause, "No certificate was requested, so Let's Encrypt rate limits are untouched.", {
        stage: 'preflight',
        fix,
        nginxRunning: true,
        configSaved: false,
      }),
    };
  }

  report(
    'preflight',
    'ok',
    preflightInfo.results.some((entry) => entry.status === 'warn')
      ? 'Checks passed with warnings'
      : 'All checks passed',
  );

  // The preflight passed, so this run would now stop nginx to answer on port
  // 80. Never do that without an explicit confirmation (or in automatic mode).
  const wouldStopNginx = validationMethod !== 'dns' && !wantProxy && nginxUp;
  if (wouldStopNginx && (unattended || allowStandaloneFallback === false)) {
    const fix = "Set sslChallengeMode to proxy and make sure the domain's nginx config has the ACME challenge location, then retry.";
    const cause = `automatic renewal does not stop nginx; renew by hand (SSL page → Renew, confirm the brief stop) or fix: ${fix}`;
    return {
      ...base,
      mode: preflightMode,
      preflight: preflightInfo,
      error: buildError('challenge mode', cause, 'No certificate was issued. nginx was not stopped.', {
        stage: 'challenge mode',
        fix,
        code: 'automatic_renewal_no_stop',
        nginxRunning: true,
        configSaved: false,
      }),
    };
  }

  if (wouldStopNginx && allowStop !== true) {
    const reason = `Standalone mode stops nginx for a few seconds to answer the ACME HTTP-01 challenge for ${domainName}.`;
    const fix = 'Confirm the brief nginx stop (SSL page → Renew, confirm the brief stop; CLI: pass --allow-stop; API: allowStop: true), then retry.';
    return {
      ...base,
      mode: CHALLENGE_MODES.STANDALONE,
      preflight: preflightInfo,
      code: 'needs_stop_confirmation',
      reason,
      error: buildError('challenge mode', reason, 'No certificate was issued. nginx was not stopped.', {
        stage: 'challenge mode',
        fix,
        code: 'needs_stop_confirmation',
        nginxRunning: true,
        configSaved: false,
      }),
    };
  }

  // ─── Account, order and key material ──────────────────────────────────────
  let client;
  let csr;
  let domainKey;
  let altNames;
  let rootWasPresent = true;
  let domainDirWasPresent = true;
  let accountDirWasPresent = true;
  let accountKeyWasPresent = true;
  try {
    report('account and order', 'running', "Preparing the Let's Encrypt account and order");
    [rootWasPresent, domainDirWasPresent, accountDirWasPresent, accountKeyWasPresent] =
      await Promise.all([
        pathIsPresentNoFollow(sslDir),
        pathIsPresentNoFollow(certDir),
        pathIsPresentNoFollow(path.join(sslDir, '.account')),
        pathIsPresentNoFollow(path.join(sslDir, '.account', 'account.key')),
      ]);
    await ensureCertDir(sslDir, domainName);

    const createdCertificateDirectories = domainDirWasPresent ? [] : [domainName];
    if (!rootWasPresent || createdCertificateDirectories.length) {
      await recordArtifacts({
        dataDir: getDataDir(),
        sslDir,
        rootCreated: !rootWasPresent,
        directories: createdCertificateDirectories,
      });
    }

    let accountKey;
    try {
      accountKey = await loadAccountKey(sslDir, () => acmeLib.crypto.createPrivateKey());
    } finally {
      const accountDirectoryNowExists = !accountDirWasPresent
        && await pathIsPresentNoFollow(path.join(sslDir, '.account'));
      const accountKeyNowExists = !accountKeyWasPresent
        && await pathIsPresentNoFollow(path.join(sslDir, '.account', 'account.key'));
      if (accountDirectoryNowExists || accountKeyNowExists) {
        await recordArtifacts({
          dataDir: getDataDir(),
          sslDir,
          directories: accountDirectoryNowExists ? ['.account'] : [],
          files: accountKeyNowExists ? ['.account/account.key'] : [],
        });
      }
    }
    client = new acmeLib.Client({ directoryUrl: directoryUrl(staging, acmeLib), accountKey });

    altNames = wildcard
      ? [domainName, `*.${domainName}`]
      : (www ? [domainName, `www.${domainName}`] : [domainName]);
    [domainKey, csr] = await acmeLib.crypto.createCsr({ commonName: domainName, altNames });
    report('account and order', 'ok', 'ACME account ready');
  } catch (err) {
    report('account and order', 'failed', firstLine(err.message));
    return fail('account and order', err, 'No certificate was issued.');
  }

  const writeCert = async (cert) => {
    const dataDir = getDataDir();
    return publishCertificateFiles({
      dataDir,
      sslDir,
      domain: domainName,
      files: {
        'privkey.pem': domainKey,
        'fullchain.pem': cert,
        [CERT_META_FILE]: JSON.stringify({
          domain: domainName,
          altNames,
          validationMethod: validationMethod === 'dns' ? 'dns' : 'http',
          staging,
          issuedAt: new Date().toISOString(),
        }, null, 2),
      },
      onPublished: () => recordArtifacts({
        dataDir,
        sslDir,
        files: [
          `${domainName}/fullchain.pem`,
          `${domainName}/privkey.pem`,
          `${domainName}/${CERT_META_FILE}`,
        ],
      }),
    });
  };

  // ─── DNS-01 (wildcards) — nginx is never touched ──────────────────────────
  if (validationMethod === 'dns') {
    let phase = 'challenge ready';
    let heartbeat = null;
    report('challenge ready', 'running', 'Waiting for the DNS TXT record');
    try {
      const cert = await withTimeout(client.auto({
        csr,
        email: acmeEmail,
        termsOfServiceAgreed: true,
        challengePriority: ['dns-01'],
        challengeCreateFn: async (authz, challenge, keyAuthorization) => {
          if (onDnsChallenge) await onDnsChallenge(`_acme-challenge.${domainName}`, keyAuthorization);
          report('challenge ready', 'ok', 'The DNS TXT record is ready');
          phase = 'waiting for validation';
          report('waiting for validation', 'running', "Waiting for Let's Encrypt validation");
          heartbeat = startValidationHeartbeat(report);
        },
        challengeRemoveFn: async () => { /* TXT cleanup is the user's */ },
      }), remaining(), () => phase);

      stopHeartbeat(heartbeat);
      report('waiting for validation', 'ok', "Let's Encrypt validated the DNS record");
      report('certificate received', 'ok', "Certificate received from Let's Encrypt");

      report('files written', 'running');
      const paths = await writeCert(cert);
      report('files written', 'ok', 'Certificate and key saved');

      const finish = manageNginx
        ? await applyNginxAndVerify({
          report, run, domainName, certPath: paths.certPath, mode: 'dns-01',
          preflightInfo, behindCloudflare: Boolean(options.behindCloudflare), manageNginx,
          remaining, deps,
        })
        : {};

      return { ...base, success: true, mode: 'dns-01', preflight: preflightInfo, ...paths, ...finish };
    } catch (err) {
      stopHeartbeat(heartbeat);
      const stage = err?.code === 'EZ_TIMEOUT' ? 'timeout' : phase;
      report(phase, 'failed', firstLine(err.message));
      return fail(stage, err, 'No certificate was issued. nginx was not touched.', {
        mode: 'dns-01', preflight: preflightInfo,
      });
    }
  }

  // ─── HTTP-01 ───────────────────────────────────────────────────────────────
  const shared = {
    client, csr, acmeEmail, domainName, nginxDir, challengePort, run, writeCert, base,
    report, preflightInfo, behindCloudflare: Boolean(options.behindCloudflare),
    manageNginx, remaining, deps, challengeServer, fail,
  };

  if (wantProxy) {
    return issueViaProxy(shared);
  }

  return issueViaStandalone({
    ...shared,
    nginxWasRunning: nginxUp,
  });
}

/**
 * Proxy mode: nginx keeps serving; we answer the challenge behind it.
 */
async function issueViaProxy({
  client, csr, acmeEmail, domainName, nginxDir, challengePort, run, writeCert, base,
  report, preflightInfo, behindCloudflare, manageNginx, remaining, deps, challengeServer, fail,
}) {
  // Flow 1: a config generated before this feature has no challenge location.
  const { confPath, text } = await readDomainConf(nginxDir, domainName);
  let configRegenerated = false;

  if (text !== null && !hasChallengeLocation(text)) {
    const detail =
      `${confPath} has no ACME challenge location (it predates this feature). ` +
      'Regenerate the domain config first — saving the domain does this.';
    report('challenge ready', 'failed', detail);
    return {
      ...base,
      mode: CHALLENGE_MODES.PROXY,
      configRegenerated: false,
      preflight: preflightInfo,
      error: buildError(
        'challenge configuration',
        `The nginx config for ${domainName} does not forward ${'/.well-known/acme-challenge/'} to Easy DevOps.`,
        'No certificate was issued. Save the domain once to regenerate its config, then retry.',
        { stage: 'challenge ready', fix: 'Save the domain once to regenerate its nginx config, then retry.', nginxRunning: true, configSaved: false }
      ),
    };
  }

  let phase = 'challenge ready';
  let heartbeat = null;
  let challengeCreated = false;
  report('challenge ready', 'running', 'Starting the ACME challenge listener');

  try {
    const cert = await challengeServer(challengePort, async ({ setToken, removeToken }) => {
      return withTimeout(client.auto({
        csr,
        email: acmeEmail,
        termsOfServiceAgreed: true,
        challengePriority: ['http-01'],
        challengeCreateFn: async (authz, challenge, keyAuthorization) => {
          challengeCreated = true;
          setToken(challenge.token, keyAuthorization);
          report('challenge ready', 'ok', 'The challenge token is being served over HTTP');
          phase = 'waiting for validation';
          report('waiting for validation', 'running', "Waiting for Let's Encrypt validation");
          heartbeat = startValidationHeartbeat(report);
        },
        challengeRemoveFn: async (authz, challenge) => {
          removeToken(challenge.token);
        },
      }), remaining(), () => phase);
    });

    if (!challengeCreated) {
      report('challenge ready', 'ok', 'Challenge already validated');
    }
    stopHeartbeat(heartbeat);
    report('waiting for validation', 'ok', "Let's Encrypt accepted the challenge");
    report('certificate received', 'ok', "Certificate received from Let's Encrypt");

    report('files written', 'running');
    const paths = await writeCert(cert);
    report('files written', 'ok', 'Certificate and key saved');

    const finish = manageNginx
      ? await applyNginxAndVerify({
        report, run, domainName, certPath: paths.certPath, mode: CHALLENGE_MODES.PROXY,
        preflightInfo, behindCloudflare, manageNginx, remaining, deps,
      })
      : {};

    return {
      ...base,
      success: true,
      mode: CHALLENGE_MODES.PROXY,
      configRegenerated,
      preflight: preflightInfo,
      ...paths,
      ...finish,
    };
  } catch (err) {
    stopHeartbeat(heartbeat);
    const stage = err?.code === 'EZ_TIMEOUT' ? 'timeout' : phase;
    report(phase, 'failed', firstLine(err.message));
    return fail(stage, err, 'No certificate was issued. nginx kept running throughout.', {
      mode: CHALLENGE_MODES.PROXY,
      configRegenerated,
      preflight: preflightInfo,
    });
  }
}

/**
 * Standalone mode: stop nginx, bind port 80 directly, then ALWAYS put nginx
 * back the way it was found.
 */
async function issueViaStandalone({
  client, csr, acmeEmail, domainName, nginxDir, run, writeCert, base, nginxWasRunning,
  report, preflightInfo, behindCloudflare, manageNginx, remaining, deps, challengeServer,
}) {
  let stoppedAt = null;
  const outcome = { ...base, mode: CHALLENGE_MODES.STANDALONE, nginxRestored: !nginxWasRunning };
  let phase = 'challenge ready';
  let heartbeat = null;
  let challengeCreated = false;

  try {
    if (nginxWasRunning) {
      stoppedAt = Date.now();
      await run(nginxServiceStopCmd(nginxDir), { cwd: nginxDir });
    }

    report('challenge ready', 'running', 'Starting the ACME challenge listener on port 80');

    const cert = await challengeServer(80, async ({ setToken, removeToken }) => {
      return withTimeout(client.auto({
        csr,
        email: acmeEmail,
        termsOfServiceAgreed: true,
        challengePriority: ['http-01'],
        challengeCreateFn: async (authz, challenge, keyAuthorization) => {
          challengeCreated = true;
          setToken(challenge.token, keyAuthorization);
          report('challenge ready', 'ok', 'The challenge token is being served on port 80');
          phase = 'waiting for validation';
          report('waiting for validation', 'running', "Waiting for Let's Encrypt validation");
          heartbeat = startValidationHeartbeat(report);
        },
        challengeRemoveFn: async (authz, challenge) => {
          removeToken(challenge.token);
        },
      }), remaining(), () => phase);
    });

    if (!challengeCreated) {
      report('challenge ready', 'ok', 'Challenge already validated');
    }
    stopHeartbeat(heartbeat);
    report('waiting for validation', 'ok', "Let's Encrypt accepted the challenge");
    report('certificate received', 'ok', "Certificate received from Let's Encrypt");

    report('files written', 'running');
    const paths = await writeCert(cert);
    report('files written', 'ok', 'Certificate and key saved');

    outcome.success = true;
    outcome.certPath = paths.certPath;
    outcome.keyPath = paths.keyPath;
    outcome.preflight = preflightInfo;
  } catch (err) {
    stopHeartbeat(heartbeat);
    const stage = err?.code === 'EZ_TIMEOUT' ? 'timeout' : phase;
    report(phase, 'failed', firstLine(err.message));
    outcome.error = buildError(stage, err.message || 'HTTP-01 challenge failed in standalone mode.', 'No certificate was issued.', {
      stage,
      fix: fixForAcmeError(err.message, domainName),
      nginxRunning: true,
      configSaved: false,
    });
    outcome.preflight = preflightInfo;
  } finally {
    // Restore nginx no matter how we leave this block — success, failure, or
    // an exception thrown past the catch.
    if (nginxWasRunning) {
      let restored = false;
      try {
        await run(nginxServiceStartCmd(nginxDir), { cwd: nginxDir, timeout: 15000 });
        // Confirm rather than assume; retry once before giving up.
        await new Promise((r) => setTimeout(r, 1500));
        restored = await nginxRunning(run);
        if (!restored) {
          await run(nginxServiceStartCmd(nginxDir), { cwd: nginxDir, timeout: 15000 });
          await new Promise((r) => setTimeout(r, 1500));
          restored = await nginxRunning(run);
        }
      } catch {
        restored = false;
      }

      outcome.nginxDownMs = stoppedAt ? Date.now() - stoppedAt : 0;
      outcome.nginxRestored = restored;

      if (!restored) {
        outcome.error = buildError(
          'nginx restore',
          'nginx was stopped for the standalone challenge and did not come back up.',
          `Start it manually: ${nginxServiceStartCmd(nginxDir)}`,
          { nginxRunning: false, configSaved: false }
        );
      }
    }
  }

  if (outcome.success && manageNginx) {
    const finish = await applyNginxAndVerify({
      report, run, domainName: base.domain, certPath: outcome.certPath,
      mode: CHALLENGE_MODES.STANDALONE, preflightInfo, behindCloudflare, manageNginx, remaining, deps,
    });
    Object.assign(outcome, finish);
  }

  return outcome;
}
