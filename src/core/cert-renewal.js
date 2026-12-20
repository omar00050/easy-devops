/**
 * core/cert-renewal.js
 *
 * Certificate renewal, in one place: the manual "Renew" buttons (dashboard,
 * CLI, Hub) and the unattended job the daemon runs all go through
 * renewCertificate(), so they cannot disagree about which names a certificate
 * covers or about reloading nginx afterwards.
 *
 * Two things the old per-caller renewals got wrong, and this fixes for all of
 * them at once:
 *
 *  1. They re-issued for the bare domain only. A certificate issued with
 *     `www` came back from a renewal WITHOUT `www.example.com`, and the www
 *     site started failing certificate validation. The names are now read
 *     back from the certificate being replaced.
 *  2. In proxy mode nginx is never stopped — which is the point — but it was
 *     never reloaded either, so it kept serving the old certificate from
 *     memory until something else happened to reload it.
 *
 * ── What is renewed automatically ────────────────────────────────────────────
 *
 * Only HTTP-01 certificates. A DNS-01 certificate (every wildcard is one)
 * needs a TXT record that a person adds at their DNS provider, so there is
 * nothing a background job can do for it; those keep getting the expiry
 * warning, which says they need a manual renewal.
 *
 * ── Why unattended renewal never stops nginx ─────────────────────────────────
 *
 * `sslChallengeMode: 'auto'` may fall back to standalone mode, which stops
 * nginx for the duration of the challenge. That is acceptable when someone
 * just clicked a button and is watching; it is not acceptable at an arbitrary
 * time of night on every site the server hosts. So an unattended renewal on a
 * running nginx is pinned to proxy mode: if the local preflight fails, the
 * attempt fails, a notification says why, and nothing was taken down. An
 * operator who explicitly configured 'standalone' has chosen the downtime and
 * keeps it.
 */

import fs from 'fs/promises';
import fsSync from 'node:fs';
import path from 'path';
import { X509Certificate } from 'node:crypto';
import * as acme from 'acme-client';

import { loadConfig } from './config.js';
import { dbGet, dbSet } from './db.js';
import { listAllCerts } from './cert-reader.js';
import { findDomain, getDomains } from './domains-db.js';
import { getStatus } from './nginx-service.js';
import { getConfDDir } from './nginx-conf-generator.js';
import {
  listActiveNginxFiles,
  tokenizeNginxConfig,
  scanServerBlocks,
  resolveNginxPath,
  comparablePath,
  pathInside,
} from './unmanaged-certs.js';
import { bumpHubRevision } from './hubLink.js';
import { createCertRenewedEvent, createCertRenewFailedEvent } from './events.js';
import {
  CERT_META_FILE,
  CHALLENGE_MODES,
  describeIssuance,
  issueCertificate,
  prepareDomainForHttpChallenge,
  reloadNginx,
  verifyServedCertificate,
  probeServedCertificate,
} from './ssl-issuer.js';
import { createSslProgress, isValidOpId, newOpId } from './ssl/progress.js';
import {
  describeNginxAccessDenied,
  describeNginxAccessDeniedFor,
  resolveNginxOwnerForDiagnosis,
} from './nginx-owner.js';

/** Renew this many days before expiry unless the setting says otherwise. */
export const DEFAULT_AUTO_RENEW_DAYS = 7;
export const MIN_AUTO_RENEW_DAYS = 1;
/**
 * Let's Encrypt certificates live 90 days. Renewing earlier than a month out
 * buys nothing and spends issuance quota, so the setting is capped there.
 */
export const MAX_AUTO_RENEW_DAYS = 30;

/**
 * Minimum gap between two automatic attempts for the same certificate.
 *
 * The job runs every 12 hours, but it also runs once at every daemon start —
 * so without a persisted gap, a crash-looping service would retry a failing
 * domain on every restart and walk straight into Let's Encrypt's
 * failed-validation limit (5 per hostname per hour). Six hours keeps the
 * normal 12-hour cadence intact while making a restart loop harmless.
 */
export const RENEW_RETRY_MS = 6 * 60 * 60 * 1000;

const STATE_KEY = 'sslAutoRenewState';

// ─── Settings ─────────────────────────────────────────────────────────────────

/**
 * Validates a "days before expiry" value.
 * @param {*} value
 * @returns {number|null} The integer, or null when it is not acceptable
 */
export function normalizeAutoRenewDays(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) return null;
  if (n < MIN_AUTO_RENEW_DAYS || n > MAX_AUTO_RENEW_DAYS) return null;
  return n;
}

