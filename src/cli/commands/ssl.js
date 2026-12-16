/**
 * cli/commands/ssl.js
 *
 * `ezz ssl list | issue <domain> | renew <domain> | renew --all | delete <domain>`
 *
 * Every operation calls the shared core: cert-reader.listAllCerts,
 * cert-renewal (describeCertificate / renewCertificate / failingRenewals),
 * ssl-issuer.issueCertificate, cert-usage.deleteCertificate and
 * nginx-apply.addChallengeLocation. No cold-stop or file logic lives here.
 */

import * as certReader from '../../core/cert-reader.js';
import * as certRenewal from '../../core/cert-renewal.js';
import * as sslIssuer from '../../core/ssl-issuer.js';
import * as certUsage from '../../core/cert-usage.js';
import * as nginxApply from '../../core/nginx-apply.js';
import { loadConfig } from '../../core/config.js';
import {
  hasFlag, optionValue, makeIo, emit, fail, isInteractive, askConfirm,
  askExplicitConfirm, askList, recordAction, gateWriteCommand,
} from './shared.js';

function defaults(deps = {}) {
  return {
    listAllCerts: certReader.listAllCerts,
    describeCertificate: certRenewal.describeCertificate,
    renewCertificate: certRenewal.renewCertificate,
    describeRenewal: certRenewal.describeRenewal,
    failureReason: certRenewal.failureReason,
    failingRenewals: certRenewal.failingRenewals,
    getAutoRenewState: certRenewal.getAutoRenewState,
    issueCertificate: sslIssuer.issueCertificate,
    describeIssuance: sslIssuer.describeIssuance,
    deleteCertificate: certUsage.deleteCertificate,
    addChallengeLocation: nginxApply.addChallengeLocation,
    loadConfig,
    ...deps,
  };
}

function fmtDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().slice(0, 10);
}

function isNeedsStop(result) {
  return result?.code === 'needs_stop_confirmation'
    || result?.error?.code === 'needs_stop_confirmation';
}

function needsStopText(result) {
  return result?.reason
    ?? result?.error?.cause
    ?? result?.error?.message
    ?? 'Standalone mode stops nginx for a few seconds to answer the ACME HTTP-01 challenge.';
}

function renewalFor(domain, d) {
  let state = {};
  try { state = d.getAutoRenewState() ?? {}; } catch { state = {}; }
  const entry = state[domain] ?? null;
  return {
    lastResult: entry?.lastResult ?? null,
    lastError: entry?.lastError ?? null,
    failures: Number(entry?.failures) || 0,
    lastAttemptAt: entry?.lastAttemptAt ?? null,
  };
}

async function listCertificates(opts, d, io) {
  const certs = await d.listAllCerts({ includeUnusable: true });
  const failing = (() => {
    try { return d.failingRenewals() ?? []; } catch { return []; }
  })();
  const failingByDomain = new Map(failing.map((entry) => [entry.domain, entry]));

  const certificates = [];
  for (const cert of certs ?? []) {
    let info = null;
    try { info = await d.describeCertificate(cert.domain); } catch { info = null; }
    const storedMs = cert.expiry ? new Date(cert.expiry).getTime() : null;
    const servedNotAfter = info?.served?.notAfter ?? null;
    const servedMs = servedNotAfter ? new Date(servedNotAfter).getTime() : null;
    const servedDiffers = Boolean(servedNotAfter) && (
      storedMs === null
      || Number.isNaN(storedMs)
      || Number.isNaN(servedMs)
      || Math.abs(storedMs - servedMs) > 1000
      || info?.served?.fingerprintMatches === false
    );
    const failEntry = failingByDomain.get(cert.domain) ?? null;
    certificates.push({
      ...cert,
      served: info?.served ?? null,
      servedExpiresOn: servedDiffers ? servedNotAfter : null,
      servedDiffers,
      failing: Boolean(failEntry || renewalFor(cert.domain, d).lastResult === 'failed'),
      renewal: renewalFor(cert.domain, d),
      ...(failEntry ? { lastError: failEntry.lastError ?? null, failures: failEntry.failures ?? 0 } : {}),
    });
  }

  const failingRenewals = failing.map((entry) => ({
    domain: entry.domain,
    lastError: entry.lastError ?? null,
    failures: entry.failures ?? 0,
    lastAttemptAt: entry.lastAttemptAt ?? null,
  }));

  if (io.json) {
    return emit(io, 0, { ok: true, certificates, failingRenewals });
  }

  if (failingRenewals.length > 0) {
    io.line(`FAILING RENEWALS: ${failingRenewals.length}`);
    for (const entry of failingRenewals) {
      io.line(`  ${entry.domain}: ${entry.lastError ?? 'unknown error'} (${entry.failures} failure${entry.failures === 1 ? '' : 's'})`);
    }
    io.line('');
  }

  if (certificates.length === 0) {
    io.line('No certificates found.');
    return 0;
  }

  for (const cert of certificates) {
    const expiry = cert.expiry ? `${fmtDate(cert.expiry)} (${cert.daysLeft}d)` : (cert.label ?? 'not issued');
    io.line(`  ${String(cert.domain).padEnd(36)} ${String(cert.status).padEnd(11)} ${expiry}${cert.failing ? '  FAILING' : ''}`);
    if (cert.servedDiffers) {
      io.line(`    served certificate expires on ${fmtDate(cert.servedExpiresOn)}`);
    }
    if (cert.failing) {
      io.line(`    renewal failing: ${cert.lastError ?? cert.renewal?.lastError ?? 'unknown error'}`);
    }
  }
  return 0;
}

