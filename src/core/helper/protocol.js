/**
 * core/helper/protocol.js
 *
 * The operator helper wire protocol: constants, newline-delimited JSON
 * framing, the HMAC challenge used to prove the helper's identity, and the
 * fixed command allow-list the helper will run (Part A, 1.4.11).
 *
 * Nothing here spawns a process or touches the filesystem. The allow-list is
 * the security boundary for `exec`: the helper only ever spawns pm2, npm or
 * git with literal arguments from these tables — never a shell, never string
 * concatenation.
 */

import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export const HELPER_PIPE_NAME = 'easy-devops-operator-helper';
export const HELPER_PIPE_PATH = `\\\\.\\pipe\\${HELPER_PIPE_NAME}`;
export const HELPER_PROTOCOL_VERSION = 1;
export const HELPER_TASK_NAME = 'EasyDevOps-OperatorHelper';
export const HELPER_DIR_NAME = 'operator-helper';
export const HELPER_KEY_FILE = 'helper.key';
export const HELPER_STATUS_FILE = 'status.json';

export const OPERATOR_NGINX_COMMANDS = Object.freeze([
  'nginx-start',
  'nginx-stop',
  'nginx-restart',
  'nginx-reload',
  'nginx-test',
]);

/** A fresh 32-hex-character challenge/nonce from 16 random bytes. */
export function generateNonce() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * HMAC-SHA256 proof as lowercase hex. `key` may be a Buffer or the hex text
 * stored in helper.key.
 */
export function hmacProof(key, text) {
  const keyBuffer = Buffer.isBuffer(key) ? key : Buffer.from(String(key ?? ''), 'hex');
  return crypto.createHmac('sha256', keyBuffer).update(String(text ?? ''), 'utf8').digest('hex');
}

/** The service proves it knows the key over the helper's nonce and its own. */
export function clientProof(key, nonceH, nonceS, version) {
  return hmacProof(key, `client|${nonceH}|${nonceS}|${version}`);
}

/** The helper proves it knows the key in the other direction. */
export function helperProof(key, nonceS, nonceH, version) {
  return hmacProof(key, `helper|${nonceS}|${nonceH}|${version}`);
}

/** Constant-time proof comparison: length check, then timingSafeEqual. */
export function proofsMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Newline-delimited JSON parser for a stream of strings or Buffers.
 *
 * Handles CRLF, lines split across chunks, and optional final line without a
 * newline on end(). Oversized lines are dropped and reported through
 * onError(error); malformed JSON is reported there too, and parsing carries
 * on with the next line.
 *
 * @param {(obj: any) => void} onLine
 * @param {{ maxLine?: number, onError?: (err: Error) => void }} [options]
 * @returns {{ push: (chunk: string|Buffer) => void, end: (chunk?: string|Buffer) => void }}
 */
export function lineReader(onLine, { maxLine = 2 * 1024 * 1024, onError } = {}) {
  if (typeof onLine !== 'function') throw new TypeError('lineReader requires an onLine callback');
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let discarding = false;

  const report = (err) => {
    if (typeof onError !== 'function') return;
    try { onError(err); } catch { /* the error listener cannot stop the reader */ }
  };

  const emit = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      report(new Error(`Invalid JSON line: ${err.message}`));
      return;
    }
    try { onLine(parsed); } catch (err) { report(err); }
  };

  const consume = (text, flush = false) => {
    if (!text) {
      if (flush && !discarding && buffer) {
        const rest = buffer;
        buffer = '';
        emit(rest);
      }
      return;
    }
    let input = text;
    if (discarding) {
      const nl = input.indexOf('\n');
      if (nl === -1) return;
      discarding = false;
      input = input.slice(nl + 1);
      if (!input) return;
    }
    buffer += input;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.length > maxLine) {
        report(new Error(`Line exceeds ${maxLine} bytes`));
        continue;
      }
      emit(line);
    }
    if (buffer.length > maxLine) {
      report(new Error(`Line exceeds ${maxLine} bytes`));
      buffer = '';
      discarding = true;
    }
    if (flush && !discarding && buffer) {
      const rest = buffer;
      buffer = '';
      emit(rest);
    }
  };

  return {
    push(chunk) {
      if (chunk === undefined || chunk === null) return;
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      consume(text);
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) this.push(chunk);
      const tail = decoder.end();
      if (tail) consume(tail);
      consume('', true);
    },
  };
}