/**
 * The auto-renew settings actually in force.
 *
 * An install that predates the setting has neither key stored; loadConfig()
 * merges the defaults in, so it reads as enabled at 7 days. A stored value
 * that is not usable (hand-edited database) falls back to the default rather
 * than disabling renewal silently.
 *
 * @param {Object} [config]
 * @returns {{ enabled: boolean, days: number }}
 */
export function getAutoRenewSettings(config = loadConfig()) {
  return {
    enabled: config?.sslAutoRenew !== false,
    days: normalizeAutoRenewDays(config?.sslAutoRenewDays) ?? DEFAULT_AUTO_RENEW_DAYS,
  };
}

// ─── What a certificate covers, and how it was validated ──────────────────────

/**
 * Describes an existing certificate well enough to renew it faithfully.
 *
 * The names come from the certificate itself whenever it can be parsed — that
 * is the ground truth for what is being replaced. The validation method comes
 * from the metadata file written at issuance; without one, a wildcard is
 * necessarily DNS-01 and anything else is assumed to be HTTP-01, which is what
 * every certificate issued before the metadata existed was unless it was a
 * wildcard or the operator deliberately picked DNS.
 *
 * @param {string} domainName The certificate's directory name
 * @param {Object} [opts]
 * @param {string} [opts.sslDir]
 * @returns {Promise<{
 *   names: string[], www: boolean, wildcard: boolean,
 *   validationMethod: 'http'|'dns', source: 'certificate'|'meta'|'unknown'
 * }>}
 */
/** How long a local handshake result is reused for display. */
export const SERVED_CERT_CACHE_MS = 10 * 60 * 1000;
const servedCertCache = new Map();
const UNUSED_MESSAGE = 'not used: SSL is off for this domain (or no file uses it)';

function servedServerNameMatches(token, name) {
  const t = String(token ?? '').toLowerCase();
  const n = String(name ?? '').toLowerCase();
  if (!t || !n) return false;
  if (t === n) return true;
  if (t.startsWith('*.')) {
    const suffix = t.slice(1);
    return n.endsWith(suffix) && n.length > suffix.length;
  }
  return false;
}

/**
 * Explains why the certificate served on 443 is not the file on disk.
 * Read-only; file reads are injectable through deps.readFile.
 */
async function diagnoseServedCertificate({ domainName, nginxDir, storedCertPath, readFile }) {
  const ownFile = path.resolve(getConfDDir(nginxDir), `${domainName}.conf`);
  const readText = async (file) => {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch { return null; }
    return Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  };

  const ownText = await readText(ownFile);
  const ownBlocks = ownText === null ? [] : scanServerBlocks(ownText);
  const ownMatching443 = ownBlocks.filter((block) => block.port443
    && block.serverNames.some((token) => servedServerNameMatches(token, domainName)));
  if (ownMatching443.length === 0) {
    return { reason: 'no-https-server-block', servingFile: null };
  }

  const storedNorm = comparablePath(path.resolve(storedCertPath));
  const ownMatchesStored = ownMatching443.some((block) => block.certificates.some((value) => {
    const resolved = resolveNginxPath(value, nginxDir);
    return resolved && comparablePath(resolved) === storedNorm;
  }));

  let otherMatch = null;
  let otherDefault = null;
  const ownKey = comparablePath(ownFile);
  for (const file of listActiveNginxFiles(nginxDir)) {
    const resolvedFile = path.resolve(file);
    if (comparablePath(resolvedFile) === ownKey) continue;
    const text = await readText(resolvedFile);
    if (text === null) continue;
    for (const block of scanServerBlocks(text)) {
      if (!block.port443) continue;
      const nameMatches = block.serverNames.some((token) => servedServerNameMatches(token, domainName));
      if (nameMatches) {
        if (!otherMatch) otherMatch = resolvedFile;
      } else if (block.default443) {
        if (!otherDefault) otherDefault = resolvedFile;
      }
    }
  }

  if (!ownMatchesStored && (otherMatch || otherDefault)) {
    return { reason: 'other-file-serves', servingFile: otherMatch ?? otherDefault };
  }
  return { reason: 'fingerprint-differs', servingFile: ownFile };
}

