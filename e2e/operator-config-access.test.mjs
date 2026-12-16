/**
 * Tests for 1.4.10 G.1: the operator's access to the nginx and SSL folders
 * (Windows Server mode), plus the same operator in the private-key permissions.
 *
 * Run with:  npm run test:e2e -- operator-config-access
 *
 * Plain Node, no framework. No real icacls, PowerShell, ACL or key script is
 * run: every subprocess is an injected in-memory model that records its calls.
 * Writes only inside the temporary data directory the runner provides.
 */

// MUST be the first import: ESM evaluates the static import graph before any
// line of this file runs. It refuses to run outside e2e/run.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';
import { skip } from './lib/report.mjs';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
let skipCount = 0;
function setGroup(g) {
  group = g;
  process.stdout.write(`\n── ${g}\n`);
}
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}
function skipped(name, reason) {
  skipCount += 1;
  skip(name, reason);
}

const OPERATOR_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const normPath = (value) => path.win32.resolve(String(value)).toLowerCase();

/** The ACL a normal nginx/SSL folder starts with: SYSTEM and Administrators. */
function baseRules(extra = []) {
  return [
    {
      sid: SYSTEM_SID,
      type: 'Allow',
      rights: 'FullControl',
      inheritance: 'ContainerInherit, ObjectInherit',
      propagation: 'None',
      inherited: false,
    },
    {
      sid: ADMINISTRATORS_SID,
      type: 'Allow',
      rights: 'FullControl',
      inheritance: 'ContainerInherit, ObjectInherit',
      propagation: 'None',
      inherited: false,
    },
    ...clone(extra),
  ];
}

function rulesOf(model, dir) {
  return clone(model.get(normPath(dir)) ?? []);
}

/**
 * The in-memory ACL model and fake runFile.
 *
 * Answers the PowerShell CHECK_ATTRIBUTES call from acl.js, the Get-Acl read
 * script (emitting ACE\t... lines from the model), icacls /save (writes a real
 * snapshot file so the code's cleanup can remove it), /grant (adds the rule)
 * and /restore (puts the snapshot back). Every call is recorded.
 */
function fakeAclRun(model, scenario = {}, callsLog = null) {
  const calls = [];
  const state = { grantedCount: 0, readAfterGrantFailed: false };

  const runFile = async (file, args = [], options = {}) => {
    const call = {
      exe: path.win32.basename(String(file)).toLowerCase(),
      file,
      args: [...args],
      options,
    };
    calls.push(call);
    callsLog?.push(call);

    if (call.exe === 'powershell.exe') {
      const commandIndex = args.indexOf('-Command');
      const command = commandIndex >= 0 ? String(args[commandIndex + 1] ?? '') : args.join('\n');

      if (command.includes('EZ_ACL_TARGET')) {
        if (scenario.checkAttributesFails) {
          return { success: false, stdout: '', stderr: scenario.checkAttributesError ?? 'Access is denied.' };
        }
        return { success: true, stdout: '', stderr: '' };
      }

      if (command.includes('Get-Acl -LiteralPath')) {
        const match = /Get-Acl -LiteralPath '((?:[^']|'')*)'/.exec(command);
        if (!match) return { success: false, stdout: '', stderr: 'unexpected Get-Acl script' };
        const dir = match[1].replace(/''/g, "'");
        if (scenario.readBackFails && state.grantedCount > 0 && !state.readAfterGrantFailed) {
          state.readAfterGrantFailed = true;
          return { success: false, stdout: '', stderr: 'read-back failed stub' };
        }
        const rules = model.get(normPath(dir)) ?? [];
        const lines = [
          'PROTECTED\tFalse',
          ...rules.map((rule) => [
            'ACE',
            rule.sid,
            rule.type,
            rule.rights,
            rule.inheritance,
            rule.propagation,
            rule.inherited ? 'True' : 'False',
          ].join('\t')),
        ];
        return { success: true, stdout: lines.join('\r\n'), stderr: '' };
      }

      return { success: false, stdout: '', stderr: 'unexpected PowerShell call' };
    }

    if (call.exe === 'icacls.exe') {
      const target = args[0];
      const verb = args[1];

      if (verb === '/save') {
        if (scenario.saveFails) return { success: false, stdout: '', stderr: 'save failed stub' };
        const saveFile = args[2];
        const rules = clone(model.get(normPath(target)) ?? []);
        fs.writeFileSync(saveFile, JSON.stringify({ dir: normPath(target), rules }));
        return { success: true, stdout: 'Successfully processed 1 files', stderr: '' };
      }

      if (verb === '/grant') {
        state.grantedCount += 1;
        if (scenario.grantFails) return { success: false, stdout: '', stderr: 'grant failed stub' };
        const spec = String(args[2] ?? '');
        const grantMatch = /^\*([^:]+):\(OI\)\(CI\)M$/.exec(spec);
        if (!grantMatch) return { success: false, stdout: '', stderr: `unexpected grant: ${spec}` };
        const rules = model.get(normPath(target));
        if (!rules) return { success: false, stdout: '', stderr: `unknown directory: ${target}` };
        rules.push({
          sid: grantMatch[1],
          type: 'Allow',
          rights: 'Modify',
          inheritance: 'ContainerInherit, ObjectInherit',
          propagation: 'None',
          inherited: false,
        });
        if (scenario.stripSystem) {
          const system = rules.find((rule) => rule.sid === SYSTEM_SID
            && rule.type === 'Allow' && rule.rights === 'FullControl');
          if (system) system.rights = 'ReadAndExecute';
        }
        return { success: true, stdout: 'Successfully processed 1 files', stderr: '' };
      }

      if (verb === '/restore') {
        if (scenario.restoreFails) return { success: false, stdout: '', stderr: 'restore failed stub' };
        const restoreFile = args[2];
        try {
          const snapshot = JSON.parse(fs.readFileSync(restoreFile, 'utf8'));
          model.set(snapshot.dir, clone(snapshot.rules));
          return { success: true, stdout: 'Successfully processed 1 files', stderr: '' };
        } catch (error) {
          return { success: false, stdout: '', stderr: `restore read failed: ${error.message}` };
        }
      }

      return { success: false, stdout: '', stderr: `unexpected icacls args: ${args.join(' ')}` };
    }

    return { success: false, stdout: '', stderr: `unexpected executable: ${call.exe}` };
  };

  runFile.calls = calls;
  return runFile;
}

