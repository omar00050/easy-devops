/**
 * cli/commands/server.js
 *
 * `ezz server status | enable-all [--undo] [--confirm]`
 *
 * One command to turn on every optional Windows Server feature (operator
 * helper, service-owned nginx with start at boot, the nginx owner fix and
 * moving nginx Startup entries into the backup folder), and one to undo it.
 * On Linux and Windows Personal it says the features are not needed and
 * changes nothing. Every core action lives in core/server-features.js.
 */

import * as serverFeatures from '../../core/server-features.js';
import { getDataDir } from '../../core/platform.js';
import { requireElevation as defaultRequireElevation } from '../elevation.js';
import { COMMAND_ACTIONS } from '../commandRegistry.js';
import {
  hasFlag, makeIo, emit, fail, isInteractive, askConfirm, recordAction,
} from './shared.js';

const ACTIONS = COMMAND_ACTIONS.server;

function defaults(deps = {}) {
  return {
    getDataDir,
    snapshot: serverFeatures.serverFeaturesSnapshot,
    enableAll: serverFeatures.enableAllServerFeatures,
    requireElevation: defaultRequireElevation,
    ...deps,
  };
}

function stepLines(steps = []) {
  return steps.map((entry) => {
    const message = entry.message ? ` — ${entry.message}` : '';
    const fix = entry.fix ? ` (fix: ${entry.fix})` : '';
    return `[${entry.status}] ${entry.title}${message}${fix}`;
  });
}

async function showStatus(d, io, deps, dataDir) {
  let snapshot;
  try {
    snapshot = await d.snapshot({ dataDir, deps });
  } catch (error) {
    return fail(io, error?.message ?? String(error), { code: 'status_failed' }).code;
  }
  if (!snapshot?.supported) {
    const message = snapshot?.text ?? 'Windows Server features are not needed on this machine.';
    return emit(io, 0, {
      ok: true,
      action: 'status',
      supported: false,
      needed: false,
      platform: snapshot?.platform ?? null,
      serverMode: false,
      message,
    }, [message]);
  }
  const lines = Array.isArray(snapshot.lines) && snapshot.lines.length > 0
    ? snapshot.lines
    : String(snapshot.text ?? '').split('\n').filter(Boolean);
  return emit(io, 0, { ok: true, action: 'status', ...snapshot }, lines);
}