export async function describeCertificate(domainName, { sslDir, deps = {} } = {}) {
  const dir = path.join(sslDir ?? loadConfig().sslDir, domainName);

  let meta = null;
  try {
    meta = JSON.parse(await fs.readFile(path.join(dir, CERT_META_FILE), 'utf8'));
  } catch { /* absent or unreadable: fall back to the certificate */ }

  let names = null;
  let source = 'unknown';
  let certPem = null;
  try {
    certPem = await fs.readFile(path.join(dir, 'fullchain.pem'));
    const info = acme.crypto.readCertificateInfo(certPem);
    const found = [info?.domains?.commonName, ...(info?.domains?.altNames ?? [])]
      .filter((n) => typeof n === 'string' && n.length > 0);
    if (found.length > 0) {
      names = [...new Set(found)];
      source = 'certificate';
    }
  } catch { /* not parseable: fall back to the metadata */ }

  if (!names && Array.isArray(meta?.altNames) && meta.altNames.length > 0) {
    names = meta.altNames.filter((n) => typeof n === 'string' && n.length > 0);
    source = 'meta';
  }
  if (!names || names.length === 0) names = [domainName];

  const wildcard = names.some((n) => n.startsWith('*.'));
  const www = names.includes(`www.${domainName}`);
  const validationMethod = wildcard || meta?.validationMethod === 'dns' ? 'dns' : 'http';

  let storedFingerprint = null;
  if (certPem) {
    try {
      storedFingerprint = new X509Certificate(certPem).fingerprint256.replace(/:/g, '').toLowerCase();
    } catch { /* unparseable: fingerprintMatches stays false */ }
  }

  const injectedProbe = deps.probeServed ?? deps.servedProbe ?? deps.probeCertificate ?? null;
  const now = typeof deps.now === 'function' ? deps.now() : (deps.now ?? Date.now());
  const cached = servedCertCache.get(domainName);
  let servedProbe;
  if (cached && now - cached.at < SERVED_CERT_CACHE_MS) {
    servedProbe = cached.value;
  } else {
    // Under the test guard, an un-injected default handshake is skipped so a
    // suite never touches a real listener on 127.0.0.1:443.
    const canProbe = Boolean(injectedProbe)
      || Boolean(deps.tlsConnect || deps.https?.tlsConnect)
      || process.env.EZ_TEST !== '1';
    if (!canProbe) {
      servedProbe = null;
    } else {
      try {
        servedProbe = injectedProbe
          ? await injectedProbe(domainName, deps)
          : await probeServedCertificate(domainName, {
            timeoutMs: deps.timeoutMs ?? 5000,
            deps: deps.https ?? deps,
          });
      } catch {
        servedProbe = null;
      }
    }
    servedCertCache.set(domainName, { at: now, value: servedProbe });
  }

  let served = null;
  if (servedProbe) {
    const rawFp = servedProbe.fingerprint256 ?? servedProbe.fingerprint ?? null;
    const servedFp = rawFp ? String(rawFp).replace(/:/g, '').toLowerCase() : null;
    let notAfter = servedProbe.notAfter ?? null;
    if (notAfter instanceof Date) notAfter = notAfter.toISOString();
    const fingerprintMatches = Boolean(storedFingerprint && servedFp && storedFingerprint === servedFp);
    served = {
      notAfter,
      fingerprintMatches,
      reason: null,
      servingFile: null,
    };
    if (!fingerprintMatches) {
      try {
        const config = loadConfig();
        const nginxDir = deps.nginxDir ?? config.nginxDir;
        const readFile = deps.readFile ?? fs.readFile;
        const diagnosis = await diagnoseServedCertificate({
          domainName,
          nginxDir,
          storedCertPath: path.join(dir, 'fullchain.pem'),
          readFile,
        });
        served.reason = diagnosis.reason;
        served.servingFile = diagnosis.servingFile;
      } catch {
        served.reason = 'fingerprint-differs';
        served.servingFile = null;
      }
    }
  }

  return { names, www, wildcard, validationMethod, source, served };
}

/**
 * True when an enabled domain actually serves this certificate.
 *
 * The certificate directory routinely holds leftovers — a site that moved
 * away, a certificate issued by hand to try something. Their DNS often no
 * longer points here, so renewing them would fail every time and spend
 * Let's Encrypt's failed-validation budget on certificates nobody uses.
 *
 * @param {string} certDomain
 * @param {Array<Object>} domains
 * @param {string} sslDir
 * @returns {boolean}
 */
export function isCertInUse(certDomain, domains, sslDir) {
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase();
  const dir = `${norm(path.join(sslDir, certDomain))}/`;

  return (domains ?? []).some((d) => {
    if (d?.enabled === false || !d?.ssl?.enabled) return false;
    if (d.name === certDomain) return true;
    return norm(d.ssl?.certPath).startsWith(dir) || norm(d.ssl?.keyPath).startsWith(dir);
  });
}

/**
 * Whether a certificate directory is actually used by an enabled domain's SSL
 * settings or by an active nginx config file. Missing directories mean no
 * files, so an orphan certificate is not used.
 *
 * @returns {{ used: boolean, reason: 'domain'|'file'|null }}
 */
