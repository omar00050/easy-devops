/**
 * cli/commands/operator.js
 *
 * `ezz operator status | install | start | stop | restart | logs | uninstall`
 *
 * The operator helper is optional and Windows Server only. Status and logs are
 * read-only and need no elevation; install/start/stop/restart/uninstall need
 * an Administrator PowerShell — in an interactive Windows terminal the existing
 * elevation relaunch flow is offered, otherwise the exact command is printed
 * and the command exits 1.
 */

import * as operatorHelper from '../../core/service/operatorHelper.js';
import { getDataDir, isWindows } from '../../core/platform.js';
import { requireElevation as defaultRequireElevation } from '../elevation.js';
import { COMMAND_ACTIONS } from '../commandRegistry.js';
import {
  hasFlag, optionValue, makeIo, emit, fail, isInteractive, recordAction,
} from './shared.js';

const ACTIONS = COMMAND_ACTIONS.operator;

function defaults(deps = {}) {
  return {
    status: operatorHelper.helperStatus,
    install: operatorHelper.installOperatorHelper,
    dryRun: operatorHelper.dryRunOperatorInstall,
    start: operatorHelper.startOperatorHelper,
    stop: operatorHelper.stopOperatorHelper,
    restart: operatorHelper.restartOperatorHelper,
    uninstall: operatorHelper.uninstallOperatorHelper,
    logs: operatorHelper.readOperatorHelperLog,
    getDataDir,
    isWindows,
    requireElevation: defaultRequireElevation,
    ...deps,
  };
}

async function printElevationRefusal(result, action, opts, io, d, deps) {
  const command = result?.command ?? `ezz operator ${action}`;
  const shell = result?.shell ?? 'Administrator PowerShell';
  const windows = typeof d.isWindows === 'function' ? d.isWindows() : d.isWindows;
  const interactive = isInteractive(deps);
  if (windows && interactive && typeof d.requireElevation === 'function') {
    const gate = await d.requireElevation({
      args: ['operator', action, ...(hasFlag(opts.flags, 'yes') ? ['--yes'] : [])],
      what: `\`${command}\``,
      yes: hasFlag(opts.flags, 'yes'),
      deps: deps.elevationDeps ?? deps,
    });
    if (gate?.proceed === true) return { rerun: true };
    return { code: gate?.code ?? 1 };
  }
  const message = result?.reason
    ?? result?.fix
    ?? `This action needs an Administrator PowerShell: ${command}`;
  const fix = result?.fix ?? `Open PowerShell with "Run as administrator" and run: ${command}`;
  const failed = fail(io, message, {
    code: 'elevation_required',
    needsElevation: true,
    command,
    shell,
    fix,
  }, [
    `Run this from an ${shell}:`,
    `  ${command}`,
  ]);
  return { code: failed.code };
}

async function showStatus(d, io, opts, deps, dataDir) {
  let status;
  try {
    status = await d.status({ dataDir, deps });
  } catch (error) {
    return fail(io, error?.message ?? String(error), { code: 'status_failed' }).code;
  }
  const value = status && typeof status === 'object' ? status : { state: 'unsupported', text: '' };
  const payload = { ok: true, ...value, operatorHelper: value };
  const lines = [];
  if (value.text) lines.push(value.text);
  lines.push(`state: ${value.state ?? 'unsupported'}`);
  return emit(io, 0, payload, lines);
}

async function showLogs(d, io, opts, deps, dataDir) {
  const requested = Number(optionValue(opts.options, 'lines'));
  const lines = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : 50;
  let result;
  try {
    result = await d.logs({ dataDir, lines, deps });
  } catch (error) {
    return fail(io, error?.message ?? String(error), { code: 'logs_failed' }).code;
  }
  if (!result?.ok) {
    return fail(io, result?.error ?? 'Could not read the operator helper log', {
      code: 'logs_failed',
      path: result?.path ?? null,
    }).code;
  }
  const outLines = Array.isArray(result.lines) ? result.lines : [];
  return emit(io, 0, { ok: true, path: result.path ?? null, lines: outLines }, outLines.length > 0
    ? outLines
    : ['(no operator helper log lines yet)']);
}

