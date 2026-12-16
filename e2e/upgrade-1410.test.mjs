/**
 * The 1.4.10 upgrade proof: 1.4.0 ... 1.4.9 -> the CLI under test.
 *
 * Run with:  node e2e/run.mjs upgrade-1410
 *
 * Every fixture is a real tree on disk with a real SQLite database, certificates,
 * nginx files and a PM2 home. Two upgrade paths are driven through the real
 * code for each fixture:
 *
 *   1. `ezz update`: core/service/postUpdate.js applyPostUpdate()
 *   2. `npm i -g` + repair: core/service/index.js repair()
 *
 * Everything outside the disposable test root is faked: icacls is
 * e2e/lib/fake-icacls.mjs through the real shell.runFile path, sc.exe and WinSW
 * are stateful in-process stubs, PowerShell ACL reads / the key-permissions
 * script are modelled against the same ACL state, systemd commands are injected,
 * and PM2 is e2e/fixtures/fake-pm2 (which must record no command at all).
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  UPGRADE_1410_VERSIONS,
  SHAPES,
  materializeUpgrade1410Fixtures,
  OPERATOR,
  CURRENT_USER,
  SERVICE_ACCOUNT,
  TRUSTEES,
} from './fixtures/upgrade-1410.mjs';
import { createFakePm2 } from './fixtures/fake-pm2/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (relative) => pathToFileURL(path.join(ROOT, 'src', relative)).href;
const ENTRY = path.join(ROOT, 'src', 'cli', 'index.js');
const FAKE_ICACLS = path.join(__dirname, 'lib', 'fake-icacls.mjs');
const require = createRequire(import.meta.url);
const TARGET_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PIPELINED_NODE_VERSION = process.version;
const NGINX_149_DIR = path.join(__dirname, 'fixtures', 'nginx-1.4.9');

let modules = null;
let IS_WINDOWS = false;

const results = [];
let group = '';

function setGroup(name) {
  group = name;
  process.stdout.write(`\n-- ${name}\n`);
}

function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function skip(label, reason) {
  results.push({ group, label, passed: true, skipped: true, detail: reason });
  process.stdout.write(`   SKIP  ${label}  (${reason})\n`);
}

function note(text) {
  process.stdout.write(`   ..    ${text}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'upgrade-1410', name);
  assertInsideTestDataDir(dir, `create ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function withEnv(values, fn) {
  const previous = new Map();
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// ─── File hashing and database snapshots ────────────────────────────────────

function walkFiles(root) {
  const found = [];
  const visit = (directory) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else found.push(full);
    }
  };
  visit(root);
  return found;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** `relative|sha256` for every file under root, sorted. */
function treeRows(root) {
  try {
    if (!fs.statSync(root).isDirectory()) return [];
  } catch {
    return [];
  }
  return walkFiles(root)
    .map((file) => `${path.relative(root, file).split(path.sep).join('/')}|${sha256(file)}`)
    .sort();
}

function sameRows(left, right) {
  return left.length === right.length && left.every((row, index) => row === right[index]);
}

function diffRows(left, right) {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  const changed = [...leftSet].filter((row) => !rightSet.has(row)).map((row) => `-${row}`);
  const added = [...rightSet].filter((row) => !leftSet.has(row)).map((row) => `+${row}`);
  return [...changed, ...added].slice(0, 3).join('; ');
}

/** User data below dataDir: not the database, not service artifacts. */
function isServiceDataArtifact(relative) {
  const normalized = relative.split(path.sep).join('/');
  const parts = normalized.split('/');
  const first = parts[0];
  if (['bin', 'runtime', 'runtime.prev', 'logs', 'backup', 'acl-tmp'].includes(first)) return true;
  if (first === 'daemon-supervisor.cmd' || first === 'daemon-supervisor.log') return true;
  if (['daemon.lock', 'daemon.stop', 'update-journal.json', 'install-progress.json'].includes(normalized)) return true;
  if (normalized === 'easy-devops.sqlite') return true;
  if (/^easy-devops\.sqlite-(wal|shm|journal)$/.test(normalized)) return true;
  if (first.startsWith('.ssl-artifact-') || first.startsWith('.ssl-certificate-')) return true;
  if (first.endsWith('.lock') || first.endsWith('.lock.recovery')) return true;
  return false;
}

function userDataRows(dataDir) {
  return walkFiles(dataDir)
    .map((file) => ({ file, relative: path.relative(dataDir, file) }))
    .filter(({ relative }) => !isServiceDataArtifact(relative))
    .map(({ file, relative }) => `${relative.split(path.sep).join('/')}|${sha256(file)}`)
    .sort();
}

function dbSnapshot(file) {
  const Database = require('better-sqlite3');
  const handle = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = handle.prepare('SELECT key, value FROM gooddb').all();
    return new Map(rows.map((row) => [String(row.key), String(row.value)]));
  } finally {
    handle.close();
  }
}

function captureFiles(fixture) {
  return {
    data: userDataRows(fixture.dataDir),
    nginx: treeRows(fixture.nginxDir),
    ssl: treeRows(fixture.sslDir),
    pm2: treeRows(fixture.pm2Home),
    pm2Dump: sha256(path.join(fixture.pm2Home, 'dump.pm2')),
    pm2Pid: sha256(path.join(fixture.pm2Home, 'pm2.pid')),
  };
}

// ─── The fake Windows world, adapted from service-upgrade-matrix ────────────

const keyOf = (value) => {
  const resolved = path.resolve(String(value));
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
};

