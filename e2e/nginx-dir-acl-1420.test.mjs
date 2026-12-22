/**
 * 1.4.20 — the nginx/SSL folder permission fix on the real Windows Server 2025
 * ACLs that 1.4.19 could not read.
 *
 * 1.4.19 reported "C:\nginx: NOT fixed — the folder has no readable permission
 * entries" on both servers while reading C:\easy-devops\ssl fine. The cause:
 * the scan ran through the shell's default 'tail' capture (the newest 64 KiB).
 * Every subfolder of C:\nginx carries the inherited Users (CI)(AD)/(CI)(WD)
 * lines, so the output was larger than 64 KiB and the folder's own entries,
 * printed first, were dropped while the closing END survived. The operator's
 * duplicate `(I)(F)` entry was incidental. Reproduced on Windows 11 with 700
 * subfolders (docs-rev/fix-report-1.4.20.md).
 *
 * The fixtures below are the exact `icacls` listings from both servers,
 * written in the scan's own format (by SID). Every call goes to a fake
 * runner; no real ACL, folder outside the test data dir or service is touched.
 *
 * Run with:  node e2e/run.mjs nginx-dir-acl-1420
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${String(detail).slice(0, 400)})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'nginx-dir-acl-1420', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The accounts. VMI1522866\Administrator and NS3260689\admin are ordinary local accounts.
const OP_VMI = 'S-1-5-21-1000000001-1000000002-1000000003-500';
const OP_NS = 'S-1-5-21-2000000001-2000000002-2000000003-1001';
const SVC = 'S-1-5-80-1492844311-510914766-671299532-3306494551-127998887'; // NT SERVICE\EasyDevOps
const SYSTEM = 'S-1-5-18';
const ADMINS = 'S-1-5-32-544';
const USERS = 'S-1-5-32-545';
const CREATOR_OWNER = 'S-1-3-0';

// FileSystemRights as .NET reports them.
const FULL = 2032127; //            (F)  0x1F01FF
const MODIFY = 1245631; //          (M)  0x1301BF
const RX = 1179817; //              (RX) 0x1200A9
const AD = 1048580; //              (AD) Synchronize | AppendData (create folders)
const WD = 1048578; //              (WD) Synchronize | WriteData (create files)
const GENERIC_ALL = 268435456; //   (F) on an inherit-only entry

// InheritanceFlags: CI = 1, OI = 2. PropagationFlags: InheritOnly = 2.
const OI_CI = 3;
const CI = 1;

function ace(sid, mask, { inh = OI_CI, prop = 0, inherited = true, type = 'Allow', at = '.' } = {}) {
  return ['ACE', at, sid, type, String(mask), String(inh), String(prop), inherited ? 'True' : 'False'].join('\t');
}

function scanText({ owner = ADMINS, aces = [], children = [], end = true, begin = true } = {}) {
  return [
    ...(begin ? ['BEGIN'] : []),
    `OWNER\t.\t${owner}`,
    'PROTECTED\tFalse',
    ...aces,
    ...children,
    ...(end ? ['END'] : []),
  ].join('\r\n');
}

/**
 * What the scan prints for each subfolder of a folder that inherits the
 * Server default: Users (I)(CI)(AD) and (I)(CI)(WD). Files get no line
 * (CI only reaches folders).
 */
function serverChildren(count) {
  const lines = [];
  for (let i = 0; i < count; i += 1) {
    const at = `temp\\proxy_temp\\${String(i).padStart(4, '0')}`;
    lines.push(ace(USERS, AD, { inh: CI, at }), ace(USERS, WD, { inh: CI, at }));
  }
  return lines;
}

/**
 * Server VMI1522866, `icacls C:\nginx`:
 *   VMI1522866\Administrator:(OI)(CI)(M)
 *   NT SERVICE\EasyDevOps:(OI)(CI)(M)
 *   NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
 *   BUILTIN\Administrators:(I)(OI)(CI)(F)
 *   BUILTIN\Users:(I)(OI)(CI)(RX)
 *   BUILTIN\Users:(I)(CI)(AD)
 *   BUILTIN\Users:(I)(CI)(WD)
 *   VMI1522866\Administrator:(I)(F)
 *   CREATOR OWNER:(I)(OI)(CI)(IO)(F)
 */