function findChallengeFix(result) {
  const checks = result?.preflight?.results;
  if (!Array.isArray(checks)) return null;
  return checks.find((entry) => entry?.fixId === 'add-challenge-location'
    || (entry?.status === 'fail' && /challenge location/i.test(String(entry?.fix ?? ''))
      && /one-click fix/i.test(String(entry?.fix ?? ''))));
}

async function applyChallengeFix(domain, result, { d, deps, io, yes }) {
  const fix = findChallengeFix(result);
  if (!fix) return null;
  let preview;
  try {
    preview = await d.addChallengeLocation(domain, { confirm: false });
  } catch (error) {
    return { applied: false, error: error?.message ?? String(error), file: fix.file ?? null, diff: '', mode: null };
  }
  const diff = preview?.diff ?? '';
  const file = preview?.file ?? fix.file ?? null;
  const mode = preview?.mode ?? null;
  if (!preview?.changed) {
    return { applied: false, file, diff, mode, changed: false };
  }

  let apply = false;
  if (yes) apply = true;
  else if (!io.json && isInteractive(deps)) {
    if (diff) {
      io.line('The one-click fix would change the nginx config:');
      for (const line of diff.split('\n')) io.line(line);
    }
    const answer = await askConfirm(
      `Apply the challenge-location fix to ${file ?? 'the nginx config'}? A backup is kept.`,
      { defaultValue: true, yes: false, deps },
    );
    apply = answer === true;
  }
  if (!apply) return { applied: false, file, diff, mode, changed: true };

  let applied;
  try {
    applied = await d.addChallengeLocation(domain, { confirm: true });
  } catch (error) {
    return { applied: false, file, diff, mode, error: error?.message ?? String(error) };
  }
  if (!applied?.ok) {
    return { applied: false, file, diff, mode, error: applied?.error ?? 'The challenge-location fix failed.' };
  }
  return { applied: true, file, diff, mode, backupId: applied.backupId ?? null };
}

async function withStopRetry(invoke, {
  allowStop, yes, deps, io,
} = {}) {
  let currentAllow = allowStop === true;
  let result = await invoke(currentAllow);
  if (isNeedsStop(result) && !currentAllow) {
    let approved = false;
    if (!yes && isInteractive(deps)) {
      const answer = await askExplicitConfirm('Stop nginx for a few seconds?', { defaultValue: false, deps });
      if (answer === null) return { result, cancelled: true };
      approved = answer === true;
    }
    if (!approved) return { result, refusedStop: true };
    currentAllow = true;
    result = await invoke(true);
  }
  return { result };
}

function emitStopRefusal(io, domain, result) {
  const reason = needsStopText(result);
  const fix = result?.error?.fix
    ?? 'Confirm the brief nginx stop (SSL page → Renew, confirm the brief stop; CLI: pass --allow-stop; API: allowStop: true), then retry.';
  return fail(io, reason, {
    code: 'needs_stop_confirmation',
    domain,
    fix,
    nginxRunning: true,
  }, [` ${fix}`]).code;
}

