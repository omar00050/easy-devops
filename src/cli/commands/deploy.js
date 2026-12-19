/**
 * cli/commands/deploy.js
 *
 * `ezz deploy list | create | run <app> | rollback <app> | logs <app> | status <app>`
 *
 * All work goes through core/deploy/*: createApp, describeApps/describeAppDetail,
 * startDeployment/startRollback and the run store. Nothing here ever prints an
 * app's environment VALUES or a token: apps are projected through publicApp()
 * and every free-form line is masked with redactSecrets().
 */

import * as apps from '../../core/deploy/apps.js';
import * as status from '../../core/deploy/status.js';
import * as engine from '../../core/deploy/engine.js';
import * as store from '../../core/deploy/store.js';
import { isRedactedDeployRun } from '../../core/deploy/logSecurity.js';
import { wantsGeneratedKey, generateKeyForApp } from '../../core/deploy/hubCommands.js';
import { COMMAND_ACTIONS } from '../commandRegistry.js';
import {
  hasFlag, optionValue, makeIo, emit, fail, isInteractive, promptWith,
  recordAction, maskSecrets, withQuietConsole,
} from './shared.js';

function defaults(deps = {}) {
  return {
    getApp: apps.getApp,
    createApp: apps.createApp,
    publicApp: apps.publicApp,
    describeApps: status.describeApps,
    describeAppDetail: status.describeAppDetail,
    startDeployment: engine.startDeployment,
    startRollback: engine.startRollback,
    listRuns: store.listRuns,
    readLogTail: store.readLogTail,
    isRedactedDeployRun,
    wantsGeneratedKey,
    generateKeyForApp,
    ...deps,
  };
}

function scrub(value, mask, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map((entry) => scrub(entry, mask, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'env' || key === 'token' || key === 'tokenHash' || key === 'webhookUrl' || key === 'botToken') continue;
      out[key] = scrub(entry, mask, depth + 1);
    }
    return out;
  }
  return value;
}

function secretMask(app, deps) {
  const env = app?.env && typeof app.env === 'object' ? app.env : {};
  const token = app?.auth?.token ?? null;
  return (text) => maskSecrets(text, deps, env, token);
}

function projectApp(app, rawApp, deps) {
  if (!app || typeof app !== 'object') return app;
  const mask = secretMask(rawApp ?? app, deps);
  const { env, auth, token, ...rest } = app;
  const out = scrub(rest, mask);
  const envKeys = Array.isArray(app.envKeys)
    ? app.envKeys
    : Object.keys(env ?? rawApp?.env ?? {}).sort();
  out.envKeys = envKeys;
  return out;
}

function projectRun(run, rawApp, deps, { includeLog = false, log = null, truncated = false, lines = null } = {}) {
  if (!run || typeof run !== 'object') return run;
  const mask = secretMask(rawApp, deps);
  const checkRedacted = deps.isRedactedDeployRun ?? isRedactedDeployRun;
  const available = checkRedacted(run);
  const out = scrub(run, mask);
  if (!available) {
    out.error = null;
    out.reason = null;
    out.warnings = [];
    out.logTail = [];
    out.logUnavailable = 'legacy-format';
  }
  if (includeLog) {
    out.log = available ? mask(String(log ?? '')) : '';
    out.logTruncated = truncated;
    if (Array.isArray(lines)) out.lines = lines.map(mask);
  }
  return out;
}

async function listDeployments(d, io, deps) {
  const described = await d.describeApps({ view: d.publicApp });
  const list = [];
  for (const app of described ?? []) {
    let raw = null;
    try { raw = d.getApp(app.id); } catch { raw = null; }
    list.push(projectApp(app, raw, deps));
  }
  if (io.json) return emit(io, 0, { ok: true, apps: list });
  if (list.length === 0) {
    io.line('No deployments configured. Create one with: ezz deploy create');
    return 0;
  }
  for (const app of list) {
    const proc = app.process?.status ?? 'not running';
    io.line(`  ${String(app.id).padEnd(24)} ${String(app.branch ?? '').padEnd(14)} `
      + `${String(app.currentRelease ?? '—').padEnd(28)} ${proc}`
      + `${app.domain ? `  ${app.domain}` : ''}`);
  }
  return 0;
}

