import { listAllCerts } from '../../core/cert-reader.js';
import { issueCert } from '../../cli/managers/ssl-manager.js';
import {
  renewCertificate,
  describeRenewal,
  describeCertificate,
  getAutoRenewSettings,
  getAutoRenewState,
  failingRenewals,
  autoRenewPlan,
  isRenewalFailureEntry,
  formatLastFailureNote,
  isCertDueForRenewal,
} from '../../core/cert-renewal.js';
import { describeIssuance, prepareDomainForHttpChallenge } from '../../core/ssl-issuer.js';
import { addChallengeLocation, confStatusForDomain } from '../../core/nginx-apply.js';
import { listUnmanagedCertificates, takeOverUnmanagedCertificate } from '../../core/unmanaged-certs.js';
import { resolveOpId } from '../../core/ssl/progress.js';
import { publish } from '../../core/jobs/bus.js';
import { findDomain, getDomains } from '../../core/domains-db.js';
import { loadConfig } from '../../core/config.js';
import { deleteCertificate } from '../../core/cert-usage.js';
import { sendAccessDenied } from '../lib/accessErrors.js';
import { promises as dns } from 'dns';

function needsStop(result) {
  return result?.code === 'needs_stop_confirmation'
    || result?.error?.code === 'needs_stop_confirmation';
}

function needsStopBody(result, extra = {}) {
  const reason = result?.reason
    ?? result?.error?.cause
    ?? 'Standalone mode stops nginx for a few seconds to answer the ACME HTTP-01 challenge.';
  const fix = result?.error?.fix
    ?? 'Confirm the brief nginx stop (SSL page → Renew, confirm the brief stop; CLI: pass --allow-stop; API: allowStop: true), then retry.';
  return {
    error: 'needs_stop_confirmation',
    code: 'needs_stop_confirmation',
    reason,
    fix,
    ...(result?.mode ? { mode: result.mode } : {}),
    ...extra,
  };
}

function handleSslError(error, res, next) {
  if (sendAccessDenied(error, res)) return;
  next(error);
}

// In-memory DNS challenge state
// Keyed by domain name. Entries are cleaned up when the ACME process exits
// or when cancelled. Entries older than 10 minutes are forcibly removed.
const pendingDnsChallenges = new Map();

const dnsSweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [domain, state] of pendingDnsChallenges) {
    if (now - state.createdAt > 10 * 60 * 1000) {
      state.confirmDeferred.reject(new Error('DNS challenge timed out after 10 minutes'));
      pendingDnsChallenges.delete(domain);
    }
  }
}, 60000);

/**
 * Validates or generates the operation id for a request and wires the live
 * `ssl:progress` event onto the bus. The socket manager forwards it; it is
 * deliberately not cached, because a stage is a moment, not a state.
 *
 * @returns {{ opId: string, onEvent: Function } | { error: string }}
 */
function progressForRequest(req) {
  const { opId, error } = resolveOpId(req.body?.opId);
  if (error) return { error };
  return {
    opId,
    onEvent: (event) => publish('ssl:progress', event),
  };
}

/**
 * The per-check preflight results for an API body.
 *
 * `issueCertificate()` keeps them as `preflight.results`; clients render them
 * as the PreflightResult list, so a failure body must carry the checks rather
 * than only the one-line cause. A request that stopped before preflight ran
 * (missing email, wildcard over HTTP) has no array and answers `null`.
 */
export function preflightChecks(result) {
  const checks = result?.preflight?.results;
  return Array.isArray(checks) ? checks : null;
}

/**
 * Stops the DNS-challenge sweep and rejects anything still pending.
 *
 * Called by the dashboard's shutdown(): this interval is created at module
 * load and would otherwise keep the event loop alive, so `ezz --dash` would
 * never exit on Ctrl+C. Safe to call more than once.
 */
export function stopSslController() {
  clearInterval(dnsSweepTimer);

  for (const [domain, state] of pendingDnsChallenges) {
    try {
      state.confirmDeferred.reject(new Error('Dashboard is shutting down'));
    } catch { /* already settled */ }
    pendingDnsChallenges.delete(domain);
  }
}


