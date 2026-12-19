/**
 * core/deploy/envFile.js
 *
 * Optional `.env` file for a release (`"envFile": true` in ez.json, off by
 * default). Writes the app's Environment-tab values into `<release>/.env`
 * before the deploy steps run, restricted to the app's account:
 *   - POSIX: mode 0600 (owner read/write only);
 *   - Windows: icacls removes inheritance and grants only the app account,
 *     SYSTEM and Administrators. On Windows Server the app account is the
 *     recorded operator SID (PM2 runs through the operator helper); on Windows
 *     Personal it is the current user. Contents are never logged.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  WINDOWS_SYSTEM_ROOT,
  isServerMode,
  isWindows,
  neutralCwd,
  windowsCurrentUserCmd,
  windowsPowerShellPath,
} from '../platform.js';
import { dbGet } from '../db.js';
import { runFile } from '../shell.js';

const SID_PATTERN = /^S-1-(?:5-21|12-1)(?:-\d+){2,}$/;

function validSid(value) {
  return typeof value === 'string' && SID_PATTERN.test(value.trim()) ? value.trim() : null;
}

function quoteEnvValue(value) {
  const text = String(value ?? '');
  if (text === '') return '""';
  if (/^[A-Za-z0-9_./:@%+,=-]+$/.test(text)) return text;
  return JSON.stringify(text);
}

/**
 * The `.env` text for an app Environment tab: sorted NAME=value lines, with
 * dotenv-compatible quoting for anything outside the unquoted set.
 */
export function serializeEnvFile(appEnv = {}) {
  const entries = Object.entries(appEnv ?? {})
    .filter(([name, value]) => typeof name === 'string' && name && typeof value === 'string')
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  return `${entries.map(([name, value]) => `${name}=${quoteEnvValue(value)}`).join('\n')}\n`;
}

function recordedOperatorSid(deps = {}) {
  try {
    const read = typeof deps.dbGet === 'function' ? deps.dbGet : dbGet;
    const state = read('service-state');
    return validSid(state?.operator?.sid) ?? validSid(state?.operatorHelper?.sid);
  } catch {
    return null;
  }
}

/**
 * Resolves the account allowed to read the generated `.env`.
 * @returns {Promise<{ ok: boolean, sid: string|null, source: string, error?: string }>}
 */
export async function resolveAppAccountSid({ deps = {} } = {}) {
  const injected = validSid(deps.appAccountSid ?? deps.currentUserSid);
  if (injected) return { ok: true, sid: injected, source: 'injected' };
  const win = deps.isWindows ?? isWindows;
  if (!win) return { ok: true, sid: null, source: 'posix' };
  const server = typeof deps.isServerMode === 'function' ? deps.isServerMode() : (deps.isServerMode ?? isServerMode());
  if (server) {
    const sid = recordedOperatorSid(deps);
    if (sid) return { ok: true, sid, source: 'operator' };
    return {
      ok: false,
      sid: null,
      source: 'none',
      error: 'Windows Server mode has no recorded operator account, so .env cannot be restricted to the app\'s account. Run ezz service repair from an Administrator PowerShell, then deploy again.',
    };
  }
  const run = deps.runFile ?? runFile;
  try {
    const result = await run(deps.powershellPath ?? windowsPowerShellPath(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsCurrentUserCmd(),
    ], { timeout: 20_000, cwd: deps.cwd ?? neutralCwd() });
    const line = `${result?.stdout ?? ''}`.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
    const sid = validSid(line.split('|')[0]);
    if (result?.success === true && sid) return { ok: true, sid, source: 'current-user' };
    return { ok: false, sid: null, source: 'none', error: 'could not determine the current user account for .env permissions.' };
  } catch (error) {
    return { ok: false, sid: null, source: 'none', error: `could not determine the current user account for .env permissions: ${error?.message ?? error}` };
  }
}

/**
 * Writes `<dir>/.env` from the app environment with restricted permissions.
 * Throws with a readable message on any failure; never logs values.
 */
export async function writeDeployEnvFile({ dir, appEnv = {}, deps = {} } = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('The release folder is missing, so .env cannot be written.');
  const target = path.join(dir, '.env');
  const content = serializeEnvFile(appEnv);
  fs.mkdirSync(dir, { recursive: true });

  let existing = null;
  try { existing = fs.lstatSync(target); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error('The release has a symbolic link at .env; remove it from the repository before enabling envFile.');
    if (!existing.isFile()) throw new Error('The release has a non-file entry at .env; remove it before enabling envFile.');
  }

  const win = deps.isWindows ?? isWindows;
  if (win) {
    // Create the path empty first so the environment values are never on disk
    // under inherited permissions.
    fs.writeFileSync(target, '', { encoding: 'utf8', mode: 0o600 });
    try {
      const account = await resolveAppAccountSid({ deps });
      if (!account.ok) throw new Error(account.error);
      const run = deps.runFile ?? runFile;
      const root = deps.systemRoot ?? process.env.SystemRoot ?? WINDOWS_SYSTEM_ROOT;
      const icacls = deps.icaclsPath ?? path.win32.join(root, 'System32', 'icacls.exe');
      const result = await run(icacls, [
        target,
        '/inheritance:r',
        '/grant:r', `*${account.sid}:F`,
        '/grant:r', '*S-1-5-18:F',
        '/grant:r', '*S-1-5-32-544:F',
      ], { timeout: 20_000, cwd: deps.cwd ?? dir });
      if (!result || result.success !== true) {
        const detail = String(result?.stderr || result?.stdout || result?.error || 'icacls failed').trim().slice(0, 300);
        throw new Error(`Could not restrict .env permissions to the app account: ${detail}`);
      }
      fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      try { fs.rmSync(target, { force: true }); } catch { /* best effort */ }
      throw new Error(error?.message ?? String(error));
    }
  } else {
    fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(target, 0o600);
  }
  return { ok: true, path: target, variables: Object.keys(appEnv ?? {}).length };
}