async function testAclGroups(op, aclCalls) {
  const tmpDir = scratch('acl-tmp');

  // ── 1. Granted ──────────────────────────────────────────────────────────────
  setGroup('1. granted');
  {
    const dir = scratch('acl-granted');
    const model = new Map([[normPath(dir), baseRules()]]);
    const before = rulesOf(model, dir);
    const runFile = fakeAclRun(model, {}, aclCalls);
    const result = await op.grantOperatorConfigDir({
      dir, sid: OPERATOR_SID, runFile, tmpDir, log: () => {},
    });
    const after = rulesOf(model, dir);
    const operatorRule = after.find((rule) => rule.sid === OPERATOR_SID && rule.type === 'Allow');
    check('1. status is granted',
      result.status === 'granted' && result.reason === null,
      JSON.stringify(result));
    check('1. the operator gets inheritable Modify (ContainerInherit, ObjectInherit)',
      Boolean(operatorRule)
        && operatorRule.rights === 'Modify'
        && /ContainerInherit/.test(operatorRule.inheritance)
        && /ObjectInherit/.test(operatorRule.inheritance)
        && !/InheritOnly|NoPropagateInherit/.test(operatorRule.propagation),
      JSON.stringify(operatorRule));
    const keepBefore = before.filter((rule) => rule.sid === SYSTEM_SID || rule.sid === ADMINISTRATORS_SID);
    const keepAfter = after.filter((rule) => rule.sid === SYSTEM_SID || rule.sid === ADMINISTRATORS_SID);
    check('1. SYSTEM and Administrators are unchanged',
      JSON.stringify(keepAfter) === JSON.stringify(keepBefore),
      JSON.stringify(keepAfter));
  }

  // ── 2. Already has the grant ────────────────────────────────────────────────
  setGroup('2. already');
  {
    const dir = scratch('acl-already');
    const model = new Map([[
      normPath(dir),
      baseRules([{
        sid: OPERATOR_SID,
        type: 'Allow',
        rights: 'Modify',
        inheritance: 'ContainerInherit, ObjectInherit',
        propagation: 'None',
        inherited: true,
      }]),
    ]]);
    const runFile = fakeAclRun(model, {}, aclCalls);
    const result = await op.grantOperatorConfigDir({
      dir, sid: OPERATOR_SID, runFile, tmpDir, log: () => {},
    });
    const icaclsCalls = runFile.calls.filter((call) => call.exe === 'icacls.exe');
    check('2. an existing inheritable Modify gives status already',
      result.status === 'already', JSON.stringify(result));
    check('2. no icacls call is made at all',
      icaclsCalls.length === 0, `${icaclsCalls.length} icacls call(s)`);
  }

  // ── 3. Missing folder and drive root ────────────────────────────────────────
  setGroup('3. missing folder and drive root');
  {
    const base = scratch('acl-missing');
    const missingDir = path.join(base, 'does-not-exist');
    const runFileMissing = fakeAclRun(new Map(), {}, aclCalls);
    const missingResult = await op.grantOperatorConfigDir({
      dir: missingDir, sid: OPERATOR_SID, runFile: runFileMissing, tmpDir, log: () => {},
    });
    check('3. a missing folder is missing with no icacls call',
      missingResult.status === 'missing'
        && runFileMissing.calls.filter((call) => call.exe === 'icacls.exe').length === 0,
      JSON.stringify(missingResult));

    const runFileRoot = fakeAclRun(new Map(), {}, aclCalls);
    const rootResult = await op.grantOperatorConfigDir({
      dir: 'C:\\', sid: OPERATOR_SID, runFile: runFileRoot, tmpDir, log: () => {},
    });
    check('3. a drive root is refused with no icacls call',
      rootResult.status === 'failed'
        && /drive root/i.test(rootResult.reason ?? '')
        && runFileRoot.calls.filter((call) => call.exe === 'icacls.exe').length === 0,
      JSON.stringify(rootResult));
  }

  // ── 4. Non-account SIDs ─────────────────────────────────────────────────────
  setGroup('4. non-account SIDs');
  {
    const dir = scratch('acl-non-account');
    const model = new Map([[normPath(dir), baseRules()]]);
    const runFile = fakeAclRun(model, {}, aclCalls);
    const badSids = ['S-1-5-32-545', 'S-1-1-0', 'S-1-5-18', 'garbage-sid', null];
    const outcomes = [];
    for (const sid of badSids) {
      outcomes.push({
        sid,
        result: await op.grantOperatorConfigDir({ dir, sid, runFile, tmpDir, log: () => {} }),
      });
    }
    const allFailed = outcomes.every(({ result }) => result.status === 'failed');
    const icaclsCount = runFile.calls.filter((call) => call.exe === 'icacls.exe').length;
    check('4. everyone/Users/SYSTEM/garbage/null are all refused with no icacls call',
      allFailed && icaclsCount === 0,
      JSON.stringify({ outcomes: outcomes.map((o) => [o.sid, o.result.status]), icaclsCount }));
  }

  // ── 5. Grant fails ──────────────────────────────────────────────────────────
  setGroup('5. grant fails');
  {
    const dir = scratch('acl-grant-fails');
    const model = new Map([[normPath(dir), baseRules()]]);
    const before = rulesOf(model, dir);
    const runFile = fakeAclRun(model, { grantFails: true }, aclCalls);
    const result = await op.grantOperatorConfigDir({
      dir, sid: OPERATOR_SID, runFile, tmpDir, log: () => {},
    });
    const restoreCall = runFile.calls.find((call) => call.exe === 'icacls.exe'
      && call.args.includes('/restore'));
    check('5. grant failure restores the saved ACL and reports failed + restored',
      result.status === 'failed'
        && result.restored === true
        && Boolean(restoreCall)
        && JSON.stringify(rulesOf(model, dir)) === JSON.stringify(before),
      JSON.stringify({ result, restoreCalled: Boolean(restoreCall) }));
  }

  // ── 6. Grant strips SYSTEM Full Control ─────────────────────────────────────
  setGroup('6. grant strips SYSTEM');
  {
    const dir = scratch('acl-strip-system');
    const model = new Map([[normPath(dir), baseRules()]]);
    const before = rulesOf(model, dir);
    const runFile = fakeAclRun(model, { stripSystem: true }, aclCalls);
    const result = await op.grantOperatorConfigDir({
      dir, sid: OPERATOR_SID, runFile, tmpDir, log: () => {},
    });
    const after = rulesOf(model, dir);
    const systemRule = after.find((rule) => rule.sid === SYSTEM_SID && rule.type === 'Allow');
    check('6. a stripped SYSTEM ACE is detected and the saved ACL restored',
      result.status === 'failed'
        && result.restored === true
        && /SYSTEM or Administrators/.test(result.reason ?? '')
        && systemRule?.rights === 'FullControl'
        && JSON.stringify(after) === JSON.stringify(before),
      JSON.stringify({ result, systemRule }));
  }

  // ── 7. Read-back fails ──────────────────────────────────────────────────────
  setGroup('7. read-back fails');
  {
    const dir = scratch('acl-readback-fails');
    const model = new Map([[normPath(dir), baseRules()]]);
    const before = rulesOf(model, dir);
    const runFile = fakeAclRun(model, { readBackFails: true }, aclCalls);
    const result = await op.grantOperatorConfigDir({
      dir, sid: OPERATOR_SID, runFile, tmpDir, log: () => {},
    });
    const restoreCall = runFile.calls.find((call) => call.exe === 'icacls.exe'
      && call.args.includes('/restore'));
    check('7. a failed read-back restores the saved ACL',
      result.status === 'failed'
        && result.restored === true
        && /could not be read back/.test(result.reason ?? '')
        && Boolean(restoreCall)
        && JSON.stringify(rulesOf(model, dir)) === JSON.stringify(before),
      JSON.stringify({ result, restoreCalled: Boolean(restoreCall) }));
  }

  // ── 8. Restore also fails ───────────────────────────────────────────────────
  setGroup('8. restore also fails');
  {
    const dir = scratch('acl-restore-fails');
    const model = new Map([[normPath(dir), baseRules()]]);
    const before = rulesOf(model, dir);
    const logs = [];
    const runFile = fakeAclRun(model, { grantFails: true, restoreFails: true }, aclCalls);
    const result = await op.grantOperatorConfigDir({
      dir, sid: OPERATOR_SID, runFile, tmpDir, log: (line) => logs.push(line),
    });
    const restoreCall = runFile.calls.find((call) => call.exe === 'icacls.exe'
      && call.args.includes('/restore'));
    check('8. a failed restore reports failed, restored false, and says so',
      result.status === 'failed'
        && result.restored === false
        && /restoring the previous permissions failed/i.test(result.reason ?? '')
        && logs.some((line) => /NOT restored/.test(line))
        && Boolean(restoreCall)
        && JSON.stringify(rulesOf(model, dir)) === JSON.stringify(before),
      JSON.stringify({ result, logs }));
  }

  // ── 10. grantOperatorConfigDirs deduplication and failure ───────────────────
  setGroup('10. grantOperatorConfigDirs');
  {
    const sameDir = scratch('acl-dirs-same');
    const sameModel = new Map([[normPath(sameDir), baseRules()]]);
    const sameRun = fakeAclRun(sameModel, {}, aclCalls);
    const same = await op.grantOperatorConfigDirs({
      operator: { sid: OPERATOR_SID, name: 'DOMAIN\\me' },
      nginxDir: sameDir,
      sslDir: sameDir,
      runFile: sameRun,
      tmpDir,
      log: () => {},
    });
    const sameGrants = sameRun.calls.filter((call) => call.exe === 'icacls.exe'
      && call.args.includes('/grant'));
    check('10. nginxDir == sslDir is deduplicated to one grant',
      same.ok === true
        && same.dirs.length === 1
        && same.dirs[0].status === 'granted'
        && sameGrants.length === 1,
      JSON.stringify({ ok: same.ok, dirs: same.dirs, grants: sameGrants.length }));

    const outer = scratch('acl-dirs-outer');
    const inner = path.join(outer, 'ssl');
    assertInsideTestDataDir(inner, 'create the nested ssl dir');
    fs.mkdirSync(inner, { recursive: true });
    const nestedModel = new Map([
      [normPath(outer), baseRules()],
      [normPath(inner), baseRules()],
    ]);
    const nestedRun = fakeAclRun(nestedModel, {}, aclCalls);
    const nested = await op.grantOperatorConfigDirs({
      operator: { sid: OPERATOR_SID, name: 'DOMAIN\\me' },
      nginxDir: outer,
      sslDir: inner,
      runFile: nestedRun,
      tmpDir,
      log: () => {},
    });
    const innerIacls = nestedRun.calls.filter((call) => call.exe === 'icacls.exe'
      && call.args[0] && normPath(call.args[0]) === normPath(inner));
    check('10. sslDir inside nginxDir is covered as already, without touching it',
      nested.ok === true
        && nested.dirs.length === 2
        && nested.dirs[0].status === 'granted'
        && nested.dirs[1].status === 'already'
        && /covered by/.test(nested.dirs[1].reason ?? '')
        && innerIacls.length === 0,
      JSON.stringify({ ok: nested.ok, dirs: nested.dirs, innerCalls: innerIacls.length }));

    const failDir = scratch('acl-dirs-fail');
    const missingParent = scratch('acl-dirs-missing');
    const missingDir = path.join(missingParent, 'not-there');
    const failModel = new Map([[normPath(failDir), baseRules()]]);
    const failRun = fakeAclRun(failModel, { grantFails: true }, aclCalls);
    const failed = await op.grantOperatorConfigDirs({
      operator: { sid: OPERATOR_SID, name: 'DOMAIN\\me' },
      nginxDir: failDir,
      sslDir: missingDir,
      runFile: failRun,
      tmpDir,
      log: () => {},
    });
    check('10. one failing folder gives ok false and the fix command',
      failed.ok === false
        && failed.fix === op.OPERATOR_CONFIG_DIRS_FIX
        && failed.dirs.some((entry) => entry.status === 'failed'),
      JSON.stringify(failed));
  }

  // ── 9. Every icacls argument list is minimal and only names the operator ────
  setGroup('9. icacls argument audit');
  {
    const forbidden = new Set([
      '/t', '/reset', '/inheritance', '/inheritance:r', '/remove', '/remove:g', '/deny',
    ]);
    const icaclsCalls = aclCalls.filter((call) => call.exe === 'icacls.exe');
    const violations = [];
    for (const call of icaclsCalls) {
      for (const arg of call.args) {
        const lower = String(arg).toLowerCase();
        if (forbidden.has(lower)) violations.push(`forbidden switch ${arg}`);
      }
      const sids = (call.args.join(' ').match(/S-1-\d+(?:-\d+)*/g) ?? []).map((sid) => sid.toUpperCase());
      for (const sid of sids) {
        if (sid !== OPERATOR_SID) violations.push(`foreign SID ${sid}`);
      }
    }
    check('9. no icacls call uses /T, /reset, /inheritance, /remove, /deny or another SID',
      icaclsCalls.length > 0 && violations.length === 0,
      violations.join('; ') || `${icaclsCalls.length} icacls calls audited`);
  }
}

