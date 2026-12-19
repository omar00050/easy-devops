/**
 * cli/commands/domains.js
 *
 * `ezz domains list | add | edit <name> | enable <name> | disable <name> |
 *  delete <name> | rewrite <name> [--overwrite]`
 *
 * Every call goes through the shared core modules the dashboard uses:
 * domains-db, nginx-apply.writeConfWithTest / removeConfWithApply /
 * rewriteDomainConfig / confStatusForDomain, cert-paths and cert-usage.
 * No command here writes or renames an nginx file directly.
 */

import * as domainsDb from '../../core/domains-db.js';
import * as nginxApply from '../../core/nginx-apply.js';
import * as certUsage from '../../core/cert-usage.js';
import {
  normalizeDomainCertPaths,
  domainConfHasBackslashPaths,
} from '../../core/cert-paths.js';
import { nginxDomainError } from '../../core/nginx-fields.js';
import { loadConfig } from '../../core/config.js';
import { getCertExpiry } from '../../core/cert-reader.js';
import { getDefaultCertPaths } from '../../core/nginx-conf-generator.js';
import { isWindows as platformIsWindows } from '../../core/platform.js';
import { COMMAND_ACTIONS } from '../commandRegistry.js';
import {
  hasFlag, optionValue, makeIo, emit, fail, isInteractive, promptWith, askConfirm,
  askList, askInput, recordAction, gateWriteCommand,
} from './shared.js';

function defaults(deps = {}) {
  return {
    getDomains: domainsDb.getDomains,
    saveDomains: domainsDb.saveDomains,
    findDomain: domainsDb.findDomain,
    createDomain: domainsDb.createDomain,
    DOMAIN_DEFAULTS: domainsDb.DOMAIN_DEFAULTS,
    handleHubDomainCommand: domainsDb.handleHubDomainCommand,
    writeConfWithTest: nginxApply.writeConfWithTest,
    removeConfWithApply: nginxApply.removeConfWithApply,
    rewriteDomainConfig: nginxApply.rewriteDomainConfig,
    confStatusForDomain: nginxApply.confStatusForDomain,
    normalizeDomainCertPaths,
    domainConfHasBackslashPaths,
    withCertificateLifecycleLock: certUsage.withCertificateLifecycleLock,
    missingCertFiles: certUsage.missingCertFiles,
    CERT_MISSING_HINT: certUsage.CERT_MISSING_HINT,
    loadConfig,
    getCertExpiry,
    getDefaultCertPaths,
    nginxDomainError,
    isWindows: platformIsWindows,
    ...deps,
  };
}

async function silenceConsole(fn) {
  const original = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = original;
  }
}

function applyErrorResponse(applied, isWindows) {
  const output = applied.output || '';
  if (!isWindows && output.includes('password is required')) {
    return {
      error: 'Linux permissions not configured. Open Settings → Setup Linux Permissions.',
      output,
    };
  }
  return { error: 'nginx config test failed', details: applied.error, output };
}

// ─── D.9 apply outcome helpers ──────────────────────────────────────────────

function pendingReasonOf(pending) {
  if (!pending) return null;
  if (typeof pending === 'string') return pending;
  return typeof pending === 'object' ? (pending.reason ?? null) : null;
}

function pendingNoteLines(pending) {
  const reason = pendingReasonOf(pending) ?? 'reload_failed';
  const lines = [
    `Saved changes not applied yet — nginx has not reloaded them (${reason}). Run: ezz nginx reload`,
  ];
  const detail = typeof pending === 'object' ? pending?.detail : null;
  if (detail) {
    const first = String(detail).split(/\r?\n/)[0].trim();
    if (first) lines.push(`  ${first.length > 160 ? `${first.slice(0, 160)}…` : first}`);
  }
  return lines;
}