async function showDryRun(d, io, opts, deps, dataDir) {
  let result;
  try {
    result = await d.dryRun({ dataDir, deps });
  } catch (error) {
    return fail(io, error?.message ?? String(error), { code: 'dry_run_failed' }).code;
  }
  if (!result?.ok) {
    return fail(io, result?.reason ?? 'Could not validate the operator helper task XML', {
      code: result?.code ?? 'dry_run_failed',
      fix: result?.fix ?? null,
      ...(Array.isArray(result?.problems) ? { problems: result.problems } : {}),
    }, result?.fix ? [` ${result.fix}`] : []).code;
  }
  const payload = { ok: true, action: 'install', ...result };
  const lines = [
    result.note ?? 'Dry run — nothing was created, registered or changed.',
    `Task: ${result.taskName} (${result.registration?.method ?? 'schtasks /Create /XML'}, ${result.registration?.encoding ?? 'UTF-16 LE with BOM'})`,
    `Account: ${result.account?.user ?? '(no name recorded)'} (${result.account?.sid ?? 'unknown'})`,
    `Command: ${result.launch?.nodeExe ?? ''}`,
    `Arguments: ${result.launch?.arguments ?? ''}`,
    `Working directory: ${result.launch?.workingDir ?? ''}`,
    'XML validation: ok',
    '',
    ...String(result.xml ?? '').replace(/\r\n/g, '\n').split('\n'),
  ];
  return emit(io, 0, payload, lines);
}

async function mutate(action, opts, d, io, deps, dataDir) {
  let result;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      result = await d[action]({
        dataDir,
        log: (line) => { if (!io.json) io.line(line); },
        deps,
      });
    } catch (error) {
      return fail(io, error?.message ?? String(error), { code: 'operator_failed' }).code;
    }
    if (result?.code === 'elevation_required' || (result?.ok === false && result?.needsElevation === true)) {
      const handled = await printElevationRefusal(result, action, opts, io, d, deps);
      if (handled.rerun) continue;
      return handled.code;
    }
    break;
  }

  if (!result?.ok) {
    const message = result?.reason ?? result?.fix ?? `ezz operator ${action} failed`;
    const lines = [];
    if (result?.failedXmlPath) lines.push(`Task XML kept at: ${result.failedXmlPath}`);
    if (result?.fix) lines.push(` ${result.fix}`);
    return fail(io, message, {
      code: result?.code ?? 'operator_failed',
      fix: result?.fix ?? null,
      installed: result?.installed ?? null,
      ...(result?.failedXmlPath ? { failedXmlPath: result.failedXmlPath } : {}),
      ...(typeof result?.output === 'string' && result.output ? { output: result.output } : {}),
    }, lines).code;
  }

  recordAction(deps, `operator.${action}`, null);
  const statusText = result.status?.text ?? null;
  const payload = { ok: true, action, ...result };
  let human;
  if (action === 'install') human = statusText || 'Operator helper installed and running.';
  else if (action === 'uninstall') human = 'Operator helper uninstalled.';
  else if (statusText) human = statusText;
  else human = `Operator helper ${action} succeeded.`;
  return emit(io, 0, payload, [human]);
}

/**
 * @param {string} action
 * @param {string[]} args
 * @param {{ flags?: Set<string>, options?: Object, argv?: string[], deps?: Object }} [opts]
 * @returns {Promise<number>} exit code
 */
export async function operatorCommand(action, args = [], opts = {}) {
  const deps = opts.deps ?? {};
  const d = defaults(deps);
  const io = makeIo(opts);
  const requested = action || 'status';
  const resolved = requested === 'list' ? 'status' : requested;
  if (!ACTIONS.includes(resolved)) {
    return fail(io, `Unknown operator action: ${requested}`, {}, [
      `Available actions: ${ACTIONS.join(', ')}`,
    ]).code;
  }
  let dataDir;
  try {
    dataDir = deps.dataDir ?? d.getDataDir();
  } catch (error) {
    return fail(io, error?.message ?? String(error), { code: 'data_dir_unavailable' }).code;
  }
  if (resolved === 'status') return showStatus(d, io, opts, deps, dataDir);
  if (resolved === 'logs') return showLogs(d, io, opts, deps, dataDir);
  if (resolved === 'install' && hasFlag(opts.flags, 'dry-run')) {
    return showDryRun(d, io, opts, deps, dataDir);
  }
  return mutate(resolved, opts, d, io, deps, dataDir);
}
