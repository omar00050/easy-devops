/**
 * core/cert-operations.js
 *
 * Certificate actions the Hub can request. Permission checking happens in
 * core/hub/agent.js before any of this runs; these functions assume they are
 * allowed and concentrate on doing the work and reporting the outcome.
 *
 * Every handler returns { ok, error, ... } so the agent can acknowledge the
 * command with command:result instead of leaving the Hub guessing.
 */

import path from 'path';
import { loadConfig } from './config.js';
import { describeIssuance, issueCertificate, prepareDomainForHttpChallenge } from './ssl-issuer.js';
import { renewCertificate, describeRenewal, failureReason } from './cert-renewal.js';
import { bumpHubRevision, getHubPermissions } from './hubLink.js';
import { listAllCerts } from './cert-reader.js';
import { findCertificateForDomain } from './cert-suggest.js';
import { findDomain } from './domains-db.js';
import { deleteCertificate } from './cert-usage.js';
import { addChallengeLocation } from './nginx-apply.js';
import { takeOverUnmanagedCertificate } from './unmanaged-certs.js';
import { validateDomainName } from './validators.js';

/** Shape shared by every SSL result so the Hub can render it uniformly. */
function issuanceResult(domain, result) {
  const out = {
    ok: Boolean(result?.success),
    domain,
    error: result?.success ? null : (result?.error?.cause ?? 'Certificate operation failed'),
    mode: result?.mode ?? null,
    fellBack: Boolean(result?.fellBack),
    nginxDownMs: result?.nginxDownMs ?? 0,
    staging: Boolean(result?.staging),
    summary: describeIssuance(result),
  };
  // A standalone attempt that would stop nginx is refused until the Hub sends
  // allowStop: true. Surface the code, reason and fix so the Hub can ask.
  if (!result?.success && (result?.code === 'needs_stop_confirmation'
    || result?.error?.code === 'needs_stop_confirmation')) {
    out.code = 'needs_stop_confirmation';
    out.reason = result?.reason ?? result?.error?.cause ?? null;
    out.fix = result?.error?.fix ?? null;
  }
  return out;
}

/**
 * The failed stage, the real cause, the one-line fix and what it left
 * behind — the same four things the dashboard shows. Nothing else from the
 * internal error is passed on.
 */
function failureDetail(result) {
  const err = result?.error;
  if (!err || typeof err !== 'object') return null;
  return {
    stage: err.stage ?? err.step ?? null,
    cause: err.cause ?? 'Certificate operation failed',
    fix: err.fix ?? null,
    consequence: err.consequence ?? null,
  };
}

/**
 * A new certificate's result: the common shape, plus the preflight checks and
 * the paths on success (the Hub's domain form fills them in), or the failure
 * detail. On failure `error` is the object; the agent puts its `cause` in the
 * command's top-level error string, which is all an older Hub reads.
 */
function newCertificateResult(domain, result) {
  const out = issuanceResult(domain, result);
  out.preflight = result?.preflight
    ? {
      ok: Boolean(result.preflight.ok),
      detail: result.preflight.detail ?? '',
      results: Array.isArray(result.preflight.results) ? result.preflight.results : [],
      proxied: Boolean(result.preflight.proxied),
    }
    : null;
  if (out.ok) {
    if (getHubPermissions()['nginx.config.view'] === true) {
      out.certPath = result.certPath ?? null;
      out.keyPath = result.keyPath ?? null;
    }
  } else {
    out.error = failureDetail(result) ?? { stage: null, cause: out.error, fix: null, consequence: null };
  }
  return out;
}

/**
 * The same shape for a renewal, which additionally reports whether nginx was
 * reloaded onto the new certificate and whether the renewal was refused
 * because the certificate needs a manual DNS-01 renewal.
 */
function renewalResult(domain, result) {
  return {
    ...issuanceResult(domain, result),
    error: result?.success ? null : failureReason(result),
    summary: describeRenewal(result),
    nginxReloaded: result?.nginxReloaded ?? null,
    manual: result?.skipped === 'manual',
  };
}

/**
 * Prepares nginx to answer an HTTP-01 challenge for a domain we know about.
 * @returns {{ ok: boolean, error: string|null, regenerated: boolean }}
 */
async function prepare(domainName) {
  const record = findDomain(domainName);
  if (!record) return { ok: true, error: null, regenerated: false };

  const prep = await prepareDomainForHttpChallenge(record);
  if (prep.regenerated) console.log('[hubAgent] ssl:', prep.reason);
  return { ok: prep.ok, error: prep.error, regenerated: prep.regenerated };
}