async function performIssue(domain, { opts, d, io }) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const yes = hasFlag(flags, 'yes');
  const allowStop = hasFlag(flags, 'allow-stop');
  const config = d.loadConfig() ?? {};

  const invoke = (stopAllowed) => d.issueCertificate(domain, {
    www: false,
    validationMethod: 'http',
    email: config.acmeEmail,
    allowStop: stopAllowed === true,
  });

  const { result, refusedStop, cancelled } = await withStopRetry(invoke, { allowStop, yes, deps, io });
  if (cancelled) return fail(io, 'Cancelled; nothing was changed.').code;
  if (refusedStop) return emitStopRefusal(io, domain, result);

  let final = result;
  if (!final?.success) {
    const fixOutcome = await applyChallengeFix(domain, final, { d, deps, io, yes });
    if (fixOutcome?.applied) {
      const retried = await withStopRetry(invoke, { allowStop, yes, deps, io });
      if (retried.refusedStop) return emitStopRefusal(io, domain, retried.result);
      if (!retried.cancelled) final = retried.result;
    } else if (fixOutcome && fixOutcome.diff) {
      if (io.json) {
        return fail(io, 'nginx answered but does not route the challenge.', {
          code: 'challenge_fix_available',
          fix: 'add-challenge-location',
          file: fixOutcome.file,
          diff: fixOutcome.diff,
          reason: final?.error?.cause ?? null,
        }).code;
      }
      const message = `${final?.error?.cause ?? 'nginx does not route the challenge'} (run again with --yes or apply the diff above, then retry)`;
      return fail(io, message, { code: 'challenge_fix_available', fix: 'add-challenge-location', file: fixOutcome.file }).code;
    }
  }

  if (final?.success) {
    recordAction(deps, 'ssl.issue', domain);
    const summary = d.describeIssuance?.(final) ?? '';
    const payload = {
      ok: true,
      action: 'issue',
      domain,
      success: true,
      certPath: final.certPath ?? null,
      keyPath: final.keyPath ?? null,
      mode: final.mode ?? null,
      staging: Boolean(final.staging),
      fellBack: Boolean(final.fellBack),
      nginxDownMs: final.nginxDownMs ?? 0,
      summary,
    };
    return emit(io, 0, payload, [
      `Certificate issued for ${domain}.`,
      ...(final.certPath ? [`  cert: ${final.certPath}`] : []),
      ...(final.keyPath ? [`  key:  ${final.keyPath}`] : []),
      ...(summary ? [summary] : []),
    ]);
  }

  const err = final?.error ?? {};
  if (err.step === 'email configuration') {
    return fail(io, 'email_required', {
      code: 'email_required',
      hint: 'Configure acmeEmail in settings or provide email parameter.',
      error: err,
    }, [' Configure acmeEmail in settings or provide email parameter.']).code;
  }
  if (err.step === 'port 80 check') {
    return fail(io, err.cause ?? 'port_busy', {
      code: 'port_busy',
      hint: 'Stop the process using port 80 and try again.',
      error: err,
    }).code;
  }
  return fail(io, err.cause ?? 'Certificate issuance failed', { success: false, error: err }).code;
}

async function renewOutcome(domain, { opts, d, allowStopRequested, emitOutput, io }) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const yes = hasFlag(flags, 'yes');
  const config = d.loadConfig() ?? {};
  if (!config.acmeEmail) {
    return {
      success: false,
      code: 'email_required',
      hint: 'Configure acmeEmail in settings first.',
      error: null,
    };
  }
  const certs = await d.listAllCerts();
  if (!certs?.find((cert) => cert.domain === domain)) {
    return { success: false, code: 'cert_not_found', error: `Domain '${domain}' not found` };
  }

  const allowStop = allowStopRequested === true || hasFlag(flags, 'allow-stop');
  const invoke = (stopAllowed) => d.renewCertificate(domain, {
    email: config.acmeEmail,
    allowStop: stopAllowed === true,
  });

  const { result, refusedStop, cancelled } = await withStopRetry(invoke, { allowStop, yes, deps, io });
  if (cancelled) return { success: false, code: 'cancelled', error: 'Cancelled; nothing was changed.' };
  if (refusedStop) {
    return {
      success: false,
      code: 'needs_stop_confirmation',
      error: needsStopText(result),
      fix: result?.error?.fix,
      raw: result,
    };
  }

  let final = result;
  if (!final?.success && final?.skipped !== 'manual') {
    const fixOutcome = await applyChallengeFix(domain, final, { d, deps, io, yes });
    if (fixOutcome?.applied) {
      const retried = await withStopRetry(invoke, { allowStop, yes, deps, io });
      if (retried.refusedStop) {
        return {
          success: false,
          code: 'needs_stop_confirmation',
          error: needsStopText(retried.result),
          fix: retried.result?.error?.fix,
          raw: retried.result,
        };
      }
      if (!retried.cancelled) final = retried.result;
    } else if (fixOutcome?.diff) {
      final = { ...final, fix: { id: 'add-challenge-location', file: fixOutcome.file, diff: fixOutcome.diff } };
    }
  }

  if (final?.success) {
    const summary = d.describeRenewal?.(final) ?? '';
    return {
      success: true,
      domain,
      certPath: final.certPath ?? null,
      keyPath: final.keyPath ?? null,
      mode: final.mode ?? null,
      nginxReloaded: final.nginxReloaded ?? null,
      summary,
      raw: final,
    };
  }
  if (final?.skipped === 'manual') {
    return {
      success: false,
      code: 'manual_renewal_required',
      error: final.error?.cause ?? 'This certificate cannot be renewed over HTTP.',
      hint: 'Create the certificate again from the SSL page using the DNS method.',
      raw: final,
    };
  }
  return {
    success: false,
    error: final?.error?.cause ?? 'Certificate renewal failed',
    errorDetail: final?.error ?? null,
    fix: final?.fix ?? null,
    raw: final,
  };
}

