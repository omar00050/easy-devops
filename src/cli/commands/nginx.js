/**
 * cli/commands/nginx.js
 *
 * `ezz nginx status | start | stop | restart | reload | test |
 *  reject-unknown on|off | owner-fix [--confirm] |
 *  startup-cleanup [--confirm] | secure-dir [--confirm] | conflicts [resolve <name> <file> [--confirm]]`
 * plus the config-backup pair `ezz nginx config backups <file>` and
 * `ezz nginx config restore <file> <id>`.
 *
 * Every operation calls core/nginx-service.js, core/nginx-catchall.js,
 * core/nginx-owner.js, core/nginx-conflicts.js or core/nginx-pending.js — the
 * same functions the dashboard and the Hub use. No platform command is built
 * here, so Part B service routing applies everywhere.
 */

import * as nginxService from '../../core/nginx-service.js';
import * as nginxCatchAll from '../../core/nginx-catchall.js';
import * as nginxConflicts from '../../core/nginx-conflicts.js';
import {
  readPendingApply, clearPendingApply,
} from '../../core/nginx-pending.js';
import { requireElevation as defaultRequireElevation } from '../elevation.js';
import { COMMAND_ACTIONS } from '../commandRegistry.js';
import {
  hasFlag, makeIo, emit, fail, isInteractive, askConfirm, askExplicitConfirm,
  recordAction, gateWriteCommand,
} from './shared.js';

let ownerModulePromise = null;
function loadOwnerModule() {
  ownerModulePromise = ownerModulePromise ?? import('../../core/nginx-owner.js');
  return ownerModulePromise;
}

async function ownerDeps(d) {
  if (typeof d.detectOwner === 'function'
    && typeof d.ownerText === 'function'
    && typeof d.fixOwner === 'function'
    && typeof d.cleanupStartup === 'function') {
    return d;
  }
  let mod = {};
  try { mod = await loadOwnerModule(); } catch { mod = {}; }
  return {
    ...d,
    detectOwner: d.detectOwner ?? mod.detectNginxOwner,
    ownerText: d.ownerText ?? mod.nginxOwnerStatusText,
    fixOwner: d.fixOwner ?? mod.fixNginxOwner,
    cleanupStartup: d.cleanupStartup ?? mod.cleanupNginxStartup,
  };
}

function defaults(deps = {}) {
  return {
    getStatus: nginxService.getStatus,
    start: nginxService.start,
    stop: nginxService.stop,
    restart: nginxService.restart,
    reload: nginxService.reload,
    test: nginxService.test,
    listConfigBackups: nginxService.listConfigBackups,
    restoreConfigBackup: nginxService.restoreConfigBackup,
    catchAllStatus: nginxCatchAll.catchAllStatus,
    enableCatchAll: nginxCatchAll.enableCatchAll,
    disableCatchAll: nginxCatchAll.disableCatchAll,
    readPending: readPendingApply,
    clearPending: clearPendingApply,
    listConflicts: nginxConflicts.listServerNameConflicts,
    moveConflict: nginxConflicts.moveLegacyConflict,
    requireElevation: defaultRequireElevation,
    ...deps,
  };
}

// ─── Shared result helpers ──────────────────────────────────────────────────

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

function isOkResult(result) {
  return result?.success === true || result?.ok === true;
}

function resultErrorText(result, fallback) {
  const pick = (value) => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') return value.message ?? value.cause ?? '';
    return '';
  };
  let text = pick(result?.error) || pick(result?.applyError) || pick(result?.message) || pick(result?.output);
  if (!text) text = fallback;
  if (result?.fix && typeof result.fix === 'string' && !String(text).includes(result.fix)) {
    text = `${text}\n${result.fix}`;
  }
  return String(text);
}

/**
 * 'applied' | 'nginx_stopped' | 'reload_failed' | 'failed' for a D.9 apply result.
 * A legacy success without `applied` reads as applied: before D.9 an `ok:true`
 * only came back after the test and reload had both succeeded.
 */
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

function reloadFailedText(result) {
  const raw = typeof result?.error === 'string' ? result.error
    : (typeof result?.applyError === 'string' ? result.applyError : '');
  if (/^Saved, but nginx did not take it/.test(raw)) return raw;
  if (raw) return `Saved, but nginx did not take it — reload failed: ${raw}`;
  const detail = String(result?.output ?? '').trim() || result?.fix || 'nginx reload failed';
  return `Saved, but nginx did not take it — reload failed: ${detail}`;
}

function warningLines(warnings) {
  const list = Array.isArray(warnings) ? warnings.filter((w) => typeof w === 'string' && w.trim()) : [];
  if (list.length === 0) return [];
  return [
    `nginx accepted the configuration with ${list.length} warning${list.length === 1 ? '' : 's'}:`,
    ...list.map((warning) => `  ${warning}`),
  ];
}

// ─── Owner lines ────────────────────────────────────────────────────────────

