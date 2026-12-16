/**
 * cli/commands/shared.js
 *
 * Small helpers shared by the direct CLI subcommands: flag/option reading,
 * human vs `--json` output, confirmations, prompts, the G.2 access gate and
 * the local action log. No nginx/SSL file logic lives here or in any command
 * module: every write goes through the shared core modules.
 */

import inquirer from 'inquirer';
import { recordLocalAction as defaultRecordLocalAction } from '../../core/actionLog.js';
import { redactSecrets as coreRedactSecrets } from '../../core/deploy/engine.js';
import { ensureConfigDirAccess as defaultEnsureConfigDirAccess } from './access.js';

export function hasFlag(flags, name) {
  if (flags instanceof Set) return flags.has(name);
  if (Array.isArray(flags)) return flags.includes(name);
  return Boolean(flags?.[name]);
}

export function optionValue(options, name) {
  if (!options || typeof options !== 'object') return undefined;
  const value = options[name];
  return value === undefined ? undefined : value;
}

export function makeIo(opts = {}) {
  const deps = opts.deps ?? {};
  const flags = opts.flags;
  const json = hasFlag(flags, 'json') || opts.json === true;
  const writeOut = typeof deps.stdout === 'function'
    ? deps.stdout
    : (text) => process.stdout.write(String(text));
  const writeErr = typeof deps.stderr === 'function'
    ? deps.stderr
    : (text) => process.stderr.write(String(text));

  return {
    json,
    line(text = '') {
      if (!json) writeOut(`${text}\n`);
    },
    raw(text = '') {
      if (!json) writeOut(String(text));
    },
    errLine(text = '') {
      if (!json) writeErr(`${text}\n`);
    },
    jsonOut(value) {
      writeOut(`${JSON.stringify(value)}\n`);
    },
  };
}

export function emit(io, code, payload, humanLines = []) {
  if (io.json) {
    io.jsonOut(payload);
  } else {
    for (const line of humanLines) io.line(line);
  }
  return code;
}

export function fail(io, message, extra = {}, humanLines = null) {
  const payload = { ok: false, error: message, ...extra };
  if (io.json) {
    io.jsonOut(payload);
  } else {
    io.errLine(message);
    for (const line of humanLines ?? []) io.errLine(line);
  }
  return { ok: false, payload, code: 1 };
}

export function isInteractive(deps = {}) {
  if (typeof deps.isInteractive === 'function') return Boolean(deps.isInteractive());
  if (typeof deps.isInteractive === 'boolean') return deps.isInteractive;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function promptWith(deps, questions) {
  const prompt = typeof deps.prompt === 'function' ? deps.prompt : inquirer.prompt;
  return prompt(questions);
}

/**
 * A normal confirmation. `--yes` answers yes; a pipe answers the default.
 * @returns {Promise<boolean|null>} null when the prompt was cancelled (Ctrl+C)
 */
export async function askConfirm(message, { defaultValue = false, yes = false, deps = {} } = {}) {
  if (yes) return true;
  if (!isInteractive(deps)) return defaultValue;
  try {
    const answer = await promptWith(deps, [{
      type: 'confirm',
      name: 'confirm',
      message,
      default: defaultValue,
    }]);
    return Boolean(answer.confirm);
  } catch (error) {
    if (error?.name === 'ExitPromptError') return null;
    throw error;
  }
}

/**
 * A confirmation `--yes` must never imply: stopping nginx for standalone ACME,
 * or disabling a distribution default site. Only a real person at a terminal
 * can say yes (or the dedicated flag).
 */
export async function askExplicitConfirm(message, { defaultValue = false, deps = {} } = {}) {
  if (!isInteractive(deps)) return false;
  try {
    const answer = await promptWith(deps, [{
      type: 'confirm',
      name: 'confirm',
      message,
      default: defaultValue,
    }]);
    return Boolean(answer.confirm);
  } catch (error) {
    if (error?.name === 'ExitPromptError') return null;
    throw error;
  }
}

export async function askList(message, choices, { defaultValue, deps = {} } = {}) {
  const answer = await promptWith(deps, [{
    type: 'list',
    name: 'choice',
    message,
    choices,
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
  }]);
  return answer.choice;
}

export async function askInput(message, { defaultValue, deps = {}, validate } = {}) {
  const answer = await promptWith(deps, [{
    type: 'input',
    name: 'value',
    message,
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    ...(validate ? { validate } : {}),
  }]);
  return answer.value;
}

/** Records a successful local CLI mutation. Never throws, never carries a payload. */
export function recordAction(deps, action, target = null) {
  const record = deps.recordLocalAction ?? defaultRecordLocalAction;
  try {
    record({ source: 'cli', action, target: target ?? null });
  } catch { /* recording must not fail the action */ }
}

/** G.2 gate before a write command. Returns null when it may proceed, else an exit code. */
export async function gateWriteCommand({
  command,
  action,
  args = [],
  argv,
  yes = false,
  json = false,
  what,
  deps = {},
}) {
  const ensure = deps.ensureConfigDirAccess ?? defaultEnsureConfigDirAccess;
  const gate = await ensure({
    args: argv ?? [command, action, ...args].filter((part) => part !== undefined && part !== null),
    yes,
    json,
    what: what ?? `\`ezz ${[command, action, ...args].filter(Boolean).join(' ')}\``,
    deps: {
      checkConfigDirAccess: deps.checkConfigDirAccess,
      loadConfig: deps.loadConfig,
      config: deps.config,
      isWindows: deps.isWindows,
      isInteractive: deps.isInteractive,
      requireElevation: deps.requireElevation,
      elevationDeps: deps.elevationDeps,
      log: deps.log,
      checkOptions: deps.checkOptions,
    },
  });
  if (gate && gate.proceed === true) return null;
  return gate?.code ?? 1;
}

/** Masks the app's environment values and token in any text about to be printed. */
export function maskSecrets(text, deps = {}, env = {}, token = null) {
  const redact = deps.redactSecrets ?? coreRedactSecrets;
  try {
    return redact(String(text ?? ''), env ?? {}, token ?? null);
  } catch {
    return String(text ?? '');
  }
}

/** Runs a core call with console.log/error muted so --json stays one document. */
export async function withQuietConsole(fn) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
}

/** Standard error envelope for --json. */
export function errorPayload(error, extra = {}) {
  return {
    ok: false,
    error: typeof error === 'string' ? error : (error?.message ?? String(error)),
    ...extra,
  };
}
