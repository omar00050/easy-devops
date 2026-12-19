/**
 * core/helper/stepScript.js
 *
 * Resolves a PowerShell or cmd script a deploy step names relative to the
 * release folder. The lexical check (no drive, no leading slash, no "..") and
 * the real-path check (symlinks/junctions cannot escape the release) are the
 * same code for the engine's preflight and the helper before it spawns.
 */

import fs from 'node:fs';
import path from 'node:path';

import { isRelativeScriptPath } from './protocol.js';

function insidePath(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The script argument of a validated step command, or null. */
export function stepCommandScript(cmd, argv) {
  if (!Array.isArray(argv)) return null;
  if (cmd === 'powershell') {
    const index = argv.findIndex((token) => String(token).toLowerCase() === '-file');
    if (index === -1 || index + 1 >= argv.length) return null;
    return { script: argv[index + 1], extensions: ['.ps1'], index: index + 1 };
  }
  if (cmd === 'cmd') {
    if (argv.length < 2) return null;
    return { script: argv[1], extensions: ['.bat', '.cmd'], index: 1 };
  }
  return null;
}

/**
 * Resolves and verifies a relative script path inside `stepDir`.
 *
 * With `mustExist: false` this is the lexical containment check only (used by
 * the engine before any step runs, since an earlier step may create the file).
 */
export function resolveReleaseScriptPath(stepDir, scriptArg, extensions, {
  mustExist = true,
  fsApi = fs,
} = {}) {
  if (typeof stepDir !== 'string' || !path.isAbsolute(stepDir)) {
    return { ok: false, error: 'The release folder path is not absolute.' };
  }
  if (!isRelativeScriptPath(scriptArg, extensions)) {
    return { ok: false, error: `"${String(scriptArg)}" is not a relative ${extensions.join(' or ')} script inside the release folder.` };
  }
  const lexicalRoot = path.resolve(stepDir);
  const candidate = path.resolve(lexicalRoot, scriptArg);
  if (!insidePath(candidate, lexicalRoot)) {
    return { ok: false, error: `"${scriptArg}" resolves outside the release folder.` };
  }
  if (!mustExist) return { ok: true, path: candidate, lexical: true };

  let root;
  try {
    if (!fsApi.statSync(lexicalRoot).isDirectory()) {
      return { ok: false, error: `The release folder does not exist: ${stepDir}` };
    }
    root = fsApi.realpathSync(lexicalRoot);
  } catch {
    return { ok: false, error: `The release folder does not exist: ${stepDir}` };
  }
  let real;
  try {
    real = fsApi.realpathSync(candidate);
  } catch {
    return { ok: false, error: `The script "${scriptArg}" was not found in the release folder.` };
  }
  if (!insidePath(real, root)) {
    return { ok: false, error: `The script "${scriptArg}" resolves outside the release folder.` };
  }
  try {
    if (!fsApi.statSync(real).isFile()) {
      return { ok: false, error: `The script "${scriptArg}" is not a file in the release folder.` };
    }
  } catch {
    return { ok: false, error: `The script "${scriptArg}" was not found in the release folder.` };
  }
  const name = path.basename(real);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || !extensions.includes(name.slice(dot).toLowerCase())) {
    return { ok: false, error: `The script "${scriptArg}" must be a ${extensions.join(' or ')} file.` };
  }
  return { ok: true, path: real };
}