export function certUses(certDomain, { domains, sslDir, nginxDir } = {}) {
  const needsConfig = domains === undefined || sslDir === undefined || nginxDir === undefined;
  const config = needsConfig ? loadConfig() : null;
  const list = domains !== undefined ? domains : getDomains();
  const sslRoot = sslDir !== undefined ? sslDir : config?.sslDir;
  const nginxRoot = nginxDir !== undefined ? nginxDir : config?.nginxDir;
  if (!sslRoot) return { used: false, reason: null };

  const certDir = path.resolve(path.join(sslRoot, certDomain));
  const certDirKey = comparablePath(certDir);
  const insideCertDir = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return false;
    if (pathInside(path.resolve(value), certDir)) return true;
    const raw = comparablePath(value);
    return raw === certDirKey || raw.startsWith(`${certDirKey}/`);
  };

  for (const domain of Array.isArray(list) ? list : []) {
    if (!domain || domain.enabled === false) continue;
    if (domain.ssl?.enabled !== true) continue;
    if (domain.name === certDomain) return { used: true, reason: 'domain' };
    if (insideCertDir(domain.ssl?.certPath) || insideCertDir(domain.ssl?.keyPath)) {
      return { used: true, reason: 'domain' };
    }
  }

  if (nginxRoot) {
    for (const file of listActiveNginxFiles(nginxRoot)) {
      let text;
      try { text = fsSync.readFileSync(file, 'utf8'); } catch { continue; }
      for (const token of tokenizeNginxConfig(text)) {
        if (token.type === 'symbol' || !token.value) continue;
        const value = token.value;
        if (insideCertDir(value)
          || pathInside(path.resolve(nginxRoot, value), certDir)) {
          return { used: true, reason: 'file' };
        }
      }
    }
  }
  return { used: false, reason: null };
}

// ─── Renewing one certificate ─────────────────────────────────────────────────

/** Plain-text reason out of an issueCertificate() / renewCertificate() result. */
export function failureReason(result) {
  const cause = result?.error?.cause ?? result?.error ?? 'Certificate renewal failed';
  // The cause can be a multi-paragraph hint; a notification wants its headline.
  return String(cause).split('\n')[0].trim();
}

function firstLine(value) {
  return String(value ?? '').split('\n')[0].trim();
}

/**
 * Renews one certificate, keeping the names it already covers, and reloads
 * nginx when nginx was left running so the new certificate is actually served.
 *
 * Returns issueCertificate()'s result with three additions:
 *   - `info`           what describeCertificate() found
 *   - `skipped`        'manual' when the certificate needs DNS-01 (nothing was attempted)
 *   - `nginxReloaded`  true/false after a proxy-mode renewal, null otherwise
 *
 * @param {string} domainName
 * @param {Object} [options]
 * @param {string|null} [options.email]
 * @param {'auto'|'proxy'|'standalone'} [options.mode] Explicit challenge mode
 * @param {boolean} [options.unattended] Never stop a running nginx (see header)
 * @param {Object} [options.deps] Injected collaborators (testing only)
 * @returns {Promise<Object>}
 */
