/**
 * 1.4.19 — ordinary users' inherited write access to the nginx and SSL folders
 * (core/service/nginxDirAcl.js, `ezz nginx secure-dir`, repair/update/install).
 *
 * Every icacls and PowerShell call goes to a fake runner that answers with
 * scripted ACL read-backs in the module's own output format, so no real ACL,
 * folder outside the test data dir, service or data directory is touched.
 * The real behaviour on Windows (propagation to children, read-back by SID,
 * the backup file) was measured on a throwaway C:\EZ-TEST-acl-* folder and is
 * recorded in docs-rev/fix-report-1.4.19.md.
 *
 * Run with:  node e2e/run.mjs nginx-dir-acl-1419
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
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'nginx-dir-acl', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const OP = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
const SYSTEM = 'S-1-5-18';
const ADMINS = 'S-1-5-32-544';
const USERS = 'S-1-5-32-545';
const AUTH = 'S-1-5-11';
const FULL = 2032127; // 0x1F01FF
const MODIFY = 1245631; // 0x1301BF
const RX = 1179817; // 0x1200A9
const GENERIC_RWX_DELETE = 3758161920; // 0xE0010000, the (IO)(M) entry of a client C:\
const SERVER_AD = 1048580; // Synchronize | AppendData (Users (CI)(AD) on a Server C:\)
const SERVER_WD = 1048578; // Synchronize | WriteData (Users (CI)(IO)(WD))

function ace(sid, mask, { inh = 3, prop = 0, inherited = true, type = 'Allow', at = '.' } = {}) {
  return ['ACE', at, sid, type, String(mask), String(inh), String(prop), inherited ? 'True' : 'False'].join('\t');
}

/** A scan answer in the module's own format. */
function scanText({ owner = ADMINS, aces = [], children = [], owners = [], end = true } = {}) {
  return [
    'BEGIN',
    `OWNER\t.\t${owner}`,
    'PROTECTED\tFalse',
    ...aces,
    ...owners.map(([p, s]) => `OWNER\t${p}\t${s}`),
    ...children,
    ...(end ? ['END'] : []),
  ].join('\r\n');
}

/** A default Windows client C:\ inherited into C:\nginx, plus the operator's own grant. */
function clientBefore({ operator = true } = {}) {
  return scanText({
    aces: [
      ...(operator ? [ace(OP, MODIFY, { inherited: false })] : []),
      ace(ADMINS, FULL), ace(SYSTEM, FULL), ace(USERS, RX),
      ace(AUTH, MODIFY, { inh: 0 }), ace(AUTH, GENERIC_RWX_DELETE, { prop: 2 }),
    ],
    children: [ace(AUTH, MODIFY, { inh: 0, at: 'nginx.exe' }), ace(AUTH, MODIFY, { inh: 0, at: 'conf' })],
  });
}
function clientAfter() {
  return scanText({
    aces: [
      ace(AUTH, RX, { inherited: false }), ace(OP, MODIFY, { inherited: false }),
      ace(ADMINS, FULL, { inherited: false }), ace(SYSTEM, FULL, { inherited: false }), ace(USERS, RX, { inherited: false }),
    ],
  });
}
function serverBefore() {
  return scanText({
    aces: [
      ace(OP, MODIFY, { inherited: false }),
      ace(ADMINS, FULL), ace(SYSTEM, FULL), ace(USERS, RX),
      ace(USERS, SERVER_AD, { inh: 1 }), ace(USERS, SERVER_WD, { inh: 1, prop: 2 }),
    ],
  });
}

/**
 * A fake runFile. PowerShell calls that carry EZ_ACL_ROOT get the next scripted
 * scan; the attribute check (EZ_ACL_TARGET) succeeds; icacls calls are recorded
 * and succeed unless `failIcacls` matches.
 */