async function performRenew(domain, { opts, d, io }) {
  const deps = opts.deps ?? {};
  const outcome = await renewOutcome(domain, { opts, d, allowStopRequested: false, emitOutput: true, io });
  if (outcome.success) {
    recordAction(deps, 'ssl.renew', domain);
    const payload = {
      ok: true,
      action: 'renew',
      domain,
      success: true,
      certPath: outcome.certPath,
      keyPath: outcome.keyPath,
      mode: outcome.mode,
      nginxReloaded: outcome.nginxReloaded,
      summary: outcome.summary,
    };
    return emit(io, 0, payload, [
      `Certificate renewed for ${domain}.`,
      ...(outcome.summary ? [`  ${outcome.summary}`] : []),
    ]);
  }
  const extra = {
    code: outcome.code,
    hint: outcome.hint,
    detail: outcome.error,
    fix: outcome.fix,
    ...(outcome.raw?.fix ? { challengeFix: outcome.raw.fix } : {}),
  };
  const message = outcome.code === 'email_required'
    ? 'email_required'
    : (outcome.error ?? 'Certificate renewal failed');
  return fail(io, message, extra, [
    ...(outcome.hint ? [` ${outcome.hint}`] : []),
    ...(outcome.fix ? [` ${outcome.fix}`] : []),
  ]).code;
}

async function renewAll(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const yes = hasFlag(flags, 'yes');
  const config = d.loadConfig() ?? {};
  if (!config.acmeEmail) {
    return fail(io, 'email_required', {
      code: 'email_required',
      hint: 'Configure acmeEmail in settings first.',
    }, [' Configure acmeEmail in settings first.']).code;
  }
  const certs = await d.listAllCerts();
  const expiring = (certs ?? []).filter((cert) => cert.daysLeft !== null && cert.daysLeft !== undefined && cert.daysLeft < 30);
  if (expiring.length === 0) {
    const payload = { ok: true, action: 'renew-all', results: [], message: 'No certificates expiring within 30 days.' };
    return emit(io, 0, payload, ['No certificates expiring within 30 days.']);
  }

  const results = [];
  let stopApproved = hasFlag(flags, 'allow-stop');
  for (const cert of expiring) {
    const outcome = await renewOutcome(cert.domain, {
      opts, d, allowStopRequested: stopApproved, emitOutput: false, io,
    });
    const entry = outcome.success
      ? {
        domain: cert.domain,
        success: true,
        certPath: outcome.certPath,
        keyPath: outcome.keyPath,
        mode: outcome.mode,
        nginxReloaded: outcome.nginxReloaded,
        summary: outcome.summary,
      }
      : {
        domain: cert.domain,
        success: false,
        manual: outcome.code === 'manual_renewal_required',
        code: outcome.code ?? null,
        error: outcome.error ?? null,
        hint: outcome.hint ?? null,
        ...(outcome.raw?.fix ? { challengeFix: outcome.raw.fix } : {}),
      };
    results.push(entry);
    if (entry.success) recordAction(deps, 'ssl.renew', cert.domain);
  }

  const failed = results.filter((entry) => !entry.success).length;
  const payload = { ok: failed === 0, action: 'renew-all', results };
  if (io.json) {
    io.jsonOut(payload);
    return failed === 0 ? 0 : 1;
  }
  for (const entry of results) {
    if (entry.success) {
      io.line(`✓ ${entry.domain}${entry.summary ? `  ${entry.summary}` : ''}`);
    } else if (entry.manual) {
      io.line(`⚠ ${entry.domain}  DNS-validated — renew it manually`);
    } else {
      io.line(`✗ ${entry.domain}  ${entry.error ?? 'renewal failed'}${entry.hint ? ` — ${entry.hint}` : ''}`);
    }
  }
  return failed === 0 ? 0 : 1;
}

