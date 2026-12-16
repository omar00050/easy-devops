/**
 * cli/commands/nginx.js
 *
 * `ezz nginx status | start | stop | reload | test | reject-unknown on|off`
 * plus the small config-backup pair `ezz nginx config backups <file>` and
 * `ezz nginx config restore <file> <id>`.
 *
 * Every operation calls core/nginx-service.js or core/nginx-catchall.js, the
 * same functions the dashboard and the Hub use.
 */

import * as nginxService from '../../core/nginx-service.js';
import * as nginxCatchAll from '../../core/nginx-catchall.js';
import {
  hasFlag, makeIo, emit, fail, isInteractive, askConfirm, askExplicitConfirm,
  recordAction, gateWriteCommand,
} from './shared.js';

function defaults(deps = {}) {
  return {
    getStatus: nginxService.getStatus,
    start: nginxService.start,
    stop: nginxService.stop,
    reload: nginxService.reload,
    test: nginxService.test,
    listConfigBackups: nginxService.listConfigBackups,
    restoreConfigBackup: nginxService.restoreConfigBackup,
    catchAllStatus: nginxCatchAll.catchAllStatus,
    enableCatchAll: nginxCatchAll.enableCatchAll,
    disableCatchAll: nginxCatchAll.disableCatchAll,
    ...deps,
  };
}

async function showStatus(d, io) {
  const status = await d.getStatus();
  const payload = {
    ok: true,
    running: Boolean(status?.running),
    version: status?.version ?? null,
    pid: status?.pid ?? null,
  };
  return emit(io, 0, payload, [
    `nginx: ${payload.running ? `running${payload.pid ? ` (pid ${payload.pid})` : ''}` : 'stopped'}`
      + `${payload.version ? `  ${payload.version}` : ''}`,
  ]);
}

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
    return fail(io, error?.message ?? String(error)).code;
  }
  if (!result?.success) {
    const output = result?.output ?? '';
    return fail(io, output || `nginx ${action} failed`, { action, output }).code;
  }
  recordAction(deps, `nginx.${action}`, null);
  const payload = { ok: true, action, output: result.output ?? '' };
  return emit(io, 0, payload, [result.output || `nginx ${action} succeeded`]);
}

async function testConfig(d, io) {
  let result;
  try {
    result = await d.test();
  } catch (error) {
    return fail(io, error?.message ?? String(error)).code;
  }
  if (!result?.success) {
    return fail(io, 'nginx config test failed', { success: false, output: result?.output ?? '' },
      [result?.output ?? '']).code;
  }
  return emit(io, 0, { ok: true, success: true, output: result.output ?? '' },
    [result.output || 'nginx configuration is OK']);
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
    if (!result?.ok) {
      return fail(io, result?.error ?? 'Could not turn off reject-unknown', {
        code: result?.code ?? 'disable_failed',
        fix: result?.fix ?? null,
      }, result?.fix ? [` ${result.fix}`] : []).code;
    }
    recordAction(deps, 'nginx.reject-unknown', 'off');
    const payload = { ok: true, action: 'reject-unknown', state: 'off', result };
    return emit(io, 0, payload, [
      'Reject unknown domains is off.',
      ...(result.note ? [`  ${result.note}`] : []),
    ]);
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

  if (!result?.ok) {
    return fail(io, result?.error ?? result?.fix ?? 'Could not enable reject-unknown', {
      code: result?.code ?? 'enable_failed',
      file: result?.file ?? null,
      conflicts: result?.conflicts ?? [],
      fix: result?.fix ?? null,
    }, result?.fix ? [` ${result.fix}`] : []).code;
  }

  recordAction(deps, 'nginx.reject-unknown', 'on');
  const payload = { ok: true, action: 'reject-unknown', state: 'on', result };
  const lines = ['Reject unknown domains is on.'];
  for (const entry of result.disabledDistroDefaults ?? []) {
    lines.push(`  disabled distribution default site: ${entry.file}`);
  }
  return emit(io, 0, payload, lines);
}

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

  const valid = ['status', 'start', 'stop', 'reload', 'test', 'reject-unknown', 'config'];
  if (!valid.includes(action)) {
    return fail(io, `Unknown nginx action: ${action}`, {}, [
      'Available: status, start, stop, reload, test, reject-unknown on|off, config backups|restore',
    ]).code;
  }

  const writeActions = new Set(['start', 'stop', 'reload', 'reject-unknown', 'config']);
  const isConfigRead = action === 'config' && args[0] === 'backups';
  if (writeActions.has(action) && !isConfigRead) {
    const gateArgs = action === 'reject-unknown' ? [args[0] ?? ''] : args;
    const gateCode = await gateWriteCommand({
      command: 'nginx',
      action,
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
    if (action === 'start' || action === 'stop' || action === 'reload') {
      return await control(action, opts, d, io);
    }
    if (action === 'test') return await testConfig(d, io);
    if (action === 'reject-unknown') {
      return await rejectUnknown(args[0], { ...opts, flags, deps: opts.deps ?? {} }, d, io);
    }
    if (action === 'config') {
      return await configCommand(args, { ...opts, flags, deps: opts.deps ?? {} }, d, io);
    }
    return 1;
  } catch (error) {
    return fail(io, error?.message ?? String(error)).code;
  }
}
