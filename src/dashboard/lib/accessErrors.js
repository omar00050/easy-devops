/**
 * dashboard/lib/accessErrors.js
 *
 * Maps an EACCES/EPERM from an nginx or SSL operation to the same 403
 * `elevation_required` answer the service controller already uses (G.2).
 * The dashboard never elevates and never prompts: it names the exact command,
 * shell and fix so the operator can do it in their own terminal.
 */

import { isWindows } from '../../core/platform.js';
import { accessFix, isAccessDenied } from '../../core/configDirAccess.js';

/**
 * The body for `403 elevation_required`.
 *
 * Both `error` (the existing shape across the dashboard) and `code` (the
 * 1.4.10 machine-readable field) carry `elevation_required` so older and newer
 * clients agree.
 *
 * @param {Error|Object} err
 * @param {{ command?: string, shell?: string }} [opts]
 */
export function elevationRequiredBody(err, { command, shell } = {}) {
  const windows = isWindows;
  const resolvedShell = shell ?? (windows ? 'Administrator PowerShell' : 'a terminal with sudo');
  const resolvedCommand = command ?? (windows ? 'ezz --dash' : 'sudo ezz --dash');
  return {
    error: 'elevation_required',
    code: 'elevation_required',
    message: err?.message
      ? String(err.message)
      : 'This process cannot write to the nginx or SSL folder.',
    command: resolvedCommand,
    shell: resolvedShell,
    // accessFix adds its own `sudo` on Linux: hand it the bare command, or the
    // fix read "sudo sudo ezz --dash" (1.4.20 real Linux test).
    fix: accessFix({ windows, command: windows ? resolvedCommand : resolvedCommand.replace(/^sudo\s+/, '') }),
  };
}

/**
 * Sends 403 elevation_required when `err` is a permission denial. Returns
 * true when it answered, false so the caller can handle other errors.
 *
 * @param {Error|Object} err
 * @param {import('express').Response} res
 * @param {{ command?: string, shell?: string }} [opts]
 */
export function sendAccessDenied(err, res, opts) {
  if (!isAccessDenied(err)) return false;
  res.status(403).json(elevationRequiredBody(err, opts));
  return true;
}

export { isAccessDenied };