async function chooseInUseReplacement(domain, { d, deps }) {
  const certs = await d.listAllCerts();
  const candidates = (certs ?? []).filter((cert) => cert.domain !== domain
    && cert.status !== 'not_issued' && cert.status !== 'unreadable');
  if (candidates.length === 0) return null;
  const choice = await askList(
    'Replace with which certificate?',
    candidates.map((cert) => ({ name: `${cert.domain} (${cert.daysLeft ?? '?'}d)`, value: cert.domain })),
    { deps },
  );
  return choice ?? null;
}

async function performDelete(domain, { opts, d, io }) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const yes = hasFlag(flags, 'yes');
  const options = opts.options ?? {};
  const rawInUse = optionValue(options, 'in-use') ?? 'refuse';
  const inUseOption = String(rawInUse);
  const replacement = optionValue(options, 'replacement') ?? null;
  const choices = ['renew', 'replace', 'remove-https'];
  if (!['refuse', 'renew', 'replace', 'remove-https'].includes(inUseOption)) {
    return fail(io, `Unknown --in-use choice "${inUseOption}". Use one of: ${choices.join(', ')}.`, {
      code: 'invalid_option',
      choices,
    }).code;
  }

  const firstMode = (inUseOption === 'replace' || inUseOption === 'remove-https') ? inUseOption : 'refuse';
  const outcome = await d.deleteCertificate(domain, {
    inUse: firstMode,
    replacement: firstMode === 'replace' ? replacement : null,
  });

  if (outcome?.ok) {
    recordAction(deps, 'ssl.delete', domain);
    const payload = {
      ok: true,
      action: 'delete',
      domain,
      deleted: outcome.domain ?? domain,
      directory: outcome.directory ?? null,
      changedDomains: outcome.changedDomains ?? [],
    };
    return emit(io, 0, payload, [`Deleted certificate for ${domain}.`]);
  }

  if (outcome?.code === 'cert_in_use') {
    const usedBy = Array.isArray(outcome.domains) && outcome.domains.length
      ? outcome.domains
      : (Array.isArray(outcome.usedBy) ? outcome.usedBy : []);
    const choiceList = Array.isArray(outcome.choices) && outcome.choices.length ? outcome.choices : choices;

    if (inUseOption === 'renew') {
      return await performRenew(domain, { opts, d, io });
    }

    if (inUseOption === 'refuse') {
      if (!yes && !io.json && isInteractive(deps)) {
        const choice = await askList(
          `Certificate "${domain}" is in use by: ${usedBy.length ? usedBy.join(', ') : 'nginx configuration'}. What should happen?`,
          [
            { name: `Renew ${domain} instead (recommended)`, value: 'renew' },
            { name: 'Replace with another certificate', value: 'replace' },
            {
              name: `Delete and remove HTTPS from these domains: ${usedBy.length ? usedBy.join(', ') : '(listed above)'}`,
              value: 'remove-https',
            },
            { name: 'Cancel', value: 'cancel' },
          ],
          { deps },
        );
        if (choice === 'renew') return await performRenew(domain, { opts, d, io });
        if (choice === 'replace' || choice === 'remove-https') {
          let chosenReplacement = replacement;
          if (choice === 'replace' && !chosenReplacement) {
            chosenReplacement = await chooseInUseReplacement(domain, { d, deps });
            if (!chosenReplacement) return fail(io, 'No other usable certificate exists to replace it with.').code;
          }
          const second = await d.deleteCertificate(domain, {
            inUse: choice,
            replacement: choice === 'replace' ? chosenReplacement : null,
          });
          if (second?.ok) {
            recordAction(deps, 'ssl.delete', domain);
            const payload = {
              ok: true,
              action: 'delete',
              domain,
              deleted: second.domain ?? domain,
              chosen: choice,
              changedDomains: second.changedDomains ?? [],
            };
            return emit(io, 0, payload, [`Deleted certificate for ${domain} (${choice}).`]);
          }
          const message = second?.error ?? second?.detail ?? 'Could not delete the certificate.';
          return fail(io, message, {
            code: second?.code ?? 'delete_failed',
            usedBy,
            domains: second?.domains ?? usedBy,
            choices: choiceList,
            uncovered: second?.uncovered,
          }).code;
        }
        return fail(io, 'Cancelled; the certificate was kept.').code;
      }

      const domainsText = usedBy.length ? usedBy.join(', ') : '(not listed)';
      const message = `Certificate "${domain}" is in use by: ${domainsText}. `
        + `Choose: ${choiceList.join(', ')}. Re-run with --in-use=<choice> `
        + '(replace also needs --replacement <certificate>) to delete it; nothing was changed.';
      return fail(io, message, {
        code: 'cert_in_use',
        domain,
        usedBy: outcome.usedBy ?? usedBy,
        domains: usedBy,
        choices: choiceList,
        references: outcome.references ?? [],
      }).code;
    }

    // replace/remove-https was passed directly but the core still refused.
    return fail(io, outcome.error ?? `Certificate "${domain}" is in use.`, {
      code: 'cert_in_use',
      usedBy: outcome.usedBy ?? usedBy,
      domains: usedBy,
      choices: choiceList,
    }).code;
  }

  if (outcome?.code === 'cert_not_found') {
    return fail(io, `Certificate '${domain}' not found`).code;
  }
  if (outcome?.code === 'cert_not_managed') {
    return fail(io, outcome.detail
      ?? 'This certificate was not recorded as created by Easy DevOps, so it was not deleted.', {
      code: 'cert_not_managed',
    }).code;
  }
  if (outcome?.code === 'replacement_mismatch') {
    return fail(io, outcome.error ?? 'The replacement certificate does not cover every name.', {
      code: 'replacement_mismatch',
      uncovered: outcome.uncovered ?? [],
      hint: 'Choose a replacement certificate that covers every name; nothing was changed.',
    }, [' Choose a replacement certificate that covers every name; nothing was changed.']).code;
  }
  return fail(io, outcome?.error ?? outcome?.detail ?? 'Could not delete the certificate.', {
    code: outcome?.code ?? 'delete_failed',
    domain,
    hint: outcome?.code === 'hand_edited'
      ? 'Edit the listed config files by hand or restore a managed version, then try again; nothing was changed.'
      : undefined,
  }).code;
}