/** One NDJSON frame. */
export function encodeLine(obj) {
  return `${JSON.stringify(obj)}\n`;
}

// ─── Fixed command allow-list ────────────────────────────────────────────────

const SHELL_METACHARS = /[&|;<>$`]/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const NPM_NAME = /^[a-z0-9@/_.-]+$/i;
const NPM_FLAG = /^-{1,2}[A-Za-z0-9][A-Za-z0-9_.-]*(?:=[A-Za-z0-9@/_.:=,-]{1,200})?$/;
const NPM_FLAG_VALUE = /^[A-Za-z0-9@/_.:=,-]{1,200}$/;
const PROCESS_ENV_KEY = /^(?:GIT_SSH_COMMAND|GIT_TERMINAL_PROMPT|GIT_CONFIG_[A-Za-z0-9_]+|GIT_ASKPASS|SSH_ASKPASS)$/;
const STEP_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_STEP_ENV_NAME = 128;
export const MAX_STEP_ENV_VALUE = 16384;
const CMD_EXTRA_METACHARS = /[\^%!()]/;
const WINDOWS_BAD_PATH_CHARS = /[<>:"|?*]/;

/**
 * Allowed subcommands/forms. Anything not in this table is refused by
 * validateHelperCommand():
 *
 *   pm2  jlist | --version | save | resurrect | flush
 *        stop|restart|delete|describe <name>
 *        reload <name> | reload <abs file> --update-env
 *        logs <name> --lines <1..5000> --nostream [flags]
 *        start <abs script|abs .json config>
 *        start <abs script> --name <name> [-- <app args...>]
 *   npm  --version | view <name> version | install [-g pm2 | flags+values]
 *        ci|i [flags] | run|run-script <script> [-- args...]
 *        rebuild [<pkg>] [flags]
 *   git  --version | -C <abs dir> <sub> | <sub>   (sub is one of the git list)
 *
 * Every argument is checked first for length, control characters and shell
 * metacharacters (& | ; < > $ backtick). '&' is rejected everywhere, including
 * git URLs, so a URL with a query string is not accepted through the helper.
 */
export function validateHelperCommand({ cmd, argv } = {}) {
  const fail = (error) => ({
    ok: false,
    code: 'command_not_allowed',
    error: `${error} The operator helper only runs the fixed allow-list of pm2, npm and git commands; run the command directly in a terminal if it is needed.`,
  });

  if (cmd !== 'pm2' && cmd !== 'npm' && cmd !== 'git' && cmd !== 'powershell' && cmd !== 'cmd') {
    return fail(`"${String(cmd)}" is not allowed; the helper only runs pm2, npm, git, powershell script files or cmd batch files.`);
  }
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 128) {
    return fail('The command needs between 1 and 128 arguments.');
  }
  for (const arg of argv) {
    if (typeof arg !== 'string') return fail('Every argument must be a string.');
    if (arg.length < 1 || arg.length > 4096) return fail('Every argument must be between 1 and 4096 characters.');
    if (CONTROL_CHARS.test(arg)) return fail('Arguments cannot contain control characters, NUL, CR or newline.');
    if (SHELL_METACHARS.test(arg)) {
      return fail('Arguments cannot contain shell metacharacters (& | ; < > $ `).');
    }
    if (/^\s+$/.test(arg)) return fail('Arguments cannot be only whitespace.');
  }

  let result;
  if (cmd === 'pm2') result = validatePm2(argv);
  else if (cmd === 'npm') result = validateNpm(argv);
  else if (cmd === 'git') result = validateGit(argv);
  else if (cmd === 'powershell') result = validatePowershellArgv(argv);
  else result = validateCmdArgv(argv);

  if (result !== true) return fail(result);
  return { ok: true, cmd, argv: [...argv] };
}

