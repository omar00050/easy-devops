/**
 * core/service/nginxDirAcl.js
 *
 * 1.4.19: removing ordinary users' INHERITED write access from the nginx and
 * SSL folders on Windows.
 *
 * ── Why ─────────────────────────────────────────────────────────────────────
 *
 * Easy DevOps creates `C:\nginx` (and the SSL folder) with New-Item, so they
 * inherit the ACL of the drive root. On a default Windows client the root
 * grants Authenticated Users Modify on new subfolders, and on Windows Server
 * it grants Users "create files / create folders" on them. Either way any
 * signed-in local user can replace `nginx.exe`, drop a DLL beside it or add an
 * included `.conf`. Since 1.4.18 the service starts nginx at boot as SYSTEM, so
 * that is a privilege escalation to SYSTEM. Measured on a default C:\ in the
 * 1.5.0 study (docs-rev/windows-server-architecture.md §8.5).
 *
 * ── The exception to "never /remove" (owner decision, 1.4.19) ──────────────
 *
 * 1.4.10 G.1 says never `/T`, `/reset`, `/inheritance:r` or `/remove` on these
 * folders. The owner approved ONE exception, and this module is all of it:
 *
 *   - only the configured nginx and SSL folders (from the live Settings);
 *   - only the INHERITED write of Users (S-1-5-32-545) and Authenticated Users
 *     (S-1-5-11). An explicit grant someone set on purpose is reported for
 *     review, never removed. SYSTEM, Administrators, the operator and the
 *     service account are never touched;
 *   - `icacls <dir> /save /T` first, kept in the data directory;
 *   - `/inheritance:d` (copy, never `/inheritance:r`), `/remove:g` for those
 *     two SIDs on the folder itself, then read and execute granted back;
 *   - read back by SID (language independent) and verified; on ANY failure the
 *     saved ACL is restored with `icacls <parent> /restore` and read back again.
 *
 * Children are never changed one by one: Windows re-applies the folder's new
 * inheritable entries to them (measured). The operator must already hold an
 * inheritable Modify grant of its own (G.1, `grantOperatorConfigDir`), or the
 * fix refuses: removing Users' write would otherwise lock a non-elevated
 * operator out of their own nginx logs and configs (also measured).
 *
 * `/restore` needs an elevated token (error 1300 otherwise, measured), so the
 * fix refuses to start without one.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { runFile as shellRunFile } from '../shell.js';
import { getDataDir, isWindows, windowsPowerShellPath } from '../platform.js';
import { checkedAclDirectory, systemTool } from './acl.js';
import { isAccountSid } from './operator.js';

export const SID_AUTHENTICATED_USERS = 'S-1-5-11';
export const SID_USERS = 'S-1-5-32-545';
const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SID_TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';

/**
 * The SID of `NT SERVICE\<name>`: S-1-5-80 plus the SHA-1 of the upper-case
 * name in UTF-16LE, as five little-endian words. Computed, so no subprocess;
 * matches `sc.exe showsid EasyDevOps` (checked on Windows 11, 1.4.20).
 */
export function virtualServiceSid(name) {
  const hash = crypto.createHash('sha1').update(Buffer.from(String(name).toUpperCase(), 'utf16le')).digest();
  const words = [];
  for (let i = 0; i < 5; i += 1) words.push(hash.readUInt32LE(i * 4));
  return `S-1-5-80-${words.join('-')}`;
}

/** NT SERVICE\EasyDevOps: never changed, and must keep its access after a fix. */
export const SID_EASY_DEVOPS_SERVICE = virtualServiceSid('EasyDevOps');
const DEFAULT_SERVICE_SIDS = Object.freeze([SID_EASY_DEVOPS_SERVICE]);

/** The only two accounts whose write access this module removes. */
export const BROAD_SIDS = Object.freeze({
  [SID_AUTHENTICATED_USERS]: 'Authenticated Users',
  [SID_USERS]: 'Users',
});

/** Owners that cannot be "another local user". */
const TRUSTED_OWNERS = [SID_SYSTEM, SID_ADMINISTRATORS, SID_TRUSTED_INSTALLER];