async function enableAll(opts, d, io, deps, dataDir) {
  const flags = opts.flags ?? new Set();
  const undo = hasFlag(flags, 'undo');
  const action = undo ? 'undo' : 'enableAll';
  const command = `ezz server enable-all${undo ? ' --undo' : ''} --confirm`;

  let snapshot;
  try {
    snapshot = await d.snapshot({ dataDir, deps });
  } catch (error) {
    return fail(io, error?.message ?? String(error), { code: 'status_failed', action }).code;
  }
  if (!snapshot?.supported) {
    const message = snapshot?.text ?? 'Windows Server features are not needed on this machine.';
    return emit(io, 0, {
      ok: true,
      action,
      supported: false,
      needed: false,
      message,
      steps: [],
    }, [message]);
  }

  const plan = undo ? snapshot.plans?.undo : snapshot.plans?.enableAll;
  const planLines = Array.isArray(plan?.lines)
    ? plan.lines
    : String(plan?.summary ?? '').split('\n').filter(Boolean);
  if (!io.json) {
    for (const line of planLines) io.line(line);
  }

  let confirmed = hasFlag(flags, 'confirm');
  const willRun = Number(plan?.willRun ?? 0);
  if (!confirmed && willRun === 0) confirmed = true;
  if (!confirmed && !io.json) {
    const answer = await askConfirm(
      undo ? 'Undo all Windows Server features?' : 'Enable all Windows Server features?',
      { defaultValue: false, deps },
    );
    if (answer !== true) {
      return fail(io,
        answer === null ? 'Cancelled; nothing was changed.' : 'Cancelled; nothing was changed.',
        {
          ok: false,
          code: 'needs_confirmation',
          action,
          summary: plan?.summary ?? '',
          steps: plan?.steps ?? [],
          fix: `Run ${command} from an Administrator PowerShell.`,
        },
        [`Re-run with --confirm to proceed (--yes never confirms this action): ${command}`]).code;
    }
    confirmed = true;
  }
  if (!confirmed && io.json) {
    return fail(io, `Confirm with --confirm before ${undo ? 'undoing' : 'enabling'} all Windows Server features.`, {
      ok: false,
      code: 'needs_confirmation',
      action,
      summary: plan?.summary ?? '',
      steps: plan?.steps ?? [],
      willRun,
      fix: command,
    }).code;
  }

  let result = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      result = await d.enableAll({
        dataDir,
        undo,
        confirm: true,
        log: (line) => { if (!io.json && line) io.line(String(line)); },
        deps,
      });
    } catch (error) {
      return fail(io, error?.message ?? String(error), { code: 'server_features_failed', action }).code;
    }
    if (result?.code === 'elevation_required' || (result?.ok === false && result?.needsElevation === true)) {
      const windows = deps.isWindows !== false;
      const interactive = isInteractive(deps);
      if (windows && interactive && typeof d.requireElevation === 'function') {
        const gate = await d.requireElevation({
          args: ['server', 'enable-all', '--confirm', ...(undo ? ['--undo'] : [])],
          what: undo ? 'Undoing all Windows Server features' : 'Enabling all Windows Server features',
          yes: false,
          deps: deps.elevationDeps ?? deps,
        });
        if (gate?.proceed === true) continue;
        return gate?.code ?? 1;
      }
      const message = result.error ?? result.fix ?? 'Enabling Windows Server features needs an Administrator PowerShell.';
      return fail(io, message, {
        ok: false,
        code: 'elevation_required',
        needsElevation: true,
        action,
        command: result.command ?? command,
        shell: result.shell ?? 'Administrator PowerShell',
        fix: result.fix ?? `Run ${command} from an Administrator PowerShell.`,
        summary: result.summary ?? plan?.summary ?? '',
        steps: result.steps ?? plan?.steps ?? [],
      }, [`Run this from an Administrator PowerShell:`, `  ${result.command ?? command}`]).code;
    }
    break;
  }

  const steps = Array.isArray(result?.steps) ? result.steps : [];
  const lines = stepLines(steps);
  const failed = steps.filter((entry) => entry.status === 'failed').length;
  if (result?.supported === false || result?.needed === false) {
    return emit(io, 0, { ok: true, action, ...result }, [result?.message ?? result?.text ?? 'Not needed.']);
  }
  if (result?.ok === true) {
    recordAction(deps, `server.${undo ? 'undo' : 'enable-all'}`, null);
    const count = (status) => steps.filter((entry) => entry.status === status).length;
    return emit(io, 0, { ...result, action }, [
      ...lines,
      ...(steps.length > 0
        ? [`${count('ok')} ok, ${count('skipped')} skipped, ${count('failed')} failed.`]
        : ['Done.']),
    ]);
  }
  const message = result?.error ?? result?.message ?? result?.reason ?? 'Some Windows Server feature steps failed.';
  const extra = [];
  if (result?.fix) extra.push(String(result.fix));
  return fail(io, message, {
    ...(result ?? {}),
    ok: false,
    action,
    steps,
    failed,
  }, [...lines, ...extra]).code;
}

/**
 * @param {string} action
 * @param {string[]} args
 * @param {{ flags?: Set<string>, options?: Object, argv?: string[], deps?: Object }} [opts]
 * @returns {Promise<number>} exit code
 */
export async function serverCommand(action, args = [], opts = {}) {
  const deps = opts.deps ?? {};
  const d = defaults(deps);
  const io = makeIo(opts);
  const requested = action || 'status';
  if (!ACTIONS.includes(requested)) {
    return fail(io, `Unknown server action: ${requested}`, {}, [
      `Available actions: ${ACTIONS.join(', ')}`,
    ]).code;
  }
  let dataDir;
  try {
    dataDir = deps.dataDir ?? d.getDataDir();
  } catch (error) {
    return fail(io, error?.message ?? String(error), { code: 'data_dir_unavailable' }).code;
  }
  if (requested === 'status') return showStatus(d, io, deps, dataDir);
  return enableAll(opts, d, io, deps, dataDir);
}