/** Absolute path for the helper: drive letter + separator, or leading '/', no '..'. */
function isAbsolutePath(value) {
  if (!value || typeof value !== 'string') return false;
  if (!(/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/'))) return false;
  return !value.split(/[\\/]+/).includes('..');
}

/** An app name or similar single token: non-empty and never an option. */
function isNameArg(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-');
}

const PM2_SUBCOMMANDS = new Set([
  'jlist', '--version', 'save', 'resurrect', 'flush',
  'stop', 'restart', 'reload', 'delete', 'start', 'logs', 'describe',
]);
const PM2_NO_ARGS = new Set(['jlist', '--version', 'save', 'resurrect', 'flush']);
const PM2_ONE_NAME = new Set(['stop', 'restart', 'delete', 'describe']);

function validatePm2(argv) {
  const sub = argv[0];
  if (!PM2_SUBCOMMANDS.has(sub)) return `pm2 "${sub}" is not in the helper allow-list.`;

  if (PM2_NO_ARGS.has(sub)) {
    if (argv.length !== 1) return `pm2 ${sub} takes no further arguments.`;
    return true;
  }

  if (PM2_ONE_NAME.has(sub)) {
    if (argv.length !== 2 || !isNameArg(argv[1])) return `pm2 ${sub} takes exactly one app name (not starting with "-").`;
    return true;
  }

  if (sub === 'reload') {
    if (argv.length === 2 && isNameArg(argv[1])) return true;
    if (argv.length === 3 && isAbsolutePath(argv[1]) && argv[2] === '--update-env') return true;
    return 'pm2 reload takes one app name, or an absolute config file followed by --update-env.';
  }

  if (sub === 'logs') {
    if (argv.length < 2 || !isNameArg(argv[1])) {
      return 'pm2 logs takes an app name followed by --lines <1..5000> --nostream.';
    }
    let sawLines = false;
    let sawNostream = false;
    for (let i = 2; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === '--lines') {
        const value = argv[i + 1];
        if (sawLines || typeof value !== 'string' || !/^\d+$/.test(value)) {
          return 'pm2 logs needs --lines followed by a whole number from 1 to 5000.';
        }
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 5000) return 'pm2 logs --lines must be between 1 and 5000.';
        sawLines = true;
        i += 1;
      } else if (token === '--nostream') {
        if (sawNostream) return 'pm2 logs --nostream was given twice.';
        sawNostream = true;
      } else if (token.startsWith('-')) {
        // Extra logs flags are allowed only as option tokens.
      } else {
        return 'pm2 logs only accepts --lines <n>, --nostream, and extra flags starting with "-".';
      }
    }
    if (!sawLines || !sawNostream) return 'pm2 logs requires --lines <1..5000> and --nostream.';
    return true;
  }

  if (sub === 'start') {
    if (argv.length < 2 || !isAbsolutePath(argv[1])) {
      return 'pm2 start takes an absolute script or config file path.';
    }
    if (argv.length === 2) return true; // script path, or absolute .json ecosystem/config
    if (argv[2] === '--name') {
      if (argv.length < 4 || !isNameArg(argv[3])) {
        return 'pm2 start <file> --name needs an app name.';
      }
      if (argv.length === 4) return true;
      if (argv[4] !== '--') return 'pm2 start <file> --name <name> only accepts script arguments after --.';
      if (argv.length < 6) return 'pm2 start <file> --name <name> -- needs at least one script argument after --.';
      return true;
    }
    return 'pm2 start accepts an absolute script/config path, optionally followed by --name <name> [-- args...].';
  }

  return `pm2 "${sub}" is not in the helper allow-list.`;
}

const NPM_SUBCOMMANDS = new Set([
  '--version', 'view', 'install', 'ci', 'i', 'run', 'run-script', 'rebuild',
]);

const NPM_PREFIX_TOKEN = /^--prefix=(.+)$/;

/**
 * Validates one `--prefix=<absolute dir>` token (the operator helper runs npm
 * in a neutral cwd, so deploy steps name their release directory this way).
 * Returns true (ok), false (malformed / not absolute), or null (not a prefix).
 */
function checkNpmPrefixToken(token) {
  const match = NPM_PREFIX_TOKEN.exec(token);
  if (!match) return token === '--prefix' ? false : null;
  return isAbsolutePath(match[1]);
}

function consumeLeadingNpmPrefix(list) {
  if (list.length === 0) return { ok: true, rest: list };
  if (!/^--prefix(?:=|$)/.test(list[0])) return { ok: true, rest: list };
  const verdict = checkNpmPrefixToken(list[0]);
  if (verdict === true) return { ok: true, rest: list.slice(1) };
  if (list[0] === '--prefix' && list.length > 1 && isAbsolutePath(list[1])) {
    return { ok: true, rest: list.slice(2) };
  }
  return { ok: false, error: 'npm --prefix must be an absolute path with no "..".' };
}