export async function renewCertificate(domainName, options = {}) {
  const {
    email = null, mode = null, unattended = false, deps = {},
    opId: rawOpId = null, onEvent = null, onProgress = null,
    behindCloudflare = false,
    allowStop = false,
  } = options;
  const {
    issue = issueCertificate,
    prepare = prepareDomainForHttpChallenge,
    reload = reloadNginx,
    nginxStatus = getStatus,
    describe = describeCertificate,
    lookupDomain = findDomain,
    verify = verifyServedCertificate,
  } = deps;

  const opId = isValidOpId(rawOpId) ? rawOpId : newOpId();
  const progress = createSslProgress({
    opId, domain: domainName, onEvent, onProgress,
    ...(deps.progress ?? {}),
  });
  const report = (stage, status, detail) => progress.report(stage, status, detail);

  const config = loadConfig();
  const info = await describe(domainName);

  const base = {
    success: false, certPath: null, keyPath: null, mode: null, fellBack: false,
    nginxDownMs: 0, staging: false, preflight: null, configRegenerated: false,
    error: null, info, skipped: null, nginxReloaded: null,
  };

  if (info.validationMethod === 'dns') {
    return {
      ...base,
      skipped: 'manual',
      mode: 'dns-01',
      error: {
        step: 'validation method',
        cause: info.wildcard
          ? `${domainName} is a wildcard certificate, which needs DNS-01 validation and a TXT record added by hand.`
          : `${domainName} was validated over DNS-01, which needs a TXT record added by hand.`,
        consequence: 'No certificate was requested. Renew it from the SSL page with the DNS method.',
        nginxRunning: true,
        configSaved: false,
      },
    };
  }

  const domainsForUse = typeof deps.listDomains === 'function' ? deps.listDomains() : getDomains();
  const uses = typeof deps.certUses === 'function'
    ? await deps.certUses(domainName, {
      domains: domainsForUse, sslDir: config.sslDir, nginxDir: config.nginxDir,
    })
    : certUses(domainName, {
      domains: domainsForUse, sslDir: config.sslDir, nginxDir: config.nginxDir,
    });
  const hasContext = (Array.isArray(domainsForUse) && domainsForUse.length > 0)
    || listActiveNginxFiles(config.nginxDir).length > 0;
  if (!uses?.used && hasContext) {
    return {
      ...base,
      success: false,
      skipped: 'unused',
      notUsed: true,
      message: UNUSED_MESSAGE,
      error: null,
    };
  }

  // A config written before the challenge location existed cannot answer the
  // challenge in proxy mode. Regenerating it is a reload, never a stop.
  const record = lookupDomain(domainName);
  let prepared = null;
  if (record) {
    prepared = await prepare(record);
    if (!prepared.ok) {
      return {
        ...base,
        error: {
          step: 'challenge setup',
          cause: prepared.error ?? 'nginx could not be prepared to answer the ACME challenge.',
          consequence: 'No certificate was requested.',
          nginxRunning: true,
          configSaved: false,
        },
      };
    }
  }

  let chosenMode = mode;
  if (unattended) {
    let running = false;
    try { running = Boolean((await nginxStatus())?.running); } catch { running = false; }
    // nginx up: proxy only, whatever sslChallengeMode says, so nothing can
    // ever stop it. nginx down: leave the mode to the issuer; standalone has
    // nothing to stop.
    if (running) chosenMode = CHALLENGE_MODES.PROXY;
  }

  const result = await issue(domainName, {
    www: info.www,
    validationMethod: 'http',
    email: email || config.acmeEmail,
    opId,
    onEvent,
    onProgress,
    // This caller reports the nginx stages itself, so they appear exactly once.
    manageNginx: false,
    allowStandaloneFallback: !unattended,
    allowStop: allowStop === true,
    unattended,
    ...(chosenMode ? { mode: chosenMode } : {}),
  });

  // Standalone mode restarts nginx itself, which loads the new certificate.
  // Proxy mode leaves it running with the old one in memory.
  let nginxReloaded = null;
  let reloadDetail = null;
  let reloadCause = null;
  let httpsVerified = null;
  let verifyMessage = null;

  if (result?.success) {
    if (result.mode === CHALLENGE_MODES.PROXY) {
      report('nginx config test', 'running');
      try {
        const reloaded = await reload();
        nginxReloaded = Boolean(reloaded?.ok);
        if (!nginxReloaded) {
          let raw = reloaded?.output ?? null;
          if (raw !== null && /Access is denied|OpenEvent\(.*\) failed/i.test(String(raw))) {
            let owner = deps.nginxOwner ?? reloaded?.owner ?? reloaded?.ownerName ?? null;
            if (owner === null || owner === undefined) {
              try { owner = await resolveNginxOwnerForDiagnosis({ deps }); } catch { owner = null; }
            }
            let described = null;
            try {
              described = await describeNginxAccessDeniedFor(String(raw), { deps, owner });
            } catch { described = null; }
            if (!described) described = describeNginxAccessDenied(String(raw), owner);
            if (described) {
              raw = described;
              reloadCause = described;
            }
          }
          reloadDetail = raw;
        }
      } catch (err) {
        nginxReloaded = false;
        reloadDetail = err.message;
      }
      const detail = nginxReloaded ? undefined : (firstLine(reloadDetail) || 'nginx did not reload');
      report('nginx config test', nginxReloaded ? 'ok' : 'failed', detail);
      report('nginx reload', 'running');
      report('nginx reload', nginxReloaded ? 'ok' : 'failed', detail);
    } else if (result.mode === 'dns-01') {
      report('nginx config test', 'skipped', 'DNS-01 leaves nginx untouched');
      report('nginx reload', 'skipped', 'DNS-01 leaves nginx untouched');
    } else {
      report('nginx config test', 'skipped', 'standalone mode restarted nginx');
      report('nginx reload', 'skipped', 'standalone mode restarted nginx');
    }

    // Cloudflare-proxied domains are verified locally too: the local nginx
    // listener must serve the new certificate before the renewal is done.
    if (!result.certPath) {
      report('https verified', 'skipped', 'no certificate file to compare');
    } else {
      report('https verified', 'running');
      try {
        const checked = await verify(domainName, result.certPath);
        httpsVerified = Boolean(checked?.ok);
        verifyMessage = checked?.message ?? null;
        report('https verified', checked?.ok ? 'ok' : 'failed', checked?.ok ? undefined : checked?.message);
      } catch (err) {
        httpsVerified = false;
        verifyMessage = err.message;
        report('https verified', 'failed', firstLine(err.message));
      }
    }
  }

  let effectiveSuccess = Boolean(result?.success);
  let servedError = null;
  if (effectiveSuccess) {
    let reason = null;
    if (result.mode === CHALLENGE_MODES.PROXY && nginxReloaded !== true) {
      reason = reloadCause
        ?? `nginx reload failed${reloadDetail ? `: ${firstLine(reloadDetail)}` : ''}`;
    } else if (httpsVerified !== true) {
      reason = verifyMessage || 'the server is not serving the new certificate';
    }
    if (reason) {
      effectiveSuccess = false;
      servedError = {
        step: 'served certificate',
        cause: reason,
        consequence: 'The new certificate files are on disk, but this server is not serving them yet. Nothing was rolled back.',
        nginxRunning: true,
        configSaved: false,
      };
    }
  }

  return {
    ...base,
    ...result,
    info,
    skipped: null,
    success: effectiveSuccess,
    error: effectiveSuccess ? (result?.error ?? null) : (servedError ?? result?.error ?? null),
    configRegenerated: Boolean(result?.configRegenerated || prepared?.regenerated),
    nginxReloaded,
    reloadDetail,
    httpsVerified,
  };
}