function ownerTextFor(od, owner) {
  if (!owner || owner.supported === false) return '';
  if (typeof od.ownerText === 'function') {
    try {
      const text = od.ownerText(owner);
      if (typeof text === 'string' && text.trim()) return text.trim();
    } catch { /* fall back below */ }
  }
  if (typeof owner.text === 'string' && owner.text.trim()) return owner.text.trim();
  if (owner.owner) {
    return `Nginx owner: ${owner.ownerName ?? owner.owner}${owner.owner === 'service' ? '' : ' (not the service)'}`;
  }
  return '';
}

function ownerLines(od, owner) {
  if (!owner || owner.supported === false) return [];
  const text = ownerTextFor(od, owner);
  const lines = text
    ? text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
  if (!text.includes('Nginx startup entry:')) {
    const entries = Array.isArray(owner.startupEntries) ? owner.startupEntries : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const label = entry.name ?? entry.file ?? entry.path ?? '(unknown)';
      lines.push(`Nginx startup entry: ${entry.kind ?? 'entry'} ${label}`);
    }
  }
  return lines;
}

async function readOwnerDetails(d) {
  const od = await ownerDeps(d);
  let owner = null;
  try {
    if (typeof od.detectOwner === 'function') owner = await od.detectOwner({});
  } catch { owner = null; }
  return { od, owner };
}

function requireOwnerFunction(od, d, name) {
  if (typeof od?.[name] === 'function') return od[name];
  if (typeof d?.[name] === 'function') return d[name];
  return null;
}

// ─── Elevation for owner-fix / startup-cleanup ──────────────────────────────

async function handleElevation(result, {
  command, args, what, action, opts, d, io, deps,
}) {
  if (isInteractive(deps) && typeof d.requireElevation === 'function') {
    const gate = await d.requireElevation({
      args,
      what,
      // --yes never answers this: the action itself needs --confirm or the
      // explicit prompt, and elevation is a separate Administrator question.
      yes: false,
      deps: deps.elevationDeps ?? {},
    });
    if (gate?.proceed === true) return { rerun: true };
    return { handled: true, code: gate?.code ?? 1 };
  }
  const fix = result?.fix
    ?? `Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ${command}`;
  const failed = fail(
    io,
    result?.error ?? result?.message ?? result?.reason
      ?? `This action needs an Administrator PowerShell: ${command}`,
    {
      code: 'elevation_required',
      needsElevation: true,
      action,
      command,
      shell: 'Administrator PowerShell',
      fix,
    },
    [
      'Run this from an Administrator PowerShell:',
      `  ${command}`,
    ],
  );
  return { handled: true, code: failed.code };
}

// ─── status ─────────────────────────────────────────────────────────────────

async function showStatus(d, io) {
  const status = await d.getStatus();
  let pending;
  try { pending = typeof d.readPending === 'function' ? d.readPending() : { pending: false }; } catch { pending = { pending: false }; }
  if (!pending || typeof pending !== 'object') pending = { pending: false };

  const { od, owner } = await readOwnerDetails(d);
  const ownerText = ownerTextFor(od, owner);
  const lines = [
    `nginx: ${status?.running ? `running${status.pid ? ` (pid ${status.pid})` : ''}` : 'stopped'}`
      + `${status?.version ? `  ${status.version}` : ''}`,
  ];
  if (owner) {
    for (const line of ownerLines(od, owner)) lines.push(line);
  }
  if (pending.pending === true) lines.push(...pendingNoteLines(pending));

  const payload = {
    ok: true,
    running: Boolean(status?.running),
    version: status?.version ?? null,
    pid: status?.pid ?? null,
    owner,
    ownerText,
    pendingApply: pending,
  };
  return emit(io, 0, payload, lines);
}

// ─── start / stop / restart / reload ────────────────────────────────────────

const PAST_TENSE = { start: 'started', stop: 'stopped', restart: 'restarted', reload: 'reloaded' };

async function control(action, opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags ?? new Set();
  const yes = hasFlag(flags, 'yes');

  if (action === 'stop') {
    const confirmed = await askConfirm('Stop nginx? Sites will be unavailable until it is started again.', {
      defaultValue: false, yes, deps,
    });
    if (confirmed !== true) {
      return fail(io, confirmed === null ? 'Cancelled.' : 'Cancelled; nginx was not stopped.').code;
    }
  }

  let result;
  try {
    result = await d[action]();
  } catch (error) {
    return fail(io, error?.message ?? String(error), { action }).code;
  }
  if (!isOkResult(result)) {
    const message = resultErrorText(result, `nginx ${action} failed`);
    return fail(io, message, {
      action,
      ...(result?.code ? { code: result.code } : {}),
      output: result?.output ?? '',
      ...(result?.fix ? { fix: result.fix } : {}),
      ...(Array.isArray(result?.warnings) ? { warnings: result.warnings } : {}),
    }).code;
  }
  if (action === 'reload' && typeof d.clearPending === 'function') {
    try { await d.clearPending(); } catch { /* the reload itself succeeded */ }
  }
  recordAction(deps, `nginx.${action}`, null);
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const payload = {
    ok: true,
    action,
    output: result?.output ?? '',
    warnings,
  };
  const lines = [`Applied — nginx ${PAST_TENSE[action] ?? `${action}ed`}`];
  if (warnings.length > 0) lines.push(...warningLines(warnings));
  return emit(io, 0, payload, lines);
}