class SslController {
  /**
   * `deps` is injectable so a suite can mount the real routes in-process with
   * fakes (issue/test/reload, renewCertificate, listAllCerts). Production uses
   * the core functions directly.
   */
  constructor(deps = {}) {
    this.deps = deps ?? {};
  }

  fn(name, fallback) {
    return typeof this.deps[name] === 'function' ? this.deps[name] : fallback;
  }

  async create(req, res, next) {
    try {
      const { domain, www = false, validationMethod = 'http', email = null } = req.body ?? {};
      const allowStop = req.body?.allowStop === true;

      if (!domain || typeof domain !== 'string' || !domain.trim()) {
        return res.status(400).json({ error: 'domain is required' });
      }

      const domainKey = domain.trim();
      const progress = progressForRequest(req);
      if (progress.error) {
        return res.status(400).json({ error: 'invalid_opId', detail: progress.error });
      }
      const config = loadConfig();
      const acmeEmail = email || config.acmeEmail;

      if (validationMethod === 'dns') {
        // Two-phase flow: spawn ACME process, wait for TXT record, respond 202, pause until confirm.
        let confirmResolve, confirmReject;
        const confirmPromise = new Promise((resolve, reject) => {
          confirmResolve = resolve;
          confirmReject = reject;
        });

        let resultResolve;
        const resultPromise = new Promise((resolve) => { resultResolve = resolve; });

        // Track whether a response has already been sent (202 from onDnsChallenge)
        let responseSent = false;

        const onDnsChallenge = async (txtName, txtValue) => {
          responseSent = true;
          pendingDnsChallenges.set(domainKey, {
            domain: domainKey,
            opId: progress.opId,
            txtName,
            txtValue,
            confirmDeferred: { resolve: confirmResolve, reject: confirmReject },
            resultPromise,
            createdAt: Date.now(),
          });

          res.status(202).json({
            status: 'waiting_dns',
            opId: progress.opId,
            domain: domainKey,
            txtName,
            txtValue,
            hint: 'Add a DNS TXT record with the name and value above, then call POST /api/ssl/create-confirm',
          });

          // Pause until user calls /create-confirm (resolves) or /create-cancel (rejects)
          await confirmPromise;
        };

        // Run issueCert in the background — it will call onDnsChallenge which sends 202 and pauses.
        issueCert(domainKey, {
          www: !!www,
          validationMethod: 'dns',
          email: acmeEmail,
          allowStop,
          onDnsChallenge,
          opId: progress.opId,
          onEvent: progress.onEvent,
        })
          .then(result => {
            resultResolve(result);
            pendingDnsChallenges.delete(domainKey);
            if (!responseSent) {
              responseSent = true;
              if (result.success) {
                return res.json({
                  success: true,
                  opId: progress.opId,
                  certPath: result.certPath,
                  keyPath: result.keyPath,
                  preflight: preflightChecks(result),
                });
              }
              if (needsStop(result)) {
                return res.status(409).json(needsStopBody(result, {
                  opId: progress.opId,
                  preflight: preflightChecks(result),
                }));
              }
              const { step } = result.error ?? {};
              if (step === 'email configuration') {
                return res.status(400).json({ error: 'email_required', opId: progress.opId, preflight: preflightChecks(result), hint: 'Configure acmeEmail in settings or provide email parameter.' });
              }
              return res.status(500).json({
                success: false,
                opId: progress.opId,
                error: result.error,
                preflight: preflightChecks(result),
              });
            }
          })
          .catch(err => {
            const errResult = {
              success: false,
              certPath: null,
              keyPath: null,
              error: {
                step: 'certificate issuance',
                cause: err.message,
                consequence: 'Unexpected error during DNS certificate issuance.',
                nginxRunning: true,
                configSaved: false,
              },
            };
            resultResolve(errResult);
            pendingDnsChallenges.delete(domainKey);
            if (!responseSent) {
              responseSent = true;
              return res.status(500).json({ success: false, opId: progress.opId, error: errResult.error, preflight: null });
            }
          });

        // The response is sent either by onDnsChallenge (202) or by the .then()/.catch() above.
        return;
      }

      // HTTP validation path (synchronous — responds when complete).
      //
      // Flow 2: make sure nginx can answer the challenge first. For a domain
      // that is already configured this regenerates a stale config; for a new
      // one it writes a temporary HTTP-only config. Either way nginx is only
      // reloaded, never stopped.
      const existing = findDomain(domainKey);
      let prepared = null;
      if (existing) {
        prepared = await prepareDomainForHttpChallenge(existing);
        if (!prepared.ok) {
          return res.status(500).json({
            error: 'challenge_setup_failed',
            opId: progress.opId,
            preflight: null,
            detail: prepared.error,
            hint: 'nginx could not be prepared to answer the ACME challenge. Check the nginx config and try again.',
          });
        }
      }

      const result = await issueCert(domainKey, {
        www: !!www,
        validationMethod: 'http',
        email: acmeEmail,
        allowStop,
        opId: progress.opId,
        onEvent: progress.onEvent,
      });

      if (result.success) {
        // Tell the UI how the challenge ran: proxy (nginx stayed up), or a
        // standalone fallback with how long nginx was stopped.
        return res.json({
          success: true,
          opId: progress.opId,
          certPath: result.certPath,
          keyPath: result.keyPath,
          mode: result.mode,
          fellBack: result.fellBack,
          nginxDownMs: result.nginxDownMs,
          staging: result.staging,
          preflight: preflightChecks(result),
          summary: describeIssuance(result),
        });
      }

      if (needsStop(result)) {
        return res.status(409).json(needsStopBody(result, {
          opId: progress.opId,
          preflight: preflightChecks(result),
        }));
      }
      const { step } = result.error ?? {};
      if (step === 'email configuration') {
        return res.status(400).json({
          error: 'email_required',
          opId: progress.opId,
          preflight: preflightChecks(result),
          hint: 'Configure acmeEmail in settings or provide email parameter.',
        });
      }
      if (step === 'port 80 check') {
        return res.status(409).json({
          error: 'port_busy',
          opId: progress.opId,
          preflight: preflightChecks(result),
          detail: result.error.cause,
          hint: 'Stop the process using port 80 and try again.',
        });
      }
      return res.status(500).json({
        success: false,
        opId: progress.opId,
        error: result.error,
        preflight: preflightChecks(result),
      });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  async createConfirm(req, res, next) {
    try {
      const { domain } = req.body ?? {};
      const domainKey = domain?.trim();
      const state = domainKey ? pendingDnsChallenges.get(domainKey) : null;

      if (!state) {
        return res.status(404).json({
          error: 'no_pending_challenge',
          hint: 'No DNS challenge is pending for this domain. Start a new certificate issuance.',
        });
      }

      try {
        const records = await dns.resolveTxt(`_acme-challenge.${domainKey}`);
        const flatRecords = records.flat();

        const found = flatRecords.includes(state.txtValue);
        if (!found) {
          return res.status(400).json({
            error: 'dns_not_propagated',
            hint: 'The expected TXT record value was not found. Make sure you added the correct TXT record and wait a few minutes for DNS propagation.',
            expected: state.txtValue,
            found: flatRecords,
          });
        }
      } catch (err) {
        return res.status(400).json({
          error: 'dns_lookup_failed',
          hint: 'Failed to lookup the expected TXT record. Make sure you added the correct TXT record.',
          detail: err.message,
        });
      }
      // Signal issueCert() to continue with the ACME process
      await state.confirmDeferred.resolve();

      // Wait for the ACME process to complete
      const result = await state.resultPromise;
      pendingDnsChallenges.delete(domainKey);

      if (result.success) {
        // Tell the UI how the challenge ran: proxy (nginx stayed up), or a
        // standalone fallback with how long nginx was stopped.
        return res.json({
          success: true,
          opId: state.opId ?? null,
          certPath: result.certPath,
          keyPath: result.keyPath,
          mode: result.mode,
          fellBack: result.fellBack,
          nginxDownMs: result.nginxDownMs,
          staging: result.staging,
          preflight: preflightChecks(result),
          summary: describeIssuance(result),
        });
      }
      return res.status(500).json({
        success: false,
        opId: state.opId ?? null,
        error: result.error,
        preflight: preflightChecks(result),
      });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  async createCancel(req, res, next) {
    try {
      const { domain } = req.body ?? {};
      const domainKey = domain?.trim();
      const state = domainKey ? pendingDnsChallenges.get(domainKey) : null;

      if (!state) {
        return res.status(404).json({
          error: 'no_pending_challenge',
          hint: 'No DNS challenge is pending for this domain.',
        });
      }

      // Reject the deferred — issueCert() will return a failure result
      state.confirmDeferred.reject(new Error('cancelled by user'));
      pendingDnsChallenges.delete(domainKey);

      return res.json({ cancelled: true });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  async list(req, res, next) {
    try {
      const certs = await this.fn('listAllCerts', listAllCerts)({ includeUnusable: true });

      // Additive: what the background job intends for each certificate, so the
      // UI can show "auto-renews" / "manual renewal" instead of leaving the
      // operator to guess. Computed by the same function the job uses.
      const config = this.fn('loadConfig', loadConfig)();
      const settings = this.fn('getAutoRenewSettings', getAutoRenewSettings)(config);
      const domains = this.fn('getDomains', getDomains)();
      const state = this.fn('getAutoRenewState', getAutoRenewState)();
      const describe = this.fn('describeCertificate', describeCertificate);
      const planFor = this.fn('autoRenewPlan', autoRenewPlan);
      const confStatusFor = this.fn('confStatusForDomain', confStatusForDomain);
      const domainsByName = new Map(
        (Array.isArray(domains) ? domains : [])
          .filter((domain) => domain && typeof domain.name === 'string')
          .map((domain) => [domain.name, domain]),
      );

      const withPlan = await Promise.all(certs.map(async (cert) => {
        let plan = 'off';
        let served = null;
        try {
          if (cert.status !== 'not_issued' && cert.status !== 'unreadable') {
            const info = await describe(cert.domain);
            plan = planFor({ certDomain: cert.domain, info, settings, domains, sslDir: config.sslDir });
            served = info?.served ?? null;
          }
        } catch { /* unreadable certificate: report it as not handled */ }

        // D.4: additive per-certificate settings-vs-file status. Null when no
        // stored domain record uses this certificate name.
        let configStatus = null;
        const domain = domainsByName.get(cert.domain) ?? null;
        if (domain) {
          try {
            const verdict = confStatusFor(domain);
            if (verdict && typeof verdict === 'object') {
              configStatus = {
                matches: verdict.matches,
                matchesSettings: verdict.matchesSettings === true,
              };
            }
          } catch {
            configStatus = null;
          }
        }

        const last = state[cert.domain] ?? null;
        const renewal = {
          lastResult: last?.lastResult ?? null,
          lastError: last?.lastError ?? null,
          failures: Number(last?.failures) || 0,
          lastAttemptAt: last?.lastAttemptAt ?? null,
        };
        const failureRecorded = isRenewalFailureEntry(last);
        const due = isCertDueForRenewal(cert, { days: settings.days });
        const lastFailureNote = failureRecorded && !due
          ? formatLastFailureNote(last)
          : null;
        return {
          ...cert,
          autoRenew: plan,
          autoRenewDays: settings.days,
          lastAutoRenew: last
            ? {
              at: last.lastAttemptAt ?? null,
              result: last.lastResult ?? null,
              error: last.lastError ?? null,
            }
            : null,
          renewal,
          lastFailureNote,
          served,
          configStatus,
        };
      }));

      // Still an array, as in 1.4.9: every client reads it as one. The 1.4.10
      // additions are per item (renewal, served); the failing list itself is
      // GET /api/ssl/failing-renewals and GET /api/service.
      res.json(withPlan);
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  /** GET /api/ssl/failing-renewals — the certificates whose last automatic renewal failed. */
  failingRenewals(req, res, next) {
    try {
      let failing = [];
      try { failing = failingRenewals(); } catch { failing = []; }
      res.json({ failingRenewals: failing });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  async remove(req, res, next) {
    try {
      // core/cert-usage.js takes the directory name from listAllCerts(), never
      // from the URL, which also rules out path traversal; the Hub agent
      // deletes through the same function and refuses the same way.
      const inUse = req.body?.inUse ?? req.query?.inUse ?? 'refuse';
      const replacement = req.body?.replacement ?? req.query?.replacement ?? null;
      const outcome = await this.fn('deleteCertificate', deleteCertificate)(req.params.domain, { inUse, replacement });

      if (outcome.code === 'cert_not_found') {
        return res.status(404).json({ error: `Certificate '${req.params.domain}' not found` });
      }
      if (outcome.code === 'cert_in_use') {
        const usedBy = Array.isArray(outcome.usedBy) ? outcome.usedBy : [];
        const domains = Array.isArray(outcome.domains) ? outcome.domains : usedBy;
        const choices = Array.isArray(outcome.choices)
          ? outcome.choices
          : ['renew', 'replace', 'remove-https'];
        return res.status(409).json({
          error: 'cert_in_use',
          code: 'cert_in_use',
          directory: outcome.directory,
          usedBy,
          domains,
          choices,
          references: outcome.references,
          hint:
            'At least one nginx config still points at this certificate. ' +
            'Renew it, replace it with another certificate, or remove HTTPS from those domains; ' +
            'or pass inUse: "refuse" | "remove-https" | "replace" explicitly.',
        });
      }
      if (outcome.code === 'cert_not_managed') {
        return res.status(409).json({
          error: 'cert_not_managed',
          code: 'cert_not_managed',
          detail: outcome.detail
            ?? 'This certificate was not recorded as created by Easy DevOps, so it was not deleted.',
        });
      }
      if (outcome.code === 'invalid_option') {
        return res.status(400).json({
          error: 'invalid_option',
          code: 'invalid_option',
          message: outcome.error,
        });
      }
      if (outcome.code === 'hand_edited') {
        return res.status(409).json({
          error: 'hand_edited',
          code: 'hand_edited',
          domain: outcome.domain,
          directory: outcome.directory,
          files: outcome.files,
          details: outcome.details,
          message: outcome.error,
        });
      }
      if (outcome.code === 'replacement_mismatch') {
        return res.status(409).json({
          error: 'replacement_mismatch',
          code: 'replacement_mismatch',
          domain: outcome.domain,
          directory: outcome.directory,
          replacement: outcome.replacement ?? null,
          uncovered: outcome.uncovered,
          mismatches: outcome.mismatches,
          message: outcome.error,
        });
      }
      // D.9: a save whose reload failed is kept on disk and tracked as pending.
      // Never report it as a successful delete: 200 with applied:false, code
      // and the exact error so the UI shows the real outcome.
      const reloadPending = outcome && (
        outcome.code === 'reload_failed'
        || (outcome.saved === true && outcome.applied === false
          && (outcome.pendingApply?.reason === 'reload_failed' || outcome.code === 'nginx_reload_failed'))
        || (outcome.ok === true && outcome.applied === false
          && outcome.pendingApply?.reason === 'reload_failed')
      );
      if (reloadPending) {
        return res.json({
          ...outcome,
          ok: false,
          code: 'reload_failed',
          error: outcome.error ?? 'Saved, but nginx did not take the change — reload failed.',
          applied: false,
          saved: true,
          reloaded: false,
          pendingApply: outcome.pendingApply ?? { reason: 'reload_failed' },
          deleted: outcome.deleted ?? outcome.domain ?? req.params.domain,
          ...(outcome.directory ? { directory: outcome.directory } : {}),
          ...(outcome.action
            ? { action: outcome.action, changedDomains: Array.isArray(outcome.changedDomains) ? outcome.changedDomains : [] }
            : {}),
          ...(Array.isArray(outcome.warnings) ? { warnings: outcome.warnings } : {}),
        });
      }

      if (outcome.ok !== true) {
        const code = outcome.code ?? 'delete_failed';
        const status = code === 'nginx_test_failed' || code === 'nginx_reload_failed'
          ? 409
          : 500;
        return res.status(status).json({
          error: code,
          code,
          domain: outcome.domain,
          directory: outcome.directory,
          detail: outcome.error ?? outcome.detail,
          message: outcome.error ?? outcome.detail,
          restored: outcome.restored,
          reloaded: outcome.reloaded,
          ...(outcome.applied !== undefined ? { applied: outcome.applied } : {}),
          ...(outcome.saved !== undefined ? { saved: outcome.saved } : {}),
          ...(outcome.pendingApply !== undefined ? { pendingApply: outcome.pendingApply } : {}),
          ...(Array.isArray(outcome.warnings) ? { warnings: outcome.warnings } : {}),
        });
      }

      res.json({
        deleted: outcome.domain,
        directory: outcome.directory,
        ...(outcome.action ? { action: outcome.action, changedDomains: outcome.changedDomains } : {}),
        ...(outcome.applied !== undefined ? { applied: outcome.applied } : {}),
        ...(outcome.saved !== undefined ? { saved: outcome.saved } : {}),
        ...(outcome.reloaded !== undefined ? { reloaded: outcome.reloaded } : {}),
        ...(outcome.pendingApply !== undefined ? { pendingApply: outcome.pendingApply } : {}),
        ...(outcome.code ? { code: outcome.code } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(Array.isArray(outcome.warnings) ? { warnings: outcome.warnings } : {}),
      });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  async renew(req, res, next) {
    try {
      const domain = req.params.domain;
      const config = this.fn('loadConfig', loadConfig)();
      const progress = progressForRequest(req);
      if (progress.error) {
        return res.status(400).json({ error: 'invalid_opId', detail: progress.error });
      }

      if (!config.acmeEmail) {
        return res.status(400).json({
          error: 'email_required',
          opId: progress.opId,
          hint: 'Configure acmeEmail in settings first.',
        });
      }

      const certs = await this.fn('listAllCerts', listAllCerts)();
      const found = certs.find(cert => cert.domain === domain);
      if (!found) {
        return res.status(404).json({ error: `Domain '${domain}' not found`, opId: progress.opId });
      }

      // renewCertificate() is the one renewal path (core/cert-renewal.js): it
      // regenerates a config that predates the ACME challenge location, keeps
      // the names the certificate already covers, and reloads nginx so the new
      // certificate is the one being served.
      const result = await this.fn('renewCertificate', renewCertificate)(domain, {
        email: config.acmeEmail,
        allowStop: req.body?.allowStop === true,
        opId: progress.opId,
        onEvent: progress.onEvent,
        ...(this.deps.renewDeps !== undefined ? { deps: this.deps.renewDeps } : {}),
      });

      // D.8: an unused certificate (SSL off / no file uses it) is a note, not
      // an error: no failure alert is written for it.
      if (result.skipped === 'unused' || result.notUsed === true) {
        return res.json({
          ok: true,
          skipped: 'unused',
          notUsed: true,
          domain,
          message: 'not used: SSL is off for this domain (or no file uses it)',
          opId: progress.opId,
        });
      }

      if (result.success) {
        // Tell the UI how the challenge ran: proxy (nginx stayed up), or a
        // standalone fallback with how long nginx was stopped.
        return res.json({
          success: true,
          opId: progress.opId,
          certPath: result.certPath,
          keyPath: result.keyPath,
          mode: result.mode,
          fellBack: result.fellBack,
          nginxDownMs: result.nginxDownMs,
          staging: result.staging,
          nginxReloaded: result.nginxReloaded,
          preflight: preflightChecks(result),
          summary: describeRenewal(result),
          ...(result.applied !== undefined ? { applied: result.applied } : {}),
          ...(result.pendingApply !== undefined ? { pendingApply: result.pendingApply } : {}),
          ...(result.code ? { code: result.code } : {}),
        });
      }

      if (result.skipped === 'manual') {
        return res.status(409).json({
          error: 'manual_renewal_required',
          opId: progress.opId,
          preflight: preflightChecks(result),
          detail: result.error.cause,
          hint: 'Create the certificate again from the SSL page using the DNS method.',
        });
      }

      if (needsStop(result)) {
        return res.status(409).json(needsStopBody(result, {
          opId: progress.opId,
          preflight: preflightChecks(result),
        }));
      }

      const { step } = result.error ?? {};
      if (step === 'challenge setup') {
        return res.status(500).json({
          error: 'challenge_setup_failed',
          opId: progress.opId,
          preflight: preflightChecks(result),
          detail: result.error.cause,
          hint: 'nginx could not be prepared to answer the ACME challenge.',
        });
      }
      if (step === 'port 80 check') {
        return res.status(409).json({
          error: 'port_busy',
          opId: progress.opId,
          preflight: preflightChecks(result),
          detail: result.error.cause,
          hint: 'Stop the process using port 80 and try again.',
        });
      }
      return res.status(500).json({
        success: false,
        opId: progress.opId,
        error: result.error,
        preflight: preflightChecks(result),
        ...(result.applied !== undefined ? { applied: result.applied } : {}),
        ...(result.pendingApply !== undefined ? { pendingApply: result.pendingApply } : {}),
        ...(result.code ? { code: result.code } : {}),
      });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  async renewAll(req, res, next) {
    try {
      const config = this.fn('loadConfig', loadConfig)();
      const progress = progressForRequest(req);
      if (progress.error) {
        return res.status(400).json({ error: 'invalid_opId', detail: progress.error });
      }

      if (!config.acmeEmail) {
        return res.status(400).json({
          error: 'email_required',
          opId: progress.opId,
          hint: 'Configure acmeEmail in settings first.',
        });
      }

      const certs = await this.fn('listAllCerts', listAllCerts)();
      const expiring = certs.filter(c => c.daysLeft !== null && c.daysLeft < 30);
      const results = [];
      let stopAsked = null;

      for (const cert of expiring) {
        const result = await this.fn('renewCertificate', renewCertificate)(cert.domain, {
          email: config.acmeEmail,
          allowStop: req.body?.allowStop === true,
          opId: progress.opId,
          onEvent: progress.onEvent,
          ...(this.deps.renewDeps !== undefined ? { deps: this.deps.renewDeps } : {}),
        });

        // D.8: report an unused certificate as skipped, never as a failure.
        if (result.skipped === 'unused' || result.notUsed === true) {
          results.push({
            domain: cert.domain,
            opId: progress.opId,
            ok: true,
            success: true,
            skipped: 'unused',
            notUsed: true,
            message: 'not used: SSL is off for this domain (or no file uses it)',
            certPath: null,
            keyPath: null,
            preflight: preflightChecks(result),
            summary: describeRenewal(result),
          });
          continue;
        }

        if (needsStop(result)) {
          const stop = needsStopBody(result, {
            domain: cert.domain,
            opId: progress.opId,
            preflight: preflightChecks(result),
          });
          if (!stopAsked) stopAsked = stop;
          results.push({
            domain: cert.domain,
            opId: progress.opId,
            success: false,
            certPath: null,
            keyPath: null,
            error: 'needs_stop_confirmation',
            code: 'needs_stop_confirmation',
            reason: stop.reason,
            fix: stop.fix,
            detail: stop.reason,
            preflight: preflightChecks(result),
          });
          continue;
        }

        if (!result.success && result.error?.step === 'challenge setup') {
          results.push({
            domain: cert.domain,
            opId: progress.opId,
            success: false,
            certPath: null,
            keyPath: null,
            error: 'challenge_setup_failed',
            detail: result.error.cause,
            preflight: preflightChecks(result),
          });
          continue;
        }

        if (result.skipped === 'manual') {
          results.push({
            domain: cert.domain,
            opId: progress.opId,
            success: false,
            certPath: null,
            keyPath: null,
            error: 'manual_renewal_required',
            detail: result.error.cause,
            preflight: preflightChecks(result),
          });
          continue;
        }

        results.push({
          domain: cert.domain,
          opId: progress.opId,
          success: result.success,
          certPath: result.certPath,
          keyPath: result.keyPath,
          mode: result.mode,
          fellBack: result.fellBack,
          nginxDownMs: result.nginxDownMs,
          configRegenerated: Boolean(result.configRegenerated),
          nginxReloaded: result.nginxReloaded,
          preflight: preflightChecks(result),
          summary: describeRenewal(result),
          ...(result.applied !== undefined ? { applied: result.applied } : {}),
          ...(result.pendingApply !== undefined ? { pendingApply: result.pendingApply } : {}),
          ...(result.code ? { code: result.code } : {}),
        });
      }

      if (stopAsked) {
        return res.status(409).json({
          ...stopAsked,
          opId: progress.opId,
          results,
        });
      }

      res.json(results);
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  /**
   * POST /api/ssl/fix-challenge/:domain { confirm? }
   *
   * Never writes unless confirm is exactly true. Preview returns the unified
   * diff; confirm applies it through core/nginx-apply.js (backup, write,
   * nginx -t, reload, restore + reload on failure).
   */
  async fixChallenge(req, res, next) {
    try {
      const confirm = req.body?.confirm === true;
      const result = await this.fn('addChallengeLocation', addChallengeLocation)(req.params.domain, {
        confirm,
        ...(this.deps.applyDeps !== undefined ? { deps: this.deps.applyDeps } : {}),
      });
      // D.9: the tested file stays when the reload failed; never pretend the
      // apply succeeded. Return 200 with applied:false + code/error + pending.
      if (confirm && result?.code === 'reload_failed' && result?.saved === true) {
        return res.json({
          ...result,
          ok: false,
          applied: false,
          saved: true,
          reloaded: false,
          pendingApply: result.pendingApply ?? { reason: 'reload_failed' },
          code: 'reload_failed',
          error: result.error,
        });
      }
      if (confirm && result?.ok === false) {
        return res.status(400).json({
          error: 'fix_challenge_failed',
          code: 'fix_challenge_failed',
          ...result,
        });
      }
      res.json(result);
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  /** GET /api/ssl/unmanaged — D.6: certificates referenced outside sslDir. */
  async unmanaged(req, res, next) {
    try {
      const config = this.fn('loadConfig', loadConfig)();
      const certificates = await this.fn('listUnmanagedCertificates', listUnmanagedCertificates)({
        nginxDir: config.nginxDir,
        sslDir: config.sslDir,
      });
      res.json({ certificates: Array.isArray(certificates) ? certificates : [] });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }

  /**
   * POST /api/ssl/unmanaged/take-over { file, domain?, confirm? }
   * D.6: issues a managed certificate and points the nginx file at it. A
   * missing/false confirm answers needs_confirmation and changes nothing.
   */
  async takeOverUnmanaged(req, res, next) {
    try {
      const body = req.body ?? {};
      const file = typeof body.file === 'string' && body.file.trim() ? body.file : null;
      const domain = typeof body.domain === 'string' && body.domain.trim()
        ? body.domain.trim()
        : undefined;
      const takeOver = this.fn('takeOverUnmanagedCertificate', takeOverUnmanagedCertificate);
      const options = {
        file,
        ...(domain !== undefined ? { domain } : {}),
        confirm: body.confirm === true,
        ...(this.deps.takeOverDeps !== undefined ? { deps: this.deps.takeOverDeps } : {}),
      };

      if (body.confirm !== true) {
        let preview = null;
        if (file) {
          try { preview = await takeOver({ ...options, confirm: false }); } catch { preview = null; }
        }
        const isConfirm = preview?.code === 'needs_confirmation';
        return res.status(409).json({
          ok: false,
          code: 'needs_confirmation',
          message: isConfirm && preview.message
            ? preview.message
            : 'Take over the unmanaged certificate with Easy DevOps? The domain config will be backed up, nginx tested and reloaded; an issuance failure changes nothing.',
          fix: (isConfirm && preview.fix)
            || 'Retry with confirm: true (issue a managed certificate and point the nginx file at it).',
          domain: (isConfirm ? preview.domain : null) ?? domain ?? null,
        });
      }

      const result = await takeOver(options);
      if (result?.ok === true) {
        return res.json({
          ...result,
          ok: true,
          reloaded: result.reloaded !== false,
        });
      }

      const code = typeof result?.code === 'string' && result.code
        ? result.code
        : 'take_over_failed';
      const unchangedCodes = new Set([
        'issue_failed',
        'missing_file',
        'no_domain',
        'unreadable_file',
        'no_ssl_directive',
      ]);
      const restored = result?.restored === true || unchangedCodes.has(code);
      const error = result?.error ?? result?.message ?? 'The unmanaged certificate could not be taken over.';
      const fix = result?.fix
        ?? 'Fix the reported problem, then run the take-over again.';
      const status = code === 'needs_confirmation' ? 409
        : code === 'elevation_required' ? 403
          : unchangedCodes.has(code) ? 400
            : 500;
      return res.status(status).json({
        ...(result && typeof result === 'object' ? result : {}),
        ok: false,
        code,
        error,
        fix,
        restored,
      });
    } catch (error) {
      handleSslError(error, res, next);
    }
  }
}

export default SslController;