/** Whether this check exists here: Windows only (Linux folders are root's and the package manager's). */
export function isSupported() { return isWindows; }

/** Where the `icacls /save` files go: `<data dir>\acl-backups`. */
export function backupDirFor(dataDir = getDataDir()) { return path.win32.join(dataDir, 'acl-backups'); }

export const NGINX_DIR_ACL_FIX = 'Run ezz nginx secure-dir --confirm from an Administrator PowerShell.';

/**
 * Rights that let the holder change what nginx runs or reads: write data /
 * create files, append / create folders, delete children, delete, change
 * permissions, take ownership, generic write, generic all.
 */
const WRITE_MASK = 0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000;
/** Read data / list folder, or generic read. */
const READ_MASK = 0x1 | 0x80000000;
/** Full control as FileSystemRights writes it, or generic all. */
const FULL_CONTROL = 0x1F01FF;
const GENERIC_ALL = 0x10000000;
/** What an operator grant must carry: write, append, delete children, delete. */
const MODIFY_CORE = 0x2 | 0x4 | 0x10000;
/** InheritanceFlags: ContainerInherit | ObjectInherit. PropagationFlags: InheritOnly. */
const CI_OI = 0x3;
const INHERIT_ONLY = 0x2;

/** Entries scanned below one folder before the answer is "too large to verify". */
export const SCAN_LIMIT = 20_000;

/**
 * Bytes of scan output kept. The scan must be read WHOLE: the folder's own
 * entries come first, and the shell's default 'tail' capture (the newest
 * 64 KiB) dropped them on a real C:\nginx, where every subfolder prints the
 * inherited Users (CI)(AD)/(CI)(WD) lines (1.4.19, both Server 2025 machines).
 * 20,000 entries with a few lines each stay well under this cap; over it the
 * child is killed and the scan counts as failed.
 */
export const SCAN_MAX_BYTES = 64 * 1024 * 1024;

const WINDOWS_POWERSHELL_EXE = windowsPowerShellPath();

// ─── Reading ────────────────────────────────────────────────────────────────

/**
 * One PowerShell pass over a folder: every ACE of the folder itself, and for
 * everything below it only what matters here (Users / Authenticated Users
 * Allow entries with write rights, and owners that are not trusted). Output is
 * tab-separated by SID, so a localized Windows reads the same.
 *
 * Inputs come from the environment, never from the script text.
 */
export const SCAN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "'BEGIN'",
  '$root = [IO.DirectoryInfo]$env:EZ_ACL_ROOT',
  "if (-not $root.Exists) { 'MISSING'; exit 0 }",
  "$broad = @('S-1-5-11', 'S-1-5-32-545')",
  "$trusted = @($env:EZ_ACL_TRUSTED -split ',')",
  '$limit = [int]$env:EZ_ACL_LIMIT',
  `$write = ${WRITE_MASK}`,
  '$T = [char]9',
  'function Mask($r) { [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$r.FileSystemRights), 0) }',
  'function Emit($item, $rel, $isRoot) {',
  '  try { $acl = $item.GetAccessControl([Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner) }',
  "  catch { 'ERROR' + $T + $rel + $T + $_.Exception.Message; return }",
  '  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])',
  "  $ownerSid = if ($owner) { $owner.Value } else { '' }",
  "  if ($isRoot -or $trusted -notcontains $ownerSid) { 'OWNER' + $T + $rel + $T + $ownerSid }",
  "  if ($isRoot) { 'PROTECTED' + $T + $acl.AreAccessRulesProtected }",
  '  foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {',
  '    $sid = $r.IdentityReference.Value; $m = Mask $r',
  '    if (-not $isRoot) {',
  "      if ($broad -notcontains $sid -or [string]$r.AccessControlType -ne 'Allow' -or -not ($m -band $write)) { continue }",
  '    }',
  "    'ACE' + $T + $rel + $T + $sid + $T + $r.AccessControlType + $T + $m + $T + [int]$r.InheritanceFlags + $T + [int]$r.PropagationFlags + $T + $r.IsInherited",
  '  }',
  '}',
  "Emit $root '.' $true",
  '$stack = New-Object System.Collections.Stack; $stack.Push($root); $count = 0',
  'while ($stack.Count) {',
  '  $dir = $stack.Pop()',
  "  try { $items = @($dir.EnumerateFileSystemInfos()) } catch { 'ERROR' + $T + $dir.FullName.Substring($root.FullName.Length).TrimStart('\\') + $T + $_.Exception.Message; continue }",
  '  foreach ($item in $items) {',
  "    $count++; if ($count -gt $limit) { 'TRUNCATED'; exit 0 }",
  "    $rel = $item.FullName.Substring($root.FullName.Length).TrimStart('\\')",
  "    if ($item.Attributes -band 1024) { 'REPARSE' + $T + $rel; continue }",
  '    Emit $item $rel $false',
  '    if ($item.Attributes -band 16) { $stack.Push($item) }',
  '  }',
  '}',
  "'END'",
].join('\n');