function validateNpmFlags(tokens, { allowValues = false, allowEmpty = true } = {}) {
  if (tokens.length === 0) return allowEmpty ? true : 'Flags are required here.';
  let previousWasFlag = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (NPM_PREFIX_TOKEN.test(token) || token === '--prefix') {
      if (token === '--prefix' && allowValues && typeof tokens[i + 1] === 'string' && isAbsolutePath(tokens[i + 1])) {
        previousWasFlag = false;
        i += 1;
        continue;
      }
      if (checkNpmPrefixToken(token) !== true) return 'npm --prefix must be an absolute path with no "..".';
      previousWasFlag = false;
      continue;
    }
    if (token.startsWith('-')) {
      if (!NPM_FLAG.test(token)) return `"${token}" is not an allowed npm flag.`;
      previousWasFlag = !token.includes('=');
    } else if (allowValues && previousWasFlag) {
      if (!NPM_FLAG_VALUE.test(token)) return `"${token}" is not an allowed npm flag value.`;
      previousWasFlag = false;
    } else {
      return `"${token}" is not an allowed npm argument here; only flags are accepted.`;
    }
  }
  return true;
}

function validateNpm(argv) {
  const sub = argv[0];
  if (!NPM_SUBCOMMANDS.has(sub)) return `npm "${sub}" is not in the helper allow-list.`;

  if (sub === '--version') {
    if (argv.length !== 1) return 'npm --version takes no arguments.';
    return true;
  }

  if (sub === 'view') {
    if (argv.length !== 3) return 'npm view must be exactly: view <package> version.';
    if (!NPM_NAME.test(argv[1])) return 'npm view takes a plain package name.';
    if (argv[2] !== 'version') return 'npm view is only allowed for <package> version.';
    return true;
  }

  if (sub === 'install') {
    const rest = argv.slice(1);
    if (rest.length === 2 && rest[0] === '-g' && rest[1] === 'pm2') return true;
    if (rest.includes('-g') || rest.includes('--global')) {
      return 'npm install -g is only allowed as exactly: npm install -g pm2.';
    }
    return validateNpmFlags(rest, { allowValues: true, allowEmpty: true });
  }

  if (sub === 'ci' || sub === 'i') {
    return validateNpmFlags(argv.slice(1), { allowValues: false, allowEmpty: true });
  }

  if (sub === 'run' || sub === 'run-script') {
    let rest = argv.slice(1);
    const leading = consumeLeadingNpmPrefix(rest);
    if (!leading.ok) return leading.error;
    rest = leading.rest;
    if (rest.length < 1) return `npm ${sub} takes a script name.`;
    const script = rest[0];
    if (!isNameArg(script) || /\s/.test(script)) return `npm ${sub} takes one script name.`;
    rest = rest.slice(1);
    if (rest.length === 0) return true;
    const after = consumeLeadingNpmPrefix(rest);
    if (!after.ok) return after.error;
    rest = after.rest;
    if (rest.length === 0) return true;
    if (rest[0] !== '--') return `npm ${sub} <script> accepts extra arguments only after -- (or a --prefix=<dir> option).`;
    if (rest.length < 2) return `npm ${sub} <script> -- needs at least one argument after --.`;
    return true;
  }

  if (sub === 'rebuild') {
    let rest = argv.slice(1);
    const leading = consumeLeadingNpmPrefix(rest);
    if (!leading.ok) return leading.error;
    rest = leading.rest;
    if (rest.length === 0) return true;
    if (!rest[0].startsWith('-')) {
      if (!NPM_NAME.test(rest[0])) return 'npm rebuild takes one plain package name.';
      rest = rest.slice(1);
    }
    const after = consumeLeadingNpmPrefix(rest);
    if (!after.ok) return after.error;
    rest = after.rest;
    return validateNpmFlags(rest, { allowValues: false, allowEmpty: true });
  }

  return `npm "${sub}" is not in the helper allow-list.`;
}

