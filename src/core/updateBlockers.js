/**
 * core/updateBlockers.js
 *
 * Best-effort Windows helpers for the 1.4.11 update EBUSY fix.
 *
 * On Windows an open handle or a process whose working directory is the
 * package folder makes `npm install -g` fail with EBUSY (errno -4082). The
 * updater cannot close another process, so it lists the blocking processes
 * with the exact next step for each one. Nothing here ever kills anything.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { isWindows, neutralCwd, powerShellLiteral } from './platform.js';
import { getShell, runFile as defaultRunFile } from './shell.js';
import { packageRoot } from './installSource.js';

export const PACKAGE = 'easy-devops';
export const PM2_FIX = 'cd C:\\ && pm2 save && pm2 update (apps restart for a few seconds)';
export const PM2_FIX_NOTE = 'apps restart for a few seconds';

/**
 * The one PowerShell query that lists every process with its pid, name,
 * command line, executable, current directory (read from the PEB, best
 * effort) and the loaded modules under the package folder.
 *
 * The returned JSON is parsed and filtered in JavaScript; a process that
 * denies access simply comes back with a null cwd and no modules.
 */
function buildHolderQuery(packageFolder) {
  const folder = String(packageFolder ?? '');
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$folder = ${powerShellLiteral(folder)}`,
    "$prefix = $folder.TrimEnd('\\') + '\\'",
    '$prefixLower = $prefix.ToLowerInvariant()',
    'try {',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public class EzProcCwd {',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  struct PROCESS_BASIC_INFORMATION { public IntPtr Reserved1; public IntPtr PebBaseAddress; public IntPtr Reserved2_0; public IntPtr Reserved2_1; public IntPtr UniqueProcessId; public IntPtr Reserved3; }',
    '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PROCESS_BASIC_INFORMATION pbi, int len, out int retLen);',
    '  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buffer, int size, out IntPtr read);',
    '  public static string Get(int pid) {',
    '    try {',
    '      IntPtr h = OpenProcess(0x0410, false, pid);',
    '      if (h == IntPtr.Zero) return null;',
    '      try {',
    '        var pbi = new PROCESS_BASIC_INFORMATION();',
    '        int ret;',
    '        if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret) != 0) return null;',
    '        int ptrSize = IntPtr.Size;',
    '        byte[] buf = new byte[ptrSize];',
    '        IntPtr read;',
    '        if (!ReadProcessMemory(h, IntPtr.Add(pbi.PebBaseAddress, ptrSize == 8 ? 0x20 : 0x10), buf, ptrSize, out read)) return null;',
    '        IntPtr pp = ptrSize == 8 ? (IntPtr)BitConverter.ToInt64(buf, 0) : (IntPtr)BitConverter.ToInt32(buf, 0);',
    '        byte[] us = new byte[16];',
    '        if (!ReadProcessMemory(h, IntPtr.Add(pp, ptrSize == 8 ? 0x38 : 0x24), us, ptrSize == 8 ? 16 : 8, out read)) return null;',
    '        ushort len = BitConverter.ToUInt16(us, 0);',
    '        IntPtr strPtr = ptrSize == 8 ? (IntPtr)BitConverter.ToInt64(us, 8) : (IntPtr)BitConverter.ToInt32(us, 4);',
    '        if (len == 0 || len > 4096) return null;',
    '        byte[] strBuf = new byte[len];',
    '        if (!ReadProcessMemory(h, strPtr, strBuf, len, out read)) return null;',
    '        return Encoding.Unicode.GetString(strBuf);',
    '      } finally { CloseHandle(h); }',
    '    } catch { return null; }',
    '  }',
    '}',
    '"@',
    '} catch {}',
    '$procs = @()',
    'foreach ($p in Get-CimInstance Win32_Process) {',
    '  $id = [int]$p.ProcessId',
    '  $cwd = $null',
    '  try { $cwd = [EzProcCwd]::Get($id) } catch { $cwd = $null }',
    '  $mods = @()',
    '  try {',
    '    $gp = Get-Process -Id $id -ErrorAction Stop',
    '    foreach ($m in $gp.Modules) {',
    '      try {',
    '        $file = $m.FileName',
    '        if ($file -and $file.ToLowerInvariant().StartsWith($prefixLower)) { $mods += $file }',
    '      } catch {}',
    '    }',
    '  } catch {}',
    '  $procs += [pscustomobject]@{',
    '    pid = $id',
    '    name = [string]$p.Name',
    '    commandLine = [string]$p.CommandLine',
    '    executable = [string]$p.ExecutablePath',
    '    cwd = $cwd',
    '    modules = @($mods)',
    '  }',
    '}',
    '$procs | ConvertTo-Json -Depth 5 -Compress',
  ].join('\n');
}

function normalizeComparePath(value, caseInsensitive = isWindows) {
  let text = String(value ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (text.length > 1 && text.endsWith('/')) text = text.replace(/\/+$/, '');
  return caseInsensitive ? text.toLowerCase() : text;
}

function isUnder(candidate, folderNorm, caseInsensitive) {
  if (candidate === undefined || candidate === null || candidate === '') return false;
  const normalized = normalizeComparePath(candidate, caseInsensitive);
  if (!normalized) return false;
  return normalized === folderNorm || normalized.startsWith(`${folderNorm}/`);
}

function parsePowerShellProcesses(raw) {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object') {
    if (Array.isArray(raw.processes)) return raw.processes;
    if (typeof raw.stdout === 'string') return parsePowerShellProcesses(raw.stdout);
    if (raw.pid !== undefined || raw.ProcessId !== undefined) return [raw];
    return [];
  }
  const text = String(raw).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (Array.isArray(parsed)) return parsed;
    return parsed && typeof parsed === 'object' ? [parsed] : [];
  } catch {
    return [];
  }
}

/**
 * Lists the processes that can make `npm install -g` fail with EBUSY because
 * their working directory, executable or a loaded module is inside
 * `packageFolder`.
 *
 * @param {Object} opts
 * @param {string} [opts.packageFolder]
 * @param {Object} [opts.deps] `query` (pre-fetched or function), `runFile`
 * @returns {Promise<Array<{pid:number,name:string,commandLine:string,executable:string|cwd:string,reasons:string[],fix:string}>>}
 */
export async function detectPackageFolderHolders({ packageFolder = packageRoot(), deps = {} } = {}) {
  const folder = String(packageFolder ?? '').trim();
  if (!folder) return [];

  let raw;
  try {
    if (deps.query !== undefined) {
      raw = typeof deps.query === 'function'
        ? await deps.query({ packageFolder: folder, script: buildHolderQuery(folder) })
        : deps.query;
    } else {
      if (!isWindows && !deps.runFile) return [];
      const script = buildHolderQuery(folder);
      const shell = getShell();
      const runner = deps.runFile ?? defaultRunFile;
      const result = await runner(shell.shell, [shell.flag, script], {
        cwd: neutralCwd(),
        timeout: 30_000,
      });
      if (!result || result.success === false) return [];
      raw = result.stdout ?? result;
    }
  } catch {
    return [];
  }

  const processes = parsePowerShellProcesses(raw);
  const caseInsensitive = isWindows;
  const folderNorm = normalizeComparePath(folder, caseInsensitive);
  const holders = [];

  for (const item of processes) {
    if (!item || typeof item !== 'object') continue;
    const pid = Number(item.pid ?? item.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;

    const name = String(item.name ?? item.Name ?? '').trim();
    const commandLine = String(item.commandLine ?? item.CommandLine ?? '').trim();
    const executable = String(item.executable ?? item.ExecutablePath ?? '').trim();
    const cwd = item.cwd ?? item.CurrentDirectory ?? null;
    const modules = Array.isArray(item.modules ?? item.Modules)
      ? (item.modules ?? item.Modules)
      : [];

    const reasons = [];
    if (isUnder(cwd, folderNorm, caseInsensitive)) reasons.push('cwd');
    if (isUnder(executable, folderNorm, caseInsensitive)) reasons.push('executable');
    if (modules.some((mod) => isUnder(mod, folderNorm, caseInsensitive))) reasons.push('module');
    if (reasons.length === 0) continue;

    const looksLikePm2 = /^pm2(\.exe)?$/i.test(name)
      || (/pm2/i.test(commandLine) && /Daemon\.js/i.test(commandLine));
    const fix = looksLikePm2
      ? PM2_FIX
      : `Close this process (${name || 'unknown'}, pid ${pid}) and retry.`;

    holders.push({
      pid,
      name,
      commandLine,
      executable,
      cwd: cwd ?? null,
      reasons,
      fix,
    });
  }

  return holders;
}

function parseManifestVersion(text) {
  try {
    const parsed = JSON.parse(String(text ?? ''));
    const version = String(parsed?.version ?? '');
    return version || null;
  } catch {
    return null;
  }
}

/**
 * The version of the installed copy on disk, best effort.
 *
 * Reads package.json under the npm global target first and falls back to the
 * package.json beside this package. A read error is not an error: the caller
 * uses null to mean "could not prove the copy is unchanged".
 *
 * @param {Object} opts
 * @param {string} [opts.sourceRoot]
 * @param {Object} [opts.deps] `readFile` (sync or async)
 * @returns {Promise<string|null>}
 */
export async function npmInstalledVersionOnDisk({ sourceRoot, deps = {} } = {}) {
  const readFile = deps.readFile ?? fs.readFileSync;
  const candidates = [];
  if (sourceRoot) candidates.push(path.join(String(sourceRoot), 'package.json'));

  const prefix = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX;
  if (prefix) candidates.push(path.join(prefix, 'node_modules', PACKAGE, 'package.json'));
  if (isWindows && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', PACKAGE, 'package.json'));
  } else {
    candidates.push(path.join('/usr/local/lib/node_modules', PACKAGE, 'package.json'));
    candidates.push(path.join('/usr/lib/node_modules', PACKAGE, 'package.json'));
  }

  // The package.json beside this module, as a last resort.
  const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
  candidates.push(here);

  for (const file of candidates) {
    try {
      const text = await readFile(file, 'utf8');
      const version = parseManifestVersion(text);
      if (version) return version;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}