/**
 * Parses the scan output.
 *
 * @returns {{ ok: boolean, missing: boolean, complete: boolean, protected: boolean|null,
 *   owner: string|null, aces: Array, children: Array, owners: Array, errors: Array,
 *   reparse: string[], truncated: boolean }}
 */
export function parseScan(output) {
  const scan = {
    ok: false, begun: false, missing: false, complete: false, protected: null, owner: null,
    aces: [], children: [], owners: [], errors: [], reparse: [], truncated: false,
  };
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    const parts = raw.replace(/\s+$/, '').split('\t');
    switch (parts[0]) {
      case 'BEGIN': scan.begun = true; break;
      case 'MISSING': scan.missing = true; scan.complete = scan.begun; break;
      case 'END': scan.complete = scan.begun; break;
      case 'TRUNCATED': scan.truncated = true; break;
      case 'PROTECTED': scan.protected = /^true$/i.test(parts[1] ?? ''); break;
      case 'REPARSE': scan.reparse.push(parts[1] ?? ''); break;
      case 'ERROR': scan.errors.push({ path: parts[1] ?? '', message: parts.slice(2).join(' ') }); break;
      case 'OWNER':
        if (parts[1] === '.') scan.owner = (parts[2] ?? '').toUpperCase() || null;
        else scan.owners.push({ path: parts[1] ?? '', sid: (parts[2] ?? '').toUpperCase() });
        break;
      case 'ACE': {
        if (parts.length < 8) break;
        const ace = {
          path: parts[1],
          sid: parts[2].toUpperCase(),
          type: parts[3],
          mask: Number(parts[4]) >>> 0,
          inheritance: Number(parts[5]) | 0,
          propagation: Number(parts[6]) | 0,
          inherited: /^true$/i.test(parts[7]),
        };
        if (!Number.isFinite(ace.mask)) break;
        if (ace.path === '.') scan.aces.push(ace);
        else scan.children.push(ace);
        break;
      }
      default: break;
    }
  }
  scan.ok = scan.complete && !scan.truncated && scan.errors.length === 0 && scan.reparse.length === 0
    && (scan.missing || scan.aces.length > 0);
  return scan;
}

function isAllow(ace) { return /^Allow$/i.test(ace.type); }
function grantsWrite(ace) { return isAllow(ace) && (ace.mask & WRITE_MASK) !== 0; }
function grantsRead(ace) { return isAllow(ace) && (ace.mask & READ_MASK) !== 0; }
function isFull(ace) { return isAllow(ace) && ((ace.mask & FULL_CONTROL) === FULL_CONTROL || (ace.mask & GENERIC_ALL) !== 0); }
function hex(mask) { return `0x${(mask >>> 0).toString(16).toUpperCase()}`; }

/**
 * Words for a write mask, for the dry-run lines. The default C:\ ACL on
 * Windows Server gives Users (CI)(AD) and (CI)(WD): create folders and create
 * files in every folder below, though not change existing files. Creating a
 * .conf in conf.d is enough when nginx starts as SYSTEM, so both count.
 */