async function testConfig(d, io) {
  let result;
  try {
    result = await d.test();
  } catch (error) {
    return fail(io, error?.message ?? String(error), { action: 'test' }).code;
  }
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const output = result?.output ?? '';
  if (!isOkResult(result)) {
    const message = resultErrorText(result, 'nginx config test failed');
    return fail(io, message, {
      action: 'test',
      success: false,
      output,
      warnings,
    }, output && output !== message ? [output] : []).code;
  }
  const lines = [];
  if (warnings.length > 0) {
    if (output) lines.push(output);
    lines.push(...warningLines(warnings));
  } else {
    lines.push(output || 'nginx configuration is OK');
  }
  return emit(io, 0, {
    ok: true,
    action: 'test',
    success: true,
    output,
    warnings,
  }, lines);
}

// ─── reject-unknown ─────────────────────────────────────────────────────────

function catchAllResultFields(result, kind) {
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  return {
    output: result?.output ?? '',
    reloaded: kind === 'applied' ? (result?.reloaded !== false) : result?.reloaded === true,
    restored: result?.restored === true,
    applied: kind === 'applied',
    pendingApply: result?.pendingApply ?? null,
    warnings,
  };
}

function emitCatchAllOutcome(state, result, {
  opts, d, io, successLines = [],
}) {
  const deps = opts.deps ?? {};
  const kind = classifyApply(result);
  if (kind === 'failed') return null;

  // Nothing was there to remove (catch-all already off): the setting was
  // saved, no nginx file changed and no reload is needed.
  if (state === 'off' && result?.ok === true && result?.removed === false
    && !result?.pendingApply && result?.applied === false) {
    recordAction(deps, 'nginx.reject-unknown', state);
    const payload = {
      ok: true,
      action: 'reject-unknown',
      state,
      saved: true,
      output: result?.output ?? '',
      reloaded: false,
      restored: false,
      applied: false,
      pendingApply: null,
      warnings: Array.isArray(result?.warnings) ? result.warnings : [],
      result,
    };
    return emit(io, 0, payload, successLines);
  }

  if (kind === 'reload_failed') {
    const pending = result?.pendingApply ?? { reason: 'reload_failed' };
    const message = reloadFailedText(result);
    const fields = catchAllResultFields(result, kind);
    const failed = fail(io, message, {
      code: 'reload_failed',
      action: 'reject-unknown',
      state,
      saved: true,
      ...fields,
      pendingApply: pending,
      ...(result?.fix ? { fix: result.fix } : {}),
      result,
    }, pendingNoteLines(pending));
    return failed.code;
  }

  recordAction(deps, 'nginx.reject-unknown', state);
  const fields = catchAllResultFields(result, kind);
  if (kind === 'nginx_stopped') {
    const pending = result?.pendingApply ?? { reason: 'nginx_stopped' };
    const payload = {
      ok: true,
      action: 'reject-unknown',
      state,
      saved: true,
      ...fields,
      pendingApply: pending,
      result,
    };
    return emit(io, 0, payload, [
      ...successLines,
      'Saved; nginx is not running, it will use this when it starts.',
    ]);
  }

  const mode = result?.mode ? ` (${result.mode})` : '';
  const payload = {
    ok: true,
    action: 'reject-unknown',
    state,
    saved: true,
    ...fields,
    pendingApply: result?.pendingApply ?? null,
    result,
  };
  return emit(io, 0, payload, [
    ...successLines,
    `Applied — nginx reloaded${mode}`,
  ]);
}