// ── 11. grantOperatorConfigDirsFromState ─────────────────────────────────────

function makeFakeDb(initial) {
  const data = clone(initial);
  const sets = [];
  return {
    data,
    sets,
    api: {
      dbGet: (key) => data[key],
      dbSet: (key, value) => {
        sets.push({ key, value });
        data[key] = value;
      },
    },
  };
}

async function testGrantFromState(op) {
  setGroup('11. grantOperatorConfigDirsFromState');

  const config = { loadConfig: () => ({ nginxDir: 'C:\\nginx', sslDir: 'C:\\ssl' }) };

  {
    let grantCalls = 0;
    let runFileCalls = 0;
    const db = makeFakeDb({ 'service-state': { mode: 'server', keep: 'yes' } });
    const outcome = await op.grantOperatorConfigDirsFromState({
      deps: {
        db: db.api,
        config,
        grantOperatorConfigDirs: async () => {
          grantCalls += 1;
          return { ok: true, dirs: [], fix: null, at: 'T' };
        },
        runFile: async () => {
          runFileCalls += 1;
          return { success: true, stdout: '', stderr: '' };
        },
      },
    });
    check('11. no recorded operator -> ok false with a reason and nothing run',
      outcome.ok === false
        && typeof outcome.reason === 'string'
        && outcome.reason.length > 0
        && grantCalls === 0
        && runFileCalls === 0,
      JSON.stringify({ ok: outcome.ok, reason: outcome.reason, grantCalls, runFileCalls }));
    check('11. the outcome is recorded under service-state.operatorConfigAccess',
      db.sets.length === 1
        && db.sets[0].key === 'service-state'
        && db.data['service-state'].operatorConfigAccess?.ok === false
        && db.data['service-state'].operatorConfigAccess?.reason === outcome.reason
        && db.data['service-state'].mode === 'server'
        && db.data['service-state'].keep === 'yes',
      JSON.stringify(db.data['service-state']).slice(0, 220));
  }

  {
    const tmpDir = scratch('from-state-tmp');
    const runFileSpy = async () => ({ success: true, stdout: '', stderr: '' });
    const grantOutcome = {
      ok: true,
      dirs: [{ dir: 'C:\\nginx', status: 'already', reason: null, restored: null }],
      fix: null,
      at: 'T',
    };
    let received = null;
    const db = makeFakeDb({
      'service-state': { mode: 'server', operator: { sid: OPERATOR_SID, name: 'DOMAIN\\me' } },
    });
    const outcome = await op.grantOperatorConfigDirsFromState({
      log: () => {},
      deps: {
        db: db.api,
        config,
        grantOperatorConfigDirs: async (options) => {
          received = options;
          return grantOutcome;
        },
        runFile: runFileSpy,
        tmpDir,
      },
    });
    check('11. the recorded operator and live Settings folders are passed to the grant',
      received?.operator?.sid === OPERATOR_SID
        && received?.nginxDir === 'C:\\nginx'
        && received?.sslDir === 'C:\\ssl'
        && received?.runFile === runFileSpy
        && outcome.ok === true,
      JSON.stringify({
        operator: received?.operator,
        nginxDir: received?.nginxDir,
        sslDir: received?.sslDir,
      }));
    check('11. the successful outcome is recorded under service-state.operatorConfigAccess',
      db.data['service-state'].operatorConfigAccess?.ok === true
        && db.data['service-state'].operatorConfigAccess?.dirs?.[0]?.status === 'already'
        && db.data['service-state'].operator?.sid === OPERATOR_SID,
      JSON.stringify(db.data['service-state']).slice(0, 220));
  }

  {
    const db = makeFakeDb({
      'service-state': { operator: { sid: OPERATOR_SID, name: 'DOMAIN\\me' } },
    });
    let threw = false;
    let outcome;
    try {
      outcome = await op.grantOperatorConfigDirsFromState({
        deps: {
          db: db.api,
          config,
          grantOperatorConfigDirs: async () => {
            throw new Error('grant blew up');
          },
        },
      });
    } catch {
      threw = true;
    }
    check('11. a throwing grant returns ok false and never throws',
      threw === false
        && outcome?.ok === false
        && outcome?.fix === op.OPERATOR_CONFIG_DIRS_FIX
        && /grant blew up/.test(outcome?.reason ?? ''),
      threw ? 'threw' : JSON.stringify({ ok: outcome?.ok, reason: outcome?.reason }));
  }
}

