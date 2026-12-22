/**
 * cli/commands/access.js
 *
 * G.2: before `--dash` starts and before any nginx/ssl/domains write command,
 * prove this process can write the live nginx and SSL folders. A denied probe
 * on Windows offers the existing "Relaunch as administrator?" flow in a real
 * terminal; everywhere else (and with --yes / --json / no TTY) it prints the
 * exact fix and exits 1. Linux only ever prints the sudo / Linux Permissions
 * hint — it never prompts for a password.
 */

import { loadConfig } from '../../core/config.js';
import { isWindows } from '../../core/platform.js';
import { checkConfigDirAccess } from '../../core/configDirAccess.js';

function defaultInteractive() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * @param {Object} [opts]
 * @param {string[]} [opts.args]     The CLI arguments, for the elevated copy
 * @param {boolean} [opts.yes]       `--yes` was passed (never relaunches here)
 * @param {boolean} [opts.json]      JSON output mode (treat as unattended)
 * @param {string} [opts.what]       What needs the folders, for the message
 * @param {Object} [opts.deps]       Injected collaborators (tests)
 * @returns {Promise<{ proceed: boolean, code?: number, result?: Object }>}
 */
export async function ensureConfigDirAccess({
  args = [],
  yes = false,
  json = false,
  what = 'This action',
  deps = {},
} = {}) {
  const readConfig = deps.loadConfig ?? loadConfig;
  const config = deps.config ?? readConfig() ?? {};
  const win = deps.isWindows ?? isWindows;
  const command = deps.command ?? `ezz ${args.filter(Boolean).join(' ')}`.trim();
  const check = deps.checkConfigDirAccess ?? checkConfigDirAccess;
  const log = deps.log ?? ((text) => process.stdout.write(`${text}\n`));

  const result = check({
    nginxDir: config.nginxDir,
    sslDir: config.sslDir,
    windows: win,
    command,
    ...(deps.checkOptions ?? {}),
  });

  if (result?.ok) return { proceed: true, result };

  // Only EACCES/EPERM failures are in `failures`; a missing folder is not a
  // permission problem and has its own message elsewhere.
  const fix = result?.fix
    ?? (win
      ? `Run the same command from an Administrator PowerShell (${command}), `
        + 'or once: ezz service repair from an Administrator PowerShell, which gives your account access.'
      : `Run it as the user that owns the nginx and SSL folders, or with sudo (sudo ${command}); `
        + 'the dashboard needs Settings → Linux Permissions set up once.');

  // --json promises one JSON document and nothing else, also for this refusal.
  const say = (text) => (json
    ? log(JSON.stringify({
      ok: false,
      code: 'config_dir_access_denied',
      error: text,
      dirs: (result?.failures ?? []).map((f) => f.dir),
    }))
    : log(`  ${text}`));

  if (!win) {
    say(fix);
    return { proceed: false, code: 1, result };
  }

  const interactive = json ? false : (deps.isInteractive ?? defaultInteractive)();
  if (yes || !interactive) {
    say(fix);
    return { proceed: false, code: 1, result };
  }

  const requireElevation = deps.requireElevation
    ?? (await import('../elevation.js')).requireElevation;
  const gate = await requireElevation({
    args,
    what,
    // --yes never skips this particular question: it is handled above.
    yes: false,
    deps: deps.elevationDeps ?? {},
  });
  if (gate.proceed) {
    // Already elevated yet the kernel still denies the folders: no relaunch
    // can help. Print the exact fix.
    log(`  ${fix}`);
    return { proceed: false, code: 1, result };
  }
  return {
    proceed: false,
    code: gate.code === 0 ? 0 : 1,
    result,
    handedOff: gate.code === 0,
  };
}