async function rejectUnknown(state, opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags ?? new Set();
  const yes = hasFlag(flags, 'yes');
  if (state !== 'on' && state !== 'off') {
    return fail(io, 'Choose on or off: ezz nginx reject-unknown on|off').code;
  }

  if (state === 'off') {
    const confirmed = await askConfirm(
      'Turn off reject-unknown? Unknown domains will be answered by the default server again.',
      { defaultValue: false, yes, deps },
    );
    if (confirmed !== true) {
      return fail(io, confirmed === null ? 'Cancelled.' : 'Cancelled; reject-unknown was not changed.').code;
    }
    const result = await d.disableCatchAll();
    const handled = emitCatchAllOutcome('off', result, {
      opts, d, io, successLines: ['Reject unknown domains is off.'],
    });
    if (handled !== null) return handled;
    return fail(io, result?.error ?? 'Could not turn off reject-unknown', {
      code: result?.code ?? 'disable_failed',
      fix: result?.fix ?? null,
    }, result?.fix ? [` ${result.fix}`] : []).code;
  }

  const disableDistro = hasFlag(flags, 'disable-distro-default');
  let result = await d.enableCatchAll({ confirmDisableDistroDefault: disableDistro });

  if (!result?.ok && result?.code === 'needs_confirmation') {
    let approved = false;
    if (!disableDistro && !yes && !io.json && isInteractive(deps)) {
      const answer = await askExplicitConfirm(
        `Disable the distribution default site (${result.file ?? 'sites-enabled/default'}) so the catch-all can be the default server? `
        + 'A backup is kept; the original is never deleted.',
        { defaultValue: false, deps },
      );
      if (answer === null) return fail(io, 'Cancelled; nothing was changed.').code;
      approved = answer === true;
    }
    if (approved) {
      result = await d.enableCatchAll({ confirmDisableDistroDefault: true });
    } else {
      return fail(io, result.fix ?? 'A distribution default site is in the way.', {
        code: 'needs_confirmation',
        file: result.file ?? null,
        conflicts: result.conflicts ?? [],
        hint: 'Re-run with --disable-distro-default to back it up and disable it (--yes does not imply it).',
        fix: result.fix ?? null,
      }, [
        ` ${result.fix ?? ''}`,
        ' Re-run with --disable-distro-default to back it up and disable it (--yes does not imply it).',
      ]).code;
    }
  }

  const successLines = ['Reject unknown domains is on.'];
  for (const entry of result?.disabledDistroDefaults ?? []) {
    successLines.push(`  disabled distribution default site: ${entry.file}`);
  }
  const handled = emitCatchAllOutcome('on', result, { opts, d, io, successLines });
  if (handled !== null) return handled;

  return fail(io, result?.error ?? result?.fix ?? 'Could not enable reject-unknown', {
    code: result?.code ?? 'enable_failed',
    file: result?.file ?? null,
    conflicts: result?.conflicts ?? [],
    fix: result?.fix ?? null,
  }, result?.fix ? [` ${result.fix}`] : []).code;
}

// ─── owner-fix ──────────────────────────────────────────────────────────────

async function ownerFix(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags ?? new Set();
  const od = await ownerDeps(d);
  let confirmed = hasFlag(flags, 'confirm');
  if (!confirmed) {
    const answer = await askConfirm(
      'Stop nginx for a few seconds and start it under the Easy DevOps service?',
      { defaultValue: false, yes: false, deps },
    );
    if (answer === null) {
      return fail(io, 'Cancelled; nothing was changed.', {
        code: 'needs_confirmation', action: 'owner-fix',
      }).code;
    }
    if (answer !== true) {
      return fail(io,
        'Stop nginx for a few seconds and start it under the Easy DevOps service. '
        + 'Re-run with --confirm to proceed.',
        {
          code: 'needs_confirmation',
          action: 'owner-fix',
          fix: 'ezz nginx owner-fix --confirm',
        },
        ['Re-run with --confirm to proceed (--yes never confirms this action).']).code;
    }
    confirmed = true;
  }

  const fixOwner = requireOwnerFunction(od, d, 'fixOwner');
  if (!fixOwner) {
    return fail(io, 'The nginx owner fix is not available in this build.', {
      code: 'owner_unavailable', action: 'owner-fix',
    }).code;
  }

  let result;
  try {
    result = await fixOwner({ confirm: true });
  } catch (error) {
    return fail(io, error?.message ?? String(error), { action: 'owner-fix' }).code;
  }

  if (result?.code === 'elevation_required' || result?.needsElevation === true) {
    const handled = await handleElevation(result, {
      command: 'ezz nginx owner-fix --confirm',
      args: ['nginx', 'owner-fix', '--confirm'],
      what: 'Fixing the nginx owner',
      action: 'owner-fix',
      opts, d, io, deps,
    });
    if (!handled.rerun) return handled.code;
    try {
      result = await fixOwner({ confirm: true });
    } catch (error) {
      return fail(io, error?.message ?? String(error), { action: 'owner-fix' }).code;
    }
    if (result?.code === 'elevation_required' || result?.needsElevation === true) {
      return fail(io,
        result?.message ?? 'This action needs an Administrator PowerShell: ezz nginx owner-fix --confirm',
        {
          code: 'elevation_required',
          action: 'owner-fix',
          command: 'ezz nginx owner-fix --confirm',
          shell: 'Administrator PowerShell',
          fix: result?.fix ?? 'Run ezz nginx owner-fix --confirm from an Administrator PowerShell.',
        }).code;
    }
  }

  if (result?.ok === true || result?.success === true) {
    recordAction(deps, 'nginx.owner-fix', null);
    const lines = [];
    if (typeof result.text === 'string' && result.text.trim()) {
      for (const line of result.text.trim().split(/\r?\n/)) {
        if (line.trim()) lines.push(line.trim());
      }
    }
    let ownerAfter = null;
    let odAfter = od;
    try {
      const details = await readOwnerDetails(d);
      odAfter = details.od;
      ownerAfter = details.owner;
    } catch { /* the fix itself succeeded */ }
    if (ownerAfter) {
      for (const line of ownerLines(odAfter, ownerAfter)) {
        if (!lines.includes(line)) lines.push(line);
      }
    }
    if (lines.length === 0) lines.push('nginx is now owned by the Easy DevOps service.');
    const payload = { ...result, ok: true, action: 'owner-fix' };
    return emit(io, 0, payload, lines);
  }

  const message = result?.error ?? result?.message ?? result?.reason ?? 'Could not fix the nginx owner.';
  const lines = [];
  if (result?.restored === true) lines.push('nginx was put back running as before.');
  else if (result?.restored === false) lines.push('restored: false — check nginx by hand.');
  if (result?.fix) lines.push(String(result.fix));
  return fail(io, message, {
    action: 'owner-fix',
    code: result?.code ?? 'owner_fix_failed',
    restored: result?.restored === true,
    fix: result?.fix ?? null,
  }, lines).code;
}