// ── 12. index.js repair / install wiring ─────────────────────────────────────

async function testServiceWiring(op, isWindows) {
  setGroup('12. index.js repair and install wiring');
  const svc = await import(srcUrl('core/service/index.js'));
  const db = await import(srcUrl('core/db.js'));

  const failingOutcome = () => ({
    ok: false,
    dirs: [{ dir: 'C:\\nginx', status: 'failed', reason: 'stub grant failure', restored: true }],
    fix: op.OPERATOR_CONFIG_DIRS_FIX,
    at: 'T',
  });

  if (!isWindows) {
    skipped('12. repair winsw leaves the config-dir grant alone', 'Windows only');
    skipped('12. repair personal leaves the config-dir grant alone', 'Windows only');
    skipped('12. install Server calls the config-dir grant once after the record', 'Windows only');

    db.dbSet('service-state', {});
    let grantCalls = 0;
    const keyCalls = [];
    const repaired = await svc.repair({
      log: () => {},
      deps: {
        systemd: { repair: async () => ({ ok: true }) },
        grantOperatorConfigDirsFromState: async () => {
          grantCalls += 1;
          return failingOutcome();
        },
        repairPrivateKeys: async (sslDir, options) => { keyCalls.push({ sslDir, options }); },
      },
    });
    check('12. repair systemd succeeds and does NOT call the config-dir grant',
      repaired.ok === true
        && grantCalls === 0
        && repaired.operatorConfigAccess === undefined
        && keyCalls.length === 1,
      JSON.stringify({ ok: repaired.ok, grantCalls, operatorConfigAccess: repaired.operatorConfigAccess }));
    return;
  }

  {
    db.dbSet('service-state', {});
    let grantCalls = 0;
    const keyCalls = [];
    const repaired = await svc.repair({
      log: () => {},
      deps: {
        edition: 'server',
        isRegistered: async () => true,
        detectLeftoverServerData: async () => ({ leftover: false }),
        windowsService: {
          repair: async () => ({
            ok: true,
            operator: { sid: OPERATOR_SID, name: 'DOMAIN\\me' },
            granted: [],
          }),
        },
        resolveOperator: async () => ({ sid: OPERATOR_SID, name: 'DOMAIN\\me', via: 'current' }),
        grantOperatorConfigDirsFromState: async () => {
          grantCalls += 1;
          return failingOutcome();
        },
        repairPrivateKeys: async (sslDir, options) => { keyCalls.push({ sslDir, options }); },
        detectPm2: async () => null,
        account: { user: 'me', home: TEST_DATA_DIR, serviceAccount: false },
        runningUnderServiceManager: false,
      },
    });
    check('12. repair winsw with a failing grant is still ok, and carries operatorConfigAccess.ok false',
      repaired.ok === true
        && grantCalls === 1
        && repaired.operatorConfigAccess?.ok === false,
      JSON.stringify({ ok: repaired.ok, grantCalls, operatorConfigAccess: repaired.operatorConfigAccess }));
  }

  {
    db.dbSet('service-state', {});
    let grantCalls = 0;
    const repaired = await svc.repair({
      log: () => {},
      deps: {
        edition: 'client',
        isRegistered: async () => false,
        detectLeftoverServerData: async () => ({ leftover: false }),
        windowsPersonal: { repair: () => ({ ok: true, nodeExe: process.execPath }) },
        grantOperatorConfigDirsFromState: async () => {
          grantCalls += 1;
          return failingOutcome();
        },
        repairPrivateKeys: async () => {},
      },
    });
    check('12. repair personal succeeds and does NOT call the config-dir grant',
      repaired.ok === true
        && grantCalls === 0
        && repaired.operatorConfigAccess === undefined,
      JSON.stringify({ ok: repaired.ok, reason: repaired.reason, grantCalls, operatorConfigAccess: repaired.operatorConfigAccess }));
  }

  {
    skipped('12. repair systemd leaves the config-dir grant alone',
      'systemd repair path runs on Linux only');
  }

  {
    db.dbSet('service-state', {});
    const serverDataDir = scratch('service-install-server-data');
    let grantCalls = 0;
    let operatorAtGrant = null;
    let installSawOperator = null;
    const installed = await svc.install({
      mode: 'server',
      log: () => {},
      deps: {
        edition: 'server',
        isRegistered: async () => false,
        detectLeftoverServerData: async () => ({ leftover: false }),
        isElevated: async () => true,
        isServerMode: () => true,
        closeDb: () => {},
        reopenDb: () => {},
        enableServerMode: async () => ({ ok: true, dataDir: serverDataDir, migrated: false }),
        resolveOperator: async () => ({ sid: OPERATOR_SID, name: 'DOMAIN\\me', via: 'current' }),
        detectPm2: async () => null,
        account: { user: 'me', home: serverDataDir, serviceAccount: false },
        runningUnderServiceManager: false,
        legacy: { run: async () => ({ success: false, stdout: '', stderr: '' }) },
        windowsService: {
          install: async (options) => {
            installSawOperator = options.operator;
            return {
              ok: true,
              operator: {
                sid: OPERATOR_SID,
                name: 'DOMAIN\\me',
                serviceControl: true,
                dataDir: true,
                grantedAt: 'T',
              },
              runtime: { nodeExe: path.join(serverDataDir, 'node.exe'), entry: 'ENTRY' },
              granted: [],
            };
          },
          queryState: async () => 'RUNNING',
          readLogs: () => ({ file: 'stub.log', output: '' }),
        },
        startupGraceMs: 0,
        grantOperatorConfigDirsFromState: async () => {
          grantCalls += 1;
          operatorAtGrant = db.dbGet('service-state')?.operator ?? null;
          return failingOutcome();
        },
      },
    });
    check('12. install Server success calls the grant once, after the operator is recorded',
      installed.ok === true
        && grantCalls === 1
        && installSawOperator?.sid === OPERATOR_SID
        && operatorAtGrant?.sid === OPERATOR_SID,
      JSON.stringify({
        ok: installed.ok,
        grantCalls,
        installSawOperator: installSawOperator?.sid,
        operatorAtGrant: operatorAtGrant?.sid,
      }));
    check('12. a failing grant leaves install ok true',
      installed.ok === true && installed.operatorConfigAccess?.ok === false,
      JSON.stringify({ ok: installed.ok, operatorConfigAccess: installed.operatorConfigAccess }));
  }
}