function fakeRunner({ scans = [], failIcacls = null } = {}) {
  const calls = [];
  const icacls = [];
  const queue = [...scans];
  const runFile = async (file, args, opts = {}) => {
    calls.push({ file, args, env: opts.env ?? null });
    if (/icacls\.exe$/i.test(file)) {
      icacls.push(args);
      if (failIcacls && failIcacls(args)) return { success: false, stdout: 'Access is denied.', stderr: '' };
      return { success: true, stdout: 'Successfully processed 1 files; Failed processing 0 files', stderr: '' };
    }
    if (opts.env?.EZ_ACL_TARGET) return { success: true, stdout: '', stderr: '' };
    if (opts.env?.EZ_ACL_ROOT) {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return { success: true, stdout: next ?? '', stderr: '' };
    }
    return { success: false, stdout: '', stderr: `unexpected call ${file}` };
  };
  return { runFile, calls, icacls };
}

async function main() {
  const acl = await import(srcUrl('core/service/nginxDirAcl.js'));
  const root = scratch('layout');
  const nginxDir = path.join(root, 'nginx');
  fs.mkdirSync(path.join(nginxDir, 'conf'), { recursive: true });
  const backupDir = path.join(root, 'acl-backups');
  const base = { dir: nginxDir, operatorSid: OP, backupDir, isElevated: async () => true };

  // ── Reading and judging ──────────────────────────────────────────────────
  setGroup('parse and evaluate (by SID, language independent)');
  {
    const scan = acl.parseScan(clientBefore());
    check('a complete scan parses: root ACEs, child ACEs, owner', scan.ok && scan.aces.length === 6
      && scan.children.length === 2 && scan.owner === ADMINS, JSON.stringify({ ok: scan.ok, a: scan.aces.length }));
    const verdict = acl.evaluateScan(scan, { dir: nginxDir, operatorSid: OP });
    check('client default: Authenticated Users inherited write is fixable; Users RX is not a finding',
      verdict.fixable.length === 2 && verdict.fixable.every((f) => f.sid === AUTH && f.inherited)
      && JSON.stringify(verdict.sids) === JSON.stringify([AUTH]) && verdict.review.length === 0,
      JSON.stringify(verdict));
    const server = acl.evaluateScan(acl.parseScan(serverBefore()), { dir: nginxDir, operatorSid: OP });
    check('Server default: Users "create files/folders" (AD, WD) is fixable',
      server.fixable.length === 2 && JSON.stringify(server.sids) === JSON.stringify([USERS]), JSON.stringify(server.sids));
    const after = acl.evaluateScan(acl.parseScan(clientAfter()), { dir: nginxDir, operatorSid: OP });
    check('after the fix nothing is found', after.ok === true);
    const truncated = acl.parseScan(scanText({ aces: [ace(ADMINS, FULL)], end: false }) + '\r\nTRUNCATED');
    check('an incomplete or truncated scan is not ok', truncated.ok === false && truncated.truncated === true);
    const reparse = acl.parseScan(scanText({ aces: [ace(ADMINS, FULL)] }) + '\r\nREPARSE\tlogs');
    check('a reparse point inside makes the scan not ok', reparse.ok === false);
    const missing = acl.parseScan('BEGIN\r\nMISSING');
    check('a missing folder parses as missing', missing.missing === true && missing.ok === true);
    const explicitChild = acl.evaluateScan(acl.parseScan(scanText({
      aces: [ace(OP, MODIFY, { inherited: false }), ace(ADMINS, FULL)],
      children: [ace(USERS, MODIFY, { inh: 0, inherited: false, at: 'conf\\nginx.conf' })],
    })), { dir: nginxDir, operatorSid: OP });
    check('an explicit write grant inside is reported for review, not fixable',
      explicitChild.fixable.length === 0 && explicitChild.review.length === 1
      && /explicit write grant inside/.test(explicitChild.review[0].why), JSON.stringify(explicitChild.review));
    const foreign = acl.evaluateScan(acl.parseScan(scanText({
      aces: [ace(OP, MODIFY, { inherited: false }), ace(ADMINS, FULL)],
      owners: [['nginx.exe', OTHER]],
    })), { dir: nginxDir, operatorSid: OP });
    check('a file owned by another account is reported for review',
      foreign.review.length === 1 && foreign.review[0].sid === OTHER, JSON.stringify(foreign.review));
    check('the operator\'s own grant is recognised; a non-inheriting one is not',
      acl.holdsInheritableModify(acl.parseScan(clientBefore()).aces, OP)
      && !acl.holdsInheritableModify([{ sid: OP, type: 'Allow', mask: MODIFY, inheritance: 0, propagation: 0 }], OP));
  }

  // ── Fix: refusals that change nothing ────────────────────────────────────
  setGroup('refusals change nothing');
  {
    const dry = fakeRunner({ scans: [clientBefore({ operator: false })] });
    const r = await acl.secureNginxDir({ ...base, confirm: false, runFile: dry.runFile });
    check('dry run: would-fix, no icacls at all, and says the operator grant comes first',
      r.status === 'would-fix' && dry.icacls.length === 0 && r.operatorGrantNeeded === true,
      JSON.stringify({ s: r.status, n: dry.icacls.length }));

    const notElevated = fakeRunner({ scans: [clientBefore()] });
    const ne = await acl.secureNginxDir({ ...base, confirm: true, runFile: notElevated.runFile, isElevated: async () => false });
    check('not elevated: refused with needsElevation, no icacls',
      ne.status === 'failed' && ne.needsElevation === true && notElevated.icacls.length === 0, JSON.stringify(ne));

    const noGrant = fakeRunner({ scans: [clientBefore({ operator: false })] });
    const ng = await acl.secureNginxDir({ ...base, confirm: true, runFile: noGrant.runFile });
    check('operator without its own grant: refused (would lock them out), no icacls',
      ng.status === 'failed' && /lock it out/.test(ng.reason) && noGrant.icacls.length === 0, ng.reason);

    const noOperator = fakeRunner({ scans: [clientBefore()] });
    const no = await acl.secureNginxDir({ ...base, operatorSid: null, confirm: true, runFile: noOperator.runFile });
    check('no operator recorded: refused, no icacls', no.status === 'failed' && noOperator.icacls.length === 0, no.reason);

    const explicitRoot = fakeRunner({
      scans: [scanText({ aces: [ace(OP, MODIFY, { inherited: false }), ace(ADMINS, FULL), ace(USERS, MODIFY, { inherited: false })] })],
    });
    const er = await acl.secureNginxDir({ ...base, confirm: true, runFile: explicitRoot.runFile });
    check('an explicit Users write grant on the folder is left alone and reported for review',
      er.status === 'review' && explicitRoot.icacls.length === 0, JSON.stringify(er));

    const unreadable = fakeRunner({ scans: [scanText({ aces: [ace(ADMINS, FULL)] }) + '\r\nERROR\tlogs\tAccess is denied'] });
    const ur = await acl.secureNginxDir({ ...base, confirm: true, runFile: unreadable.runFile });
    check('an unreadable entry: refused before any change', ur.status === 'failed' && unreadable.icacls.length === 0, ur.reason);

    const driveRoot = await acl.secureNginxDir({ ...base, dir: 'C:\\', confirm: true, runFile: fakeRunner().runFile });
    check('a drive root is refused', driveRoot.status === 'failed' && /drive root/.test(driveRoot.reason));

    const missing = await acl.secureNginxDir({ ...base, dir: path.join(root, 'not-there'), confirm: true, runFile: fakeRunner().runFile });
    check('a folder that does not exist yet is "missing", not a failure', missing.status === 'missing');

    const already = fakeRunner({ scans: [clientAfter()] });
    const al = await acl.secureNginxDir({ ...base, confirm: true, runFile: already.runFile });
    check('an already-secure folder: "already", no icacls', al.status === 'already' && already.icacls.length === 0);
  }

  // ── Fix: the exact commands ──────────────────────────────────────────────
  setGroup('the fix: exact icacls commands, save first, verified');
  {
    const run = fakeRunner({ scans: [clientBefore(), clientAfter()] });
    const r = await acl.secureNginxDir({ ...base, confirm: true, runFile: run.runFile });
    const seq = run.icacls.map((a) => a.join(' '));
    check('secured', r.status === 'secured' && r.restored === null, JSON.stringify(r));
    check('first call is /save of the tree into the data-dir backup folder',
      run.icacls[0][0] === nginxDir && run.icacls[0][1] === '/save'
      && run.icacls[0][2].startsWith(backupDir) && run.icacls[0].includes('/T'), seq[0]);
    check('then exactly: /inheritance:d, /remove:g *S-1-5-11, /grant *S-1-5-11:(OI)(CI)RX',
      seq.length === 4
      && seq[1] === `${nginxDir} /inheritance:d /Q`
      && seq[2] === `${nginxDir} /remove:g *${AUTH} /Q`
      && seq[3] === `${nginxDir} /grant *${AUTH}:(OI)(CI)RX /Q`, JSON.stringify(seq.slice(1)));
    const forbidden = run.icacls.some((a) => a.includes('/reset') || a.includes('/inheritance:r')
      || (a.includes('/T') && a[1] !== '/save') || a.some((x) => /S-1-5-18|S-1-5-32-544/.test(x) || x.includes(OP)));
    check('never /reset, /inheritance:r, /T on a change, or anything about SYSTEM, Administrators or the operator',
      !forbidden, JSON.stringify(seq));
    check('the backup path and the restore command are reported',
      r.backup && r.restoreCommand === `icacls "${path.win32.dirname(nginxDir)}" /restore "${r.backup}"`, r.restoreCommand);
    check('the backup folder was created inside the data dir', fs.existsSync(backupDir));

    const server = fakeRunner({
      scans: [serverBefore(), scanText({ aces: [ace(OP, MODIFY, { inherited: false }), ace(ADMINS, FULL, { inherited: false }),
        ace(SYSTEM, FULL, { inherited: false }), ace(USERS, RX, { inherited: false })] })],
    });
    const sr = await acl.secureNginxDir({ ...base, confirm: true, runFile: server.runFile });
    check('Server default: Users loses AD/WD and gets RX back',
      sr.status === 'secured' && server.icacls[2].join(' ') === `${nginxDir} /remove:g *${USERS} /Q`
      && server.icacls[3].join(' ') === `${nginxDir} /grant *${USERS}:(OI)(CI)RX /Q`, JSON.stringify(server.icacls));
  }

  // ── Fix: verification failures restore ───────────────────────────────────
  setGroup('any failure restores the saved ACL');
  {
    const restoreArgs = (run) => run.icacls.find((a) => a[1] === '/restore');

    const stepFails = fakeRunner({ scans: [clientBefore(), clientBefore()], failIcacls: (a) => a[1] === '/remove:g' });
    const sf = await acl.secureNginxDir({ ...base, confirm: true, runFile: stepFails.runFile });
    check('a failed icacls step: restore from the parent with the saved file, restored:true',
      sf.status === 'failed' && sf.restored === true
      && restoreArgs(stepFails)?.[0] === path.win32.dirname(nginxDir)
      && restoreArgs(stepFails)?.[2] === sf.backup, JSON.stringify({ sf, calls: stepFails.icacls }));

    const stillOpen = fakeRunner({ scans: [clientBefore(), clientBefore(), clientBefore()] });
    const so = await acl.secureNginxDir({ ...base, confirm: true, runFile: stillOpen.runFile });
    check('read-back still shows inherited write: restored', so.status === 'failed' && so.restored === true
      && /still shows/.test(so.reason), so.reason);

    const adminsLost = fakeRunner({
      scans: [clientBefore(), scanText({ aces: [ace(AUTH, RX, { inherited: false }), ace(OP, MODIFY, { inherited: false }),
        ace(SYSTEM, FULL, { inherited: false }), ace(ADMINS, RX, { inherited: false })] }), clientBefore()],
    });
    const al = await acl.secureNginxDir({ ...base, confirm: true, runFile: adminsLost.runFile });
    check('Administrators lost Full Control in the read-back: restored', al.status === 'failed' && al.restored === true
      && /Administrators/.test(al.reason), al.reason);

    const operatorLost = fakeRunner({
      scans: [clientBefore(), scanText({ aces: [ace(AUTH, RX, { inherited: false }), ace(ADMINS, FULL, { inherited: false }),
        ace(SYSTEM, FULL, { inherited: false })] }), clientBefore()],
    });
    const ol = await acl.secureNginxDir({ ...base, confirm: true, runFile: operatorLost.runFile });
    check('the operator lost access in the read-back: restored', ol.status === 'failed' && /your account/.test(ol.reason));

    const childStill = fakeRunner({
      scans: [clientBefore(), clientAfter().replace('END', `${ace(AUTH, MODIFY, { inh: 0, at: 'nginx.exe' })}\r\nEND`), clientBefore()],
    });
    const cs = await acl.secureNginxDir({ ...base, confirm: true, runFile: childStill.runFile });
    check('the change did not reach a child: restored', cs.status === 'failed' && /did not reach/.test(cs.reason), cs.reason);

    const readLost = fakeRunner({
      scans: [clientBefore(), scanText({ aces: [ace(OP, MODIFY, { inherited: false }), ace(ADMINS, FULL, { inherited: false }),
        ace(SYSTEM, FULL, { inherited: false })] }), clientBefore()],
    });
    const rl = await acl.secureNginxDir({ ...base, confirm: true, runFile: readLost.runFile });
    check('Authenticated Users lost read access: restored', rl.status === 'failed' && /read access/.test(rl.reason), rl.reason);

    const restoreFails = fakeRunner({
      scans: [clientBefore(), clientBefore(), clientAfter()],
      failIcacls: (a) => a[1] === '/remove:g' || a[1] === '/restore',
    });
    const rf = await acl.secureNginxDir({ ...base, confirm: true, runFile: restoreFails.runFile });
    check('restore itself fails: restored:false and the manual restore command is in the reason',
      rf.status === 'failed' && rf.restored === false && rf.reason.includes(rf.restoreCommand), rf.reason);
    check('outcomeLines prints the manual restore line', acl.outcomeLines({ dirs: [rf] })
      .some((l) => l.includes('restore by hand')));

    const saveFails = fakeRunner({ scans: [clientBefore()], failIcacls: (a) => a[1] === '/save' });
    const sv = await acl.secureNginxDir({ ...base, confirm: true, runFile: saveFails.runFile });
    check('/save fails: nothing else runs', sv.status === 'failed' && saveFails.icacls.length === 1
      && /nothing was changed/.test(sv.reason), JSON.stringify(saveFails.icacls));
  }

  // ── Both folders ─────────────────────────────────────────────────────────
  setGroup('both folders, nested, ok');
  {
    const sslInside = path.join(nginxDir, 'ssl');
    fs.mkdirSync(sslInside, { recursive: true });
    const order = [];
    const runFile = async (file, args, opts = {}) => {
      if (opts.env?.EZ_ACL_ROOT) order.push(opts.env.EZ_ACL_ROOT);
      return fakeRunner({ scans: [clientAfter()] }).runFile(file, args, opts);
    };
    const r = await acl.secureNginxDirs({ nginxDir: sslInside, sslDir: nginxDir, operatorSid: OP, confirm: true, backupDir, runFile, isElevated: async () => true });
    check('the outer folder is handled first, each once', order[0] === nginxDir && new Set(order).size === 2, JSON.stringify(order));
    check('ok when every folder is secured/already/missing', r.ok === true && r.fix === null);
    const failing = await acl.secureNginxDirs({
      nginxDir, sslDir: nginxDir, operatorSid: OP, confirm: true, backupDir,
      runFile: fakeRunner({ scans: [clientBefore()] }).runFile, isElevated: async () => false,
    });
    check('one folder, deduplicated; not elevated gives ok:false, the fix and needsElevation',
      failing.dirs.length === 1 && failing.ok === false && failing.fix === acl.NGINX_DIR_ACL_FIX && failing.needsElevation === true,
      JSON.stringify(failing));
  }

  // ── From state (repair, update, install) ─────────────────────────────────
  setGroup('repair/update/install step');
  {
    const throwingDb = { dbGet() { throw new Error('must not read the db'); }, dbSet() { throw new Error('must not write'); } };
    const skipped = await acl.secureNginxDirsFromState({ deps: { db: throwingDb, env: { EZ_TEST: '1' } } });
    check('under EZ_TEST without an injected runner: null, nothing read or recorded', skipped === null);

    let stored = { operator: { sid: OP } };
    const db = { dbGet: () => stored, dbSet: (k, v) => { if (k === 'service-state') stored = v; } };
    const config = { loadConfig: () => ({ nginxDir: 'C:\\nginx', sslDir: 'C:\\ssl' }) };
    const platform = { getDataDir: () => 'C:\\ProgramData\\easy-devops' };
    let seen = null;
    const lines = [];
    const out = await acl.secureNginxDirsFromState({
      log: (l) => lines.push(l),
      deps: {
        db, config, platform, isElevated: async () => true,
        secureNginxDirs: async (opts) => { seen = opts; return { ok: true, at: 'now', dirs: [{ dir: 'C:\\nginx', status: 'secured', backup: 'b' }], fix: null }; },
      },
    });
    check('uses the recorded operator, the live Settings folders, confirm:true and <dataDir>\\acl-backups',
      seen?.operatorSid === OP && seen?.nginxDir === 'C:\\nginx' && seen?.sslDir === 'C:\\ssl' && seen?.confirm === true
      && seen?.backupDir === 'C:\\ProgramData\\easy-devops\\acl-backups', JSON.stringify(seen));
    check('records service-state.nginxDirAcl and keeps the other fields',
      stored.nginxDirAcl?.ok === true && stored.operator?.sid === OP && out.ok === true, JSON.stringify(stored));

    stored = {};
    const none = await acl.secureNginxDirsFromState({ deps: { db, config, platform, secureNginxDirs: async () => { throw new Error('not called'); } } });
    check('no operator recorded: ok:false with the reason and the fix, recorded',
      none.ok === false && /no operator/.test(none.reason) && stored.nginxDirAcl?.ok === false, JSON.stringify(none));

    const boom = await acl.secureNginxDirsFromState({ deps: { db: { dbGet() { throw new Error('db gone'); } }, config, platform, secureNginxDirs: async () => ({}) } });
    check('never throws', boom.ok === false && /db gone/.test(boom.reason));

    const index = fs.readFileSync(path.join(ROOT, 'src/core/service/index.js'), 'utf8');
    const post = fs.readFileSync(path.join(ROOT, 'src/core/service/postUpdate.js'), 'utf8');
    const after = (text, first, second) => {
      const positions = [];
      let at = text.indexOf(first);
      while (at !== -1) { positions.push(at); at = text.indexOf(first, at + 1); }
      return positions.length > 0 && positions.every((p) => {
        const next = text.indexOf(second, p);
        return next > p && next - p < 600;
      });
    };
    check('install and repair run it right after the operator\'s own grant',
      after(index, '(deps.grantOperatorConfigDirsFromState ?? grantOperatorConfigDirsFromState)', '(deps.secureNginxDirsFromState ?? secureNginxDirsFromState)')
      && (index.match(/secureNginxDirsFromState\)\(\{ log \}\)/g) ?? []).length === 2);
    check('update (post-update) runs it right after the operator\'s own grant',
      after(post, '(deps.grantOperatorConfigDirsFromState ?? grantOperatorConfigDirsFromState)', '(deps.secureNginxDirsFromState ?? secureNginxDirsFromState)'));
  }

  // ── Status lines ─────────────────────────────────────────────────────────
  setGroup('ezz service status line');
  {
    const svc = await import(srcUrl('cli/menus/service.js'));
    const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
    const ok = svc.nginxDirAclLines({ ok: true, dirs: [{ dir: 'C:\\nginx', status: 'secured' }] }).map(strip);
    check('ok line names what was secured', ok.length === 1 && ok[0] === '  nginx folder permissions: ok (secured C:\\nginx)', JSON.stringify(ok));
    const bad = svc.nginxDirAclLines({
      ok: false, fix: acl.NGINX_DIR_ACL_FIX,
      dirs: [{ dir: 'C:\\nginx', status: 'review', review: [{ path: 'C:\\nginx\\nginx.exe', sid: OTHER, name: null, why: 'owned by another account, which can grant itself access back' }] }],
    }).map(strip);
    check('a problem shows the folder, the review entry and the fix', bad.length === 3
      && bad[0].includes('ordinary users may be able to change them') && bad[1].includes('nginx.exe')
      && bad[2].trim() === acl.NGINX_DIR_ACL_FIX, JSON.stringify(bad));
    const viaStatus = svc.buildStatusLines({ mode: 'server', serverMode: true, mechanism: 'winsw', dataDir: 'x' }, {
      nginxDirAcl: { ok: true, dirs: [] }, operatorConfigAccess: null, failingRenewals: [], pm2Boot: null,
    }).map(strip);
    check('buildStatusLines includes it in Server mode', viaStatus.includes('  nginx folder permissions: ok'), JSON.stringify(viaStatus.slice(-4)));
    const personal = svc.buildStatusLines({ mode: 'personal', mechanism: 'startup-supervisor', dataDir: 'x' }, {
      nginxDirAcl: { ok: false, dirs: [] }, operatorConfigAccess: null, failingRenewals: [], pm2Boot: null,
    }).map(strip);
    check('not shown outside Server mode', !personal.some((l) => l.includes('nginx folder permissions')));
  }

  // ── CLI ──────────────────────────────────────────────────────────────────
  setGroup('ezz nginx secure-dir');
  {
    const { COMMAND_ACTIONS, COMMAND_FLAGS } = await import(srcUrl('cli/commandRegistry.js'));
    check('registered with --confirm and --json', COMMAND_ACTIONS.nginx.includes('secure-dir')
      && COMMAND_FLAGS.nginx['secure-dir'].includes('confirm') && COMMAND_FLAGS.nginx['secure-dir'].includes('json'));
    const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));
    const capture = () => {
      const out = []; const err = [];
      return { out, err, deps: { stdout: (t) => out.push(t), stderr: (t) => err.push(t), isInteractive: false } };
    };

    const linux = capture();
    const lc = await nginxCommand('secure-dir', [], { flags: new Set(['json']), deps: { ...linux.deps, isWindows: false } });
    check('Linux: not needed, exit 0', lc === 0 && JSON.parse(linux.out.join('')).supported === false);

    let called = null;
    const fakeAcl = {
      secureNginxDirs: async (o) => { called = o; return { ok: false, at: 'now', fix: acl.NGINX_DIR_ACL_FIX, dirs: [{ dir: 'C:\\nginx', status: 'would-fix', fixable: [{ name: 'Users', rights: '0x4' }] }] }; },
      summarizeOutcome: acl.summarizeOutcome,
      outcomeLines: acl.outcomeLines,
      isSupported: () => true,
      backupDirFor: () => 'C:\ProgramData\easy-devops\acl-backups',
    };
    let stored = {};
    const common = {
      isWindows: true,
      nginxDirAcl: fakeAcl,
      config: { loadConfig: () => ({ nginxDir: 'C:\\nginx', sslDir: 'C:\\ssl' }) },
      db: { dbGet: () => stored, dbSet: (k, v) => { stored = v; } },
      platform: { isWindows: true, getDataDir: () => 'C:\\ProgramData\\easy-devops' },
      operatorModule: {
        isAccountSid: (s) => s === OP,
        resolveOperator: async () => ({ sid: OP, name: 'op', via: 'current' }),
        grantOperatorConfigDirs: async () => { throw new Error('the dry run must not grant'); },
      },
      recordLocalAction: () => {},
    };
    const dry = capture();
    const dc = await nginxCommand('secure-dir', [], { flags: new Set(), deps: { ...dry.deps, ...common, isElevated: async () => false } });
    const dryText = dry.out.join('');
    check('dry run: confirm:false, nothing recorded, prints the Administrator command, exit 1',
      dc === 1 && called?.confirm === false && Object.keys(stored).length === 0
      && dryText.includes('ezz nginx secure-dir --confirm') && dryText.includes('dry run'), dryText);

    called = null;
    const ne = capture();
    const nc = await nginxCommand('secure-dir', [], { flags: new Set(['confirm', 'json']), deps: { ...ne.deps, ...common, isElevated: async () => false } });
    const nePayload = JSON.parse(ne.out.join('').trim().split('\n').pop());
    check('--confirm without elevation: elevation_required, nothing called',
      nc !== 0 && called === null && nePayload.code === 'elevation_required', JSON.stringify(nePayload));

    let granted = null;
    const ok = capture();
    const okDeps = {
      ...ok.deps, ...common, isElevated: async () => true,
      operatorModule: { ...common.operatorModule, grantOperatorConfigDirs: async (o) => { granted = o; return { ok: true, dirs: [] }; } },
      nginxDirAcl: { ...fakeAcl, secureNginxDirs: async (o) => { called = o; return { ok: true, at: 'now', fix: null, dirs: [{ dir: 'C:\\nginx', status: 'secured', backup: 'C:\\b.acl' }] }; } },
    };
    const oc = await nginxCommand('secure-dir', [], { flags: new Set(['confirm']), deps: okDeps });
    check('--confirm elevated: operator grant first, then the fix with confirm:true, recorded, exit 0',
      oc === 0 && granted?.operator?.sid === OP && called?.confirm === true && called?.operatorSid === OP
      && stored.nginxDirAcl?.ok === true, JSON.stringify({ oc, stored }));
  }

  // ── Source rules ─────────────────────────────────────────────────────────
  setGroup('source rules');
  {
    const cliSrc = fs.readFileSync(path.join(ROOT, 'src/cli/commands/nginx.js'), 'utf8');
    check('the nginx CLI module still imports nothing from core/platform.js', !/core\/platform\.js/.test(cliSrc));
    const src = fs.readFileSync(path.join(ROOT, 'src/core/service/nginxDirAcl.js'), 'utf8');
    check('the module never builds /reset or /inheritance:r', !/['"]\/reset['"]|['"]\/inheritance:r['"]/.test(src));
    check('only Users and Authenticated Users can be removed', /\/remove:g', \.\.\.verdict\.sids/.test(src)
      && /export const BROAD_SIDS = Object\.freeze\(\{\s*\[SID_AUTHENTICATED_USERS\]: 'Authenticated Users',\s*\[SID_USERS\]: 'Users',\s*\}\)/.test(src));
    check('no process.platform outside platform.js', !/process\.platform/.test(src));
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
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