// ─── secure-dir (1.4.19) ────────────────────────────────────────────────────

/**
 * `ezz nginx secure-dir [--confirm]`: ordinary users' inherited write access
 * to the nginx and SSL folders (core/service/nginxDirAcl.js). Without
 * --confirm it only reads and reports. With --confirm it needs an
 * Administrator PowerShell: the operator gets its own Modify grant first
 * (1.4.10 G.1), then Users / Authenticated Users lose inherited write, with a
 * saved ACL and an automatic restore on any failure.
 */
async function secureDir(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags ?? new Set();
  const confirm = hasFlag(flags, 'confirm');
  const command = 'ezz nginx secure-dir --confirm';
  const acl = deps.nginxDirAcl ?? await import('../../core/service/nginxDirAcl.js');
  if (!(deps.isWindows ?? acl.isSupported())) {
    return emit(io, 0, { ok: true, action: 'secure-dir', supported: false },
      ['Not needed here: on Linux the nginx folders are owned by root and the package manager.']);
  }
  const operatorMod = deps.operatorModule ?? await import('../../core/service/operator.js');
  const { loadConfig } = deps.config ?? await import('../../core/config.js');
  const db = deps.db ?? await import('../../core/db.js');
  const isElevated = deps.isElevated
    ?? (async () => (await import('../../core/service/windowsService.js')).isElevated());

  const config = loadConfig();
  const recorded = (() => { try { return db.dbGet('service-state') ?? {}; } catch { return {}; } })();
  let operator = operatorMod.isAccountSid(recorded.operator?.sid) ? recorded.operator : null;
  if (!operator) {
    try { operator = await operatorMod.resolveOperator(); } catch { operator = null; }
  }

  if (confirm && (await isElevated()) !== true) {
    const handled = await handleElevation({ needsElevation: true }, {
      command,
      args: ['nginx', 'secure-dir', '--confirm'],
      what: 'Removing ordinary users\' write access to the nginx and SSL folders',
      action: 'secure-dir',
      opts, d, io, deps,
    });
    // The elevated copy did the work and printed its own report.
    return handled.code ?? 0;
  }

  const lines = [];
  if (confirm) {
    if (!operator) {
      return fail(io, 'Could not tell which account is yours, so nothing was changed.', {
        action: 'secure-dir', code: 'no_operator',
      }).code;
    }
    const grant = await operatorMod.grantOperatorConfigDirs({
      operator, nginxDir: config.nginxDir ?? null, sslDir: config.sslDir ?? null, log: (l) => lines.push(l),
    });
    for (const g of grant.dirs ?? []) {
      if (g.status === 'failed') lines.push(`  ${g.dir}: your account's own grant failed — ${g.reason}`);
    }
  }

  const outcome = await acl.secureNginxDirs({
    nginxDir: config.nginxDir ?? null,
    sslDir: config.sslDir ?? null,
    operatorSid: operator?.sid ?? null,
    confirm,
    backupDir: acl.backupDirFor(),
    isElevated,
    log: (l) => lines.push(l),
  });
  const summary = acl.summarizeOutcome(outcome);
  if (confirm) {
    try {
      const latest = db.dbGet('service-state') ?? {};
      db.dbSet('service-state', { ...latest, nginxDirAcl: summary });
    } catch { /* the report below stands */ }
    if (outcome.ok) recordAction(deps, 'nginx.secure-dir', null);
  }

  for (const line of acl.outcomeLines(outcome)) if (!lines.includes(line)) lines.push(line);
  const wouldFix = (outcome.dirs ?? []).some((x) => x.status === 'would-fix');
  if (!confirm && wouldFix) {
    lines.push('', `To fix it, run this from an Administrator PowerShell: ${command}`);
  } else if (!outcome.ok && outcome.fix && confirm) {
    lines.push(outcome.fix);
  }
  const payload = { ...summary, action: 'secure-dir', dryRun: !confirm };
  const code = outcome.ok ? 0 : 1;
  return emit(io, code, payload, [
    confirm ? 'nginx and SSL folder permissions:' : 'nginx and SSL folder permissions (dry run, nothing changed):',
    ...lines,
  ]);
}

// ─── startup-cleanup ────────────────────────────────────────────────────────

function entryLabel(entry) {
  return entry?.name ?? entry?.file ?? entry?.path ?? '(unknown)';
}