function classifyApply(result) {
  if (!result) return 'failed';
  if (result.code === 'reload_failed') return 'reload_failed';
  if (pendingReasonOf(result.pendingApply) === 'reload_failed') return 'reload_failed';
  if (result.ok === false) return 'failed';
  if (result.applied === false) {
    if (pendingReasonOf(result.pendingApply) === 'nginx_stopped' || result.nginxRunning === false) {
      return 'nginx_stopped';
    }
    if (result.code === 'service_unreachable'
      || pendingReasonOf(result.pendingApply) === 'service_unreachable'
      || result.pendingApply) {
      return 'reload_failed';
    }
    return 'nginx_stopped';
  }
  return 'applied';
}

function reloadFailureText(result) {
  const raw = typeof result?.error === 'string' ? result.error
    : (typeof result?.applyError === 'string' ? result.applyError : '');
  if (/^Saved, but nginx did not take it/.test(raw)) return raw;
  if (raw) return `Saved, but nginx did not take it — reload failed: ${raw}`;
  const detail = String(result?.output ?? '').trim() || 'nginx reload failed';
  return `Saved, but nginx did not take it — reload failed: ${detail}`;
}

function applyFailureMessage(result) {
  const raw = typeof result?.error === 'string' && result.error
    ? result.error
    : 'nginx config test failed';
  if (/^nginx -t failed:/.test(raw)) return raw;
  if (result?.testFailed || /nginx rejected/i.test(raw)) return `nginx -t failed: ${raw}`;
  return raw;
}

function warningsOf(result) {
  return Array.isArray(result?.warnings) ? result.warnings : [];
}

/**
 * Emits the shared D.9 outcome for add/edit/rewrite/toggle/delete:
 * applied → "Applied — nginx reloaded"; stopped → saved-not-running (exit 0);
 * reload failed → exact error + pending note (exit 1, state saved);
 * test failure → "nginx -t failed: …" + restored note (exit 1).
 */
function emitApplyOutcome(kind, result, {
  io, action, domain, extra = {}, appliedLine, savedLine, backupLines = [], recordOnReloadFailed = false,
}) {
  const warnings = warningsOf(result);
  if (kind === 'applied') {
    const payload = {
      ok: true,
      action,
      domain,
      ...extra,
      saved: result?.saved !== false,
      applied: true,
      reloaded: result?.reloaded !== false,
      pendingApply: result?.pendingApply ?? null,
      warnings,
    };
    return {
      code: emit(io, 0, payload, [appliedLine, ...backupLines]),
      recorded: true,
    };
  }

  if (kind === 'nginx_stopped') {
    const pending = result?.pendingApply ?? { reason: 'nginx_stopped' };
    const payload = {
      ok: true,
      action,
      domain,
      ...extra,
      saved: true,
      applied: false,
      reloaded: false,
      pendingApply: pending,
      warnings,
    };
    return {
      code: emit(io, 0, payload, [
        savedLine,
        'Saved; nginx is not running, it will use this when it starts.',
        ...backupLines,
      ]),
      recorded: true,
    };
  }

  if (kind === 'reload_failed') {
    const pending = result?.pendingApply ?? { reason: 'reload_failed' };
    const message = reloadFailureText(result);
    const failed = fail(io, message, {
      action,
      domain,
      ...extra,
      code: 'reload_failed',
      saved: true,
      applied: false,
      reloaded: false,
      pendingApply: pending,
      output: result?.output ?? '',
      warnings,
      ...(result?.restored !== undefined ? { restored: result.restored === true } : {}),
    }, pendingNoteLines(pending));
    return {
      code: failed.code,
      recorded: recordOnReloadFailed,
    };
  }

  const message = applyFailureMessage(result);
  const restored = result?.restored === true;
  const failed = fail(io, message, {
    action,
    domain,
    ...extra,
    code: result?.code ?? 'apply_failed',
    saved: false,
    applied: false,
    reloaded: false,
    restored,
    output: result?.output ?? '',
    warnings,
  }, restored ? ['(previous config restored)'] : []);
  return { code: failed.code, recorded: false };
}