async function createDeployment(opts, d, io, deps) {
  if (!isInteractive(deps) && typeof deps.prompt !== 'function') {
    return fail(io, '`ezz deploy create` is interactive: run it in a terminal.').code;
  }
  let answers;
  try {
    answers = await promptWith(deps, [
      { type: 'input', name: 'id', message: 'App id (lower-case letters, digits, dashes):' },
      { type: 'input', name: 'repoUrl', message: 'Repository URL:' },
      { type: 'input', name: 'branch', message: 'Branch:', default: 'main' },
      {
        type: 'list', name: 'authType', message: 'Repository authentication:',
        choices: [
          { name: 'None (public repository)', value: 'none' },
          { name: 'Deploy key (SSH)', value: 'deployKey' },
          { name: 'Token (HTTPS)', value: 'token' },
        ],
        default: 'none',
      },
    ]);
    if (answers.authType === 'token') {
      const tokenAnswer = await promptWith(deps, [
        { type: 'password', name: 'token', message: 'Access token (input is hidden):' },
      ]);
      answers.token = tokenAnswer.token;
    }
    if (answers.authType === 'deployKey') {
      const keyAnswer = await promptWith(deps, [
        { type: 'confirm', name: 'generateKey', message: 'Generate a deploy key now?', default: true },
      ]);
      answers.generateKey = keyAnswer.generateKey !== false;
    }
  } catch (error) {
    if (error?.name === 'ExitPromptError') return 0;
    throw error;
  }

  const input = {
    id: String(answers.id ?? '').trim(),
    repoUrl: String(answers.repoUrl ?? '').trim(),
    branch: String(answers.branch ?? 'main').trim() || 'main',
    authType: answers.authType ?? 'none',
    ...(answers.token ? { token: answers.token } : {}),
    ...(answers.authType === 'deployKey' ? { generateKey: answers.generateKey !== false } : {}),
  };

  const result = d.createApp(input);
  if (!result?.ok) {
    const message = result?.errors?.[0] ?? result?.error ?? 'Could not create the app.';
    return fail(io, message, { errors: result?.errors ?? [], status: result?.status ?? null }).code;
  }
  let keyInfo = {};
  if (d.wantsGeneratedKey?.(input) && typeof d.generateKeyForApp === 'function') {
    try { keyInfo = d.generateKeyForApp(result.app.id) ?? {}; } catch (error) { keyInfo = { deployKeyError: error?.message ?? String(error) }; }
  }
  const raw = d.getApp?.(result.app.id) ?? result.app;
  const view = projectApp(d.publicApp(result.app), raw, deps);
  recordAction(deps, 'deploy.create', result.app.id);
  const payload = {
    ok: true,
    action: 'create',
    app: view,
    ...(keyInfo.deployKey ? { deployKey: keyInfo.deployKey } : {}),
    ...(keyInfo.deployKeyError ? { deployKeyError: keyInfo.deployKeyError } : {}),
  };
  const lines = [`Created app "${result.app.id}".`];
  if (keyInfo.deployKey?.publicKey) lines.push(keyInfo.deployKey.publicKey);
  if (keyInfo.deployKeyError) lines.push(`Deploy key: ${keyInfo.deployKeyError}`);
  for (const warning of result.warnings ?? []) lines.push(`Warning: ${warning}`);
  return emit(io, 0, payload, lines);
}

async function runAction(kind, appId, opts, d, io, deps) {
  if (!appId) return fail(io, `An app name is required: ezz deploy ${kind} <app>`).code;
  const rawApp = d.getApp(appId);
  if (!rawApp) return fail(io, `No app named "${appId}".`).code;

  let started;
  if (kind === 'run') {
    started = await withQuietConsole(() => Promise.resolve(d.startDeployment(appId, {
      trigger: 'manual',
      ref: null,
      actor: 'cli',
      ...(deps.engineDeps ? { deps: deps.engineDeps } : {}),
    })));
  } else {
    const releaseId = opts.args?.[1] ?? null;
    started = await withQuietConsole(() => Promise.resolve(d.startRollback(appId, {
      releaseId,
      actor: 'cli',
      ...(deps.engineDeps ? { deps: deps.engineDeps } : {}),
    })));
  }
  if (!started?.ok) {
    return fail(io, started?.error ?? `Could not ${kind} "${appId}".`, {
      runId: started?.runId ?? null,
      status: started?.status ?? null,
      reason: started?.reason ?? null,
      message: started?.message ?? null,
      fix: started?.fix ?? null,
    }).code;
  }

  let finalRun = null;
  if (started.done && typeof started.done.then === 'function') {
    try { finalRun = await withQuietConsole(() => started.done); } catch (error) { finalRun = { status: 'failed', error: error?.message ?? String(error) }; }
  }
  const statusValue = finalRun?.status ?? 'running';
  const succeeded = !finalRun || statusValue === 'success';
  const safeRun = finalRun ? projectRun(finalRun, rawApp, deps) : null;
  const action = kind === 'run' ? 'deploy.run' : 'deploy.rollback';
  if (succeeded) recordAction(deps, action, appId);

  const payload = {
    ok: succeeded,
    action: kind,
    app: appId,
    runId: started.runId ?? safeRun?.id ?? null,
    status: statusValue,
    ...(safeRun ? { run: safeRun } : {}),
  };
  if (!succeeded) {
    if (io.json) return emit(io, 1, payload);
    io.errLine(`Deployment ${kind} for "${appId}" ${statusValue}${safeRun?.error ? `: ${safeRun.error}` : ''}`);
    return 1;
  }
  return emit(io, 0, payload, [
    `Deployment ${kind} for "${appId}" started (run ${payload.runId ?? '?'})${finalRun ? ` — ${statusValue}` : ''}.`,
  ]);
}