// ── 13. applyPostUpdate server branch ────────────────────────────────────────

async function testPostUpdate(op) {
  setGroup('13. applyPostUpdate server branch');
  const postUpdate = await import(srcUrl('core/service/postUpdate.js'));

  const dataDir = scratch('post-update');
  const sslDir = scratch('post-update-ssl');
  let grantCalls = 0;
  const keyCalls = [];
  const logs = [];
  const result = await postUpdate.applyPostUpdate({
    dataDir,
    mode: 'server',
    mechanism: 'winsw',
    log: (line) => logs.push(line),
    deps: {
      installedPackageVersion: () => '1.4.10',
      recoverInterruptedUpdate: async () => ({ ok: true, recovered: false }),
      readStopRequest: () => ({ requested: false }),
      copyRuntime: ({ dataDir: dir, nodeExe }) => ({ ok: true, dir: path.join(dir, 'runtime'), nodeExe }),
      verifyNativeModules: async () => ({ ok: true, version: 'v22.11.0', abi: '127' }),
      protectServiceFiles: async () => ({ ok: true, protected: [], failed: [] }),
      refreshServiceDefinition: () => {},
      grantOperatorConfigDirsFromState: async () => {
        grantCalls += 1;
        return {
          ok: false,
          dirs: [{ dir: 'C:\\nginx', status: 'failed', reason: 'stub grant failure' }],
          fix: op.OPERATOR_CONFIG_DIRS_FIX,
          at: 'T',
        };
      },
      sslDir,
      repairPrivateKeys: async (dir, options) => {
        keyCalls.push({ dir, options });
        throw new Error('stub key repair failure');
      },
    },
  });

  check('13. failing grant and throwing repairPrivateKeys still leave the update ok true',
    result.ok === true
      && grantCalls === 1
      && result.operatorConfigAccess?.ok === false
      && result.operatorConfigAccess?.fix === op.OPERATOR_CONFIG_DIRS_FIX,
    JSON.stringify({ ok: result.ok, grantCalls, operatorConfigAccess: result.operatorConfigAccess }));
  check('13. operatorConfigAccess and keyAccess report the failures',
    result.keyAccess?.ok === false
      && /stub key repair failure/.test(result.keyAccess?.reason ?? '')
      && keyCalls.length === 1
      && keyCalls[0].dir === sslDir
      && keyCalls[0].options?.server === true
      && logs.some((line) => /certificate key permissions/i.test(line)
        && /ezz service repair/i.test(line)),
    JSON.stringify({ keyAccess: result.keyAccess, keyCalls, lastLogs: logs.slice(-2) }));
}