// ─── list ───────────────────────────────────────────────────────────────────

function printDomainLine(io, d) {
  const ssl = d.ssl?.enabled ? 'HTTPS' : 'HTTP';
  const enabled = d.enabled === false ? 'disabled' : (d.wildcard ? 'wildcard' : 'active');
  const cert = d.daysLeft === null || d.daysLeft === undefined ? '—' : `${d.daysLeft}d`;
  const backend = /^https?:\/\//i.test(d.backendHost || '')
    ? d.backendHost.replace(/^https?:\/\//i, '')
    : `${d.backendHost || '127.0.0.1'}:${d.port}`;
  io.line(`  ${String(d.name).padEnd(32)} ${String(backend).padEnd(24)} `
    + `${String((d.upstreamType || 'http')).toUpperCase().padEnd(5)} ${ssl.padEnd(5)} `
    + `${enabled.padEnd(9)} ${cert}`);
}

async function listDomains(opts, d, io) {
  const domains = d.getDomains();
  const enriched = await Promise.all((domains ?? []).map(async (domain) => {
    let expiry = null;
    let daysLeft = null;
    try {
      const info = await d.getCertExpiry(domain.name);
      expiry = info?.expiry ? new Date(info.expiry).toISOString() : null;
      daysLeft = info?.daysLeft ?? null;
    } catch { /* certificate status is decoration; the list still renders */ }

    // D.10: the warning comes from the REAL nginx file, never from stored
    // settings, which may still hold stale backslashes.
    let sslPathWarning = false;
    try {
      sslPathWarning = Boolean(await d.domainConfHasBackslashPaths(domain));
    } catch { sslPathWarning = false; }

    // D.4: a managed file that differs from the stored settings.
    let matchesSettings = true;
    try {
      const verdict = d.confStatusForDomain(domain);
      if (verdict && typeof verdict === 'object' && verdict.matchesSettings === false) {
        matchesSettings = false;
      }
    } catch { matchesSettings = true; }

    return { ...domain, certExpiry: expiry, daysLeft, sslPathWarning, matchesSettings };
  }));
  if (io.json) {
    return emit(io, 0, { ok: true, domains: enriched });
  }
  if (enriched.length === 0) {
    io.line('No domains configured yet.');
    return 0;
  }
  io.line('  Domain                           Backend                  Type  SSL   Status    Cert');
  for (const domain of enriched) {
    printDomainLine(io, domain);
    if (domain.sslPathWarning) {
      io.line(`    ⚠ nginx file has backslash certificate paths — save the domain to rewrite it with forward slashes`);
    }
    if (domain.matchesSettings === false) {
      io.line(`    ⚠ nginx file does not match settings — ezz domains rewrite ${domain.name}`);
    }
  }
  return 0;
}

// ─── add / edit prompts ─────────────────────────────────────────────────────

async function promptDomainFields({ d, deps, existing = null }) {
  const questions = [];
  if (!existing) {
    questions.push({
      type: 'input', name: 'name',
      message: 'Domain name:',
      validate: (value) => (String(value ?? '').trim() ? true : 'Required'),
    });
  }
  questions.push(
    { type: 'input', name: 'backendHost', message: 'Backend host or full URL:', default: existing?.backendHost || '127.0.0.1' },
    { type: 'number', name: 'port', message: 'Backend port:', default: existing?.port ?? 3000 },
    { type: 'list', name: 'upstreamType', message: 'Upstream type:', choices: ['http', 'https', 'ws'], default: existing?.upstreamType || 'http' },
    { type: 'confirm', name: 'www', message: 'Include www subdomain?', default: existing?.www === true },
    { type: 'confirm', name: 'behindCloudflare', message: 'Behind Cloudflare (trust CF-Connecting-IP)?', default: existing?.behindCloudflare === true },
    { type: 'confirm', name: 'sslEnabled', message: 'Enable SSL?', default: existing?.ssl?.enabled === true },
  );
  const answers = await promptWith(deps, questions);
  const name = String(existing?.name ?? answers.name ?? '').trim();

  const ssl = { ...(existing?.ssl ?? {}), enabled: Boolean(answers.sslEnabled) };
  if (ssl.enabled) {
    const config = d.loadConfig() ?? {};
    const platform = d.isWindows ? 'win32' : 'linux';
    const suggested = d.getDefaultCertPaths?.(name, platform, config.sslDir) ?? { certPath: '', keyPath: '' };
    const sslAnswers = await promptWith(deps, [
      { type: 'input', name: 'certPath', message: 'SSL cert path:', default: existing?.ssl?.certPath || suggested.certPath },
      { type: 'input', name: 'keyPath', message: 'SSL key path:', default: existing?.ssl?.keyPath || suggested.keyPath },
      { type: 'confirm', name: 'redirect', message: 'HTTP → HTTPS redirect?', default: existing?.ssl?.redirect !== false },
      { type: 'confirm', name: 'hsts', message: 'Enable HSTS?', default: existing?.ssl?.hsts === true },
    ]);
    Object.assign(ssl, sslAnswers, { enabled: true });
  }
  return { answers, name, ssl };
}

function certMissingFailure(io, missing, d) {
  const hint = d.CERT_MISSING_HINT;
  const extra = {
    code: 'cert_missing',
    certPath: missing.certPath,
    keyPath: missing.keyPath,
    hint,
  };
  if (io.json) return fail(io, 'cert_missing', extra);
  return fail(io, 'cert_missing', extra, [
    hint ?? 'Create the certificate first, or turn SSL off for this domain.',
    `  cert: ${missing.certPath}`,
    `  key:  ${missing.keyPath}`,
  ]);
}

async function applyTrial(d, domain, overwrite) {
  try {
    const applied = await d.writeConfWithTest(domain, { overwrite });
    return { applied };
  } catch (error) {
    if (error?.code === 'hand_edited') return { handEdited: error };
    throw error;
  }
}

// ─── add ────────────────────────────────────────────────────────────────────

async function addDomain(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const args = opts.args ?? [];
  const yes = hasFlag(flags, 'yes');
  const interactive = isInteractive(deps);

  if (!interactive && typeof deps.prompt !== 'function') {
    const f = fail(io, '`ezz domains add` is interactive: run it in a terminal.');
    return f.code;
  }

  let fields;
  try {
    fields = await promptDomainFields({ d, deps, existing: null });
  } catch (error) {
    if (error?.name === 'ExitPromptError') return 0;
    throw error;
  }
  if (args[0]) fields.name = String(args[0]).trim();

  const { answers, name, ssl } = fields;
  const created = d.createDomain({
    name,
    port: answers.port,
    backendHost: answers.backendHost,
    upstreamType: answers.upstreamType,
    www: answers.www,
    behindCloudflare: answers.behindCloudflare === true,
    enabled: true,
    ssl,
  });
  const domain = typeof d.normalizeDomainCertPaths === 'function'
    ? d.normalizeDomainCertPaths(created)
    : created;

  const invalid = d.nginxDomainError(domain);
  if (invalid) return fail(io, invalid).code;

  const result = await d.withCertificateLifecycleLock(async () => {
    if (d.findDomain(name)) return { ok: false, error: `Domain already exists: ${name}`, status: 'exists' };
    const missing = await d.missingCertFiles(domain);
    if (missing) return { ok: false, missing };
    const applied = await d.writeConfWithTest(domain);
    if (!applied.ok) {
      return {
        ok: false,
        applied,
        reloadFailed: applied.code === 'reload_failed',
      };
    }
    const domains = d.getDomains();
    domains.push(domain);
    d.saveDomains(domains);
    return { ok: true, domain, applied };
  });

  if (!result.ok) {
    if (result.status === 'exists') return fail(io, result.error).code;
    if (result.missing) return certMissingFailure(io, result.missing, d).code;
    const applied = result.applied ?? {};
    const kind = result.reloadFailed ? 'reload_failed' : classifyApply(applied);
    const emitted = emitApplyOutcome(kind, applied, {
      io,
      action: 'add',
      domain: name,
      extra: {
        configFile: applied.confPath ?? domain.configFile ?? null,
        backupId: applied.backupId ?? null,
      },
      appliedLine: `Added domain "${name}". Applied — nginx reloaded`,
      savedLine: `Added domain "${name}".`,
      backupLines: applied.backupId ? [`Backup: ${applied.backupId}`] : [],
    });
    return emitted.code;
  }

  const applied = result.applied;
  const kind = classifyApply(applied);
  const emitted = emitApplyOutcome(kind, applied, {
    io,
    action: 'add',
    domain: domain.name,
    extra: {
      configFile: applied.confPath ?? domain.configFile ?? null,
      backupId: applied.backupId ?? null,
    },
    appliedLine: `Added domain "${domain.name}". Applied — nginx reloaded`,
    savedLine: `Added domain "${domain.name}".`,
    backupLines: applied.backupId ? [`Backup: ${applied.backupId}`] : [],
  });
  if (emitted.recorded) recordAction(deps, 'domains.add', domain.name);
  return emitted.code;
}

// ─── edit ───────────────────────────────────────────────────────────────────

async function editDomain(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const args = opts.args ?? [];
  const yes = hasFlag(flags, 'yes');
  let name = args[0];
  if (!name) {
    if (!isInteractive(deps) && typeof deps.prompt !== 'function') {
      return fail(io, 'Name the domain to edit: ezz domains edit <name>').code;
    }
    const domains = d.getDomains();
    if (!domains || domains.length === 0) return fail(io, 'No domains to edit.').code;
    name = await askList('Select domain to edit:', domains.map((item) => item.name), { deps });
  }
  const existing = d.findDomain(name);
  if (!existing) return fail(io, `Domain not found: ${name}`).code;

  if (!isInteractive(deps) && typeof deps.prompt !== 'function') {
    return fail(io, '`ezz domains edit` is interactive: run it in a terminal.').code;
  }

  let fields;
  try {
    fields = await promptDomainFields({ d, deps, existing });
  } catch (error) {
    if (error?.name === 'ExitPromptError') return 0;
    throw error;
  }
  const { answers, ssl } = fields;
  const built = {
    ...existing,
    backendHost: answers.backendHost,
    port: Number(answers.port),
    upstreamType: answers.upstreamType,
    www: answers.www === true,
    behindCloudflare: answers.behindCloudflare === true,
    ssl: { ...existing.ssl, ...ssl, enabled: Boolean(answers.sslEnabled) },
    updatedAt: new Date().toISOString(),
  };
  const updated = typeof d.normalizeDomainCertPaths === 'function'
    ? d.normalizeDomainCertPaths(built)
    : built;
  const invalid = d.nginxDomainError(updated);
  if (invalid) return fail(io, invalid).code;

  const outcome = await d.withCertificateLifecycleLock(async () => {
    const current = d.findDomain(name) ?? existing;
    const missing = await d.missingCertFiles(updated);
    if (missing) return { ok: false, missing };

    let overwrite = hasFlag(flags, 'overwrite');
    let trial = await applyTrial(d, updated, overwrite);
    if (trial.handEdited) {
      if (overwrite || yes || !isInteractive(deps) || io.json || typeof deps.prompt !== 'function') {
        return {
          ok: false,
          handEdited: trial.handEdited,
          refusal: true,
        };
      }
      const ok = await askConfirm(
        'The nginx config for this domain was edited by hand. Overwrite it with the generated config? '
        + 'The manual version is kept as a backup.',
        { defaultValue: false, yes: false, deps },
      );
      if (!ok) return { ok: false, cancelled: true };
      overwrite = true;
      trial = await applyTrial(d, updated, true);
      if (trial.handEdited) return { ok: false, handEdited: trial.handEdited, refusal: true };
    }
    if (!trial.applied?.ok) {
      if (trial.applied?.code === 'reload_failed') {
        return { ok: false, applied: trial.applied, reloadFailed: true };
      }
      return {
        ok: false,
        applied: trial.applied,
        applyError: applyErrorResponse(trial.applied ?? {}, d.isWindows),
      };
    }
    const domains = d.getDomains();
    const idx = domains.findIndex((item) => item.name === name);
    if (idx === -1) return { ok: false, error: `Domain not found: ${name}` };
    domains[idx] = updated;
    d.saveDomains(domains);
    return { ok: true, applied: trial.applied, current };
  });

  if (!outcome.ok) {
    if (outcome.cancelled) return fail(io, 'Cancelled; the manual nginx config was kept. Nothing was changed.').code;
    if (outcome.handEdited) {
      const message = `${outcome.handEdited.message} Re-run with --overwrite to keep the manual version as a backup and write the generated config.`;
      return fail(io, message, { code: 'hand_edited' }).code;
    }
    if (outcome.missing) return certMissingFailure(io, outcome.missing, d).code;
    if (outcome.reloadFailed) {
      const applied = outcome.applied ?? {};
      const emitted = emitApplyOutcome('reload_failed', applied, {
        io,
        action: 'edit',
        domain: name,
        extra: {
          backupId: applied.backupId ?? null,
          overwritten: hasFlag(flags, 'overwrite') || applied.backupId != null,
        },
        appliedLine: `Updated domain "${name}". Applied — nginx reloaded`,
        savedLine: `Updated domain "${name}".`,
      });
      return emitted.code;
    }
    if (outcome.applyError) {
      const { error, details, output } = outcome.applyError;
      const appliedResult = outcome.applied ?? {};
      return fail(io, error, {
        action: 'edit',
        domain: name,
        code: appliedResult.code ?? 'apply_failed',
        saved: false,
        applied: false,
        reloaded: false,
        restored: appliedResult.restored === true,
        output,
        ...(details ? { details } : {}),
        warnings: warningsOf(appliedResult),
      }, appliedResult.restored === true ? ['(previous config restored)'] : []).code;
    }
    return fail(io, outcome.error ?? 'Could not update the domain.').code;
  }

  const applied = outcome.applied;
  const backupId = applied.backupId ?? null;
  const kind = classifyApply(applied);
  const emitted = emitApplyOutcome(kind, applied, {
    io,
    action: 'edit',
    domain: name,
    extra: {
      backupId,
      overwritten: hasFlag(flags, 'overwrite') || backupId != null,
    },
    appliedLine: `Updated domain "${name}". Applied — nginx reloaded`,
    savedLine: `Updated domain "${name}".`,
    backupLines: backupId ? [`Backup: ${backupId}`] : [],
  });
  if (emitted.recorded) recordAction(deps, 'domains.edit', name);
  return emitted.code;
}

// ─── rewrite ────────────────────────────────────────────────────────────────

async function rewriteDomain(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const args = opts.args ?? [];
  let name = args[0];
  if (!name) {
    if (!isInteractive(deps) && typeof deps.prompt !== 'function') {
      return fail(io, 'Name the domain to rewrite: ezz domains rewrite <name>').code;
    }
    const domains = d.getDomains();
    if (!domains || domains.length === 0) return fail(io, 'No domains to rewrite.').code;
    name = await askList('Select domain to rewrite:', domains.map((item) => item.name), { deps });
  }

  let result;
  try {
    result = await d.rewriteDomainConfig(name, { overwrite: hasFlag(flags, 'overwrite') });
  } catch (error) {
    if (error?.code === 'hand_edited') {
      const message = `${error.message} Re-run with --overwrite to keep the manual version as a backup and write the generated config.`;
      return fail(io, message, { action: 'rewrite', domain: name, code: 'hand_edited' }).code;
    }
    return fail(io, error?.message ?? String(error), { action: 'rewrite', domain: name }).code;
  }

  const kind = classifyApply(result);
  const extra = {
    backupId: result?.backupId ?? null,
    ...(result?.diff !== undefined ? { diff: result.diff ?? null } : {}),
  };
  if (kind === 'failed') {
    return fail(io, result?.error ?? 'Could not rewrite the nginx config.', {
      action: 'rewrite',
      domain: name,
      ...extra,
      code: result?.code ?? 'rewrite_failed',
      saved: false,
      applied: false,
      reloaded: false,
      restored: result?.restored === true,
      output: result?.output ?? '',
      warnings: warningsOf(result),
    }, result?.restored === true ? ['(previous config restored)'] : []).code;
  }
  const emitted = emitApplyOutcome(kind, result, {
    io,
    action: 'rewrite',
    domain: name,
    extra,
    appliedLine: `Rewrote domain "${name}" from settings. Applied — nginx reloaded`,
    savedLine: `Rewrote domain "${name}" from settings.`,
    backupLines: result?.backupId ? [`Backup: ${result.backupId}`] : [],
  });
  if (emitted.recorded) recordAction(deps, 'domains.rewrite', name);
  return emitted.code;
}

// ─── enable / disable ───────────────────────────────────────────────────────

async function toggleDomain(opts, d, io, action) {
  const deps = opts.deps ?? {};
  const args = opts.args ?? [];
  let name = args[0];
  if (!name) {
    if (!isInteractive(deps) && typeof deps.prompt !== 'function') {
      return fail(io, `Name the domain to ${action}: ezz domains ${action} <name>`).code;
    }
    const domains = d.getDomains();
    if (!domains || domains.length === 0) return fail(io, 'No domains configured.').code;
    name = await askList(`Select domain to ${action}:`, domains.map((item) => item.name), { deps });
  }

  const existing = d.findDomain(name);
  if (!existing) return fail(io, `Domain not found: ${name}`).code;
  if (!existing.configFile) return fail(io, 'Domain has no config file path stored').code;

  const currentlyEnabled = existing.enabled !== false;
  const wantEnabled = action === 'enable';
  if (currentlyEnabled === wantEnabled) {
    const payload = { ok: true, action, domain: name, enabled: wantEnabled, unchanged: true };
    return emit(io, 0, payload, [`Domain "${name}" is already ${wantEnabled ? 'enabled' : 'disabled'}.`]);
  }

  const result = await silenceConsole(() => d.handleHubDomainCommand({ action: 'toggle', name }));
  if (!result?.ok) {
    const message = result?.error?.includes('not found')
      ? `Domain not found: ${name}`
      : (result?.error ?? `Could not ${action} the domain.`);
    return fail(io, message, result ?? {}).code;
  }
  const kind = classifyApply(result);
  const extra = { enabled: result.enabled ?? wantEnabled };
  const emitted = emitApplyOutcome(kind, result, {
    io,
    action,
    domain: name,
    extra,
    appliedLine: `Domain "${name}" ${wantEnabled ? 'enabled' : 'disabled'}. Applied — nginx reloaded`,
    savedLine: `Domain "${name}" ${wantEnabled ? 'enabled' : 'disabled'}.`,
    recordOnReloadFailed: true,
  });
  if (emitted.recorded) recordAction(deps, `domains.${action}`, name);
  return emitted.code;
}

// ─── delete ─────────────────────────────────────────────────────────────────

async function deleteDomain(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const args = opts.args ?? [];
  const yes = hasFlag(flags, 'yes');
  let name = args[0];
  if (!name) {
    if (!isInteractive(deps) && typeof deps.prompt !== 'function') {
      return fail(io, 'Name the domain to delete: ezz domains delete <name>').code;
    }
    const domains = d.getDomains();
    if (!domains || domains.length === 0) return fail(io, 'No domains to delete.').code;
    name = await askList('Select domain to delete:', domains.map((item) => item.name), { deps });
  }
  const existing = d.findDomain(name);
  if (!existing) return fail(io, `Domain not found: ${name}`).code;

  const confirmed = await askConfirm(
    `Delete domain "${name}" and its nginx configuration?`,
    { defaultValue: false, yes, deps },
  );
  if (confirmed !== true) {
    return fail(io, confirmed === null ? 'Cancelled.' : 'Deletion cancelled; nothing was changed.').code;
  }

  const result = await silenceConsole(() => d.handleHubDomainCommand({ action: 'delete', name }));
  if (!result?.ok) {
    const message = result?.error?.includes('not found')
      ? `Domain not found: ${name}`
      : (result?.error ?? 'Failed to delete the domain.');
    return fail(io, message, {
      ...(result ?? {}),
      action: 'delete',
      domain: name,
      code: result?.code ?? 'delete_failed',
      restored: result?.restored === true,
    }, result?.restored === true ? ['(previous config restored)'] : []).code;
  }

  const kind = classifyApply(result);
  const extra = {
    deleted: result.domain ?? name,
    ...(result.directory !== undefined ? { directory: result.directory ?? null } : {}),
    ...(Array.isArray(result.changedDomains) ? { changedDomains: result.changedDomains } : {}),
  };
  const emitted = emitApplyOutcome(kind, result, {
    io,
    action: 'delete',
    domain: name,
    extra,
    appliedLine: `Domain "${name}" deleted. Applied — nginx reloaded`,
    savedLine: `Domain "${name}" deleted.`,
    recordOnReloadFailed: true,
  });
  if (emitted.recorded) recordAction(deps, 'domains.delete', name);
  return emitted.code;
}

export async function domainsCommand(action, args = [], opts = {}) {
  const d = defaults(opts.deps ?? {});
  const io = makeIo(opts);
  const flags = opts.flags ?? new Set();
  const yes = hasFlag(flags, 'yes');
  const writeActions = new Set(['add', 'edit', 'enable', 'disable', 'delete', 'rewrite']);

  if (!COMMAND_ACTIONS.domains.includes(action)) {
    const f = fail(io, `Unknown domains action: ${action}`, {}, [
      'Available: list, add, edit <name>, enable <name>, disable <name>, delete <name>, rewrite <name>',
    ]);
    return f.code;
  }

  if (writeActions.has(action)) {
    const gateCode = await gateWriteCommand({
      command: 'domains',
      action,
      args,
      argv: opts.argv,
      yes,
      json: io.json,
      what: `\`ezz domains ${action}${args[0] ? ` ${args[0]}` : ''}\``,
      deps: d,
    });
    if (gateCode !== null) return gateCode;
  }

  try {
    switch (action) {
      case 'list': return await listDomains(opts, d, io);
      case 'add': return await addDomain({ ...opts, args, flags, deps: opts.deps ?? {} }, d, io);
      case 'edit': return await editDomain({ ...opts, args, flags, deps: opts.deps ?? {} }, d, io);
      case 'enable':
      case 'disable':
        return await toggleDomain({ ...opts, args, flags, deps: opts.deps ?? {} }, d, io, action);
      case 'delete': return await deleteDomain({ ...opts, args, flags, deps: opts.deps ?? {} }, d, io);
      case 'rewrite': return await rewriteDomain({ ...opts, args, flags, deps: opts.deps ?? {} }, d, io);
      default: return 1;
    }
  } catch (error) {
    const f = fail(io, error?.message ?? String(error));
    return f.code;
  }
}

export { optionValue };