export function describeWrite(mask) {
  const m = mask >>> 0;
  if ((m & GENERIC_ALL) || (m & 0x40000000) || (m & (0x2 | 0x4 | 0x10000)) === (0x2 | 0x4 | 0x10000)) return 'change files';
  const parts = [];
  if (m & 0x2) parts.push('create files');
  if (m & 0x4) parts.push('create folders');
  if (m & (0x40 | 0x10000)) parts.push('delete');
  if (m & 0x40000) parts.push('change permissions');
  if (m & 0x80000) parts.push('take ownership');
  return parts.length ? parts.join(', ') : 'write';
}

/** An Allow entry for `sid` with Modify (or more) that reaches files and subfolders. */
export function holdsInheritableModify(aces, sid) {
  const wanted = String(sid ?? '').toUpperCase();
  if (aces.some((a) => a.sid === wanted && !isAllow(a))) return false;
  return aces.some((a) => a.sid === wanted && isAllow(a)
    && (((a.mask & MODIFY_CORE) === MODIFY_CORE) || (a.mask & GENERIC_ALL) !== 0)
    && (a.inheritance & CI_OI) === CI_OI
    && (a.propagation & INHERIT_ONLY) === 0);
}

/**
 * What the scan means.
 *
 * - `fixable`: Users / Authenticated Users write on the folder that is ALL
 *   inherited, the case this module fixes.
 * - `review`: things it reports and never changes: an explicit write grant on
 *   the folder, an explicit write grant on something inside it, a file or
 *   folder owned by another account (an owner can grant itself access back).
 *
 * @returns {{ ok: boolean, fixable: Array, review: Array, sids: string[] }}
 */
export function evaluateScan(scan, { dir, operatorSid = null, serviceSids = DEFAULT_SERVICE_SIDS } = {}) {
  const trustedOwners = new Set([...TRUSTED_OWNERS, operatorSid, ...serviceSids]
    .filter(Boolean).map((s) => String(s).toUpperCase()));
  const broadWrite = scan.aces.filter((a) => BROAD_SIDS[a.sid] && grantsWrite(a));
  const fixable = [];
  const review = [];
  for (const ace of broadWrite) {
    const finding = {
      path: dir, sid: ace.sid, name: BROAD_SIDS[ace.sid], rights: hex(ace.mask), inherited: ace.inherited,
      // (CI) without (OI): reaches folders only (create files / folders in
      // them), still unsafe, fixed the same way.
      // InheritanceFlags: ContainerInherit = 1, ObjectInherit = 2.
      foldersOnly: (ace.inheritance & 0x1) !== 0 && (ace.inheritance & 0x2) === 0,
    };
    if (ace.inherited) fixable.push(finding);
    else review.push({ ...finding, why: 'an explicit write grant on the folder itself' });
  }
  for (const ace of scan.children) {
    if (ace.inherited || !grantsWrite(ace)) continue;
    review.push({
      path: path.win32.join(dir, ace.path), sid: ace.sid, name: BROAD_SIDS[ace.sid] ?? ace.sid,
      rights: hex(ace.mask), inherited: false, why: 'an explicit write grant inside the folder',
    });
  }
  const owners = [...scan.owners];
  if (scan.owner) owners.unshift({ path: '.', sid: scan.owner });
  for (const owner of owners) {
    if (!owner.sid || trustedOwners.has(owner.sid)) continue;
    review.push({
      path: owner.path === '.' ? dir : path.win32.join(dir, owner.path), sid: owner.sid, name: null,
      rights: 'owner', inherited: false, why: 'owned by another account, which can grant itself access back',
    });
  }
  const sids = [...new Set(fixable.map((f) => f.sid))];
  return { ok: fixable.length === 0 && review.length === 0, fixable, review, sids };
}

async function scanDir(dir, { runFile, operatorSid, serviceSids }) {
  const trusted = [...TRUSTED_OWNERS, operatorSid, ...serviceSids].filter(Boolean).join(',');
  const result = await runFile(WINDOWS_POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', SCAN_SCRIPT], {
    env: { EZ_ACL_ROOT: dir, EZ_ACL_TRUSTED: trusted, EZ_ACL_LIMIT: String(SCAN_LIMIT) },
    timeout: 180_000,
    output: 'full',
    maxBytes: SCAN_MAX_BYTES,
  });
  const scan = parseScan(result?.stdout ?? '');
  if (Number(result?.truncated?.stdout) > 0) {
    scan.ok = false;
    scan.errors.push({ path: '.', message: 'the permission listing was cut short; nothing was changed' });
  } else if (!result?.success) {
    scan.ok = false;
    scan.errors.push({ path: '.', message: `${result?.stderr ?? ''} ${result?.stdout ?? ''}`.trim().slice(0, 300) || 'the scan failed' });
  }
  return scan;
}

