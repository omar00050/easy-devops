/**
 * cli/commands/domains.js
 *
 * `ezz domains list | add | edit <name> | enable <name> | disable <name> | delete <name>`
 *
 * Every call goes through the shared core modules the dashboard uses:
 * domains-db, nginx-apply.writeConfWithTest, cert-usage and nginx-service.
 * No command here writes or renames an nginx file directly.
 */

import * as domainsDb from '../../core/domains-db.js';
import * as nginxApply from '../../core/nginx-apply.js';
import * as certUsage from '../../core/cert-usage.js';
import { nginxDomainError } from '../../core/nginx-fields.js';
import { loadConfig } from '../../core/config.js';
import { getCertExpiry } from '../../core/cert-reader.js';
import { getDefaultCertPaths } from '../../core/nginx-conf-generator.js';
import { isWindows as platformIsWindows } from '../../core/platform.js';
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
    return { ...domain, certExpiry: expiry, daysLeft };
  }));
  if (io.json) {
    return emit(io, 0, { ok: true, domains: enriched });
  }
  if (enriched.length === 0) {
    io.line('No domains configured yet.');
    return 0;
  }
  io.line('  Domain                           Backend                  Type  SSL   Status    Cert');
  for (const domain of enriched) printDomainLine(io, domain);
  return 0;
}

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
  const domain = d.createDomain({
    name,
    port: answers.port,
    backendHost: answers.backendHost,
    upstreamType: answers.upstreamType,
    www: answers.www,
    behindCloudflare: answers.behindCloudflare === true,
    enabled: true,
    ssl,
  });

  const invalid = d.nginxDomainError(domain);
  if (invalid) return fail(io, invalid).code;

  const result = await d.withCertificateLifecycleLock(async () => {
    if (d.findDomain(name)) return { ok: false, error: `Domain already exists: ${name}`, status: 'exists' };
    const missing = await d.missingCertFiles(domain);
    if (missing) return { ok: false, missing };
    const applied = await d.writeConfWithTest(domain);
    if (!applied.ok) return { ok: false, applyError: applyErrorResponse(applied, d.isWindows) };
    const domains = d.getDomains();
    domains.push(domain);
    d.saveDomains(domains);
    return { ok: true, domain, applied };
  });

  if (!result.ok) {
    if (result.status === 'exists') return fail(io, result.error).code;
    if (result.missing) return certMissingFailure(io, result.missing, d).code;
    const { error, details, output } = result.applyError;
    return fail(io, error, { details, output }).code;
  }

  recordAction(deps, 'domains.add', domain.name);
  const payload = { ok: true, action: 'add', domain: domain.name, configFile: result.applied.confPath ?? domain.configFile ?? null };
  return emit(io, 0, payload, [
    `Added domain "${domain.name}".`,
    ...(result.applied.backupId ? [`Backup: ${result.applied.backupId}`] : []),
  ]);
}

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
  const updated = {
    ...existing,
    backendHost: answers.backendHost,
    port: Number(answers.port),
    upstreamType: answers.upstreamType,
    www: answers.www === true,
    behindCloudflare: answers.behindCloudflare === true,
    ssl: { ...existing.ssl, ...ssl, enabled: Boolean(answers.sslEnabled) },
    updatedAt: new Date().toISOString(),
  };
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
      return { ok: false, applyError: applyErrorResponse(trial.applied ?? {}, d.isWindows) };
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
    if (outcome.applyError) {
      const { error, details, output } = outcome.applyError;
      return fail(io, error, { details, output }).code;
    }
    return fail(io, outcome.error ?? 'Could not update the domain.').code;
  }

  recordAction(deps, 'domains.edit', name);
  const payload = {
    ok: true,
    action: 'edit',
    domain: name,
    backupId: outcome.applied.backupId ?? null,
    overwritten: hasFlag(flags, 'overwrite') || outcome.applied.backupId != null,
  };
  return emit(io, 0, payload, [`Updated domain "${name}".${outcome.applied.backupId ? ` Backup: ${outcome.applied.backupId}` : ''}`]);
}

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
  recordAction(deps, `domains.${action}`, name);
  const payload = { ok: true, action, domain: name, enabled: wantEnabled };
  return emit(io, 0, payload, [`Domain "${name}" ${wantEnabled ? 'enabled' : 'disabled'}.`]);
}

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
    return fail(io, message, result ?? {}).code;
  }
  recordAction(deps, 'domains.delete', name);
  const payload = { ok: true, action: 'delete', domain: name, deleted: name };
  return emit(io, 0, payload, [`Domain "${name}" deleted.`]);
}

export async function domainsCommand(action, args = [], opts = {}) {
  const d = defaults(opts.deps ?? {});
  const io = makeIo(opts);
  const flags = opts.flags ?? new Set();
  const yes = hasFlag(flags, 'yes');
  const writeActions = new Set(['add', 'edit', 'enable', 'disable', 'delete']);

  if (!['list', 'add', 'edit', 'enable', 'disable', 'delete'].includes(action)) {
    const f = fail(io, `Unknown domains action: ${action}`, {}, [
      'Available: list, add, edit <name>, enable <name>, disable <name>, delete <name>',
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
      default: return 1;
    }
  } catch (error) {
    const f = fail(io, error?.message ?? String(error));
    return f.code;
  }
}

export { optionValue };