/**
 * describeIssuance() plus the reload outcome, for callers reporting a renewal.
 * @param {Object} result Value returned by renewCertificate()
 * @returns {string}
 */
export function describeRenewal(result) {
  const parts = [describeIssuance(result)].filter(Boolean);
  if (result?.nginxReloaded === true) parts.push('nginx reloaded');
  if (result?.nginxReloaded === false) {
    parts.push('nginx reload FAILED — it is still serving the old certificate until it is reloaded');
  }
  if (result?.error?.step === 'served certificate') {
    parts.push(`the new certificate is not being served yet: ${result.error.cause}`);
  }
  return parts.join(' · ');
}

// ─── The unattended job ───────────────────────────────────────────────────────

const DAY_MS = 86_400_000;

function timeValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  return null;
}

function certRenewalTiming(domain, sslDir) {
  const timing = { notBeforeMs: null, mtimeMs: null, expiryMs: null };
  if (!sslDir || !domain) return timing;
  const certPath = path.join(sslDir, domain, 'fullchain.pem');
  try {
    const stat = fsSync.statSync(certPath);
    if (Number.isFinite(stat.mtimeMs)) timing.mtimeMs = stat.mtimeMs;
  } catch {
    return timing;
  }
  try {
    const pem = fsSync.readFileSync(certPath, 'utf8');
    const cert = new X509Certificate(pem);
    const notBefore = new Date(cert.validFrom).getTime();
    if (Number.isFinite(notBefore)) timing.notBeforeMs = notBefore;
    const notAfter = new Date(cert.validTo).getTime();
    if (Number.isFinite(notAfter)) timing.expiryMs = notAfter;
  } catch {
    // Unparseable certificate: the file mtime is still usable for staleness.
  }
  return timing;
}

/** True when an sslAutoRenewState entry records a failed renewal. */
export function isRenewalFailureEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.lastResult === 'failed') return true;
  const failures = Number(entry.failures);
  const hasError = typeof entry.lastError === 'string' && entry.lastError.trim() !== '';
  return hasError || (Number.isFinite(failures) && failures > 0);
}

function isStaleFailure(entry, timing) {
  const attemptAt = timeValue(entry.lastFailedAt) ?? timeValue(entry.lastAttemptAt);
  if (attemptAt === null) return false;
  // Either is enough: Let's Encrypt backdates notBefore by about an hour, so a
  // certificate renewed soon after a failed attempt is only newer by its file.
  if (timing.notBeforeMs !== null && timing.notBeforeMs > attemptAt) return true;
  if (timing.mtimeMs !== null && timing.mtimeMs > attemptAt) return true;
  return false;
}

/** "last attempt failed on YYYY-MM-DD: <reason>" for a non-failing note. */
export function formatLastFailureNote(entry) {
  if (!isRenewalFailureEntry(entry)) return null;
  const attemptAt = timeValue(entry.lastFailedAt) ?? timeValue(entry.lastAttemptAt);
  if (attemptAt === null) return null;
  const reason = firstLine(entry.lastError) || 'unknown error';
  return `last attempt failed on ${new Date(attemptAt).toISOString().slice(0, 10)}: ${reason}`;
}