function entryLine(entry) {
  return `Nginx startup entry: ${entry?.kind ?? 'entry'} ${entryLabel(entry)}`;
}

async function startupCleanup(opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags ?? new Set();
  const od = await ownerDeps(d);
  let owner = null;
  try {
    if (typeof od.detectOwner === 'function') owner = await od.detectOwner({});
  } catch { owner = null; }
  const entries = Array.isArray(owner?.startupEntries) ? owner.startupEntries : [];

  if (entries.length === 0) {
    return emit(io, 0, {
      ok: true,
      action: 'startup-cleanup',
      entries: [],
      moved: [],
      restored: false,
    }, ['No nginx startup entries were found.']);
  }

  if (!io.json) {
    for (const entry of entries) io.line(entryLine(entry));
  }

  const confirmedFlag = hasFlag(flags, 'confirm');
  if (!confirmedFlag) {
    const answer = await askConfirm(
      'Move the detected nginx Startup entries into the Easy DevOps backup folder?',
      { defaultValue: false, yes: false, deps },
    );
    if (answer === null) {
      return fail(io, 'Cancelled; nothing was changed.', {
        code: 'needs_confirmation', action: 'startup-cleanup', entries,
      }).code;
    }
    if (answer !== true) {
      return fail(io,
        'Moving nginx startup entries into the backup folder needs confirmation. '
        + 'Re-run with --confirm to proceed.',
        {
          code: 'needs_confirmation',
          action: 'startup-cleanup',
          entries,
          fix: 'ezz nginx startup-cleanup --confirm',
        },
        ['Re-run with --confirm to proceed (--yes never confirms this action).']).code;
    }
  }

  const cleanupStartup = requireOwnerFunction(od, d, 'cleanupStartup');
  if (!cleanupStartup) {
    return fail(io, 'Startup cleanup is not available in this build.', {
      code: 'owner_unavailable', action: 'startup-cleanup',
    }).code;
  }

  let result;
  try {
    result = await cleanupStartup({ confirm: true });
  } catch (error) {
    return fail(io, error?.message ?? String(error), {
      code: 'startup_cleanup_failed', action: 'startup-cleanup',
    }).code;
  }

  if (result?.code === 'elevation_required' || result?.needsElevation === true) {
    const handled = await handleElevation(result, {
      command: 'ezz nginx startup-cleanup --confirm',
      args: ['nginx', 'startup-cleanup', '--confirm'],
      what: 'Cleaning up nginx startup entries',
      action: 'startup-cleanup',
      opts, d, io, deps,
    });
    if (!handled.rerun) return handled.code;
    try {
      result = await cleanupStartup({ confirm: true });
    } catch (error) {
      return fail(io, error?.message ?? String(error), {
        code: 'startup_cleanup_failed', action: 'startup-cleanup',
      }).code;
    }
    if (result?.code === 'elevation_required' || result?.needsElevation === true) {
      return fail(io,
        result?.message ?? 'This action needs an Administrator PowerShell: ezz nginx startup-cleanup --confirm',
        {
          code: 'elevation_required',
          action: 'startup-cleanup',
          command: 'ezz nginx startup-cleanup --confirm',
          shell: 'Administrator PowerShell',
          fix: result?.fix ?? 'Run ezz nginx startup-cleanup --confirm from an Administrator PowerShell.',
        }).code;
    }
  }

  if (result?.ok === true || result?.success === true) {
    recordAction(deps, 'nginx.startup-cleanup', null);
    const moved = Array.isArray(result.moved) ? result.moved
      : Array.isArray(result.entries) ? result.entries
        : Array.isArray(result.items) ? result.items
          : Array.isArray(result.movedEntries) ? result.movedEntries : [];
    const lines = [];
    if (moved.length === 0) {
      lines.push('No nginx startup entries needed moving.');
    } else {
      lines.push(`Moved ${moved.length} nginx startup entr${moved.length === 1 ? 'y' : 'ies'} into the Easy DevOps backup folder.`);
      for (const item of moved) {
        if (typeof item === 'string') {
          lines.push(`  ${item}`);
        } else if (item && typeof item === 'object') {
          const to = item.movedTo ?? item.destination ?? item.backup ?? item.backupPath ?? item.to;
          lines.push(`  Moved: ${entryLabel(item)}${to ? ` → ${to}` : ''}`);
        }
      }
    }
    const payload = {
      ...result,
      ok: true,
      action: 'startup-cleanup',
      entries,
      moved,
      restored: result.restored === true,
    };
    return emit(io, 0, payload, lines);
  }

  const message = result?.error ?? result?.message ?? result?.reason ?? 'Could not clean up the nginx startup entries.';
  const lines = [];
  if (result?.restored === true) lines.push('The previous startup entries were restored.');
  else if (result?.restored === false) lines.push('restored: false — check the startup entries by hand.');
  if (result?.fix) lines.push(String(result.fix));
  return fail(io, message, {
    action: 'startup-cleanup',
    code: result?.code ?? 'startup_cleanup_failed',
    restored: result?.restored === true,
    fix: result?.fix ?? null,
    entries,
    moved: result?.moved ?? [],
  }, lines).code;
}

