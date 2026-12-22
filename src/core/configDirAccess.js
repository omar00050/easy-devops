/**
 * core/configDirAccess.js — can THIS process read and write the nginx and SSL
 * folders? (1.4.10 G.2)
 *
 * Incident: on a Windows Server an administrator ran `ezz --dash` from a
 * normal (non-elevated) terminal; every nginx and SSL action failed, while the
 * same actions from the Hub (through the service) worked. Nothing said why.
 *
 * The probe is the honest one: create a uniquely named file in the folder,
 * remove it, and list the folder. A permission model read from an ACL could
 * disagree with what the kernel actually allows; this cannot. Only EACCES and
 * EPERM count as "no access" — a missing folder is a different problem with
 * its own message elsewhere, and is reported as `missing`, not as a failure.
 *
 * The CLI turns a failure into the existing "Relaunch as administrator?" flow
 * (cli/elevation.js); the dashboard answers `403 elevation_required` with the
 * fix. Neither fails silently.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

import { isWindows } from './platform.js';

const DENIED = new Set(['EACCES', 'EPERM']);

/**
 * @param {string} dir
 * @param {{ fsApi?: typeof fs }} [opts]
 * @returns {{ dir: string, status: 'ok'|'denied'|'missing'|'error', code: string|null, op: string|null }}
 */
export function probeDirAccess(dir, { fsApi = fs } = {}) {
  const out = (status, code = null, op = null) => ({ dir, status, code, op });
  if (typeof dir !== 'string' || !dir.trim()) return out('missing');
  try {
    fsApi.readdirSync(dir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return out('missing', error.code, 'list');
    return out(DENIED.has(error?.code) ? 'denied' : 'error', error?.code ?? null, 'list');
  }
  const probe = path.join(dir, `.ez-access-${randomUUID()}`);
  try {
    fsApi.writeFileSync(probe, '', { flag: 'wx' });
  } catch (error) {
    return out(DENIED.has(error?.code) ? 'denied' : 'error', error?.code ?? null, 'write');
  }
  try {
    fsApi.unlinkSync(probe);
  } catch (error) {
    return out(DENIED.has(error?.code) ? 'denied' : 'error', error?.code ?? null, 'delete');
  }
  return out('ok');
}

/** The fix, per platform, for a process that cannot reach these folders. */
export function accessFix({ windows = isWindows, command = 'ezz' } = {}) {
  return windows
    ? `Run the same command from an Administrator PowerShell (${command}), `
      + 'or once: ezz service repair from an Administrator PowerShell, which gives your account access.'
    : `Run it as the user that owns the nginx and SSL folders, or with sudo (sudo ${command}); `
      + 'the dashboard needs Settings → Linux Permissions set up once.';
}

/**
 * @param {{ nginxDir?: string|null, sslDir?: string|null, fsApi?: typeof fs,
 *   windows?: boolean, command?: string }} opts
 * @returns {{ ok: boolean, failures: Array, results: Array, fix: string|null }}
 */
export function checkConfigDirAccess({
  nginxDir = null,
  sslDir = null,
  fsApi = fs,
  windows = isWindows,
  command = 'ezz',
} = {}) {
  // Linux: probe what Easy DevOps actually writes. Settings → Linux Permissions
  // hands the operator <nginxDir>/conf.d and the SSL folder, never /etc/nginx
  // itself (core/permissions.js MANAGED_LINUX_DIRS), so probing nginxDir refused
  // every nginx/SSL/domains write after the documented setup (1.4.20 real
  // Linux test, Debian 13). Windows keeps the whole nginx folder: nginx.exe,
  // conf and logs live there and the service repair grants all of it.
  const nginxTarget = (!windows && typeof nginxDir === 'string' && nginxDir.trim())
    ? path.posix.join(nginxDir, 'conf.d')
    : nginxDir;
  const dirs = [...new Set([nginxTarget, sslDir].filter((d) => typeof d === 'string' && d.trim()))];
  const results = dirs.map((dir) => probeDirAccess(dir, { fsApi }));
  const failures = results.filter((r) => r.status === 'denied');
  return {
    ok: failures.length === 0,
    failures,
    results,
    fix: failures.length ? accessFix({ windows, command }) : null,
  };
}

/** Whether an error thrown by an nginx/SSL operation is a permission denial. */
export function isAccessDenied(error) {
  return DENIED.has(error?.code) || /\b(?:EACCES|EPERM)\b|access is denied|permission denied/i.test(error?.message ?? '');
}