const GIT_SUBCOMMANDS = new Set([
  '--version', 'ls-remote', 'init', 'remote', 'fetch', 'checkout', 'reset',
  'rev-parse', 'clean', 'config', 'log', 'clone', 'status',
]);

function validateGit(argv) {
  let rest = argv;
  if (argv[0] === '-C') {
    if (argv.length < 3) return 'git -C needs an absolute directory and a subcommand.';
    if (!isAbsolutePath(argv[1])) return 'git -C needs an absolute directory path.';
    rest = argv.slice(2);
  }
  const sub = rest[0];
  if (!GIT_SUBCOMMANDS.has(sub)) return `git "${sub}" is not in the helper allow-list.`;
  if (sub === '--version' && rest.length !== 1) return 'git --version takes no further arguments.';
  return true;
}

/**
 * A relative script path inside the release folder: no drive, no leading
 * slash/backslash, no "..", no Windows-invalid characters, and one of the
 * allowed extensions (lower-case, with the dot).
 */
export function isRelativeScriptPath(value, extensions) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false;
  if (CONTROL_CHARS.test(value)) return false;
  if (/^[\\/]/.test(value) || /^[A-Za-z]:/.test(value)) return false;
  if (WINDOWS_BAD_PATH_CHARS.test(value)) return false;
  const segments = value.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.some((segment) => segment === '..')) return false;
  const name = segments[segments.length - 1];
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return extensions.includes(name.slice(dot).toLowerCase());
}

function validateScriptArg(arg) {
  if (typeof arg !== 'string' || arg.length < 1 || arg.length > 4096) return 'Every script argument must be 1 to 4096 characters.';
  if (CONTROL_CHARS.test(arg)) return 'Script arguments cannot contain control characters, NUL, CR or newline.';
  if (SHELL_METACHARS.test(arg)) return 'Script arguments cannot contain shell metacharacters (& | ; < > $ `).';
  return null;
}

const POWERSHELL_FORM = 'powershell -NoProfile [-NonInteractive] -ExecutionPolicy Bypass -File <relative .ps1 inside the release> [args]';

function parsePowershellArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 5 || String(argv[0]).toLowerCase() !== '-noprofile') {
    return { error: `powershell must be: ${POWERSHELL_FORM}` };
  }
  let i = 1;
  let nonInteractive = false;
  if (String(argv[i] ?? '').toLowerCase() === '-noninteractive') {
    nonInteractive = true;
    i += 1;
  }
  if (String(argv[i] ?? '').toLowerCase() !== '-executionpolicy'
      || String(argv[i + 1] ?? '').toLowerCase() !== 'bypass') {
    return { error: `powershell must be: ${POWERSHELL_FORM}` };
  }
  i += 2;
  if (String(argv[i] ?? '').toLowerCase() !== '-file') {
    return { error: 'powershell requires -File <relative .ps1> after -ExecutionPolicy Bypass.' };
  }
  i += 1;
  const script = argv[i];
  if (!isRelativeScriptPath(script, ['.ps1'])) {
    return { error: 'powershell -File must name a relative .ps1 script inside the release folder (no drive, leading slash or "..").' };
  }
  const rest = argv.slice(i + 1);
  for (const arg of rest) {
    const problem = validateScriptArg(arg);
    if (problem) return { error: problem };
  }
  return {
    argv: ['-NoProfile', ...(nonInteractive ? ['-NonInteractive'] : []), '-ExecutionPolicy', 'Bypass', '-File', script, ...rest],
  };
}

function validatePowershellArgv(argv) {
  const parsed = parsePowershellArgv(argv);
  if (parsed.error) return parsed.error;
  if (parsed.argv.join('\u0000') !== argv.join('\u0000')) {
    return 'powershell must be in canonical form: -NoProfile [-NonInteractive] -ExecutionPolicy Bypass -File <relative .ps1> [args].';
  }
  return true;
}

function parseCmdArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 2 || String(argv[0]).toLowerCase() !== '/c') {
    return { error: 'cmd must be: cmd /c <relative .bat or .cmd inside the release> [args]' };
  }
  const script = argv[1];
  if (!isRelativeScriptPath(script, ['.bat', '.cmd'])) {
    return { error: 'cmd /c must name a relative .bat or .cmd script inside the release folder (no drive, leading slash or "..").' };
  }
  if (CMD_EXTRA_METACHARS.test(script)) {
    return { error: 'The cmd script path cannot contain cmd operators (^ % ! ( )).' };
  }
  const rest = argv.slice(2);
  for (const arg of rest) {
    const problem = validateScriptArg(arg);
    if (problem) return { error: problem };
    if (CMD_EXTRA_METACHARS.test(arg)) return { error: 'cmd arguments cannot contain cmd operators (^ % ! ( )).' };
  }
  return { argv: ['/c', script, ...rest] };
}