// ── 14. protectKeyDirectory operator SID ─────────────────────────────────────

async function testKeyPermissions(isWindows) {
  setGroup('14. protectKeyDirectory and the operator SID');
  if (!isWindows) {
    skipped('14. protectKeyDirectory passes the operator SID only when valid', 'Windows only');
    return;
  }
  const keys = await import(srcUrl('core/ssl/private-keys.js'));

  {
    const dir = scratch('key-perm-retry');
    const calls = [];
    const logs = [];
    const runFile = async (file, args) => {
      calls.push({ file, args: [...args] });
      return args.includes('-OperatorSid')
        ? { success: false, stdout: '', stderr: 'operator SID rejected by stub' }
        : { success: true, stdout: '', stderr: '' };
    };
    let threw = false;
    let key = null;
    try {
      key = await keys.protectKeyDirectory(dir, 'first.example.com', {
        server: true,
        operatorSid: OPERATOR_SID,
        runFile,
        log: (line) => logs.push(line),
      });
    } catch (error) {
      threw = true;
      logs.push(`THREW: ${error.message}`);
    }
    const [first, second] = calls;
    const firstHasSid = first
      && first.args.includes('-OperatorSid')
      && first.args[first.args.indexOf('-OperatorSid') + 1] === OPERATOR_SID;
    check('14. valid operatorSid is tried first; failure falls back without it and logs a warning',
      !threw
        && calls.length === 2
        && Boolean(firstHasSid)
        && second
        && !second.args.includes('-OperatorSid')
        && !second.args.includes(OPERATOR_SID)
        && Boolean(key)
        && key.endsWith('privkey.pem')
        && logs.some((line) => /warning/i.test(line) && /could not add your account/i.test(line)),
      JSON.stringify({
        threw,
        calls: calls.length,
        firstTail: first?.args.slice(-3),
        secondTail: second?.args.slice(-3),
        logs,
      }));
  }

  {
    const dir = scratch('key-perm-invalid');
    const calls = [];
    const runFile = async (file, args) => {
      calls.push({ file, args: [...args] });
      return { success: true, stdout: '', stderr: '' };
    };
    await keys.protectKeyDirectory(dir, 'second.example.com', {
      server: true,
      operatorSid: 'S-1-1-0',
      runFile,
      log: () => {},
    });
    check('14. invalid operatorSid S-1-1-0 is never passed to the key script',
      calls.length === 1
        && !calls[0].args.includes('-OperatorSid')
        && !calls[0].args.includes('S-1-1-0'),
      JSON.stringify(calls[0]?.args.slice(-4)));
  }

  {
    const dir = scratch('key-perm-personal');
    const calls = [];
    const runFile = async (file, args) => {
      calls.push({ file, args: [...args] });
      return { success: true, stdout: '', stderr: '' };
    };
    await keys.protectKeyDirectory(dir, 'third.example.com', {
      server: false,
      operatorSid: OPERATOR_SID,
      runFile,
      log: () => {},
    });
    check('14. server:false never passes the operator SID',
      calls.length === 1
        && !calls[0].args.includes('-OperatorSid')
        && !calls[0].args.includes(OPERATOR_SID),
      JSON.stringify(calls[0]?.args.slice(-4)));
  }

  {
    const dir = scratch('key-perm-ok');
    const calls = [];
    const runFile = async (file, args) => {
      calls.push({ file, args: [...args] });
      return { success: true, stdout: '', stderr: '' };
    };
    const key = await keys.protectKeyDirectory(dir, 'fourth.example.com', {
      server: true,
      operatorSid: OPERATOR_SID,
      runFile,
      log: () => {},
    });
    const first = calls[0];
    check('14. a successful first call with the operator SID is the only call',
      calls.length === 1
        && first.args.includes('-OperatorSid')
        && first.args[first.args.indexOf('-OperatorSid') + 1] === OPERATOR_SID
        && Boolean(key)
        && key.endsWith('privkey.pem'),
      JSON.stringify({ calls: calls.length, tail: first?.args.slice(-3) }));
  }
}