// ─── conflicts ──────────────────────────────────────────────────────────────

async function conflictsCommand(args, opts, d, io) {
  const deps = opts.deps ?? {};
  const flags = opts.flags ?? new Set();
  const sub = args[0];

  if (sub === 'resolve') {
    const name = args[1];
    const file = args[2];
    if (!name || !file) {
      return fail(io, 'Usage: ezz nginx conflicts resolve <name> <file> [--confirm]', {
        code: 'usage',
      }).code;
    }
    const confirmedFlag = hasFlag(flags, 'confirm');
    if (!confirmedFlag) {
      const answer = await askConfirm(
        `Move ${file} into the Easy DevOps backup folder, test and reload nginx?`,
        { defaultValue: false, yes: false, deps },
      );
      if (answer === null) {
        return fail(io, 'Cancelled; nothing was changed.', {
          code: 'needs_confirmation', action: 'conflicts.resolve', name, file,
        }).code;
      }
      if (answer !== true) {
        return fail(io,
          `Moving ${file} to the Easy DevOps backup folder needs confirmation. Re-run with --confirm to proceed.`,
          {
            code: 'needs_confirmation',
            action: 'conflicts.resolve',
            name,
            file,
            fix: `ezz nginx conflicts resolve ${name} ${file} --confirm`,
          },
          ['Re-run with --confirm to proceed (--yes never confirms this action).']).code;
      }
    }
    let result;
    try {
      result = await d.moveConflict({ name, file, confirm: true });
    } catch (error) {
      return fail(io, error?.message ?? String(error), {
        action: 'conflicts.resolve', name, file,
      }).code;
    }
    if (result?.code === 'elevation_required' || result?.needsElevation === true) {
      const command = `ezz nginx conflicts resolve ${name} ${file} --confirm`;
      const handled = await handleElevation(result, {
        command,
        args: ['nginx', 'conflicts', 'resolve', name, file, '--confirm'],
        what: 'Moving the conflicting nginx config',
        action: 'conflicts.resolve',
        opts, d, io, deps,
      });
      if (!handled.rerun) return handled.code;
      try {
        result = await d.moveConflict({ name, file, confirm: true });
      } catch (error) {
        return fail(io, error?.message ?? String(error), {
          action: 'conflicts.resolve', name, file,
        }).code;
      }
    }
    if (result?.ok === true || result?.success === true) {
      recordAction(deps, 'nginx.conflicts.resolve', name);
      const warnings = Array.isArray(result.warnings) ? result.warnings : [];
      const reloaded = result.reloaded !== false;
      const lines = [
        `Moved ${file} to ${result.movedTo ?? '(backup folder)'}${reloaded ? ' and reloaded nginx' : ''}.`,
        ...warnings.map((warning) => `  ${warning}`),
      ];
      const payload = {
        ...result,
        ok: true,
        action: 'conflicts.resolve',
        name,
        file,
        movedTo: result.movedTo ?? null,
        reloaded,
        warnings,
      };
      return emit(io, 0, payload, lines);
    }
    const message = result?.error ?? result?.message ?? 'Could not move the conflicting config.';
    const lines = [];
    if (result?.restored === true) lines.push('The moved file was put back.');
    else if (result?.restored === false) lines.push('restored: false — check the config file by hand.');
    if (result?.fix) lines.push(String(result.fix));
    return fail(io, message, {
      action: 'conflicts.resolve',
      name,
      file,
      code: result?.code ?? 'move_failed',
      restored: result?.restored === true,
      fix: result?.fix ?? null,
      movedTo: result?.movedTo ?? null,
      reloaded: result?.reloaded ?? null,
    }, lines).code;
  }

  if (sub !== undefined && sub !== '' && sub !== 'list') {
    return fail(io, `Unknown conflicts action: ${sub}. Use conflicts or conflicts resolve <name> <file> [--confirm]`, {
      code: 'usage',
    }).code;
  }

  let result;
  try {
    result = await d.listConflicts({});
  } catch (error) {
    return fail(io, error?.message ?? String(error), { action: 'conflicts' }).code;
  }
  const conflicts = Array.isArray(result?.conflicts) ? result.conflicts : (Array.isArray(result) ? result : []);
  const payload = { ok: true, action: 'conflicts', conflicts };
  if (io.json) return emit(io, 0, payload);
  if (conflicts.length === 0) return emit(io, 0, payload, ['No server_name conflicts were found.']);
  const lines = [];
  for (const conflict of conflicts) {
    lines.push(`Conflict: server_name ${conflict.name} on port ${conflict.port} — used: ${conflict.usedFile ?? '(unknown)'}`);
    for (const def of conflict.definitions ?? []) {
      const role = def.used ? 'used' : 'duplicate';
      const origin = def.legacy ? 'legacy' : 'managed';
      lines.push(`  ${role} ${origin} ${def.file}${def.line ? `:${def.line}` : ''}`);
    }
  }
  return emit(io, 0, payload, lines);
}