function validateCmdArgv(argv) {
  const parsed = parseCmdArgv(argv);
  if (parsed.error) return parsed.error;
  if (parsed.argv.join('\u0000') !== argv.join('\u0000')) {
    return 'cmd must be in canonical form: /c <relative .bat or .cmd> [args].';
  }
  return true;
}

/**
 * Parses one repo step command for the helper (`npm`, `node` or `git`).
 *
 * Quote-aware tokenizer (single/double quotes). Rejects shell operators,
 * redirection and substitution anywhere: &&, ||, ;, |, &, >, <, $(, backtick,
 * newline. The resulting argv must pass the same fixed allow-list; `node`
 * accepts a script path followed by literal arguments.
 */
export function parseSimpleCommand(commandLine) {
  const reject = (error) => ({
    ok: false,
    error: `${error} Only simple npm/node/git commands can run through the operator helper.`,
  });

  if (typeof commandLine !== 'string' || !commandLine.trim()) {
    return reject('The deploy command is empty.');
  }
  if (/[\r\n]/.test(commandLine)) return reject('The deploy command cannot contain a newline.');
  if (commandLine.includes('`') || commandLine.includes('$(')) {
    return reject('The deploy command cannot use command substitution ($(...) or backticks).');
  }

  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (quote) {
      if (ch === quote) quote = null;
      else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if ('&|;<>'.includes(ch)) {
      return reject(`The deploy command uses a shell operator or redirection (${ch}).`);
    }
    current += ch;
    hasToken = true;
  }
  if (quote) return reject('The deploy command has an unclosed quote.');
  if (hasToken) tokens.push(current);
  if (tokens.length === 0) return reject('The deploy command is empty.');

  const [cmd, ...argv] = tokens;
  const commandName = String(cmd).toLowerCase();
  if (commandName === 'powershell' || commandName === 'powershell.exe') {
    const parsed = parsePowershellArgv(argv);
    if (parsed.error) return reject(parsed.error);
    return { ok: true, cmd: 'powershell', argv: parsed.argv };
  }
  if (commandName === 'cmd' || commandName === 'cmd.exe') {
    const parsed = parseCmdArgv(argv);
    if (parsed.error) return reject(parsed.error);
    return { ok: true, cmd: 'cmd', argv: parsed.argv };
  }
  if (cmd !== 'npm' && cmd !== 'git' && cmd !== 'node') {
    return reject(`"${cmd}" cannot run through the operator helper.`);
  }

  if (cmd === 'node') {
    if (argv.length === 0) return reject('node needs a script path.');
    const script = argv[0];
    if (script.startsWith('-')) return reject('node needs a script path first, not an option.');
    if (argv.length > 128) return reject('node accepts at most 128 arguments.');
    for (const arg of argv) {
      if (arg.length < 1 || arg.length > 4096) return reject('Every node argument must be 1 to 4096 characters.');
      if (CONTROL_CHARS.test(arg)) return reject('node arguments cannot contain control characters or newlines.');
      if (SHELL_METACHARS.test(arg)) return reject('node arguments cannot contain shell metacharacters (& | ; < > $ backtick).');
    }
    return { ok: true, cmd: 'node', argv: [...argv] };
  }

  const checked = validateHelperCommand({ cmd, argv });
  if (!checked.ok) return reject(checked.error);
  return { ok: true, cmd: checked.cmd, argv: checked.argv };
}

/** True for an env variable the service may pass to an ordinary helper command. */
export function isAllowedExecEnvName(name) {
  return typeof name === 'string' && PROCESS_ENV_KEY.test(name);
}

/** A valid app-environment name (letters, digits, underscore; not starting with a digit). */
export function isStepEnvName(name) {
  return typeof name === 'string' && name.length <= MAX_STEP_ENV_NAME && STEP_ENV_KEY.test(name);
}