function vmiNginxAces() {
  return [
    ace(OP_VMI, MODIFY, { inherited: false }),
    ace(SVC, MODIFY, { inherited: false }),
    ace(SYSTEM, FULL),
    ace(ADMINS, FULL),
    ace(USERS, RX),
    ace(USERS, AD, { inh: CI }),
    ace(USERS, WD, { inh: CI }),
    ace(OP_VMI, FULL, { inh: 0 }),
    ace(CREATOR_OWNER, GENERIC_ALL, { prop: 2 }),
  ];
}

/** Server NS3260689, `icacls C:\nginx`: the same shape, operator NS3260689\admin. */
function nsNginxAces() {
  return [
    ace(SVC, MODIFY, { inherited: false }),
    ace(OP_NS, MODIFY, { inherited: false }),
    ace(SYSTEM, FULL),
    ace(ADMINS, FULL),
    ace(USERS, RX),
    ace(USERS, AD, { inh: CI }),
    ace(USERS, WD, { inh: CI }),
    ace(OP_NS, FULL, { inh: 0 }),
    ace(CREATOR_OWNER, GENERIC_ALL, { prop: 2 }),
  ];
}

/**
 * Server NS3260689, `icacls C:\easy-devops\ssl`:
 *   BUILTIN\Administrators:(F)
 *   NT SERVICE\EasyDevOps:(OI)(CI)(M)
 *   NS3260689\admin:(OI)(CI)(M)
 *   NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
 *   BUILTIN\Administrators:(I)(OI)(CI)(F)
 *   BUILTIN\Users:(I)(OI)(CI)(RX)
 *   BUILTIN\Users:(I)(CI)(AD)
 *   BUILTIN\Users:(I)(CI)(WD)
 *   CREATOR OWNER:(I)(OI)(CI)(IO)(F)
 */
function nsSslAces() {
  return [
    ace(ADMINS, FULL, { inh: 0, inherited: false }),
    ace(SVC, MODIFY, { inherited: false }),
    ace(OP_NS, MODIFY, { inherited: false }),
    ace(SYSTEM, FULL),
    ace(ADMINS, FULL),
    ace(USERS, RX),
    ace(USERS, AD, { inh: CI }),
    ace(USERS, WD, { inh: CI }),
    ace(CREATOR_OWNER, GENERIC_ALL, { prop: 2 }),
  ];
}

/** The read-back after the fix, as measured on the Server-default copy (1.4.20). */
function afterAces(before) {
  return [
    ace(USERS, RX, { inherited: false }),
    ...before
      .filter((line) => !line.includes(`\t${USERS}\t`))
      .map((line) => line.replace(/\tTrue$/, '\tFalse')),
  ];
}

/** The scan's output above the shell's old 64 KiB tail. */
const BIG = 1500;

function fakeRunner({ scans = [], truncatedStdout = 0, tailBytes = null, forceTail = false } = {}) {
  const calls = [];
  const icacls = [];
  const queue = [...scans];
  const runFile = async (file, args, opts = {}) => {
    calls.push({ file, args, opts });
    if (/icacls\.exe$/i.test(file)) {
      icacls.push(args);
      return { success: true, stdout: 'Successfully processed 1 files; Failed processing 0 files', stderr: '' };
    }
    if (opts.env?.EZ_ACL_TARGET) return { success: true, stdout: '', stderr: '' };
    if (opts.env?.EZ_ACL_ROOT) {
      let next = queue.length > 1 ? queue.shift() : queue[0];
      // The 1.4.19 behaviour: 'tail' keeps only the newest bytes.
      if (tailBytes && (forceTail || opts.output !== 'full') && next.length > tailBytes) next = next.slice(-tailBytes);
      return { success: true, stdout: next ?? '', stderr: '', truncated: { stdout: truncatedStdout, stderr: 0 } };
    }
    return { success: false, stdout: '', stderr: `unexpected call ${file}` };
  };
  return { runFile, calls, icacls };
}