// ─── config backups / restore (1.4.10, unchanged behaviour) ─────────────────

async function configCommand(args, opts, d, io) {
  const deps = opts.deps ?? {};
  const sub = args[0];
  if (sub === 'backups') {
    const file = args[1];
    if (!file) return fail(io, 'A config filename is required: ezz nginx config backups <file>').code;
    let backups;
    try {
      backups = d.listConfigBackups(file);
    } catch (error) {
      return fail(io, error?.message ?? String(error)).code;
    }
    const payload = { ok: true, action: 'config.backups', file, backups };
    if (io.json) return emit(io, 0, payload);
    if (!backups || backups.length === 0) {
      io.line(`No backups stored for ${file}.`);
      return 0;
    }
    for (const backup of backups) {
      io.line(`  ${backup.id}  ${backup.at ?? ''}  ${backup.reason ?? ''}`);
    }
    return 0;
  }

  if (sub === 'restore') {
    const file = args[1];
    const id = args[2];
    if (!file || !id) return fail(io, 'Usage: ezz nginx config restore <file> <id>').code;
    const confirmed = await askConfirm(
      `Restore ${file} from backup ${id}? The current version is backed up first.`,
      { defaultValue: false, yes: hasFlag(opts.flags, 'yes'), deps },
    );
    if (confirmed !== true) {
      return fail(io, confirmed === null ? 'Cancelled.' : 'Cancelled; the config was not restored.').code;
    }
    let result;
    try {
      result = await d.restoreConfigBackup(file, id);
    } catch (error) {
      return fail(io, error?.message ?? String(error), { output: error?.output ?? null }).code;
    }
    recordAction(deps, 'nginx.config.restore', file);
    const payload = {
      ok: true,
      action: 'config.restore',
      file,
      backupId: result?.backupId ?? null,
      reloaded: result?.reloaded === true,
      output: result?.output ?? '',
    };
    return emit(io, 0, payload, [`Restored ${file} from ${id}${payload.reloaded ? ' and reloaded nginx' : ''}.`]);
  }

  return fail(io, 'Usage: ezz nginx config backups <file> | restore <file> <id>').code;
}

export async function nginxCommand(action, args = [], opts = {}) {
  const d = defaults(opts.deps ?? {});
  const io = makeIo(opts);
  const flags = opts.flags ?? new Set();
  const yes = hasFlag(flags, 'yes');

  const valid = COMMAND_ACTIONS.nginx;
  if (!valid.includes(action)) {
    return fail(io, `Unknown nginx action: ${action}`, {}, [
      'Available: status, start, stop, restart, reload, test, reject-unknown on|off, config backups|restore, conflicts [resolve <name> <file>], owner-fix, startup-cleanup, secure-dir',
    ]).code;
  }

  const writeActions = new Set([
    'start', 'stop', 'restart', 'reload', 'reject-unknown', 'config',
    'owner-fix', 'startup-cleanup',
  ]);
  const isConfigRead = action === 'config' && args[0] === 'backups';
  const isConflictsRead = action === 'conflicts' && args[0] !== 'resolve';
  if ((writeActions.has(action) || (action === 'conflicts' && !isConflictsRead)) && !isConfigRead) {
    const gateArgs = action === 'reject-unknown' ? [args[0] ?? ''] : args;
    const gateAction = action === 'conflicts' ? 'conflicts' : action;
    const gateCode = await gateWriteCommand({
      command: 'nginx',
      action: gateAction,
      args: gateArgs,
      argv: opts.argv,
      yes,
      json: io.json,
      what: `\`ezz nginx ${action}${gateArgs[0] ? ` ${gateArgs[0]}` : ''}\``,
      deps: d,
    });
    if (gateCode !== null) return gateCode;
  }

  try {
    if (action === 'status') return await showStatus(d, io);
    if (action === 'start' || action === 'stop' || action === 'restart' || action === 'reload') {
      return await control(action, opts, d, io);
    }
    if (action === 'test') return await testConfig(d, io);
    if (action === 'reject-unknown') {
      return await rejectUnknown(args[0], { ...opts, flags, deps: opts.deps ?? {} }, d, io);
    }
    if (action === 'config') {
      return await configCommand(args, { ...opts, flags, deps: opts.deps ?? {} }, d, io);
    }
    if (action === 'owner-fix') return await ownerFix({ ...opts, flags, deps: opts.deps ?? {} }, d, io);
    if (action === 'startup-cleanup') return await startupCleanup({ ...opts, flags, deps: opts.deps ?? {} }, d, io);
    if (action === 'secure-dir') return await secureDir({ ...opts, flags, deps: opts.deps ?? {} }, d, io);
    if (action === 'conflicts') return await conflictsCommand(args, { ...opts, flags, deps: opts.deps ?? {} }, d, io);
    return 1;
  } catch (error) {
    return fail(io, error?.message ?? String(error)).code;
  }
}