// ── 15. parse / predicate unit checks ────────────────────────────────────────

async function testParseAndPredicate(op) {
  setGroup('15. parseConfigDirAclRead and operatorHasConfigAccess');

  const aceLine = (sid, type, rights, inheritance, propagation, inherited = false) => [
    'ACE', sid, type, rights, inheritance, propagation, String(inherited),
  ].join('\t');

  const denied = op.parseConfigDirAclRead([
    aceLine(OPERATOR_SID, 'Allow', 'Modify', 'ContainerInherit, ObjectInherit', 'None'),
    aceLine(OPERATOR_SID, 'Deny', 'Modify', 'ContainerInherit, ObjectInherit', 'None'),
  ].join('\n'));
  check('15. Deny for the operator means no access even with an Allow ACE',
    denied.ok === true
      && denied.rules.length === 2
      && op.operatorHasConfigAccess(denied, OPERATOR_SID) === false,
    JSON.stringify(denied));

  const inheritOnly = op.parseConfigDirAclRead(
    aceLine(OPERATOR_SID, 'Allow', 'Modify', 'ContainerInherit, ObjectInherit', 'InheritOnly'),
  );
  check('15. InheritOnly propagation is not access to the folder itself',
    inheritOnly.ok === true
      && op.operatorHasConfigAccess(inheritOnly, OPERATOR_SID) === false,
    JSON.stringify(inheritOnly));

  const empty = op.parseConfigDirAclRead('PROTECTED\tFalse\nsome other line\n');
  check('15. a read with no ACE lines is not an empty ACL but unreadable (ok false)',
    empty.ok === false && empty.rules.length === 0,
    JSON.stringify(empty));

  const allowed = op.parseConfigDirAclRead(
    aceLine(OPERATOR_SID, 'Allow', 'Modify', 'ContainerInherit, ObjectInherit', 'None'),
  );
  check('15. an inheritable Allow Modify ACE is access',
    allowed.ok === true
      && op.operatorHasConfigAccess(allowed, OPERATOR_SID) === true,
    JSON.stringify(allowed));
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  process.stdout.write("\n1.4.10 G.1: the operator's access to the nginx and SSL folders\n");
  process.stdout.write(`data dir: ${TEST_DATA_DIR}\n`);

  const { isWindows } = await import(srcUrl('core/platform.js'));
  const op = await import(srcUrl('core/service/operator.js'));

  const aclCalls = [];
  if (isWindows) {
    await testAclGroups(op, aclCalls);
  } else {
    skipped('1-10. Windows ACL model checks for the operator config folders', 'Windows only');
  }
  await testGrantFromState(op);
  await testServiceWiring(op, isWindows);
  await testPostUpdate(op);
  await testKeyPermissions(isWindows);
  await testParseAndPredicate(op);

  const failed = results.filter((result) => !result.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(
    `TOTAL ${results.length + skipCount}   PASS ${results.length - failed.length}`
    + `   FAIL ${failed.length}   SKIP ${skipCount}\n`,
  );
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const failure of failed) {
      process.stdout.write(
        `  [${failure.group}] ${failure.label}${failure.detail ? ` - ${failure.detail}` : ''}\n`,
      );
    }
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(1);
});