async function main() {
  const acl = await import(srcUrl('core/service/nginxDirAcl.js'));
  const root = scratch('layout');
  const nginxDir = path.join(root, 'nginx');
  const sslDir = path.join(root, 'easy-devops', 'ssl');
  fs.mkdirSync(path.join(nginxDir, 'conf', 'conf.d'), { recursive: true });
  fs.mkdirSync(sslDir, { recursive: true });
  const backupDir = path.join(root, 'acl-backups');

  const vmiBefore = scanText({ owner: ADMINS, aces: vmiNginxAces(), children: serverChildren(BIG) });

  setGroup('the cause: a scan larger than the old 64 KiB tail');
  {
    check('the VMI1522866 C:\\nginx scan with its subfolders is larger than 64 KiB',
      Buffer.byteLength(vmiBefore) > 64 * 1024, String(Buffer.byteLength(vmiBefore)));
    const tail = acl.parseScan(vmiBefore.slice(-64 * 1024));
    check('cut to its last 64 KiB, the scan has no root entries and is NOT ok (1.4.19 said "complete")',
      tail.ok === false && tail.aces.length === 0 && tail.begun === false, JSON.stringify({ ok: tail.ok, begun: tail.begun }));
    const cutShell = fakeRunner({ scans: [vmiBefore], tailBytes: 64 * 1024, forceTail: true });
    const r = await acl.checkNginxDirAcl({ dir: nginxDir, operatorSid: OP_VMI, runFile: cutShell.runFile });
    check('output that lost its head gives "incomplete", never a verdict', r.status === 'unknown'
      && /incomplete/.test(r.reason), r.reason);
    const old = fakeRunner({ scans: [vmiBefore], tailBytes: 64 * 1024 });
    const w = await acl.checkNginxDirAcl({ dir: nginxDir, operatorSid: OP_VMI, runFile: old.runFile });
    check('a shell that tails unless asked for the whole output: the scan asks, so C:\nginx reads and needs a fix',
      w.status === 'needs-fix' && w.fixable.length === 2, JSON.stringify({ s: w.status, r: w.reason }));
    check('the scan asks the shell for the WHOLE output with a large cap', old.calls[0].opts.output === 'full'
      && old.calls[0].opts.maxBytes >= 16 * 1024 * 1024, JSON.stringify({ o: old.calls[0].opts.output, m: old.calls[0].opts.maxBytes }));
    const cut = fakeRunner({ scans: [vmiBefore], truncatedStdout: 1 });
    const c = await acl.checkNginxDirAcl({ dir: nginxDir, operatorSid: OP_VMI, runFile: cut.runFile });
    check('output the shell reports as cut short is refused', c.status === 'unknown' && /cut short/.test(c.reason), c.reason);
    const noBegin = acl.parseScan(scanText({ aces: vmiNginxAces(), begin: false }));
    check('a scan without its BEGIN line is never complete', noBegin.ok === false);
    check('the scan script prints BEGIN before the folder\'s own entries',
      acl.SCAN_SCRIPT.indexOf("'BEGIN'") > -1 && acl.SCAN_SCRIPT.indexOf("'BEGIN'") < acl.SCAN_SCRIPT.indexOf("Emit $root '.' $true"));
  }

  setGroup('the exact Server 2025 ACLs');
  {
    const cases = [
      ['VMI1522866 C:\\nginx', vmiNginxAces(), OP_VMI],
      ['NS3260689 C:\\nginx', nsNginxAces(), OP_NS],
      ['NS3260689 C:\\easy-devops\\ssl', nsSslAces(), OP_NS],
    ];
    for (const [name, aces, op] of cases) {
      const scan = acl.parseScan(scanText({ aces, children: serverChildren(BIG) }));
      check(`${name}: parses whole (9 entries, the operator listed twice is fine)`, scan.ok && scan.aces.length === 9,
        JSON.stringify({ ok: scan.ok, n: scan.aces.length }));
      const v = acl.evaluateScan(scan, { dir: nginxDir, operatorSid: op });
      check(`${name}: Users (I)(CI)(AD) and (I)(CI)(WD) are fixable (folders only), nothing else`,
        v.fixable.length === 2 && v.fixable.every((f) => f.sid === USERS && f.inherited && f.foldersOnly)
        && v.fixable.map((f) => f.rights).sort().join(',') === '0x100002,0x100004'
        && JSON.stringify(v.sids) === JSON.stringify([USERS]) && v.review.length === 0, JSON.stringify(v));
      check(`${name}: the operator holds its own inheritable Modify`, acl.holdsInheritableModify(scan.aces, op));
    }
    check('the EasyDevOps service SID is computed as Windows does', acl.SID_EASY_DEVOPS_SERVICE === SVC, acl.SID_EASY_DEVOPS_SERVICE);
  }

  setGroup('dry run on VMI1522866');
  {
    const run = fakeRunner({ scans: [vmiBefore] });
    const out = await acl.secureNginxDirs({ nginxDir, operatorSid: OP_VMI, confirm: false, backupDir, runFile: run.runFile });
    const text = acl.outcomeLines(out).join('\n');
    check('would-fix, and no icacls at all', out.dirs[0].status === 'would-fix' && run.icacls.length === 0, out.dirs[0].status);
    check('the lines say what Users can do: create files, create folders, on folders',
      text.includes('Users can create files here (inherited 0x100002, on folders)')
      && text.includes('Users can create folders here (inherited 0x100004, on folders)')
      && text.includes('ordinary users can add or change files here; --confirm fixes it'), text);
  }

  setGroup('the fix on VMI1522866 C:\\nginx');
  {
    const after = scanText({ aces: afterAces(vmiNginxAces()) });
    const run = fakeRunner({ scans: [vmiBefore, after] });
    const r = await acl.secureNginxDir({
      dir: nginxDir, operatorSid: OP_VMI, confirm: true, backupDir, runFile: run.runFile, isElevated: async () => true,
    });
    const seq = run.icacls.map((a) => a.join(' '));
    check('secured', r.status === 'secured', JSON.stringify({ s: r.status, reason: r.reason }));
    check('exactly: /save /T, /inheritance:d, /remove:g *Users, /grant *Users:(OI)(CI)RX', seq.length === 4
      && run.icacls[0][1] === '/save' && run.icacls[0].includes('/T')
      && seq[1] === `${nginxDir} /inheritance:d /Q`
      && seq[2] === `${nginxDir} /remove:g *${USERS} /Q`
      && seq[3] === `${nginxDir} /grant *${USERS}:(OI)(CI)RX /Q`, JSON.stringify(seq));
    const touched = run.icacls.slice(1).flat().join(' ');
    check('never names SYSTEM, Administrators, the operator, the service account or CREATOR OWNER',
      ![SYSTEM, ADMINS, OP_VMI, SVC, CREATOR_OWNER].some((sid) => touched.includes(sid)), touched);
    check('the restore command is printed for the parent', r.restoreCommand === `icacls "${root}" /restore "${r.backup}"`, r.restoreCommand);
  }

  setGroup('the fix on NS3260689 C:\\easy-devops\\ssl');
  {
    const before = scanText({ aces: nsSslAces(), children: serverChildren(40) });
    const run = fakeRunner({ scans: [before, scanText({ aces: afterAces(nsSslAces()) })] });
    const r = await acl.secureNginxDir({
      dir: sslDir, operatorSid: OP_NS, confirm: true, backupDir, runFile: run.runFile, isElevated: async () => true,
    });
    check('secured; the explicit Administrators (F) is not a finding and is not touched',
      r.status === 'secured' && r.review.length === 0 && !run.icacls.slice(1).flat().join(' ').includes(ADMINS), JSON.stringify(r.reason));
  }

  setGroup('read-back failures restore');
  {
    const restoreOf = (run) => run.icacls.find((a) => a[1] === '/restore');

    const childStill = scanText({ aces: afterAces(vmiNginxAces()), children: [ace(USERS, AD, { inh: CI, at: 'conf\\conf.d' })] });
    const r1 = fakeRunner({ scans: [vmiBefore, childStill, vmiBefore] });
    const a = await acl.secureNginxDir({
      dir: nginxDir, operatorSid: OP_VMI, confirm: true, backupDir, runFile: r1.runFile, isElevated: async () => true,
    });
    check('a subfolder that still inherits Users (CI)(AD) → restored', a.status === 'failed' && Boolean(restoreOf(r1))
      && /conf\.d/.test(a.reason), a.reason);

    const lostSvc = scanText({ aces: afterAces(vmiNginxAces()).filter((l) => !l.includes(`\t${SVC}\t`)) });
    const r2 = fakeRunner({ scans: [vmiBefore, lostSvc, vmiBefore] });
    const b = await acl.secureNginxDir({
      dir: nginxDir, operatorSid: OP_VMI, confirm: true, backupDir, runFile: r2.runFile, isElevated: async () => true,
    });
    check('the service account losing its Modify → restored (the check now runs by default)',
      b.status === 'failed' && Boolean(restoreOf(r2)) && /service account/.test(b.reason), b.reason);

    const cutAfter = fakeRunner({ scans: [vmiBefore, scanText({ aces: afterAces(vmiNginxAces()), begin: false }), vmiBefore] });
    const c = await acl.secureNginxDir({
      dir: nginxDir, operatorSid: OP_VMI, confirm: true, backupDir, runFile: cutAfter.runFile, isElevated: async () => true,
    });
    check('an incomplete read-back → restored', c.status === 'failed' && Boolean(restoreOf(cutAfter)), c.reason);
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'='.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stdout.write(`FATAL ${error?.stack ?? error}\n`);
  process.exit(1);
});