/**
 * The existing renewal "due" rule: due or expired when daysLeft is at or below
 * the configured window. Unknown daysLeft stays FAILING for older records.
 */
export function isCertDueForRenewal(cert, settings = {}) {
  const days = Number.isFinite(Number(settings?.days))
    ? Number(settings.days)
    : DEFAULT_AUTO_RENEW_DAYS;
  const left = cert?.daysLeft;
  if (left === null || left === undefined || !Number.isFinite(Number(left))) return true;
  return Number(left) <= days;
}

/** Per-certificate bookkeeping: `{ [domain]: { lastAttemptAt, lastResult, ... } }`. */
export function getAutoRenewState() {
  const raw = dbGet(STATE_KEY);
  const state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  try {
    let sslDir = null;
    try { sslDir = loadConfig().sslDir ?? null; } catch { sslDir = null; }
    if (sslDir) {
      let dirty = false;
      for (const [domain, entry] of Object.entries(state)) {
        if (!isRenewalFailureEntry(entry)) continue;
        const timing = certRenewalTiming(domain, sslDir);
        if (!isStaleFailure(entry, timing)) continue;
        state[domain] = {
          ...entry,
          failures: 0,
          lastError: null,
          lastResult: 'renewed',
        };
        dirty = true;
      }
      if (dirty) saveAutoRenewState(state);
    }
  } catch {
    // Clearing stale bookkeeping must never break a state read.
  }
  return state;
}

/**
 * Every certificate whose last automatic renewal failed AND is due (or
 * expired), for the UI, the CLI and status output. A failure on a certificate
 * that is not due is a note, not FAILING. Shows with or without a notification
 * channel.
 *
 * @returns {Array<{ domain: string, lastError: string|null, failures: number,
 *   lastAttemptAt: number|null, lastResult: string|null }>}
 */