function scanProblem(scan) {
  if (scan.truncated) return `more than ${SCAN_LIMIT} entries; too large to verify`;
  if (scan.reparse.length) return `refusing a reparse point inside the folder: ${scan.reparse[0]}`;
  if (scan.errors.length) return `could not read the permissions: ${scan.errors[0].path} ${scan.errors[0].message}`.trim();
  if (!scan.begun || !scan.complete) return 'the permission read-back was incomplete';
  if (!scan.missing && scan.aces.length === 0) return 'the folder has no readable permission entries';
  return null;
}

// ─── Checking (read-only) ───────────────────────────────────────────────────

/**
 * Read-only check of one folder.
 *
 * @returns {Promise<{ dir: string, status: 'ok'|'needs-fix'|'review'|'missing'|'unknown',
 *   fixable: Array, review: Array, reason: string|null }>}
 */
export async function checkNginxDirAcl({
  dir, operatorSid = null, serviceSids = DEFAULT_SERVICE_SIDS, runFile = shellRunFile,
} = {}) {
  const scan = await scanDir(dir, { runFile, operatorSid, serviceSids });
  if (scan.missing) return { dir, status: 'missing', fixable: [], review: [], reason: null };
  const problem = scanProblem(scan);
  if (problem) return { dir, status: 'unknown', fixable: [], review: [], reason: problem };
  const verdict = evaluateScan(scan, { dir, operatorSid, serviceSids });
  const status = verdict.fixable.length ? 'needs-fix' : (verdict.review.length ? 'review' : 'ok');
  return { dir, status, fixable: verdict.fixable, review: verdict.review, reason: null };
}

// ─── Fixing ─────────────────────────────────────────────────────────────────