function isDirPath(target) {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

function ace(trustee, level, flags = []) {
  return { trustee, level, flags };
}

function stateKey(value) {
  return keyOf(value);
}

function effectiveAces(state, target) {
  const resolved = path.resolve(String(target));
  const directory = isDirPath(resolved);
  const entry = state.paths[keyOf(resolved)] ?? null;
  const aces = (entry?.explicit ?? []).map((item) => ({
    ...item, flags: [...(item.flags ?? [])], inherited: false,
  }));
  if (!entry || entry.inherit !== false) {
    let current = path.dirname(resolved);
    const seen = new Set();
    while (current && !seen.has(current)) {
      seen.add(current);
      const ancestor = state.paths[keyOf(current)] ?? null;
      if (ancestor) {
        for (const item of ancestor.explicit ?? []) {
          const flags = item.flags ?? [];
          const applies = directory
            ? (flags.includes('CI') || flags.includes('OI'))
            : flags.includes('OI');
          if (applies) aces.push({ ...item, flags: [...flags], inherited: true });
        }
        if (ancestor.inherit === false) break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return aces;
}

function canonicalTrustee(value) {
  const raw = String(value ?? '').trim().replace(/^\*/, '');
  const upper = raw.toUpperCase();
  if (upper === TRUSTEES.SYSTEM.toUpperCase() || upper === 'SYSTEM') return 'S-1-5-18';
  if (upper === TRUSTEES.ADMINISTRATORS.toUpperCase() || upper === 'ADMINISTRATORS') return 'S-1-5-32-544';
  if (upper === TRUSTEES.USERS.toUpperCase() || upper === 'USERS') return 'S-1-5-32-545';
  if (upper === TRUSTEES.SERVICE.toUpperCase() || upper === SERVICE_ACCOUNT.sid.toUpperCase()) {
    return SERVICE_ACCOUNT.sid;
  }
  if (upper === OPERATOR.name.toUpperCase() || upper === OPERATOR.sid.toUpperCase()) return OPERATOR.sid;
  if (upper === CURRENT_USER.name.toUpperCase() || upper === CURRENT_USER.sid.toUpperCase()) return CURRENT_USER.sid;
  if (/^S-1-/.test(upper)) return upper;
  return upper;
}

function sidForTrustee(value) {
  return canonicalTrustee(value);
}

function rightsForLevel(level) {
  return {
    F: 'FullControl',
    M: 'Modify',
    RX: 'ReadAndExecute',
    R: 'Read',
    W: 'Write',
  }[String(level ?? '').toUpperCase()] ?? 'Modify';
}

function inheritanceFor(flags, directory) {
  if (!directory) return 'None';
  const hasOi = flags.includes('OI');
  const hasCi = flags.includes('CI');
  if (hasOi && hasCi) return 'ContainerInherit, ObjectInherit';
  if (hasCi) return 'ContainerInherit';
  if (hasOi) return 'ObjectInherit';
  return 'None';
}

function aclEntriesFor(state, target) {
  const entry = state.paths[keyOf(target)] ?? { explicit: [] };
  return (entry.explicit ?? [])
    .map((item) => ({
      trustee: canonicalTrustee(item.trustee),
      level: String(item.level ?? '').toUpperCase(),
      flags: [...(item.flags ?? [])].map((flag) => String(flag).toUpperCase()).sort(),
    }))
    .sort((left, right) => `${left.trustee}|${left.level}|${left.flags.join(',')}`
      .localeCompare(`${right.trustee}|${right.level}|${right.flags.join(',')}`));
}

function folderAclSnapshot(state, fixture) {
  return new Map([
    ['nginx', aclEntriesFor(state, fixture.nginxDir)],
    ['ssl', aclEntriesFor(state, fixture.sslDir)],
  ]);
}

function keyAclSnapshot(state, fixture) {
  const rows = [];
  for (const keyPath of fixture.keyPaths) {
    for (const kind of ['dir', 'file']) {
      const target = kind === 'dir' ? keyPath.dir : keyPath.keyFile;
      rows.push({
        domain: keyPath.domain,
        kind,
        target,
        entries: aclEntriesFor(state, target),
      });
    }
  }
  return rows;
}

function seedWorldPaths(fixture) {
  const paths = {};
  const put = (target, spec) => {
    paths[keyOf(target)] = {
      owner: spec.owner ?? TRUSTEES.ADMINISTRATORS,
      inherit: spec.inherit !== false,
      explicit: (spec.explicit ?? []).map((item) => ({
        trustee: item.trustee,
        level: item.level,
        flags: [...(item.flags ?? [])],
      })),
    };
  };
  const systemFull = (flags = ['OI', 'CI']) => ace(TRUSTEES.SYSTEM, 'F', flags);
  const adminFull = (flags = ['OI', 'CI']) => ace(TRUSTEES.ADMINISTRATORS, 'F', flags);
  const usersRead = (flags = ['OI', 'CI']) => ace(TRUSTEES.USERS, 'RX', flags);
  const service = (level, flags = ['OI', 'CI']) => ace(TRUSTEES.SERVICE, level, flags);

  if (fixture.shape === 'windows-server') {
    put(fixture.programData, {
      inherit: false,
      explicit: [systemFull(), adminFull(), usersRead()],
    });
    put(fixture.dataDir, {
      inherit: false,
      explicit: [systemFull(), adminFull(), usersRead(), service('M')],
    });
    put(fixture.binDir, {
      inherit: false,
      explicit: [systemFull(), adminFull(), usersRead(), service('RX')],
    });
    put(fixture.runtimeRoot, {
      inherit: false,
      explicit: [systemFull(), adminFull(), usersRead(), service('RX')],
    });
    put(fixture.nginxDir, {
      inherit: false,
      explicit: [systemFull(), adminFull(), usersRead(), service('M')],
    });
    put(fixture.sslDir, {
      inherit: false,
      explicit: [systemFull(), adminFull(), service('M')],
    });
    for (const keyPath of fixture.keyPaths) {
      put(keyPath.dir, {
        owner: TRUSTEES.ADMINISTRATORS,
        inherit: false,
        explicit: [
          systemFull(), adminFull(),
          ace(CURRENT_USER.name, 'F', ['OI', 'CI']),
          ace(SERVICE_ACCOUNT.name, 'F', ['OI', 'CI']),
        ],
      });
      put(keyPath.keyFile, {
        owner: TRUSTEES.ADMINISTRATORS,
        inherit: false,
        explicit: [
          systemFull([]), adminFull([]),
          ace(CURRENT_USER.name, 'F', []),
          ace(SERVICE_ACCOUNT.name, 'F', []),
        ],
      });
    }
    return paths;
  }

  if (fixture.shape === 'windows-personal') {
    put(fixture.dataDir, {
      inherit: false,
      explicit: [systemFull(), adminFull(), usersRead()],
    });
    put(fixture.nginxDir, {
      inherit: false,
      explicit: [systemFull(), adminFull()],
    });
    put(fixture.sslDir, {
      inherit: false,
      explicit: [systemFull(), adminFull()],
    });
    for (const keyPath of fixture.keyPaths) {
      put(keyPath.dir, {
        owner: TRUSTEES.ADMINISTRATORS,
        inherit: false,
        explicit: [
          systemFull(), adminFull(),
          ace(CURRENT_USER.name, 'F', ['OI', 'CI']),
        ],
      });
      put(keyPath.keyFile, {
        owner: TRUSTEES.ADMINISTRATORS,
        inherit: false,
        explicit: [
          systemFull([]), adminFull([]),
          ace(CURRENT_USER.name, 'F', []),
        ],
      });
    }
  }
  return paths;
}

function writeDaemonLock(dataDir, version = TARGET_VERSION) {
  fs.mkdirSync(dataDir, { recursive: true });
  const now = Date.now();
  const pid = process.pid;
  fs.writeFileSync(path.join(dataDir, 'daemon.lock'), `${JSON.stringify({
    pid,
    startedAt: now - 60_000,
    heartbeatAt: now,
    version,
    mode: 'daemon',
  }, null, 2)}\n`);
  return pid;
}

/**
 * The fixture's fake Windows system: the real fake-icacls child process over
 * the real fixture tree, plus stateful SCM/WinSW, PowerShell ACL reads, the
 * key-permissions script model and the fake PM2 recorder.
 */
function createWindowsWorld(fixture, {
  fakePm2,
  scenario = {},
  registered = fixture.shape === 'windows-server',
  edition = fixture.shape === 'windows-server' ? 'Server' : 'Client',
} = {}) {
  const dir = path.join(TEST_DATA_DIR, 'upgrade-1410', 'worlds');
  assertInsideTestDataDir(dir, 'create a fake Windows world');
  fs.mkdirSync(dir, { recursive: true });

  const statePath = path.join(dir, `acl-${fixture.name}-${crypto.randomUUID()}.json`);
  const state = {
    version: 1,
    operator: { ...OPERATOR },
    currentUser: { ...CURRENT_USER },
    serviceAccount: { ...SERVICE_ACCOUNT },
    defaults: { folderOwner: TRUSTEES.ADMINISTRATORS, fileOwner: CURRENT_USER.sid },
    paths: seedWorldPaths(fixture),
    watch: [],
    rules: {},
    calls: [],
    keyAclOps: [],
    unknownVerbs: [],
    stats: {},
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  const read = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const writeState = (value) => fs.writeFileSync(statePath, JSON.stringify(value, null, 2));

  let queue = Promise.resolve();
  const serial = (work) => {
    const next = queue.then(work, work);
    queue = next.then(() => {}, () => {});
    return next;
  };

  const sc = {
    registered,
    state: registered ? 'RUNNING' : 'MISSING',
    sddl: 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)'
      + '(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)',
    writes: 0,
    wrapperRuns: 0,
  };

  const heartbeat = () => {
    world.heartbeat = writeDaemonLock(fixture.dataDir, TARGET_VERSION);
    return world.heartbeat;
  };

  const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
  const fail = (stderr = '', exitCode = 1) => ({ success: false, stdout: '', stderr, exitCode });

  const scRun = (args) => {
    const verb = String(args[0] ?? '').toLowerCase();
    if (verb === 'query') {
      if (!sc.registered) {
        return {
          success: false,
          stdout: '',
          stderr: '[SC] EnumQueryServicesStatus:OpenService FAILED 1060:\r\n\r\nThe specified service does not exist as an installed service.\r\n',
          exitCode: 1060,
        };
      }
      return ok(`SERVICE_NAME: EasyDevOps\r\n        TYPE               : 10  WIN32_OWN_PROCESS\r\n        STATE              : 4  ${sc.state}\r\n`);
    }
    if (verb === 'stop') {
      if (!sc.registered) return fail('FAILED 1060: does not exist', 1060);
      sc.state = 'STOPPED';
      return ok('[SC] StopService SUCCESS\r\n');
    }
    if (verb === 'start') {
      if (!sc.registered) return fail('FAILED 1060: does not exist', 1060);
      sc.state = 'RUNNING';
      heartbeat();
      return ok('[SC] StartService SUCCESS\r\n');
    }
    if (verb === 'delete') {
      sc.registered = false;
      sc.state = 'MISSING';
      return ok('[SC] DeleteService SUCCESS\r\n');
    }
    if (verb === 'sdshow') return ok(`${sc.sddl}\r\n`);
    if (verb === 'sdset') {
      sc.sddl = String(args[2] ?? sc.sddl);
      sc.writes += 1;
      return ok('[SC] SetServiceObjectSecurity SUCCESS\r\n');
    }
    if (verb === 'showsid') {
      return ok('SERVICE SID : S-1-5-80-1111111111-2222222222-3333333333-4444444444-5555555555\r\n');
    }
    if (verb === 'config' || verb === 'qc') return ok('');
    return fail(`unexpected sc.exe ${args.join(' ')}`);
  };

  const winsw = (args) => {
    const verb = String(args[0] ?? '').toLowerCase();
    sc.wrapperRuns += 1;
    if (verb === 'install') {
      sc.registered = true;
      sc.state = 'STOPPED';
      return ok('Installed service EasyDevOps\r\n');
    }
    if (verb === 'start') {
      sc.registered = true;
      sc.state = 'RUNNING';
      heartbeat();
      return ok('Started service EasyDevOps\r\n');
    }
    if (verb === 'stop') {
      sc.state = 'STOPPED';
      return ok('Stopped service EasyDevOps\r\n');
    }
    if (verb === 'status') return ok(`${sc.state}\r\n`);
    if (verb === 'uninstall') {
      sc.registered = false;
      sc.state = 'MISSING';
      return ok('Uninstalled\r\n');
    }
    return fail(`unexpected WinSW ${args.join(' ')}`);
  };

  const isConfigDirGrantFailure = (args) => {
    if (!scenario.failOperatorGrant) return false;
    const target = keyOf(String(args[0] ?? '').replace(/[\\/]\*$/, ''));
    const dirs = [keyOf(fixture.nginxDir), keyOf(fixture.sslDir)];
    if (!dirs.includes(target)) return false;
    const verb = String(args.find((argument) => /^\/(grant|grant:r)$/i.test(String(argument))) ?? '').toLowerCase();
    if (!verb) return false;
    return args.join(' ').toLowerCase().includes(OPERATOR.sid.toLowerCase());
  };

  const fakeIcacls = (args, options = {}) => {
    if (isConfigDirGrantFailure(args)) {
      return serial(() => {
        const document = read();
        document.calls.push({
          seq: document.calls.length + 1,
          args: [...args],
          verb: '/grant',
          hasT: false,
          exitCode: 1,
          bytes: 0,
          snapshot: [],
          injectedFailure: true,
        });
        writeState(document);
        return {
          success: false,
          stdout: '',
          stderr: 'Access is denied.\r\n',
          exitCode: 1,
        };
      });
    }
    return serial(() => modules.shell.runFile(process.execPath, [FAKE_ICACLS, ...args], {
      ...options,
      env: { ...(options?.env ?? {}), EZ_FAKE_ICACLS_STATE: statePath },
    }));
  };

  const readAclForPowerShell = (directory) => {
    const document = read();
    const rules = effectiveAces(document, directory);
    const isDirectory = isDirPath(directory);
    const lines = ['PROTECTED\tFalse'];
    for (const rule of rules) {
      lines.push([
        'ACE',
        sidForTrustee(rule.trustee),
        'Allow',
        rightsForLevel(rule.level),
        inheritanceFor(rule.flags ?? [], isDirectory),
        'None',
        rule.inherited ? 'True' : 'False',
      ].join('\t'));
    }
    return ok(lines.join('\r\n'));
  };

  const applyKeyScript = (args) => serial(() => {
    const fileIndex = args.indexOf('-File');
    const directory = args[fileIndex + 2];
    if (!directory) return fail(`key-permissions: no directory in ${args.join(' ')}`);
    const serverMode = args.includes('-ServerMode');
    const operatorIndex = args.indexOf('-OperatorSid');
    const operatorSid = operatorIndex >= 0 ? args[operatorIndex + 1] : null;
    if (operatorSid && !/^S-1-(?:5-21|12-1)(?:-\d+){2,}$/.test(operatorSid)) {
      return fail(`Not an account SID: ${operatorSid}`);
    }
    const document = read();
    const identities = [CURRENT_USER.name, TRUSTEES.SYSTEM, TRUSTEES.ADMINISTRATORS];
    if (serverMode) identities.push(SERVICE_ACCOUNT.name);
    let addedOperator = null;
    if (operatorSid) {
      if (operatorSid.toUpperCase() === document.operator.sid.toUpperCase()) {
        addedOperator = document.operator.name;
      } else if (operatorSid.toUpperCase() === CURRENT_USER.sid.toUpperCase()) {
        addedOperator = CURRENT_USER.name;
      } else {
        addedOperator = operatorSid;
      }
      if (!identities.includes(addedOperator)) identities.push(addedOperator);
    }
    const keyFile = path.join(directory, path.basename(directory) === '.account' ? 'account.key' : 'privkey.pem');
    const putProtected = (target, directoryFlag) => {
      document.paths[keyOf(target)] = {
        owner: TRUSTEES.ADMINISTRATORS,
        inherit: false,
        explicit: identities.map((trustee) => ace(trustee, 'F', directoryFlag ? ['OI', 'CI'] : [])),
      };
    };
    putProtected(directory, true);
    if (fs.existsSync(keyFile)) putProtected(keyFile, false);
    document.keyAclOps.push({
      directory,
      keyFile,
      serverMode,
      operatorSid,
      identities: [...identities],
    });
    writeState(document);
    return ok('');
  });

  const powershellRun = async (args) => {
    const fileIndex = args.indexOf('-File');
    if (fileIndex >= 0) {
      const script = String(args[fileIndex + 1] ?? '').toLowerCase();
      if (script.endsWith('key-permissions.ps1')) return applyKeyScript(args);
      return fail(`unexpected PowerShell script: ${args[fileIndex + 1]}`);
    }
    const commandIndex = args.indexOf('-Command');
    const command = commandIndex >= 0 ? String(args[commandIndex + 1] ?? '') : args.join('\n');
    if (command.includes('EZ_ACL_TARGET')) return ok('');
    if (command.includes('GetEnvironmentVariable')) {
      let value = '';
      if (/EASY_DEVOPS_APPROVED_NGINX_DIR/.test(command)) value = fixture.nginxDir;
      else if (/EASY_DEVOPS_APPROVED_SSL_DIR/.test(command)) value = fixture.sslDir;
      return ok(`${value}\r\n`);
    }
    if (command.includes('Get-Acl -LiteralPath')) {
      const match = /Get-Acl -LiteralPath '((?:[^']|'')*)'/.exec(command);
      if (!match) return fail('unexpected Get-Acl script');
      const directory = match[1].replace(/''/g, "'");
      return serial(() => readAclForPowerShell(directory));
    }
    if (command.includes('IsInRole')) return ok('True\r\n');
    if (command.includes('GetCurrent()')) return ok(`${CURRENT_USER.sid}|${CURRENT_USER.name}\r\n`);
    if (/windowsEdition|ProductType|OperatingSystem/i.test(command)) return ok(`${edition}\r\n`);
    return fail(`unexpected PowerShell command: ${command.slice(0, 120)}`);
  };

  const runFileCalls = [];
  const runFile = async (file, args = [], options = {}) => {
    runFileCalls.push({ file: String(file), args: [...args] });
    const exe = path.win32.basename(String(file)).toLowerCase();
    if (exe === 'icacls.exe') return fakeIcacls(args, options);
    if (exe === 'sc.exe') return scRun(args ?? []);
    if (exe === 'powershell.exe') return powershellRun(args ?? []);
    try {
      if (keyOf(file) === keyOf(modules.windowsService.winswPath())) return winsw(args ?? []);
    } catch { /* programDataDir unavailable outside the fixture env */ }
    if (/pm2/i.test(String(file))) {
      return fakePm2.run(`${file} ${(args ?? []).join(' ')}`, options);
    }
    return fail(`unexpected executable: ${file} ${(args ?? []).join(' ')}`);
  };

  const runCalls = [];
  const run = async (command, options = {}) => {
    const text = String(command ?? '');
    runCalls.push(text);
    if (/^sc\.exe\s/i.test(text)) {
      const args = (text.replace(/^sc\.exe\s+/i, '').match(/"[^"]*"|\S+/g) ?? [])
        .map((argument) => argument.replace(/^"|"$/g, ''));
      return scRun(args);
    }
    if (/IsInRole/.test(text)) return ok('True\r\n');
    if (/WindowsIdentity\]::GetCurrent\(\)/.test(text)) {
      return ok(`${CURRENT_USER.sid}|${CURRENT_USER.name}\r\n`);
    }
    if (/windowsEdition|ProductType|OperatingSystem/i.test(text)) return ok(`${edition}\r\n`);
    if (/systemctl|journalctl/.test(text)) return ok('');
    if (/\bpm2\b|pm2\.cmd|npm install -g pm2/i.test(text)) return fakePm2.run(text, options);
    return fail(`unexpected command: ${text}`);
  };

  const world = {
    fixture,
    statePath,
    sc,
    scenario,
    fakePm2,
    read,
    runFile,
    run,
    runFileCalls,
    runCalls,
    heartbeat: null,
  };
  return world;
}

// ─── Fixture environment + per-fixture DB switching ─────────────────────────

function fixtureEnv(fixture) {
  const env = {
    EASY_DEVOPS_DATA_DIR: fixture.dataDir,
    PM2_HOME: fixture.pm2Home,
  };
  if (IS_WINDOWS) {
    env.ProgramData = fixture.programData ?? path.join(fixture.root, 'ProgramData');
    env.APPDATA = fixture.appDataDir ?? path.join(fixture.root, 'AppData');
  } else if (fixture.homeDir) {
    env.HOME = fixture.homeDir;
  }
  return env;
}

async function withFixtureEnv(fixture, fn) {
  modules.db.closeDb();
  return withEnv(fixtureEnv(fixture), async () => {
    modules.platform.resetDataDirCache();
    modules.db.reopenDb();
    try {
      return await fn();
    } finally {
      modules.db.closeDb();
      modules.platform.resetDataDirCache();
    }
  });
}

function fixtureTmp(fixture) {
  const dir = path.join(fixture.root, 'acl-tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A runtime copy that writes the shape the verification requires. */
function fakeCopyRuntime() {
  return ({ dataDir }) => {
    const dir = path.join(dataDir, 'runtime');
    const write = (relative, contents) => {
      const file = path.join(dir, ...relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    };
    write(['node.exe'], `fake-node:${PIPELINED_NODE_VERSION}\n`);
    write(['package.json'], `${JSON.stringify({ name: 'easy-devops', version: TARGET_VERSION }, null, 2)}\n`);
    write(['app', 'package.json'], `${JSON.stringify({ name: 'easy-devops', version: TARGET_VERSION }, null, 2)}\n`);
    write(['app', 'src', 'cli', 'index.js'], '// the service runs this entrypoint\n');
    write(['app', 'src', 'core', 'service', 'runtime-register.mjs'], '// confinement entry\n');
    write(['app', 'src', 'core', 'service', 'runtime-loader.mjs'], '// loader entry\n');
    return {
      ok: true,
      dir,
      nodeExe: path.join(dir, 'node.exe'),
      entry: path.join(dir, 'app', 'src', 'cli', 'index.js'),
    };
  };
}

// ─── The two paths, per shape ───────────────────────────────────────────────

async function runWindowsServerUpdate(fixture, scenario = {}) {
  const fakePm2 = createFakePm2({ apps: ['api', 'web'] });
  const world = createWindowsWorld(fixture, { fakePm2, scenario, registered: true, edition: 'Server' });
  const beforeAcl = folderAclSnapshot(world.read(), fixture);
  const beforeKeys = keyAclSnapshot(world.read(), fixture);
  const payload = await withFixtureEnv(fixture, () => modules.postUpdate.applyPostUpdate({
    dataDir: fixture.dataDir,
    mode: 'server',
    mechanism: 'winsw',
    targetVersion: TARGET_VERSION,
    nodeExe: path.join(fixture.runtimeRoot, 'node.exe'),
    log: () => {},
    deps: {
      installedPackageVersion: () => TARGET_VERSION,
      copyRuntime: fakeCopyRuntime(),
      verifyNativeModules: async () => ({
        ok: true,
        version: PIPELINED_NODE_VERSION,
        abi: Number(process.versions.modules),
        reason: null,
        fix: '',
      }),
      protectServiceFiles: (options) => modules.operator.protectServiceFiles({
        ...options,
        runFile: world.runFile,
      }),
      refreshServiceDefinition: (options) => modules.windowsService.refreshServiceDefinition(options),
      grantOperatorConfigDirsFromState: ({ log = () => {} } = {}) => modules.operator.grantOperatorConfigDirsFromState({
        log,
        deps: { runFile: world.runFile, tmpDir: fixtureTmp(fixture) },
      }),
      repairPrivateKeys: (directory, options = {}) => modules.privateKeys.repairPrivateKeys(directory, {
        ...options,
        dataDir: fixture.dataDir,
        runFile: world.runFile,
        log: options.log ?? (() => {}),
      }),
      sslDir: fixture.sslDir,
    },
  }));
  return { result: payload, world, fakePm2, beforeAcl, beforeKeys };
}

async function runWindowsServerRepair(fixture, scenario = {}) {
  const fakePm2 = createFakePm2({ apps: ['api', 'web'] });
  const world = createWindowsWorld(fixture, { fakePm2, scenario, registered: true, edition: 'Server' });
  const beforeAcl = folderAclSnapshot(world.read(), fixture);
  const beforeKeys = keyAclSnapshot(world.read(), fixture);
  const payload = await withFixtureEnv(fixture, () => modules.service.repair({
    log: () => {},
    deps: {
      edition: 'server',
      run: world.run,
      runFile: world.runFile,
      startupGraceMs: 5_000,
      windowsServiceOpts: {
        run: world.run,
        runFile: world.runFile,
        deps: {
          isWindows: true,
          isElevated: async () => true,
          canWrite: async () => true,
          verifyWinsw: async () => ({ ok: true, sha256: 'fixture' }),
          copyRuntime: fakeCopyRuntime(),
          verifyNativeModules: async () => ({
            ok: true,
            version: PIPELINED_NODE_VERSION,
            abi: Number(process.versions.modules),
            detail: 'fixture native module',
          }),
        },
      },
      resolveOperator: async () => ({ ...OPERATOR, via: 'current' }),
      detectLeftoverServerData: async () => ({ leftover: false }),
      grantOperatorConfigDirsFromState: ({ log = () => {} } = {}) => modules.operator.grantOperatorConfigDirsFromState({
        log,
        deps: { runFile: world.runFile, tmpDir: fixtureTmp(fixture) },
      }),
      repairPrivateKeys: (directory, options = {}) => modules.privateKeys.repairPrivateKeys(directory, {
        ...options,
        dataDir: fixture.dataDir,
        runFile: world.runFile,
        log: options.log ?? (() => {}),
      }),
      detectPm2: async () => null,
      account: { user: 'admin', home: fixture.userHome, serviceAccount: false },
      runningUnderServiceManager: false,
    },
  }));
  return { result: payload, world, fakePm2, beforeAcl, beforeKeys };
}

async function runWindowsPersonalUpdate(fixture) {
  const fakePm2 = createFakePm2({ apps: ['api', 'web'] });
  const world = createWindowsWorld(fixture, { fakePm2, registered: false, edition: 'Client' });
  const beforeAcl = folderAclSnapshot(world.read(), fixture);
  const beforeKeys = keyAclSnapshot(world.read(), fixture);
  const payload = await withFixtureEnv(fixture, () => modules.postUpdate.applyPostUpdate({
    dataDir: fixture.dataDir,
    mode: 'personal',
    mechanism: 'startup-supervisor',
    targetVersion: TARGET_VERSION,
    log: () => {},
    deps: {
      installedPackageVersion: () => TARGET_VERSION,
      repairPersonal: (options) => modules.windowsPersonal.repair({
        ...options,
        startupDir: fixture.startupDir,
      }),
    },
  }));
  return { result: payload, world, fakePm2, beforeAcl, beforeKeys };
}

async function runWindowsPersonalRepair(fixture) {
  const fakePm2 = createFakePm2({ apps: ['api', 'web'] });
  const world = createWindowsWorld(fixture, { fakePm2, registered: false, edition: 'Client' });
  const beforeAcl = folderAclSnapshot(world.read(), fixture);
  const beforeKeys = keyAclSnapshot(world.read(), fixture);
  let grantCalls = 0;
  const payload = await withFixtureEnv(fixture, () => modules.service.repair({
    log: () => {},
    deps: {
      edition: 'client',
      run: world.run,
      runFile: world.runFile,
      detectLeftoverServerData: async () => ({ leftover: false }),
      windowsPersonalOpts: { startupDir: fixture.startupDir },
      grantOperatorConfigDirsFromState: async () => {
        grantCalls += 1;
        return { ok: false, dirs: [], fix: 'unexpected', at: new Date().toISOString() };
      },
      repairPrivateKeys: (directory, options = {}) => modules.privateKeys.repairPrivateKeys(directory, {
        ...options,
        dataDir: fixture.dataDir,
        runFile: world.runFile,
        log: options.log ?? (() => {}),
      }),
      detectPm2: async () => null,
      account: { user: 'admin', home: fixture.userHome, serviceAccount: false },
      runningUnderServiceManager: false,
    },
  }));
  return { result: payload, world, fakePm2, beforeAcl, beforeKeys, grantCalls };
}

function linuxFakes() {
  const calls = [];
  const ok = (stdout = '') => ({ success: true, stdout, stderr: '', exitCode: 0 });
  const fail = (stderr = '') => ({ success: false, stdout: '', stderr, exitCode: 1 });
  const fileRunner = async (file, args = [], options = {}) => {
    calls.push([String(file), ...(args ?? []).map(String)]);
    const direct = file === 'sudo' ? args[0] : file;
    const rest = file === 'sudo' ? args.slice(1) : (args ?? []);
    if (direct === 'install' || direct === 'cp') {
      const dash = rest.indexOf('--');
      if (dash === -1) return fail(`unexpected ${direct} args: ${rest.join(' ')}`);
      const source = rest[dash + 1];
      const target = rest[dash + 2];
      fs.copyFileSync(source, target);
      try { fs.chmodSync(target, target.endsWith('.prev') ? 0o600 : 0o644); } catch { /* fixture */ }
      return ok();
    }
    if (direct === 'systemctl') return ok();
    return fail(`unexpected file runner: ${file} ${(args ?? []).join(' ')}`);
  };
  const interactive = async (command) => {
    calls.push([String(command)]);
    if (/systemctl|journalctl/.test(String(command))) return ok();
    return fail(`unexpected interactive command: ${command}`);
  };
  const run = async (command) => {
    calls.push([String(command)]);
    if (/systemctl|journalctl/.test(String(command))) return ok();
    return fail(`unexpected command: ${command}`);
  };
  return { calls, fileRunner, interactive, run };
}

async function runLinuxUpdate(fixture) {
  const fakes = linuxFakes();
  const fakePm2 = createFakePm2({ apps: ['api', 'web'] });
  const result = await withFixtureEnv(fixture, () => modules.postUpdate.applyPostUpdate({
    dataDir: fixture.dataDir,
    mechanism: 'systemd',
    targetVersion: TARGET_VERSION,
    log: () => {},
    deps: {
      installedPackageVersion: () => TARGET_VERSION,
      refreshUnit: (options) => modules.systemd.refreshUnit({
        ...options,
        dataDir: fixture.dataDir,
        unitPath: fixture.unitPath,
        fileRunner: fakes.fileRunner,
        interactive: fakes.interactive,
        isRoot: true,
      }),
    },
  }));
  return { result, fakes, fakePm2 };
}

async function runLinuxRepair(fixture) {
  const fakes = linuxFakes();
  const fakePm2 = createFakePm2({ apps: ['api', 'web'] });
  let grantCalls = 0;
  if (IS_WINDOWS) {
    // On Windows the Linux service branch cannot be reached through
    // platform.isWindows; drive the real systemd recovery path directly with
    // the fixture unit path and injected runners, as the upgrade matrix does.
    const waits = [];
    const recovered = await withFixtureEnv(fixture, () => modules.systemd.recoverService({
      dataDir: fixture.dataDir,
      entry: ENTRY,
      unitPath: fixture.unitPath,
      log: () => {},
      run: fakes.run,
      runFile: fakes.fileRunner,
      deps: {
        isRoot: () => true,
        linkRuntime: async () => ({
          ok: true,
          link: modules.runtime.runtimeNodePath(fixture.dataDir),
          target: process.execPath,
        }),
      },
      waitForDaemon: async ({ dataDir, timeoutMs }) => {
        writeDaemonLock(dataDir, TARGET_VERSION);
        waits.push(timeoutMs);
        return { alive: true, waitedMs: 5, lock: { pid: process.pid, version: TARGET_VERSION } };
      },
    }));
    return { result: recovered, fakes, grantCalls, fakePm2, waits };
  }
  const result = await withFixtureEnv(fixture, () => modules.service.repair({
    log: () => {},
    deps: {
      systemd: {
        repair: async ({ dataDir, entry, log }) => {
          const linked = modules.runtime.linkRuntime({ dataDir, nodeExe: process.execPath });
          if (!linked.ok) return { ok: false, reason: linked.reason };
          const refreshed = await modules.systemd.refreshUnit({
            dataDir,
            entry,
            log,
            unitPath: fixture.unitPath,
            fileRunner: fakes.fileRunner,
            interactive: fakes.interactive,
            isRoot: true,
          });
          if (!refreshed.ok) return { ok: false, reason: refreshed.reason, relinked: true };
          const restarted = await fakes.interactive('systemctl restart easy-devops.service');
          return restarted.success
            ? { ok: true, relinked: true, target: linked.target }
            : { ok: false, reason: 'the link was fixed but systemctl restart failed' };
        },
      },
      grantOperatorConfigDirsFromState: async () => {
        grantCalls += 1;
        return { ok: false, dirs: [], fix: 'unexpected', at: new Date().toISOString() };
      },
      repairPrivateKeys: (directory, options = {}) => modules.privateKeys.repairPrivateKeys(directory, {
        ...options,
        dataDir: fixture.dataDir,
      }),
      detectPm2: async () => null,
      account: { user: 'root', home: fixture.homeDir, serviceAccount: false },
      runningUnderServiceManager: false,
    },
  }));
  return { result, fakes, grantCalls, fakePm2 };
}

// ─── Assertions ─────────────────────────────────────────────────────────────

function dbChangedKeys(before, after) {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => before.get(key) !== after.get(key)).sort();
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalJson(value[key]);
    return out;
  }
  return value;
}

/**
 * True when two stored `domains` values differ only by D.10 (1.4.11): a
 * backslash in ssl.certPath/keyPath (or the flat v1 fields) became a forward
 * slash. Every other field is deep-equal and no stored path keeps a backslash.
 */
function sameDomainsCertPathsNormalised(beforeRaw, afterRaw) {
  try {
    const before = JSON.parse(beforeRaw ?? 'null');
    const after = JSON.parse(afterRaw ?? 'null');
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return false;
    const slash = (value) => (typeof value === 'string' ? value.replace(/\\/g, '/') : value);
    const normalise = (domain) => {
      if (!domain || typeof domain !== 'object') return domain;
      const copy = JSON.parse(JSON.stringify(domain));
      for (const key of ['certPath', 'keyPath']) {
        if (typeof copy[key] === 'string') copy[key] = slash(copy[key]);
      }
      if (copy.ssl && typeof copy.ssl === 'object') {
        for (const key of ['certPath', 'keyPath']) {
          if (typeof copy.ssl[key] === 'string') copy.ssl[key] = slash(copy.ssl[key]);
        }
      }
      return copy;
    };
    for (let i = 0; i < before.length; i += 1) {
      if (JSON.stringify(canonicalJson(normalise(before[i]))) !== JSON.stringify(canonicalJson(normalise(after[i])))) {
        return false;
      }
      const afterDomain = after[i];
      if (afterDomain && typeof afterDomain === 'object') {
        for (const key of ['certPath', 'keyPath']) {
          if (typeof afterDomain[key] === 'string' && afterDomain[key].includes('\\')) return false;
        }
        if (afterDomain.ssl && typeof afterDomain.ssl === 'object') {
          for (const key of ['certPath', 'keyPath']) {
            if (typeof afterDomain.ssl[key] === 'string' && afterDomain.ssl[key].includes('\\')) return false;
          }
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function serviceStateChanges(beforeRaw, afterRaw, shape) {
  const before = JSON.parse(beforeRaw ?? 'null') ?? {};
  const after = JSON.parse(afterRaw ?? 'null') ?? {};
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [...fields].filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field])).sort();
  const allowed = shape === 'windows-server'
    ? new Set(['operatorConfigAccess', 'repairedAt', 'pm2Boot', 'granted', 'operator'])
    : shape === 'windows-personal'
      ? new Set(['installedAt', 'stoppedAt', 'nodeExe', 'entry', 'launcher', 'supervisor', 'dataDir', 'repairedAt'])
      : new Set();
  const disallowed = changed.filter((field) => !allowed.has(field));
  return { before, after, changed, disallowed };
}

function assertCommon(label, fixture, before, after, payload) {
  check(`${label}: post-update/repair result is ok:true`,
    payload.result?.ok === true, payload.result?.reason ?? '');

  check(`${label}: every user data file except the SQLite database is byte-identical`,
    sameRows(before.files.data, after.files.data),
    sameRows(before.files.data, after.files.data)
      ? `${before.files.data.length} file(s)`
      : diffRows(before.files.data, after.files.data));

  check(`${label}: every nginx file is byte-identical (no regeneration on update/repair)`,
    sameRows(before.files.nginx, after.files.nginx),
    sameRows(before.files.nginx, after.files.nginx)
      ? `${before.files.nginx.length} file(s)`
      : diffRows(before.files.nginx, after.files.nginx));

  check(`${label}: every certificate, private key and account key is byte-identical`,
    sameRows(before.files.ssl, after.files.ssl),
    sameRows(before.files.ssl, after.files.ssl)
      ? `${before.files.ssl.length} file(s)`
      : diffRows(before.files.ssl, after.files.ssl));

  const pm2FilesSame = sameRows(before.files.pm2, after.files.pm2)
    && before.files.pm2Dump === after.files.pm2Dump
    && before.files.pm2Pid === after.files.pm2Pid;
  check(`${label}: dump.pm2 and pm2.pid are byte-identical`,
    pm2FilesSame,
    pm2FilesSame ? 'PM2 home untouched' : diffRows(before.files.pm2, after.files.pm2));

  check(`${label}: the fake PM2 recorded no command at all (update/repair never run PM2)`,
    payload.fakePm2.calls.length === 0,
    payload.fakePm2.calls.length ? payload.fakePm2.calls.slice(0, 3).join(' | ') : '0 command(s)');

  const changedKeys = dbChangedKeys(before.db, after.db);
  const windowsShape = fixture.shape !== 'linux-root';
  const domainsBefore = before.db.get('domains');
  const domainsAfter = after.db.get('domains');
  const domainsTouched = domainsBefore !== domainsAfter || before.db.has('domains') !== after.db.has('domains');
  // 1.4.11 D.10: Windows stored certificate paths are normalised to forward
  // slashes on update/repair — the only intended database change besides
  // service-state. Everything else in the record must stay identical.
  const domainsNormalisedOnly = windowsShape && domainsTouched
    && sameDomainsCertPathsNormalised(domainsBefore, domainsAfter);
  const expectedChange = windowsShape
    ? (domainsTouched && domainsNormalisedOnly ? ['domains', 'service-state'] : ['service-state'])
    : [];
  check(`${label}: only service-state (and D.10 normalised stored cert paths in domains) may change in the database`,
    JSON.stringify(changedKeys) === JSON.stringify(expectedChange),
    changedKeys.length ? changedKeys.join(', ') : 'no key changed');

  const fixedKeys = ['config', 'notification_channels', 'domain_notification_config', 'notification_state'];
  const fixedChanged = fixedKeys.filter((key) => before.db.get(key) !== after.db.get(key)
    || before.db.has(key) !== after.db.has(key));
  check(`${label}: config and notification keys in the database are unchanged`,
    fixedChanged.length === 0,
    fixedChanged.length ? fixedChanged.join(', ') : `${fixedKeys.length} key(s) identical`);

  check(`${label}: stored domains are unchanged on Linux; on Windows only certPath/keyPath backslashes become forward slashes`,
    windowsShape ? (!domainsTouched || domainsNormalisedOnly) : !domainsTouched,
    !domainsTouched ? 'domains identical'
      : (domainsNormalisedOnly ? 'certPath/keyPath normalised only' : 'unexpected domains change'));

  const stateChanges = serviceStateChanges(before.db.get('service-state'), after.db.get('service-state'), fixture.shape);
  const operatorBefore = stateChanges.before?.operator ?? null;
  const operatorAfter = stateChanges.after?.operator ?? null;
  const operatorKept = !operatorBefore || (operatorAfter
    && operatorAfter.sid === operatorBefore.sid
    && (operatorBefore.name == null || operatorAfter.name == null || operatorAfter.name === operatorBefore.name));
  check(`${label}: service-state changes only in allowed fields (operatorConfigAccess, repairedAt, pm2Boot, granted/operator merges)`,
    stateChanges.disallowed.length === 0 && operatorKept,
    stateChanges.disallowed.length
      ? `unexpected: ${stateChanges.disallowed.join(', ')}`
      : (stateChanges.changed.length ? stateChanges.changed.join(', ') : 'unchanged'));
}

function configDirCommandIssues(state, fixture) {
  const dirs = [keyOf(fixture.nginxDir), keyOf(fixture.sslDir)];
  const forbidden = new Set([
    '/reset', '/remove', '/remove:g', '/remove:d', '/deny',
    '/inheritance:r', '/inheritance:e', '/inheritance:d',
  ]);
  const issues = [];
  for (const call of state.calls ?? []) {
    const target = keyOf(String(call.args?.[0] ?? '').replace(/[\\/]\*$/, ''));
    const inside = dirs.some((dir) => target === dir || target.startsWith(`${dir}${path.sep}`));
    if (!inside) continue;
    const verb = String(call.verb ?? '').toLowerCase();
    if (call.hasT) issues.push(`/T on ${call.args?.[0]}`);
    if (forbidden.has(verb)) issues.push(`${verb} on ${call.args?.[0]}`);
  }
  return issues;
}

function folderGrantIssues(before, after, fixture, { expectOperator = true } = {}) {
  const issues = [];
  for (const [name, directory] of [['nginx', fixture.nginxDir], ['ssl', fixture.sslDir]]) {
    const beforeRows = before.get(name) ?? [];
    const afterRows = after.get(name) ?? [];
    const operatorAfter = afterRows.filter((row) => row.trustee === OPERATOR.sid);
    const operatorBefore = beforeRows.filter((row) => row.trustee === OPERATOR.sid);
    const nonOperatorBefore = beforeRows.filter((row) => row.trustee !== OPERATOR.sid);
    const nonOperatorAfter = afterRows.filter((row) => row.trustee !== OPERATOR.sid);
    if (JSON.stringify(nonOperatorBefore) !== JSON.stringify(nonOperatorAfter)) {
      issues.push(`${name}: another ACL entry changed`);
    }
    if (expectOperator) {
      if (operatorBefore.length !== 0) issues.push(`${name}: operator ACE was already present`);
      if (operatorAfter.length !== 1) {
        issues.push(`${name}: operator ACE count ${operatorAfter.length}, expected 1`);
      } else {
        const row = operatorAfter[0];
        if (row.level !== 'M') issues.push(`${name}: operator level ${row.level}, expected M`);
        if (JSON.stringify(row.flags) !== JSON.stringify(['CI', 'OI'])) {
          issues.push(`${name}: operator flags ${row.flags.join('')}, expected OICI`);
        }
      }
    } else if (JSON.stringify(beforeRows) !== JSON.stringify(afterRows)) {
      issues.push(`${name}: folder ACL changed on a failed operator grant`);
    }
    if (!afterRows.some((row) => row.trustee === 'S-1-5-18' && row.level === 'F')) {
      issues.push(`${name}: SYSTEM lacks Full Control`);
    }
    if (!afterRows.some((row) => row.trustee === 'S-1-5-32-544' && row.level === 'F')) {
      issues.push(`${name}: Administrators lack Full Control`);
    }
    if (expectOperator && operatorAfter.length !== 1) {
      issues.push(`${name}: expected exactly one operator ACE`);
    }
  }
  return issues;
}

function keyGrantIssues(beforeRows, afterRows, { expectOperator = true } = {}) {
  const issues = [];
  const forbidden = new Set(['S-1-5-32-545', 'S-1-1-0', 'S-1-5-11']);
  const beforeByTarget = new Map(beforeRows.map((row) => [`${row.domain}|${row.kind}`, row]));
  for (const after of afterRows) {
    const key = `${after.domain}|${after.kind}`;
    const before = beforeByTarget.get(key);
    if (!before) {
      issues.push(`${key}: unseen key ACL target`);
      continue;
    }
    if (after.entries.some((row) => forbidden.has(row.trustee))) {
      issues.push(`${key}: forbidden trustee in key ACL`);
    }
    if (!after.entries.some((row) => row.trustee === 'S-1-5-18' && row.level === 'F')) {
      issues.push(`${key}: SYSTEM lacks Full Control`);
    }
    if (!after.entries.some((row) => row.trustee === 'S-1-5-32-544' && row.level === 'F')) {
      issues.push(`${key}: Administrators lack Full Control`);
    }
    if (!expectOperator) {
      if (JSON.stringify(before.entries) !== JSON.stringify(after.entries)) {
        issues.push(`${key}: private-key ACL changed on a non-Server shape`);
      }
      if (after.entries.some((row) => row.trustee === OPERATOR.sid)) {
        issues.push(`${key}: operator SID added on a non-Server shape`);
      }
      continue;
    }
    const opBefore = before.entries.filter((row) => row.trustee === OPERATOR.sid);
    const opAfter = after.entries.filter((row) => row.trustee === OPERATOR.sid);
    const restBefore = before.entries.filter((row) => row.trustee !== OPERATOR.sid);
    const restAfter = after.entries.filter((row) => row.trustee !== OPERATOR.sid);
    if (opBefore.length !== 0) issues.push(`${key}: operator SID was already granted`);
    if (JSON.stringify(restBefore) !== JSON.stringify(restAfter)) {
      issues.push(`${key}: existing private-key identities changed`);
    }
    if (opAfter.length !== 1) {
      issues.push(`${key}: operator SID count ${opAfter.length}, expected 1`);
    } else {
      const expectedFlags = after.kind === 'dir' ? ['CI', 'OI'] : [];
      if (opAfter[0].level !== 'F') issues.push(`${key}: operator key level ${opAfter[0].level}, expected F`);
      if (JSON.stringify(opAfter[0].flags) !== JSON.stringify(expectedFlags)) {
        issues.push(`${key}: operator key flags ${opAfter[0].flags.join('')}, expected ${expectedFlags.join('') || 'none'}`);
      }
    }
  }
  if (beforeRows.length !== afterRows.length) {
    issues.push(`key ACL target count changed ${beforeRows.length} -> ${afterRows.length}`);
  }
  return issues;
}

function assertWindowsServerAcls(label, fixture, payload, { failingGrant = false } = {}) {
  const state = payload.world.read();
  const afterAcl = folderAclSnapshot(state, fixture);

  if (!failingGrant) {
    const folderIssues = folderGrantIssues(payload.beforeAcl, afterAcl, fixture, { expectOperator: true });
    check(`${label}: nginx and SSL folders each gained exactly one inheritable Modify ACE for the operator SID; SYSTEM and Administrators keep Full Control`,
      folderIssues.length === 0, folderIssues.slice(0, 3).join('; '));
  } else {
    const unchangedIssues = folderGrantIssues(payload.beforeAcl, afterAcl, fixture, { expectOperator: false });
    check(`${label}: a failing operator grant leaves the nginx and SSL folder ACLs unchanged`,
      unchangedIssues.length === 0, unchangedIssues.slice(0, 3).join('; '));
    check(`${label}: a failing operator grant still leaves the update/repair ok:true and records the failure`,
      payload.result?.ok === true
        && payload.result?.operatorConfigAccess?.ok === false
        && (payload.result.operatorConfigAccess.dirs ?? []).some((entry) => entry.status === 'failed'),
      JSON.stringify({
        ok: payload.result?.ok,
        grant: payload.result?.operatorConfigAccess?.ok,
        dirs: payload.result?.operatorConfigAccess?.dirs?.map((entry) => entry.status),
      }));
  }

  const commandIssues = configDirCommandIssues(state, fixture);
  check(`${label}: no /T, /reset, /remove or inheritance/deny command was issued for nginx or ssl`,
    commandIssues.length === 0, commandIssues.slice(0, 3).join('; '));

  const afterKeys = keyAclSnapshot(state, fixture);
  const keyIssues = keyGrantIssues(payload.beforeKeys, afterKeys, { expectOperator: true });
  check(`${label}: private-key ACLs changed only by adding the operator SID`,
    keyIssues.length === 0, keyIssues.slice(0, 3).join('; '));
}

function assertPersonalAcls(label, fixture, payload) {
  const state = payload.world.read();
  const afterAcl = folderAclSnapshot(state, fixture);
  const dirs = [keyOf(fixture.nginxDir), keyOf(fixture.sslDir)];
  const touchedCalls = (state.calls ?? []).filter((call) => {
    const target = keyOf(String(call.args?.[0] ?? '').replace(/[\\/]\*$/, ''));
    return dirs.some((dir) => target === dir || target.startsWith(`${dir}${path.sep}`));
  });
  check(`${label}: no ACL command was issued for nginx or ssl on Windows Personal`,
    touchedCalls.length === 0 && (state.calls ?? []).length === 0,
    touchedCalls.slice(0, 2).map((call) => call.args?.join(' ')).join(' | ')
      || `${(state.calls ?? []).length} icacls call(s)`);
  const unchangedFolders = [...payload.beforeAcl.entries()].every(([name, rows]) =>
    JSON.stringify(rows) === JSON.stringify(afterAcl.get(name) ?? []));
  check(`${label}: the nginx and SSL folder ACLs are unchanged on Windows Personal`,
    unchangedFolders);
  const afterKeys = keyAclSnapshot(state, fixture);
  const keyIssues = keyGrantIssues(payload.beforeKeys, afterKeys, { expectOperator: false });
  check(`${label}: private-key ACLs are unchanged on Windows Personal`,
    keyIssues.length === 0, keyIssues.slice(0, 3).join('; '));
  check(`${label}: Personal repair/post-update never calls the Windows Server config-dir grant`,
    (payload.grantCalls ?? 0) === 0, String(payload.grantCalls ?? 0));
}

function assertLinuxNoAcls(label, fixture, fakes, grantCalls) {
  const lines = fakes.calls.map((parts) => parts.map(String).join(' '));
  const bad = lines.filter((line) => /icacls|powershell|Get-Acl|EASY_DEVOPS_APPROVED|setfacl|chacl/i.test(line)
    || line.includes(fixture.nginxDir) || line.includes(fixture.sslDir));
  check(`${label}: no ACL command was issued for nginx or ssl on Linux root`,
    bad.length === 0, bad.slice(0, 2).join(' | '));
  check(`${label}: Linux repair does not call the Windows Server config-dir grant`,
    grantCalls === 0, String(grantCalls));
}

// ─── Groups ─────────────────────────────────────────────────────────────────

async function testFixtureIntegrity(fixtures) {
  setGroup('1. fixtures: 1.4.0 ... 1.4.9 in all three machine shapes');

  const versions = [...new Set(fixtures.map((fixture) => fixture.version))];
  const shapes = [...new Set(fixtures.map((fixture) => fixture.shape))];
  check('all ten versions 1.4.0 ... 1.4.9 are materialized',
    JSON.stringify(versions) === JSON.stringify(UPGRADE_1410_VERSIONS),
    versions.join(', '));
  check('all three shapes are materialized for every version',
    JSON.stringify(shapes) === JSON.stringify(SHAPES) && fixtures.length === UPGRADE_1410_VERSIONS.length * SHAPES.length,
    `${fixtures.length} fixture(s)`);

  const sourceConfs = fs.readdirSync(NGINX_149_DIR).filter((name) => name.endsWith('.conf')).sort();
  const sourceContents = sourceConfs.map((name) => fs.readFileSync(path.join(NGINX_149_DIR, name)));
  const errors = [];
  for (const fixture of fixtures) {
    const database = dbSnapshot(fixture.dbPath);
    if (!['config', 'domains', 'notification_channels', 'domain_notification_config', 'notification_state', 'service-state']
      .every((key) => database.has(key))) {
      errors.push(`${fixture.name}: database keys missing`);
    }
    const config = JSON.parse(database.get('config'));
    if (config.nginxDir !== fixture.nginxDir || config.sslDir !== fixture.sslDir) {
      errors.push(`${fixture.name}: config nginxDir/sslDir mismatch`);
    }
    const domains = JSON.parse(database.get('domains'));
    if (!Array.isArray(domains) || !domains.some((domain) => domain.name === 'hand-edited.example.com')) {
      errors.push(`${fixture.name}: domains missing hand-edited.example.com`);
    }
    const serviceState = JSON.parse(database.get('service-state'));
    if (fixture.shape === 'windows-server') {
      if (serviceState.operator?.sid !== OPERATOR.sid || serviceState.operator?.name !== OPERATOR.name) {
        errors.push(`${fixture.name}: service-state.operator record missing`);
      }
    }
    if (fixture.version === '1.4.9' && fixture.shape === 'windows-server') {
      const record = serviceState.operator;
      if (!record || record.sid !== OPERATOR.sid || record.name !== OPERATOR.name) {
        errors.push(`${fixture.name}: 1.4.9 service-state.operator record is not {sid,name}`);
      }
    }

    const confFiles = walkFiles(path.join(fixture.nginxDir, 'conf.d'));
    if (confFiles.length !== sourceConfs.length + 1) {
      errors.push(`${fixture.name}: expected ${sourceConfs.length + 1} conf.d files, found ${confFiles.length}`);
    }
    for (const bytes of sourceContents) {
      if (!confFiles.some((file) => fs.readFileSync(file).equals(bytes))) {
        errors.push(`${fixture.name}: a 1.4.9 nginx fixture is missing`);
      }
    }
    if (!fs.existsSync(fixture.handEditedConf) || !fs.readFileSync(fixture.handEditedConf, 'utf8').includes('hand-edited')) {
      errors.push(`${fixture.name}: hand-edited nginx file missing`);
    }
    if (!fixture.keyPaths.every((entry) => fs.existsSync(entry.dir)
      && fs.existsSync(entry.keyFile)
      && fs.existsSync(path.join(entry.dir, entry.domain === '.account' ? 'account.key' : 'fullchain.pem')))) {
      errors.push(`${fixture.name}: certificate/key files incomplete`);
    }
    const dumpPath = path.join(fixture.pm2Home, 'dump.pm2');
    const pidPath = path.join(fixture.pm2Home, 'pm2.pid');
    const dump = JSON.parse(fs.readFileSync(dumpPath, 'utf8'));
    if (JSON.stringify(dump.map((app) => app.name)) !== JSON.stringify(['api', 'web'])
      || !fs.existsSync(pidPath)) {
      errors.push(`${fixture.name}: PM2 home dump.pm2/pm2.pid invalid`);
    }
    if (fixture.shape === 'windows-server') {
      if (!fs.existsSync(fixture.markerPath) || !fs.existsSync(fixture.xmlPath)
        || !fs.existsSync(path.join(fixture.runtimeRoot, 'app', 'package.json'))) {
        errors.push(`${fixture.name}: Windows Server code tree incomplete`);
      }
    } else if (fixture.shape === 'linux-root') {
      if (!fs.existsSync(fixture.unitPath)) errors.push(`${fixture.name}: systemd unit missing`);
    } else if (!fs.existsSync(fixture.launcherPath) || !fs.existsSync(fixture.supervisorPath)) {
      errors.push(`${fixture.name}: Personal launcher/supervisor missing`);
    }
  }
  check('every fixture carries the database, nginx files, certificates/keys, PM2 home and service artifacts',
    errors.length === 0, errors.slice(0, 4).join('; ') || `${fixtures.length} fixture(s) complete`);
}

async function testWindowsServer(updateFixtures, repairFixtures) {
  setGroup('2. Windows Server: 1.4.0 ... 1.4.9 upgrade through ezz update and npm i -g + repair');

  if (!IS_WINDOWS) {
    skip('Windows Server update and repair paths (10 versions)',
      'skipped on Linux; the Windows code paths need a real win32 host');
    return;
  }

  const runs = [
    { fixtures: updateFixtures, pathName: 'ezz update (post-update)', runner: runWindowsServerUpdate },
    { fixtures: repairFixtures, pathName: 'npm i -g + repair', runner: runWindowsServerRepair },
  ];
  for (const run of runs) {
    for (const fixture of run.fixtures.filter((entry) => entry.shape === 'windows-server')) {
      const label = `${fixture.version} ${run.pathName}`;
      const before = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      const payload = await run.runner(fixture);
      const after = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      assertCommon(label, fixture, before, after, payload);
      assertWindowsServerAcls(label, fixture, payload);
    }
  }
}

async function testWindowsPersonal(updateFixtures, repairFixtures) {
  setGroup('3. Windows Personal: 1.4.0 ... 1.4.9 upgrade through ezz update and npm i -g + repair');

  if (!IS_WINDOWS) {
    skip('Windows Personal update and repair paths (10 versions)',
      'skipped on Linux; the Windows code paths need a real win32 host');
    return;
  }

  const runs = [
    { fixtures: updateFixtures, pathName: 'ezz update (post-update)', runner: runWindowsPersonalUpdate },
    { fixtures: repairFixtures, pathName: 'npm i -g + repair', runner: runWindowsPersonalRepair },
  ];
  for (const run of runs) {
    for (const fixture of run.fixtures.filter((entry) => entry.shape === 'windows-personal')) {
      const label = `${fixture.version} Personal ${run.pathName}`;
      const before = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      const payload = await run.runner(fixture);
      const after = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      assertCommon(label, fixture, before, after, payload);
      assertPersonalAcls(label, fixture, payload);
    }
  }
}

async function testLinuxRoot(updateFixtures, repairFixtures) {
  setGroup('4. Linux root: 1.4.0 ... 1.4.9 upgrade through ezz update and npm i -g + repair');

  const runs = [
    { fixtures: updateFixtures, pathName: 'ezz update (post-update)', runner: runLinuxUpdate },
    { fixtures: repairFixtures, pathName: 'npm i -g + repair', runner: runLinuxRepair },
  ];
  for (const run of runs) {
    for (const fixture of run.fixtures.filter((entry) => entry.shape === 'linux-root')) {
      const label = `${fixture.version} Linux root ${run.pathName}`;
      const before = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      const payload = await run.runner(fixture);
      const after = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      assertCommon(label, fixture, before, after, payload);
      assertLinuxNoAcls(label, fixture, payload.fakes, payload.grantCalls ?? 0);
    }
  }
}

async function testFailingOperatorGrant() {
  setGroup('5. a failing operator grant (scenario switch) leaves update/repair ok:true and files unchanged');

  if (!IS_WINDOWS) {
    skip('failing operator grant scenario (Windows Server only)',
      'skipped on Linux; the Windows code paths need a real win32 host');
    return;
  }

  const updateFixtures = materializeUpgrade1410Fixtures(scratch('fixtures-fail-update'), {
    shapes: ['windows-server'],
  });
  const repairFixtures = materializeUpgrade1410Fixtures(scratch('fixtures-fail-repair'), {
    shapes: ['windows-server'],
  });

  for (const fixture of updateFixtures) {
    for (const [pathName, runner] of [['ezz update (post-update)', runWindowsServerUpdate], ['npm i -g + repair', runWindowsServerRepair]]) {
      const label = `failing-grant ${fixture.version} ${pathName}`;
      const before = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      const payload = await runner(fixture, { failOperatorGrant: true });
      const after = { files: captureFiles(fixture), db: dbSnapshot(fixture.dbPath) };
      assertCommon(label, fixture, before, after, payload);
      assertWindowsServerAcls(label, fixture, payload, { failingGrant: true });
    }
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  process.stdout.write('\nUpgrade proof 1.4.0 ... 1.4.9 -> 1.4.10\n');
  process.stdout.write(`data dir: ${TEST_DATA_DIR}\n`);
  process.stdout.write(`target version: ${TARGET_VERSION}\n`);

  modules = {
    platform: await import(srcUrl('core/platform.js')),
    db: await import(srcUrl('core/db.js')),
    shell: await import(srcUrl('core/shell.js')),
    operator: await import(srcUrl('core/service/operator.js')),
    systemd: await import(srcUrl('core/service/systemd.js')),
    windowsService: await import(srcUrl('core/service/windowsService.js')),
    windowsPersonal: await import(srcUrl('core/service/windowsPersonal.js')),
    postUpdate: await import(srcUrl('core/service/postUpdate.js')),
    runtime: await import(srcUrl('core/service/runtime.js')),
    privateKeys: await import(srcUrl('core/ssl/private-keys.js')),
    service: await import(srcUrl('core/service/index.js')),
  };
  IS_WINDOWS = modules.platform.isWindows;
  if (!IS_WINDOWS) {
    note('this machine is not Windows: the Windows-only groups are skipped by name;');
    note('run `node e2e/run.mjs --windows-only` on the owner\'s Windows Server before release.');
  } else {
    note('this machine is Windows: the Linux-root path runs through injected systemd fakes and temp unit paths.');
  }

  const fixtures = materializeUpgrade1410Fixtures(scratch('fixtures'));
  const repairFixtures = materializeUpgrade1410Fixtures(scratch('fixtures-repair'));

  const timed = async (label, work) => {
    const startedAt = Date.now();
    await work();
    note(`${label}: ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
  };

  try {
    await timed('fixture integrity', () => testFixtureIntegrity(fixtures));
    await timed('Windows Server update + repair (10 versions each)', () => testWindowsServer(fixtures, repairFixtures));
    await timed('Windows Personal update + repair (10 versions each)', () => testWindowsPersonal(fixtures, repairFixtures));
    await timed('Linux root update + repair (10 versions each)', () => testLinuxRoot(fixtures, repairFixtures));
    await timed('failing operator grant (10 versions)', () => testFailingOperatorGrant());
  } finally {
    try { modules.db.closeDb(); } catch { /* already closed */ }
  }

  const failed = results.filter((entry) => !entry.passed);
  const skipped = results.filter((entry) => entry.skipped);
  process.stdout.write(`\n${'-'.repeat(68)}\n`);
  process.stdout.write(
    `TOTAL ${results.length}   PASS ${results.length - failed.length - skipped.length}`
    + `   SKIP ${skipped.length}   FAIL ${failed.length}\n`,
  );
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const failure of failed) {
      process.stdout.write(`  [${failure.group}] ${failure.label}${failure.detail ? ` - ${failure.detail}` : ''}\n`);
    }
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? String(error)}\n`);
  process.exit(1);
});