async function logsAction(appId, opts, d, io, deps) {
  if (!appId) return fail(io, 'An app name is required: ezz deploy logs <app>').code;
  const rawApp = d.getApp(appId);
  if (!rawApp) return fail(io, `No app named "${appId}".`).code;
  const runs = d.listRuns(appId, { limit: 1 }) ?? [];
  if (runs.length === 0) return fail(io, `No deployment runs found for "${appId}".`).code;
  const run = runs[0];
  const available = d.isRedactedDeployRun(run);
  const tail = available
    ? d.readLogTail(appId, run.id, { maxBytes: 64 * 1024 })
    : { text: '', truncated: false };
  const requested = Number(optionValue(opts.options, 'lines'));
  const limit = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : 200;
  const allLines = String(tail?.text ?? '').split(/\r?\n/);
  const kept = allLines.length > limit ? allLines.slice(allLines.length - limit) : allLines;
  const mask = secretMask(rawApp, deps);
  const safeRun = projectRun(run, rawApp, deps, {
    includeLog: true,
    log: tail?.text ?? '',
    truncated: Boolean(tail?.truncated),
    lines: available ? kept : [],
  });

  const payload = {
    ok: true,
    action: 'logs',
    app: appId,
    runId: run.id,
    status: run.status ?? null,
    log: available ? mask(tail?.text ?? '') : '',
    lines: available ? kept.map(mask) : [],
    truncated: Boolean(tail?.truncated),
    ...(available ? {} : { logUnavailable: 'legacy-format' }),
    run: safeRun,
  };
  if (io.json) return emit(io, 0, payload);
  if (!available) {
    io.line(`Run ${run.id} uses a legacy log format; its log is not shown.`);
    return 0;
  }
  io.line(`Run ${run.id} (${run.status ?? 'unknown'}) for ${appId}:`);
  for (const line of payload.lines) io.line(`  ${line}`);
  return 0;
}

async function statusAction(appId, d, io, deps) {
  if (!appId) return fail(io, 'An app name is required: ezz deploy status <app>').code;
  const detail = await d.describeAppDetail(appId, { view: d.publicApp });
  if (!detail) return fail(io, `No app named "${appId}".`).code;
  const rawApp = d.getApp(appId) ?? {};
  const view = projectApp(detail, rawApp, deps);
  const runs = Array.isArray(detail.runs)
    ? detail.runs.map((run) => projectRun(run, rawApp, deps))
    : [];
  const payload = { ok: true, action: 'status', app: view, runs, releases: detail.releases ?? [] };
  return emit(io, 0, payload, [
    `App: ${appId}`,
    `  branch: ${view.branch ?? '—'}  current: ${view.currentRelease ?? '—'}  previous: ${view.previousRelease ?? '—'}`,
    `  process: ${view.process?.status ?? 'not running'}${view.process?.pid ? ` (pid ${view.process.pid})` : ''}`,
    `  deploying: ${view.deploying ? 'yes' : 'no'}`,
    ...(runs[0] ? [`  last run: ${runs[0].id} ${runs[0].status}${runs[0].error ? ` — ${runs[0].error}` : ''}`] : []),
  ]);
}

export async function deployCommand(action, args = [], opts = {}) {
  const deps = opts.deps ?? {};
  const d = defaults(deps);
  const io = makeIo(opts);
  const flags = opts.flags ?? new Set();

  if (!COMMAND_ACTIONS.deploy.includes(action)) {
    return fail(io, `Unknown deploy action: ${action}`, {}, [
      'Available: list, create, run <app>, rollback <app>, logs <app>, status <app>',
    ]).code;
  }

  try {
    if (action === 'list') return await listDeployments(d, io, deps);
    if (action === 'create') return await createDeployment({ ...opts, flags, deps }, d, io, deps);
    if (action === 'run' || action === 'rollback') {
      return await runAction(action, args[0], { ...opts, flags, args, deps }, d, io, deps);
    }
    if (action === 'logs') return await logsAction(args[0], { ...opts, flags, deps }, d, io, deps);
    if (action === 'status') return await statusAction(args[0], d, io, deps);
    return 1;
  } catch (error) {
    return fail(io, error?.message ?? String(error)).code;
  }
}