/**
 * Handles a hub:manageSSL command.
 *
 * @param {Object} payload { action, domain?, www?, opId? }
 * @param {Object} [options]
 * @param {(step: string, status: string, detail?: string) => void} [options.onProgress]
 *   Live command progress from core/hub/agent.js. Step is the SSL stage name.
 * @returns {Promise<Object>} { ok, error, ... }
 */
export async function handleHubSslCommand(payload, options = {}) {
  const { action, domain } = payload ?? {};
  const {
    onProgress = null,
    recheck = null,
    issueFn = issueCertificate,
    renewFn = renewCertificate,
    listCertsFn = listAllCerts,
    suggestFn = findCertificateForDomain,
    deleteFn = deleteCertificate,
    addChallengeLocationFn = addChallengeLocation,
    takeOverFn = takeOverUnmanagedCertificate,
    deps = {},
  } = options ?? {};
  // Only an explicit boolean true lets standalone stop nginx. A truthy string
  // or number must never be enough for a brief outage.
  const allowStop = payload?.allowStop === true;
  const config = loadConfig();
  const authorize = () => {
    if (typeof recheck === 'function') recheck();
  };

  // Every SSL stage belongs to a name; the Hub needs that to show renewAll
  // per domain. The agent's onProgress accepts it as its fourth argument.
  const progressFor = (name) => (typeof onProgress === 'function'
    ? (step, status, detail) => onProgress(step, status, detail, name)
    : null);

  switch (action) {
    // ── Renew one ─────────────────────────────────────────────────────────
    case 'renew': {
      if (!domain) return { ok: false, error: 'domain is required' };
      if (!config.acmeEmail) return { ok: false, error: 'No acmeEmail configured on this server.' };

      // renewCertificate() keeps the names the certificate already covers
      // (a `www` certificate stays a `www` certificate), prepares the nginx
      // config, and reloads nginx afterwards.
      authorize();
      const result = await renewFn(domain, {
        email: config.acmeEmail,
        opId: payload?.opId,
        onProgress: progressFor(domain),
        allowStop,
      });
      const out = renewalResult(domain, result);
      if (out.ok) bumpHubRevision();
      console.log('[hubAgent] ssl renew:', domain, out.ok ? 'OK' : 'FAILED', '—', out.summary || out.error);
      return out;
    }

    // ── Renew everything expiring ─────────────────────────────────────────
    case 'renewAll': {
      if (!config.acmeEmail) return { ok: false, error: 'No acmeEmail configured on this server.' };

      const certs = await listCertsFn();
      const expiring = certs.filter((c) => c.daysLeft !== null && c.daysLeft < 30);
      if (expiring.length === 0) return { ok: true, renewed: [], message: 'Nothing is expiring within 30 days.' };

      const renewed = [];

      for (const cert of expiring) {
        authorize();
        const result = await renewFn(cert.domain, {
          email: config.acmeEmail,
          opId: payload?.opId,
          onProgress: progressFor(cert.domain),
          allowStop,
        });
        renewed.push(renewalResult(cert.domain, result));
      }

      bumpHubRevision();
      const failures = renewed.filter((r) => !r.ok);
      return {
        ok: failures.length === 0,
        renewed,
        error: failures.length ? `${failures.length} of ${renewed.length} renewals failed` : null,
      };
    }

    // ── Issue a new certificate ───────────────────────────────────────────
    case 'issue': {
      if (!domain) return { ok: false, error: 'domain is required' };

      // Wildcards need a DNS TXT record the operator adds by hand, so they
      // cannot be driven from the Hub — ssl.issueDns is marked comingSoon.
      if (String(domain).startsWith('*.') || payload?.wildcard) {
        return {
          ok: false,
          error: 'Wildcard certificates need DNS-01 validation, which cannot be completed from the Hub yet. Issue it from the server’s own dashboard.',
        };
      }

      // The name becomes a directory under sslDir, so it must be a plain
      // hostname before anything is written.
      const nameError = validateDomainName(domain);
      if (nameError) return { ok: false, error: `Invalid domain name: ${nameError}` };

      if (!config.acmeEmail) {
        return { ok: false, error: 'No acmeEmail configured on this server. Set it in the server’s dashboard: Settings → General.' };
      }

      authorize();
      const prep = await prepare(domain);
      if (!prep.ok) return { ok: false, error: `Challenge setup failed: ${prep.error}` };

      authorize();
      const result = await issueFn(domain, {
        www: Boolean(payload?.www),
        validationMethod: 'http',
        email: config.acmeEmail,
        opId: payload?.opId,
        onProgress: progressFor(domain),
        allowStop,
      });

      const out = newCertificateResult(domain, result);
      if (out.ok) bumpHubRevision();
      console.log('[hubAgent] ssl issue:', domain, out.ok ? 'OK' : 'FAILED', '—', out.summary || out.error);
      return out;
    }

    // ── Suggest an existing certificate ──────────────────────────────────
    // Read-only, like the server's own dashboard: it reports which
    // certificate could serve the domain and the paths that hold it. The Hub
    // fills them into the form and the operator still has to save.
    case 'suggest': {
      if (!domain) return { ok: false, error: 'domain is required' };
      const found = await suggestFn(domain);
      const safe = {
        ...found,
        ...(found?.certificate && typeof found.certificate === 'object'
          ? { certificate: { ...found.certificate } }
          : {}),
      };
      if (getHubPermissions()['nginx.config.view'] !== true) {
        delete safe.certPath;
        delete safe.keyPath;
        if (safe.certificate) {
          delete safe.certificate.certPath;
          delete safe.certificate.keyPath;
        }
      }
      return { ok: true, ...safe };
    }

    // ── Delete a certificate ──────────────────────────────────────────────
    // core/cert-usage.js resolves the directory from listAllCerts(), never
    // from this payload, and refuses while an enabled domain or any nginx
    // config still uses it — the same function the dashboard deletes with.
    case 'delete': {
      if (!domain) return { ok: false, error: 'domain is required' };

      const inUse = typeof payload?.inUse === 'string' ? payload.inUse : 'refuse';
      const replacement = typeof payload?.replacement === 'string' && payload.replacement.trim()
        ? payload.replacement.trim()
        : null;
      authorize();
      const outcome = await deleteFn(domain, { inUse, replacement });
      if (outcome.code === 'cert_not_found') {
        return { ok: false, code: 'cert_not_found', domain: outcome.domain, error: `No certificate named ${outcome.domain} on this server.` };
      }
      if (outcome.code === 'cert_in_use') {
        const usedBy = Array.isArray(outcome.usedBy) ? outcome.usedBy : [];
        const names = usedBy.length ? usedBy.join(', ') : 'an nginx config';
        return {
          ok: false,
          code: 'cert_in_use',
          domain: outcome.domain,
          usedBy,
          // Additive 1.4.10 fields: the domains to change and the choices the
          // Hub can offer. The 1.4.9 code and usedBy are kept for older Hubs.
          domains: Array.isArray(outcome.domains) ? outcome.domains : usedBy,
          choices: Array.isArray(outcome.choices)
            ? outcome.choices
            : ['renew', 'replace', 'remove-https'],
          // File names and line numbers only: the Hub never receives config
          // contents or full paths.
          references: Array.isArray(outcome.references)
            ? outcome.references.map((r) => ({ file: path.basename(r.file), line: r.line }))
            : [],
          error:
            `Certificate for ${outcome.domain} is still used by ${names}. ` +
            'Disable SSL on those domains (or disable the domains) before deleting it.',
        };
      }
      if (outcome.code === 'invalid_option') {
        return {
          ok: false,
          code: 'invalid_option',
          domain: outcome.domain ?? domain,
          choices: ['refuse', 'remove-https', 'replace'],
          error: outcome.error ?? `Unknown inUse choice "${inUse}". Use "refuse", "remove-https" or "replace".`,
        };
      }
      if (outcome.code === 'replacement_mismatch') {
        return {
          ok: false,
          code: 'replacement_mismatch',
          domain: outcome.domain,
          replacement: outcome.replacement ?? replacement,
          uncovered: Array.isArray(outcome.uncovered) ? outcome.uncovered : [],
          mismatches: Array.isArray(outcome.mismatches) ? outcome.mismatches : [],
          error: outcome.error ?? 'The replacement certificate does not cover every affected domain.',
        };
      }
      if (outcome.code === 'hand_edited') {
        return {
          ok: false,
          code: 'hand_edited',
          domain: outcome.domain,
          error: outcome.error ?? 'An affected nginx config was edited by hand; nothing was changed.',
        };
      }
      if (outcome.code === 'cert_not_managed') {
        return {
          ok: false,
          code: 'cert_not_managed',
          domain: outcome.domain,
          error: outcome.detail
            ?? 'This certificate was not recorded as created by Easy DevOps, so it was not deleted.',
        };
      }
      if (outcome.code === 'delete_failed' || outcome.ok === false) {
        return {
          ok: false,
          code: outcome.code ?? 'delete_failed',
          domain: outcome.domain,
          restored: outcome.restored ?? undefined,
          error: outcome.detail ?? outcome.error ?? 'The certificate could not be deleted safely.',
        };
      }

      bumpHubRevision();
      console.log('[hubAgent] ssl delete:', outcome.domain, 'OK');
      const result = { ok: true, domain: outcome.domain, deleted: true };
      if (outcome.action) result.action = outcome.action;
      if (Array.isArray(outcome.changedDomains)) result.changedDomains = outcome.changedDomains;
      if (Array.isArray(outcome.domains)) result.domains = outcome.domains;
      return result;
    }

    // ── One-click challenge location fix (G.5) ────────────────────────────
    case 'fixChallenge': {
      if (!domain) return { ok: false, error: 'domain is required' };
      const nameError = validateDomainName(domain);
      if (nameError) return { ok: false, error: `Invalid domain name: ${nameError}` };

      const confirm = payload?.confirm === true;
      authorize();
      const result = await addChallengeLocationFn(domain, { confirm });
      if (!confirm) {
        return {
          ok: true,
          domain,
          confirm: false,
          diff: typeof result?.diff === 'string' ? result.diff : '',
          mode: result?.mode ?? null,
          changed: result?.changed === true,
        };
      }
      if (!result || result.ok === false) {
        return {
          ok: false,
          domain,
          confirm: true,
          code: result?.code ?? 'fix_challenge_failed',
          diff: typeof result?.diff === 'string' ? result.diff : '',
          backupId: result?.backupId ?? null,
          error: result?.error ?? 'Could not apply the challenge location fix.',
        };
      }
      bumpHubRevision();
      console.log('[hubAgent] ssl fixChallenge:', domain, 'OK');
      return {
        ok: true,
        domain,
        confirm: true,
        diff: typeof result.diff === 'string' ? result.diff : '',
        backupId: result.backupId ?? null,
      };
    }

    // ── Take over an unmanaged certificate (D.6) ──────────────────────────
    // `confirm: false` (or absent) previews and reports what would change;
    // confirm: true issues a managed certificate and rewrites the nginx file
    // through the shared backup/test/reload/restore pipeline.
    case 'takeOverUnmanaged': {
      const file = payload?.file;
      if (typeof file !== 'string' || !file.trim()) {
        return {
          ok: false,
          action: 'takeOverUnmanaged',
          code: 'invalid_payload',
          error: 'file is required (the nginx config file that references the unmanaged certificate).',
        };
      }
      if (file.length > 4096) {
        return {
          ok: false,
          action: 'takeOverUnmanaged',
          code: 'invalid_payload',
          error: 'file must be 4096 characters or fewer.',
        };
      }
      let domainName = null;
      if (payload?.domain !== undefined && payload?.domain !== null) {
        if (typeof payload.domain !== 'string') {
          return {
            ok: false,
            action: 'takeOverUnmanaged',
            code: 'invalid_payload',
            error: 'domain must be a string when given.',
          };
        }
        const trimmed = payload.domain.trim();
        if (trimmed) {
          const nameError = validateDomainName(trimmed);
          if (nameError) {
            return {
              ok: false,
              action: 'takeOverUnmanaged',
              code: 'invalid_payload',
              error: `Invalid domain name: ${nameError}`,
            };
          }
          domainName = trimmed;
        }
      }
      const confirm = payload?.confirm === true;
      authorize();
      const takeoverDeps = { ...(deps ?? {}) };
      if (takeoverDeps.issue === undefined && issueFn && issueFn !== issueCertificate) {
        takeoverDeps.issue = issueFn;
      }
      let result;
      try {
        result = await takeOverFn({
          file,
          domain: domainName,
          confirm,
          deps: takeoverDeps,
        });
      } catch (err) {
        return {
          ok: false,
          action: 'takeOverUnmanaged',
          code: typeof err?.code === 'string' ? err.code : 'issue_failed',
          error: err?.message ?? 'Could not take over the unmanaged certificate.',
        };
      }
      const out = {
        action: 'takeOverUnmanaged',
        ...(result && typeof result === 'object' ? result : { ok: false }),
      };
      if (out.ok !== true) {
        out.ok = false;
        if (!out.error) {
          out.error = out.message
            ?? (out.code === 'needs_confirmation'
              ? `Confirm taking over the certificate referenced by ${file}.`
              : 'Could not take over the unmanaged certificate.');
        }
        if (out.code === 'needs_confirmation' && !out.fix) {
          out.fix = 'Send confirm: true to issue a managed certificate and update the nginx config (backup, nginx -t, reload, restore on failure).';
        }
        return out;
      }
      bumpHubRevision();
      console.log('[hubAgent] ssl takeOverUnmanaged:', out.domain ?? domainName ?? '(unknown)', 'OK');
      return out;
    }

    default:
      return { ok: false, error: `Unknown SSL action: ${action}` };
  }
}