export async function sslCommand(action, args = [], opts = {}) {
  const d = defaults(opts.deps ?? {});
  const io = makeIo(opts);
  const flags = opts.flags ?? new Set();
  const options = opts.options ?? {};
  const yes = hasFlag(flags, 'yes');
  const target = args[0] ?? null;

  if (!['list', 'issue', 'renew', 'delete'].includes(action)) {
    return fail(io, `Unknown ssl action: ${action}`, {}, [
      'Available: list, issue <domain>, renew <domain>, renew --all, delete <domain>',
    ]).code;
  }

  const isWrite = action === 'issue' || action === 'renew' || action === 'delete';
  if (isWrite) {
    const gateCode = await gateWriteCommand({
      command: 'ssl',
      action,
      args,
      argv: opts.argv,
      yes,
      json: io.json,
      what: `\`ezz ssl ${action}${target ? ` ${target}` : ''}\``,
      deps: d,
    });
    if (gateCode !== null) return gateCode;
  }

  try {
    if (action === 'list') return await listCertificates(opts, d, io);
    if (action === 'issue') {
      if (!target) return fail(io, 'A domain name is required: ezz ssl issue <domain>').code;
      return await performIssue(target, { opts: { ...opts, flags, deps: opts.deps ?? {} }, d, io });
    }
    if (action === 'renew') {
      if (hasFlag(flags, 'all')) {
        if (target) return fail(io, 'Use either a domain or --all, not both.').code;
        return await renewAll({ ...opts, flags, deps: opts.deps ?? {} }, d, io);
      }
      if (!target) return fail(io, 'A domain name is required, or --all: ezz ssl renew <domain> | ezz ssl renew --all').code;
      return await performRenew(target, { opts: { ...opts, flags, deps: opts.deps ?? {} }, d, io });
    }
    if (action === 'delete') {
      if (!target) return fail(io, 'A certificate name is required: ezz ssl delete <domain>').code;
      return await performDelete(target, { opts: { ...opts, flags, options, deps: opts.deps ?? {} }, d, io });
    }
    return 1;
  } catch (error) {
    return fail(io, error?.message ?? String(error)).code;
  }
}