export function failingRenewals() {
  const state = getAutoRenewState();
  let settings = { days: DEFAULT_AUTO_RENEW_DAYS };
  let sslDir = null;
  try {
    const config = loadConfig();
    settings = getAutoRenewSettings(config);
    sslDir = config?.sslDir ?? null;
  } catch {
    settings = { days: DEFAULT_AUTO_RENEW_DAYS };
  }
  const now = Date.now();
  return Object.entries(state)
    .filter(([domain, entry]) => {
      if (!isRenewalFailureEntry(entry)) return false;
      const timing = certRenewalTiming(domain, sslDir);
      if (timing.expiryMs === null) return true;
      const daysLeft = Math.floor((timing.expiryMs - now) / DAY_MS);
      return isCertDueForRenewal({ daysLeft }, settings);
    })
    .map(([domain, entry]) => ({
      domain,
      lastError: entry.lastError ?? null,
      failures: Number(entry.failures) || 0,
      lastAttemptAt: entry.lastAttemptAt ?? null,
      lastResult: entry.lastResult ?? null,
    }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

function saveAutoRenewState(state) {
  dbSet(STATE_KEY, state);
}

/**
 * What the auto-renew job would do with one certificate right now, without
 * doing it. Shared by the job and by the API that shows the plan in the UI, so
 * the badge on the SSL page cannot promise something the job will not do.
 *
 * @returns {'auto'|'manual'|'unused'|'off'}
 *   auto   — will be renewed in the background
 *   manual — DNS-01 / wildcard: warning only
 *   unused — no enabled domain serves it, so it is left alone
 *   off    — auto-renewal is switched off
 */
export function autoRenewPlan({ certDomain, info, settings, domains, sslDir, nginxDir }) {
  if (!settings.enabled) return 'off';
  if (info.validationMethod === 'dns') return 'manual';
  let root = nginxDir;
  if (root === undefined) {
    try { root = loadConfig().nginxDir; } catch { root = null; }
  }
  const uses = certUses(certDomain, { domains, sslDir, nginxDir: root });
  if (!uses.used) return 'unused';
  return 'auto';
}

/**
 * One pass of automatic renewal.
 *
 * Runs in whichever process owns the background jobs (core/jobs/index.js
 * elects exactly one), so two processes never renew the same certificate.
 *
 * @param {Object} [opts]
 * @param {number} [opts.now]
 * @param {(event: Object, domain: string) => (void|Promise<void>)} [opts.onEvent]
 *   Receives the renewed / failed notification events. The caller decides
 *   where they go; this module knows nothing about buses or channels.
 * @param {Object} [opts.deps] Injected collaborators (testing only)
 * @returns {Promise<{
 *   enabled: boolean, days: number,
 *   results: Array<{ domain: string, action: 'renewed'|'failed'|'manual'|'skipped', reason: string }>
 * }>}
 */
export async function runAutoRenewal({ now = Date.now(), onEvent = null, deps = {} } = {}) {
  const {
    listCerts = listAllCerts,
    renew = renewCertificate,
    describe = describeCertificate,
    listDomains = getDomains,
    bumpRevision = bumpHubRevision,
  } = deps;

  const config = loadConfig();
  const settings = getAutoRenewSettings(config);
  const out = { enabled: settings.enabled, days: settings.days, results: [] };
  if (!settings.enabled) return out;

  let certs;
  try {
    certs = await listCerts();
  } catch {
    // A missing or unreadable certificate directory is normal on a fresh install.
    return out;
  }

  const state = getAutoRenewState();
  let stateDirty = false;

  // Forget certificates that no longer exist, so the record cannot grow for ever.
  const present = new Set(certs.map((c) => c.domain));
  for (const name of Object.keys(state)) {
    if (!present.has(name)) { delete state[name]; stateDirty = true; }
  }

  const emit = async (event, domain) => {
    if (!onEvent) return;
    try { await onEvent(event, domain); } catch (err) {
      console.error('[cert-renewal] notification failed:', err.message);
    }
  };

  const domains = listDomains();
  let renewedAny = false;

  for (const cert of certs) {
    if (cert.daysLeft === null || cert.daysLeft > settings.days) continue;

    const info = await describe(cert.domain);
    const plan = autoRenewPlan({
      certDomain: cert.domain, info, settings, domains, sslDir: config.sslDir,
    });

    if (plan === 'manual') {
      out.results.push({ domain: cert.domain, action: 'manual', reason: 'DNS-01 certificate — needs a manual renewal' });
      continue;
    }
    if (plan === 'unused') {
      const previous = state[cert.domain];
      if (previous?.lastResult === 'failed') {
        state[cert.domain] = {
          lastAttemptAt: previous.lastAttemptAt ?? null,
          lastResult: 'unused',
          failures: 0,
          lastError: null,
        };
        stateDirty = true;
      }
      out.results.push({ domain: cert.domain, action: 'skipped', reason: UNUSED_MESSAGE });
      continue;
    }

    const previous = state[cert.domain] ?? {};
    if (previous.lastAttemptAt && now - previous.lastAttemptAt < RENEW_RETRY_MS) {
      out.results.push({ domain: cert.domain, action: 'skipped', reason: 'attempted recently — waiting before retrying' });
      continue;
    }

    // Recorded BEFORE the attempt and written straight away: if this process
    // dies mid-issuance, the next start must still see that an attempt was made.
    state[cert.domain] = { ...previous, lastAttemptAt: now };
    saveAutoRenewState(state);
    stateDirty = false;

    let result;
    if (!config.acmeEmail) {
      result = { success: false, error: { cause: 'No ACME email is configured. Set it in Settings.' } };
    } else {
      try {
        result = await renew(cert.domain, { email: config.acmeEmail, unattended: true });
      } catch (err) {
        result = { success: false, error: { cause: err.message } };
      }
    }

    if (result?.success) {
      const summary = describeRenewal(result);
      state[cert.domain] = {
        lastAttemptAt: now, lastResult: 'renewed', lastRenewedAt: now, lastError: null, failures: 0,
      };
      renewedAny = true;
      out.results.push({ domain: cert.domain, action: 'renewed', reason: summary });
      console.log(`[cert-renewal] ${cert.domain}: renewed — ${summary}`);
      await emit(createCertRenewedEvent(cert.domain, summary), cert.domain);
    } else {
      const reason = failureReason(result);
      state[cert.domain] = {
        ...previous,
        lastAttemptAt: now,
        lastResult: 'failed',
        lastError: reason,
        failures: (previous.failures ?? 0) + 1,
      };
      out.results.push({ domain: cert.domain, action: 'failed', reason });
      console.error(`[cert-renewal] ${cert.domain}: renewal failed — ${reason}`);
      await emit(createCertRenewFailedEvent(cert.domain, cert.daysLeft, reason, { now }), cert.domain);
    }
    stateDirty = true;
  }

  if (stateDirty) saveAutoRenewState(state);

  // A linked Hub shows certificate expiry; tell the agent it changed.
  if (renewedAny) {
    try { bumpRevision(); } catch { /* not linked, or nothing to bump */ }
  }

  return out;
}