function sameAces(a, b) {
  const key = (x) => `${x.sid}|${x.type}|${x.mask}|${x.inheritance}|${x.propagation}|${x.inherited}`;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

function icaclsText(result) {
  return `${result?.stdout ?? ''} ${result?.stderr ?? ''}`.trim().slice(0, 300) || 'icacls failed';
}

function backupName(dir, now) {
  const base = path.win32.basename(dir).replace(/[^A-Za-z0-9._-]/g, '_') || 'folder';
  return `${base}-${now.toISOString().replace(/[:.]/g, '-')}.acl`;
}

/**
 * Removes Users' and Authenticated Users' inherited write access from ONE
 * folder (see the header for every rule). Never throws for an expected
 * failure; the result says what happened.
 *
 * @param {Object} opts
 * @param {string} opts.dir
 * @param {string} opts.operatorSid  Must already hold inheritable Modify here.
 * @param {string[]} [opts.serviceSids]
 * @param {boolean} [opts.confirm]   false = dry run (nothing changes)
 * @param {string} opts.backupDir    Where the `icacls /save` file is kept.
 * @returns {Promise<{ dir: string, status: 'secured'|'already'|'review'|'missing'|'would-fix'|'failed',
 *   reason: string|null, fixable: Array, review: Array, backup: string|null,
 *   restoreCommand: string|null, restored: boolean|null, needsElevation?: boolean }>}
 */
export async function secureNginxDir({
  dir,
  operatorSid,
  serviceSids = DEFAULT_SERVICE_SIDS,
  confirm = false,
  backupDir,
  runFile = shellRunFile,
  fsApi = fs,
  isElevated = null,
  now = () => new Date(),
  log = () => {},
} = {}) {
  const out = (status, extra = {}) => ({
    dir, status, reason: null, fixable: [], review: [], backup: null, restoreCommand: null, restored: null, ...extra,
  });
  if (typeof dir !== 'string' || !path.win32.isAbsolute(dir) || /["\x00-\x1f]/.test(dir)) {
    return out('failed', { reason: 'the folder is not a plain absolute path' });
  }
  const resolved = path.win32.resolve(dir);
  if (/^[a-z]:\\?$/i.test(resolved)) {
    return out('failed', { reason: 'refusing a drive root; choose a folder for nginx or SSL in Settings' });
  }
  if (!fsApi.existsSync(resolved)) return out('missing');

  try {
    await checkedAclDirectory(resolved, runFile, false);
  } catch (error) {
    return out('failed', { reason: error.message });
  }

  const before = await scanDir(resolved, { runFile, operatorSid, serviceSids });
  if (before.missing) return out('missing');
  const problem = scanProblem(before);
  if (problem) return out('failed', { reason: problem });
  const verdict = evaluateScan(before, { dir: resolved, operatorSid, serviceSids });
  const base = { fixable: verdict.fixable, review: verdict.review };

  if (verdict.fixable.length === 0) {
    return out(verdict.review.length ? 'review' : 'already', {
      ...base,
      reason: verdict.review.length ? 'nothing inherited to remove; the entries listed need a review by hand' : null,
    });
  }
  const operatorReady = isAccountSid(operatorSid) && holdsInheritableModify(before.aces, operatorSid);
  if (!confirm) return out('would-fix', { ...base, operatorGrantNeeded: !operatorReady });
  if (!isAccountSid(operatorSid)) {
    return out('failed', { ...base, reason: 'no operator account is recorded for this server' });
  }
  if (!operatorReady) {
    return out('failed', {
      ...base,
      reason: 'your account has no access of its own here yet, so removing the Users entry would lock it out; '
        + 'run ezz service repair (or ezz nginx secure-dir --confirm) from an Administrator PowerShell',
    });
  }

  const elevated = typeof isElevated === 'function' ? await isElevated() : null;
  if (elevated !== true) {
    return out('failed', {
      ...base,
      needsElevation: true,
      reason: 'changing these permissions needs an Administrator PowerShell',
    });
  }

  const icacls = systemTool('icacls.exe');
  const parent = path.win32.dirname(resolved);
  try { fsApi.mkdirSync(backupDir, { recursive: true }); } catch (error) {
    return out('failed', { ...base, reason: `could not create the backup folder ${backupDir}: ${error.message}` });
  }
  const backup = path.win32.join(backupDir, backupName(resolved, now()));
  const restoreCommand = `icacls "${parent}" /restore "${backup}"`;

  const save = await runFile(icacls, [resolved, '/save', backup, '/T', '/Q'], { timeout: 300_000 });
  if (!save?.success) {
    return out('failed', { ...base, reason: `could not save the current permissions, so nothing was changed: ${icaclsText(save)}` });
  }

  const restore = async (why) => {
    const restored = await runFile(icacls, [parent, '/restore', backup, '/Q'], { timeout: 300_000 });
    const again = await scanDir(resolved, { runFile, operatorSid, serviceSids });
    const ok = Boolean(restored?.success) && !scanProblem(again) && sameAces(before.aces, again.aces);
    log(`  ${resolved}: ${why}; previous permissions ${ok ? 'restored' : 'NOT restored'}`);
    return out('failed', {
      ...base,
      backup,
      restoreCommand,
      restored: ok,
      reason: ok ? why : `${why}; restoring the previous permissions failed (${icaclsText(restored)}). Restore by hand: ${restoreCommand}`,
    });
  };

  const steps = [
    { args: [resolved, '/inheritance:d', '/Q'], what: 'copying the inherited entries' },
    { args: [resolved, '/remove:g', ...verdict.sids.map((s) => `*${s}`), '/Q'], what: 'removing the Users write entries' },
    { args: [resolved, '/grant', ...verdict.sids.map((s) => `*${s}:(OI)(CI)RX`), '/Q'], what: 'granting read access back' },
  ];
  for (const step of steps) {
    // eslint-disable-next-line no-await-in-loop
    const result = await runFile(icacls, step.args, { timeout: 300_000 });
    if (!result?.success) return restore(`${step.what} failed: ${icaclsText(result)}`);
  }

  const after = await scanDir(resolved, { runFile, operatorSid, serviceSids });
  const afterProblem = scanProblem(after);
  if (afterProblem) return restore(`the read-back failed: ${afterProblem}`);
  const afterVerdict = evaluateScan(after, { dir: resolved, operatorSid, serviceSids });
  if (afterVerdict.fixable.length) return restore('the read-back still shows inherited write for Users');
  const inheritedChildWrite = after.children.find((a) => a.inherited && grantsWrite(a));
  if (inheritedChildWrite) {
    return restore(`the change did not reach ${path.win32.join(resolved, inheritedChildWrite.path)}`);
  }
  for (const sid of [SID_SYSTEM, SID_ADMINISTRATORS]) {
    if (before.aces.some((a) => a.sid === sid && isFull(a)) && !after.aces.some((a) => a.sid === sid && isFull(a))) {
      return restore(`${sid === SID_SYSTEM ? 'SYSTEM' : 'Administrators'} lost Full Control in the read-back`);
    }
    if (after.aces.some((a) => a.sid === sid && !isAllow(a)) && !before.aces.some((a) => a.sid === sid && !isAllow(a))) {
      return restore('a Deny entry appeared in the read-back');
    }
  }
  if (!holdsInheritableModify(after.aces, operatorSid)) return restore('your account lost its access in the read-back');
  for (const sid of serviceSids.map((s) => String(s).toUpperCase())) {
    if (holdsInheritableModify(before.aces, sid) && !holdsInheritableModify(after.aces, sid)) {
      return restore('the service account lost its access in the read-back');
    }
  }
  for (const sid of verdict.sids) {
    if (!after.aces.some((a) => a.sid === sid && grantsRead(a))) return restore(`${BROAD_SIDS[sid]} lost read access in the read-back`);
  }

  log(`  ${resolved}: ordinary users can no longer add or change files here (backup: ${backup})`);
  return out('secured', { fixable: verdict.fixable, review: afterVerdict.review, backup, restoreCommand });
}

/**
 * Both folders from the live Settings. An inner folder (SSL inside nginx) is
 * handled after the outer one, whose change it then inherits.
 *
 * @returns {Promise<{ ok: boolean, at: string, dirs: Array, fix: string|null, reason?: string }>}
 */
export async function secureNginxDirs({
  nginxDir, sslDir, ...opts
} = {}) {
  const at = new Date().toISOString();
  const unique = [];
  for (const dir of [nginxDir, sslDir]) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const key = path.win32.resolve(dir).toLowerCase();
    if (!unique.some((u) => u.key === key)) unique.push({ dir, key });
  }
  unique.sort((a, b) => a.key.length - b.key.length);
  const dirs = [];
  for (const { dir } of unique) {
    try {
      // eslint-disable-next-line no-await-in-loop
      dirs.push(await secureNginxDir({ ...opts, dir }));
    } catch (error) {
      dirs.push({ dir, status: 'failed', reason: error.message, fixable: [], review: [], backup: null, restoreCommand: null, restored: null });
    }
  }
  const ok = dirs.every((d) => ['secured', 'already', 'missing'].includes(d.status));
  const needsElevation = dirs.some((d) => d.needsElevation === true);
  return { ok, at, dirs, fix: ok ? null : NGINX_DIR_ACL_FIX, ...(needsElevation ? { needsElevation } : {}) };
}

/** Smaller record for service-state, status, logs. */
export function summarizeOutcome(outcome) {
  return {
    ok: outcome.ok === true,
    at: outcome.at ?? new Date().toISOString(),
    fix: outcome.fix ?? null,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    dirs: (outcome.dirs ?? []).map((d) => ({
      dir: d.dir,
      status: d.status,
      reason: d.reason ?? null,
      review: (d.review ?? []).slice(0, 10).map((r) => ({ path: r.path, sid: r.sid, name: r.name, why: r.why })),
      backup: d.backup ?? null,
      restored: d.restored ?? null,
    })),
  };
}

/** Lines for a terminal or the service log. */
export function outcomeLines(outcome) {
  const lines = [];
  for (const d of outcome?.dirs ?? []) {
    const label = {
      secured: 'secured: ordinary users can no longer add or change files here',
      already: 'ok: ordinary users cannot add or change files here',
      missing: 'not created yet',
      review: 'needs a review by hand',
      'would-fix': 'ordinary users can add or change files here; --confirm fixes it',
      failed: 'NOT fixed',
    }[d.status] ?? d.status;
    lines.push(`  ${d.dir}: ${label}${d.reason ? ` — ${d.reason}` : ''}`);
    for (const f of d.fixable ?? []) {
      if (d.status === 'would-fix') {
        lines.push(`    ${f.name} can ${describeWrite(Number(f.rights))} here (inherited ${f.rights}${f.foldersOnly ? ', on folders' : ''})`);
      }
    }
    if (d.status === 'would-fix' && d.operatorGrantNeeded) {
      lines.push('    your account gets its own Modify grant here first, so you keep access');
    }
    for (const r of d.review ?? []) {
      lines.push(`    review: ${r.path} — ${r.name ?? r.sid}: ${r.why}`);
    }
    if (d.backup) lines.push(`    previous permissions saved to ${d.backup}`);
    if (d.status === 'failed' && d.restored === false && d.restoreCommand) {
      lines.push(`    restore by hand: ${d.restoreCommand}`);
    }
  }
  return lines;
}

/**
 * The repair / update / install step: operator from `service-state`, folders
 * from the live Settings, outcome recorded as `service-state.nginxDirAcl`.
 * Never throws and never fails its caller. Runs AFTER
 * grantOperatorConfigDirsFromState, which gives the operator its own grant.
 *
 * Tests: the configured folders default to the REAL C:\nginx and C:\ssl, so
 * under EZ_TEST without an injected runner nothing is read, changed, logged
 * or recorded (rule 21), and the answer is null (callers then add nothing).
 */
export async function secureNginxDirsFromState({ log = () => {}, deps = {} } = {}) {
  const injected = Boolean(deps.secureNginxDirs || deps.runFile);
  if ((deps.env ?? process.env).EZ_TEST === '1' && !injected) return null;
  let outcome;
  try {
    const { dbGet, dbSet } = deps.db ?? await import('../db.js');
    const { loadConfig } = deps.config ?? await import('../config.js');
    const { getDataDir } = deps.platform ?? await import('../platform.js');
    const state = dbGet('service-state') ?? {};
    const config = loadConfig();
    const operatorSid = state.operator?.sid ?? null;
    if (!isAccountSid(operatorSid)) {
      outcome = {
        ok: false, at: new Date().toISOString(), dirs: [], fix: NGINX_DIR_ACL_FIX,
        reason: 'no operator account is recorded for this server',
      };
    } else {
      log('Checking that ordinary users cannot change the nginx and SSL folders…');
      const isElevated = deps.isElevated ?? (async () => (await import('./windowsService.js')).isElevated());
      outcome = await (deps.secureNginxDirs ?? secureNginxDirs)({
        nginxDir: config.nginxDir ?? null,
        sslDir: config.sslDir ?? null,
        operatorSid,
        serviceSids: deps.serviceSids ?? [],
        confirm: true,
        backupDir: path.win32.join(getDataDir(), 'acl-backups'),
        runFile: deps.runFile ?? shellRunFile,
        fsApi: deps.fsApi ?? fs,
        isElevated,
        log,
      });
    }
    for (const line of outcomeLines(outcome)) log(line);
    if (!outcome.ok) log(`  ${outcome.reason ? `${outcome.reason}. ` : ''}${outcome.fix ?? NGINX_DIR_ACL_FIX}`);
    try {
      const latest = dbGet('service-state') ?? {};
      dbSet('service-state', { ...latest, nginxDirAcl: summarizeOutcome(outcome) });
    } catch { /* recording is best effort; the log lines above stand */ }
  } catch (error) {
    outcome = {
      ok: false, at: new Date().toISOString(), dirs: [], fix: NGINX_DIR_ACL_FIX, reason: error.message,
    };
    log(`  warning: the nginx folder permission step failed: ${error.message}. ${NGINX_DIR_ACL_FIX}`);
  }
  return summarizeOutcome(outcome);
}

