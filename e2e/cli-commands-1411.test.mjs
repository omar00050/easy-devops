/**
 * e2e/cli-commands-1411.test.mjs
 *
 * Run with:  node e2e/run.mjs cli-commands-1411
 *
 * 1.4.11 Part A/B/D CLI surfaces: `ezz service status` additions, `ezz nginx`
 * owner-fix / startup-cleanup / conflicts / reject-unknown / control results,
 * `ezz domains` D.9 apply results + D.4 mismatch + D.10 file-based warning +
 * rewrite, `ezz ssl` served reason / unmanaged / take-over / unused renewal /
 * delete apply fields, and the manager-level single-owner rules.
 *
 * Nothing real is touched: every nginx/SSL/ACME/owner call is injected, the
 * folder-access gate and elevation flow are fakes, and the only child
 * processes are `--help`, `domains list --json` and `ssl unmanaged --json`
 * against a throwaway data directory.
 */

import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(name) {
  group = name;
  process.stdout.write(`\n── ${name}\n`);
}
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'easy-devops.sqlite');
  if (!fs.existsSync(db)) fs.writeFileSync(db, '');
  return dir;
}

function runCli(args, { dataDir, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, EZ_TEST: '1', EASY_DEVOPS_DATA_DIR: dataDir };
    delete env.CI;
    delete env.FORCE_COLOR;
    const child = spawn(process.execPath, [path.join(ROOT, 'src/cli/index.js'), ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, out: stdout + stderr, timedOut });
    });
  });
}

function capture(deps = {}) {
  const out = [];
  const err = [];
  return {
    out,
    err,
    deps: {
      ...deps,
      stdout: (text) => out.push(String(text)),
      stderr: (text) => err.push(String(text)),
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
    all: () => out.join('') + err.join(''),
  };
}

const allowAccess = async () => ({ proceed: true, result: { ok: true } });

function parseJson(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length !== 1) return null;
  try { return JSON.parse(lines[0]); } catch { return null; }
}

function nowPlusDays(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

// ─── 1. nginx status + owner + pending ──────────────────────────────────────

async function testNginxStatus() {
  setGroup('1. nginx status owner + pending apply');
  const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));

  const owner = {
    running: true,
    owner: 'user',
    ownerName: 'OMAR',
    isService: false,
    startupEntries: [
      { kind: 'shortcut', name: 'nginx.lnk', file: 'C:/Startup/nginx.lnk' },
      { kind: 'task', name: 'StartNginx' },
    ],
    fix: 'Run ezz nginx owner-fix',
  };
  const pending = { pending: true, reason: 'reload_failed', detail: 'Access is denied\nsecond line' };
  const baseDeps = {
    getStatus: async () => ({ running: true, version: 'nginx/1.24.0', pid: 4321 }),
    detectOwner: async () => owner,
    ownerText: (o) => `Nginx owner: ${o.ownerName} (not the service)\nNginx startup entry: shortcut nginx.lnk\nNginx startup entry: task StartNginx`,
    readPending: () => pending,
  };

  const human = capture(baseDeps);
  const humanCode = await nginxCommand('status', [], { flags: new Set(), deps: human.deps });
  const out = human.stdout();
  check('nginx status prints the existing running line', humanCode === 0 && /nginx: running \(pid 4321\)/.test(out));
  check('nginx status prints the owner line and startup entries without duplication',
    out.includes('Nginx owner: OMAR (not the service)')
    && (out.match(/Nginx startup entry: shortcut nginx\.lnk/g) || []).length === 1
    && (out.match(/Nginx startup entry: task StartNginx/g) || []).length === 1);
  check('nginx status prints the pending-apply line with detail',
    out.includes('Saved changes not applied yet — nginx has not reloaded them (reload_failed). Run: ezz nginx reload')
    && out.includes('Access is denied'));

  const jsonCap = capture(baseDeps);
  const jsonCode = await nginxCommand('status', [], { flags: new Set(['json']), deps: jsonCap.deps });
  const json = parseJson(jsonCap.stdout());
  check('nginx status --json carries owner + pendingApply',
    jsonCode === 0 && json?.ok === true && json?.owner?.ownerName === 'OMAR'
    && json?.pendingApply?.pending === true && json?.pendingApply?.reason === 'reload_failed',
    JSON.stringify({ owner: json?.owner?.ownerName, pending: json?.pendingApply?.reason }));
}

// ─── 2. nginx owner-fix ─────────────────────────────────────────────────────

async function testOwnerFix() {
  setGroup('2. nginx owner-fix confirmations and elevation');
  const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));

  let calls = 0;
  const refusal = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    fixOwner: async () => { calls += 1; return { ok: true }; },
  });
  const refusedCode = await nginxCommand('owner-fix', [], {
    flags: new Set(['json']), deps: refusal.deps,
  });
  const refusedJson = parseJson(refusal.stdout());
  check('owner-fix without --confirm in a pipe changes nothing and exits 1',
    refusedCode === 1 && calls === 0
    && refusedJson?.code === 'needs_confirmation'
    && /owner-fix --confirm/.test(refusedJson?.fix ?? '') && /--confirm/.test(refusedJson?.error ?? ''),
    JSON.stringify(refusedJson));

  // --yes never answers the confirmation: a TTY is still asked, and No refuses.
  let yesPrompted = false;
  let yesCalls = 0;
  const yesCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async () => { yesPrompted = true; return { confirm: false }; },
    fixOwner: async () => { yesCalls += 1; return { ok: true }; },
  });
  const yesCode = await nginxCommand('owner-fix', [], {
    flags: new Set(['yes']), deps: yesCap.deps,
  });
  check('--yes never implies owner-fix confirmation (the prompt still runs)',
    yesCode === 1 && yesCalls === 0 && yesPrompted === true,
    JSON.stringify({ yesCode, yesCalls, yesPrompted }));

  // Interactive prompt asks the exact question with default No, then calls fixNginxOwner.
  let question = null;
  const fixArgs = [];
  const ttyCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async (questions) => { question = questions[0]; return { confirm: true }; },
    detectOwner: async () => ({ running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [] }),
    ownerText: () => 'Nginx owner: NT SERVICE\\EasyDevOps',
    fixOwner: async (args) => {
      fixArgs.push(args);
      return { ok: true, enabled: true, owner: { owner: 'service' } };
    },
  });
  const ttyCode = await nginxCommand('owner-fix', [], { flags: new Set(), deps: ttyCap.deps });
  check('owner-fix asks "Stop nginx for a few seconds and start it under the Easy DevOps service?" default No',
    question?.type === 'confirm'
    && question?.message === 'Stop nginx for a few seconds and start it under the Easy DevOps service?'
    && question?.default === false,
    JSON.stringify(question));
  check('answering yes calls fixNginxOwner({ confirm: true }) and prints the owner line',
    ttyCode === 0 && fixArgs.length === 1 && fixArgs[0]?.confirm === true
    && ttyCap.stdout().includes('Nginx owner: NT SERVICE\\EasyDevOps'));

  // --confirm skips the prompt and calls fixNginxOwner.
  const confirmCalls = [];
  const confirmCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    detectOwner: async () => ({ running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [] }),
    ownerText: () => 'Nginx owner: NT SERVICE\\EasyDevOps',
    recordLocalAction: () => {},
    fixOwner: async (args) => { confirmCalls.push(args); return { ok: true, enabled: true }; },
  });
  const confirmCode = await nginxCommand('owner-fix', [], {
    flags: new Set(['confirm']), deps: confirmCap.deps,
  });
  check('owner-fix --confirm calls fixNginxOwner({ confirm: true })',
    confirmCode === 0 && confirmCalls.length === 1 && confirmCalls[0].confirm === true);

  // elevation_required, non-TTY: exact command printed, exit 1, never prompts.
  let requireCalls = 0;
  const elevCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    fixOwner: async () => ({
      ok: false,
      code: 'elevation_required',
      needsElevation: true,
      error: 'Changing the nginx owner needs an Administrator PowerShell.',
      fix: 'Run "ezz nginx owner-fix --confirm" from an Administrator PowerShell.',
    }),
    requireElevation: async () => { requireCalls += 1; return { proceed: false, code: 0 }; },
  });
  const elevCode = await nginxCommand('owner-fix', [], {
    flags: new Set(['confirm', 'json']), deps: elevCap.deps,
  });
  const elevJson = parseJson(elevCap.stdout());
  check('owner-fix elevation_required without a TTY prints the exact command and exits 1',
    elevCode === 1 && requireCalls === 0 && elevJson?.code === 'elevation_required'
    && elevJson?.command === 'ezz nginx owner-fix --confirm'
    && elevJson?.shell === 'Administrator PowerShell',
    JSON.stringify(elevJson));

  // elevation_required, interactive: the elevation relaunch flow is used, then retried.
  const elevCalls = [];
  const requireArgs = [];
  const iElevCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    fixOwner: async () => {
      elevCalls.push(1);
      if (elevCalls.length === 1) {
        return { ok: false, code: 'elevation_required', needsElevation: true, error: 'needs admin' };
      }
      return { ok: true, enabled: true, owner: { owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps' } };
    },
    detectOwner: async () => ({ running: true, owner: 'service', ownerName: 'NT SERVICE\\EasyDevOps', isService: true, startupEntries: [] }),
    ownerText: () => 'Nginx owner: NT SERVICE\\EasyDevOps',
    requireElevation: async (args) => { requireArgs.push(args); return { proceed: true }; },
  });
  const iElevCode = await nginxCommand('owner-fix', [], {
    flags: new Set(['confirm']), deps: iElevCap.deps,
  });
  check('owner-fix elevation_required with a TTY uses the elevation relaunch flow',
    iElevCode === 0 && elevCalls.length === 2
    && requireArgs.length === 1
    && requireArgs[0].args.join(' ') === 'nginx owner-fix --confirm'
    && requireArgs[0].yes === false,
    JSON.stringify(requireArgs[0]?.args));

  // Failure prints error + restored + fix.
  const failCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    fixOwner: async () => ({
      ok: false,
      restored: true,
      error: 'Could not move nginx under the Easy DevOps service: service unreachable',
      fix: 'Start the Easy DevOps service and try again.',
    }),
  });
  const failCode = await nginxCommand('owner-fix', [], {
    flags: new Set(['confirm']), deps: failCap.deps,
  });
  const failOut = failCap.all();
  check('owner-fix failure prints error, restored and fix and exits 1',
    failCode === 1
    && failOut.includes('Could not move nginx under the Easy DevOps service')
    && /nginx was put back running as before/.test(failOut)
    && failOut.includes('Start the Easy DevOps service and try again.'));
}

// ─── 3. nginx startup-cleanup ───────────────────────────────────────────────

async function testStartupCleanup() {
  setGroup('3. nginx startup-cleanup');
  const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));

  const entries = [
    { kind: 'shortcut', file: 'C:/Startup/nginx.lnk', name: 'nginx.lnk' },
    { kind: 'task', name: 'StartNginxTask' },
  ];
  const ownerDeps = {
    ensureConfigDirAccess: allowAccess,
    detectOwner: async () => ({ running: false, owner: 'none', startupEntries: entries }),
  };

  let cleanupCalls = 0;
  const refuse = capture({
    ...ownerDeps,
    isInteractive: false,
    cleanupStartup: async () => { cleanupCalls += 1; return { ok: true, moved: [] }; },
  });
  const refuseCode = await nginxCommand('startup-cleanup', [], {
    flags: new Set(), deps: refuse.deps,
  });
  check('startup-cleanup lists entries before refusing without confirmation',
    refuseCode === 1 && cleanupCalls === 0
    && refuse.stdout().includes('Nginx startup entry: shortcut nginx.lnk')
    && refuse.stdout().includes('Nginx startup entry: task StartNginxTask')
    && /needs confirmation/.test(refuse.stderr()));

  const confirmCalls = [];
  const confirmCap = capture({
    ...ownerDeps,
    isInteractive: false,
    recordLocalAction: () => {},
    cleanupStartup: async (args) => {
      confirmCalls.push(args);
      return { ok: true, moved: ['C:/Startup/nginx.lnk', 'StartNginxTask'] };
    },
  });
  const confirmCode = await nginxCommand('startup-cleanup', [], {
    flags: new Set(['confirm']), deps: confirmCap.deps,
  });
  check('startup-cleanup --confirm calls cleanupNginxStartup({ confirm: true }) and prints moved items',
    confirmCode === 0 && confirmCalls.length === 1 && confirmCalls[0].confirm === true
    && confirmCap.stdout().includes('Moved 2 nginx startup entries')
    && confirmCap.stdout().includes('C:/Startup/nginx.lnk')
    && confirmCap.stdout().includes('StartNginxTask'));

  let promptQ = null;
  const promptCalls = [];
  const ttyCap = capture({
    ...ownerDeps,
    isInteractive: true,
    prompt: async (questions) => { promptQ = questions[0]; return { confirm: true }; },
    cleanupStartup: async (args) => { promptCalls.push(args); return { ok: true, moved: ['one'] }; },
  });
  const ttyCode = await nginxCommand('startup-cleanup', [], { flags: new Set(), deps: ttyCap.deps });
  check('startup-cleanup asks first (default No) and proceeds only on yes',
    ttyCode === 0 && promptQ?.type === 'confirm' && promptQ?.default === false
    && promptCalls.length === 1 && promptCalls[0].confirm === true);

  let yesPrompted = false;
  let yesCalls = 0;
  const yesCap = capture({
    ...ownerDeps,
    isInteractive: true,
    prompt: async () => { yesPrompted = true; return { confirm: false }; },
    cleanupStartup: async () => { yesCalls += 1; return { ok: true }; },
  });
  const yesCode = await nginxCommand('startup-cleanup', [], {
    flags: new Set(['yes']), deps: yesCap.deps,
  });
  check('--yes never implies startup-cleanup confirmation (the prompt still runs)',
    yesCode === 1 && yesCalls === 0 && yesPrompted === true);

  const elevCap = capture({
    ...ownerDeps,
    isInteractive: false,
    cleanupStartup: async () => ({
      ok: false,
      code: 'elevation_required',
      needsElevation: true,
      error: 'Cleaning up Startup entries needs an Administrator PowerShell.',
      fix: 'Run "ezz nginx startup-cleanup --confirm" from an Administrator PowerShell.',
    }),
  });
  const elevCode = await nginxCommand('startup-cleanup', [], {
    flags: new Set(['confirm', 'json']), deps: elevCap.deps,
  });
  const elevJson = parseJson(elevCap.stdout());
  check('startup-cleanup elevation_required prints the exact command and exits 1',
    elevCode === 1 && elevJson?.code === 'elevation_required'
    && elevJson?.command === 'ezz nginx startup-cleanup --confirm'
    && elevJson?.shell === 'Administrator PowerShell');

  const failCap = capture({
    ...ownerDeps,
    isInteractive: false,
    cleanupStartup: async () => ({
      ok: false,
      restored: true,
      error: 'Could not disable the task: access denied',
      fix: 'Fix the task permissions and try again.',
    }),
  });
  const failCode = await nginxCommand('startup-cleanup', [], {
    flags: new Set(['confirm']), deps: failCap.deps,
  });
  check('startup-cleanup failure prints restored and fix',
    failCode === 1 && failCap.all().includes('Could not disable the task')
    && failCap.all().includes('The previous startup entries were restored.')
    && failCap.all().includes('Fix the task permissions and try again.'));

  const emptyCap = capture({
    ensureConfigDirAccess: allowAccess,
    detectOwner: async () => ({ running: false, owner: 'none', startupEntries: [] }),
    cleanupStartup: async () => { cleanupCalls += 1; return { ok: true }; },
  });
  const emptyCode = await nginxCommand('startup-cleanup', [], { flags: new Set(), deps: emptyCap.deps });
  check('startup-cleanup with no entries exits 0 and calls nothing',
    emptyCode === 0 && cleanupCalls === 0
    && emptyCap.stdout().includes('No nginx startup entries were found.'));
}

// ─── 4. nginx conflicts ─────────────────────────────────────────────────────

async function testConflicts() {
  setGroup('4. nginx conflicts list and resolve');
  const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));

  const conflicts = {
    conflicts: [{
      name: 'app.example',
      port: 443,
      usedFile: 'C:/nginx/conf.d/app.conf',
      definitions: [
        { file: 'C:/nginx/conf.d/app.conf', line: 3, managed: true, legacy: false, used: true },
        { file: 'C:/nginx/sites-enabled/old-app', line: 1, managed: false, legacy: true, used: false },
      ],
      duplicates: [{ file: 'C:/nginx/sites-enabled/old-app', line: 1, managed: false, legacy: true, used: false }],
    }],
  };

  const listCap = capture({ listConflicts: async () => conflicts });
  const listCode = await nginxCommand('conflicts', [], { flags: new Set(), deps: listCap.deps });
  const listOut = listCap.stdout();
  check('conflicts lists per-file used/legacy/duplicate details',
    listCode === 0
    && listOut.includes('Conflict: server_name app.example on port 443 — used: C:/nginx/conf.d/app.conf')
    && /used managed C:\/nginx\/conf\.d\/app\.conf:3/.test(listOut)
    && /duplicate legacy C:\/nginx\/sites-enabled\/old-app:1/.test(listOut),
    listOut.split('\n')[0]);

  const listJsonCap = capture({ listConflicts: async () => conflicts });
  const listJsonCode = await nginxCommand('conflicts', ['list'], {
    flags: new Set(['json']), deps: listJsonCap.deps,
  });
  const listJson = parseJson(listJsonCap.stdout());
  check('conflicts --json carries the conflict definitions',
    listJsonCode === 0 && listJson?.conflicts?.[0]?.name === 'app.example'
    && listJson?.conflicts?.[0]?.duplicates?.length === 1);

  let moveCalls = 0;
  const resolveRefuse = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    moveConflict: async () => { moveCalls += 1; return { ok: true, movedTo: 'x' }; },
  });
  const refuseCode = await nginxCommand('conflicts', ['resolve', 'app.example', 'C:/nginx/sites-enabled/old-app'], {
    flags: new Set(), deps: resolveRefuse.deps,
  });
  check('conflicts resolve without --confirm refuses and does not move',
    refuseCode === 1 && moveCalls === 0 && /needs confirmation/.test(resolveRefuse.stderr()));

  const moves = [];
  const resolveCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    recordLocalAction: () => {},
    moveConflict: async (args) => {
      moves.push(args);
      return {
        ok: true,
        movedTo: 'C:/nginx/conf/easy-devops-backup/2026-12-16/old-app',
        reloaded: true,
        warnings: ['[warn] something'],
      };
    },
  });
  const resolveCode = await nginxCommand('conflicts', ['resolve', 'app.example', 'C:/nginx/sites-enabled/old-app'], {
    flags: new Set(['confirm']), deps: resolveCap.deps,
  });
  check('conflicts resolve --confirm calls moveLegacyConflict and prints movedTo/reloaded',
    resolveCode === 0 && moves.length === 1 && moves[0].confirm === true
    && moves[0].name === 'app.example' && moves[0].file === 'C:/nginx/sites-enabled/old-app'
    && resolveCap.stdout().includes('Moved C:/nginx/sites-enabled/old-app to C:/nginx/conf/easy-devops-backup/2026-12-16/old-app and reloaded nginx')
    && resolveCap.stdout().includes('[warn] something'));

  const resolveJsonCap = capture({
    ensureConfigDirAccess: allowAccess,
    moveConflict: async () => ({
      ok: true,
      movedTo: 'C:/nginx/conf/easy-devops-backup/2026-12-16/old-app',
      reloaded: true,
      warnings: [],
    }),
    recordLocalAction: () => {},
  });
  const resolveJsonCode = await nginxCommand('conflicts', ['resolve', 'app.example', 'old-app'], {
    flags: new Set(['confirm', 'json']), deps: resolveJsonCap.deps,
  });
  const resolveJson = parseJson(resolveJsonCap.stdout());
  check('conflicts resolve --json includes movedTo and reloaded',
    resolveJsonCode === 0 && resolveJson?.ok === true && resolveJson?.reloaded === true
    && typeof resolveJson?.movedTo === 'string');

  const failCap = capture({
    ensureConfigDirAccess: allowAccess,
    moveConflict: async () => ({
      ok: false,
      code: 'used_definition',
      error: 'old-app is the definition nginx is using for app.example.',
      fix: 'Remove the name from the winning file instead.',
    }),
  });
  const failCode = await nginxCommand('conflicts', ['resolve', 'app.example', 'old-app'], {
    flags: new Set(['confirm', 'json']), deps: failCap.deps,
  });
  const failJson = parseJson(failCap.stdout());
  check('conflicts resolve failure reports the refusal code and error',
    failCode === 1 && failJson?.code === 'used_definition'
    && /definition nginx is using/.test(failJson?.error ?? ''));

  let promptQ = null;
  const promptMoves = [];
  const promptCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async (questions) => { promptQ = questions[0]; return { confirm: true }; },
    moveConflict: async (args) => { promptMoves.push(args); return { ok: true, movedTo: 'm', reloaded: true }; },
  });
  const promptCode = await nginxCommand('conflicts', ['resolve', 'app.example', 'old-app'], {
    flags: new Set(), deps: promptCap.deps,
  });
  check('conflicts resolve asks in a TTY and moves only after yes',
    promptCode === 0 && promptQ?.default === false && promptMoves.length === 1);
}

// ─── 5. reject-unknown results ──────────────────────────────────────────────

async function testRejectUnknownResults() {
  setGroup('5. reject-unknown applied / stopped / reload_failed');
  const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));

  const appliedResult = {
    ok: true,
    enabled: true,
    mode: 'reject_handshake',
    output: 'nginx: configuration file test is successful',
    saved: true,
    applied: true,
    reloaded: true,
    restored: false,
    pendingApply: null,
    warnings: ['[warn] duplicate name'],
  };
  const appliedCap = capture({
    ensureConfigDirAccess: allowAccess,
    enableCatchAll: async () => appliedResult,
    recordLocalAction: () => {},
  });
  const appliedCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(), deps: appliedCap.deps,
  });
  check('reject-unknown on applied prints Applied — nginx reloaded with mode',
    appliedCode === 0
    && appliedCap.stdout().includes('Reject unknown domains is on.')
    && appliedCap.stdout().includes('Applied — nginx reloaded (reject_handshake)'));

  const appliedJsonCap = capture({
    ensureConfigDirAccess: allowAccess,
    enableCatchAll: async () => appliedResult,
    recordLocalAction: () => {},
  });
  const appliedJsonCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(['json']), deps: appliedJsonCap.deps,
  });
  const appliedJson = parseJson(appliedJsonCap.stdout());
  check('reject-unknown --json includes output/reloaded/restored/applied/pendingApply/warnings',
    appliedJsonCode === 0 && appliedJson?.applied === true && appliedJson?.reloaded === true
    && appliedJson?.restored === false && appliedJson?.pendingApply === null
    && appliedJson?.output === appliedResult.output
    && appliedJson?.warnings?.[0] === '[warn] duplicate name',
    JSON.stringify(appliedJson));

  const stoppedResult = {
    ok: true,
    enabled: true,
    mode: 'reject_handshake',
    output: 'test ok',
    saved: true,
    applied: false,
    reloaded: false,
    pendingApply: { reason: 'nginx_stopped' },
    warnings: [],
  };
  const stoppedCap = capture({
    ensureConfigDirAccess: allowAccess,
    enableCatchAll: async () => stoppedResult,
    recordLocalAction: () => {},
  });
  const stoppedCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(), deps: stoppedCap.deps,
  });
  check('reject-unknown with nginx stopped prints Saved; nginx is not running… and exits 0',
    stoppedCode === 0
    && stoppedCap.stdout().includes('Saved; nginx is not running, it will use this when it starts.'));

  const stoppedJsonCap = capture({
    ensureConfigDirAccess: allowAccess,
    enableCatchAll: async () => stoppedResult,
    recordLocalAction: () => {},
  });
  const stoppedJsonCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(['json']), deps: stoppedJsonCap.deps,
  });
  const stoppedJson = parseJson(stoppedJsonCap.stdout());
  check('reject-unknown stopped --json keeps ok:true, applied:false and the pending reason',
    stoppedJsonCode === 0 && stoppedJson?.ok === true && stoppedJson?.applied === false
    && stoppedJson?.pendingApply?.reason === 'nginx_stopped');

  const failedResult = {
    ok: false,
    code: 'nginx_reload_failed',
    error: 'Access is denied: nginx is owned by OMAR, not the Easy DevOps service',
    output: 'OpenEvent(PIPE) failed (5: Access is denied)',
    restored: false,
    pendingApply: { reason: 'reload_failed' },
    fix: 'Turn on "nginx is managed by the service" and run ezz nginx owner-fix.',
  };
  const failedJsonCap = capture({
    ensureConfigDirAccess: allowAccess,
    enableCatchAll: async () => failedResult,
    recordLocalAction: () => {},
  });
  const failedJsonCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(['json']), deps: failedJsonCap.deps,
  });
  const failedJson = parseJson(failedJsonCap.stdout());
  check('reject-unknown reload failure exits 1 with exact error + pending fields in --json',
    failedJsonCode === 1 && failedJson?.ok === false && failedJson?.code === 'reload_failed'
    && failedJson?.saved === true && failedJson?.applied === false && failedJson?.reloaded === false
    && failedJson?.restored === false && failedJson?.pendingApply?.reason === 'reload_failed'
    && failedJson?.output === failedResult.output
    && /Saved, but nginx did not take it — reload failed: Access is denied/.test(failedJson?.error ?? '')
    && failedJson?.warnings?.length === 0,
    JSON.stringify(failedJson));

  const failedHumanCap = capture({
    ensureConfigDirAccess: allowAccess,
    enableCatchAll: async () => failedResult,
    recordLocalAction: () => {},
  });
  const failedHumanCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(), deps: failedHumanCap.deps,
  });
  const failedHumanOut = failedHumanCap.all();
  check('reject-unknown reload failure prints the exact error and pending note',
    failedHumanCode === 1
    && failedHumanOut.includes('Saved, but nginx did not take it — reload failed: Access is denied')
    && failedHumanOut.includes('Saved changes not applied yet — nginx has not reloaded them (reload_failed). Run: ezz nginx reload'));

  const offCap = capture({
    ensureConfigDirAccess: allowAccess,
    disableCatchAll: async () => ({
      ok: true, enabled: false, applied: true, reloaded: true, output: '', warnings: [],
    }),
    recordLocalAction: () => {},
  });
  const offCode = await nginxCommand('reject-unknown', ['off'], {
    flags: new Set(['yes']), deps: offCap.deps,
  });
  check('reject-unknown off applied prints Applied — nginx reloaded',
    offCode === 0 && offCap.stdout().includes('Reject unknown domains is off.')
    && offCap.stdout().includes('Applied — nginx reloaded'));

  const noFileCap = capture({
    ensureConfigDirAccess: allowAccess,
    disableCatchAll: async () => ({
      ok: true, removed: false, enabled: false, output: '', saved: true,
      applied: false, reloaded: false, pendingApply: null,
    }),
    recordLocalAction: () => {},
  });
  const noFileCode = await nginxCommand('reject-unknown', ['off'], {
    flags: new Set(['yes', 'json']), deps: noFileCap.deps,
  });
  const noFileJson = parseJson(noFileCap.stdout());
  check('reject-unknown off with no file does not claim nginx reloaded',
    noFileCode === 0 && noFileJson?.ok === true && noFileJson?.applied === false
    && noFileJson?.pendingApply === null);
}

// ─── 6. nginx control / test routing ────────────────────────────────────────

async function testNginxControl() {
  setGroup('6. nginx control and test routed through injected nginx-service');
  const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));

  let cleared = 0;
  const reloadCap = capture({
    ensureConfigDirAccess: allowAccess,
    reload: async () => ({ success: true, output: 'reloaded', warnings: ['[warn] r'] }),
    clearPendingApply: () => { cleared += 1; return true; },
    clearPending: () => { cleared += 1; return true; },
    recordLocalAction: () => {},
  });
  const reloadCode = await nginxCommand('reload', [], { flags: new Set(), deps: reloadCap.deps });
  check('nginx reload calls injected reload, prints Applied and lists warnings separately',
    reloadCode === 0 && cleared === 1
    && reloadCap.stdout().includes('Applied — nginx reloaded')
    && reloadCap.stdout().includes('nginx accepted the configuration with 1 warning:')
    && reloadCap.stdout().includes('[warn] r'));

  const deniedCap = capture({
    ensureConfigDirAccess: allowAccess,
    reload: async () => ({
      success: false,
      code: 'command_failed',
      output: 'nginx reload failed: Access is denied (OpenEvent). nginx is owned by OMAR, not the Easy DevOps service.',
      fix: 'turn on "nginx is managed by the service" (one-click owner fix, ezz nginx owner-fix)',
    }),
  });
  const deniedCode = await nginxCommand('reload', [], {
    flags: new Set(['json']), deps: deniedCap.deps,
  });
  const deniedJson = parseJson(deniedCap.stdout());
  check('nginx reload failure surfaces the access-denied cause and fix',
    deniedCode === 1 && deniedJson?.ok === false
    && /Access is denied/.test(deniedJson?.error ?? '')
    && /ezz nginx owner-fix/.test(deniedJson?.error ?? ''),
    JSON.stringify(deniedJson));

  const testWarnCap = capture({
    test: async () => ({
      success: true,
      output: 'nginx: configuration file nginx.conf test is successful',
      warnings: ['[warn] conflicting server name "a"', '[warn] second warning'],
    }),
  });
  const testWarnCode = await nginxCommand('test', [], { flags: new Set(), deps: testWarnCap.deps });
  check('nginx test with warnings exits 0 and lists them separately',
    testWarnCode === 0
    && testWarnCap.stdout().includes('nginx accepted the configuration with 2 warnings:')
    && testWarnCap.stdout().includes('[warn] conflicting server name "a"')
    && testWarnCap.stdout().includes('[warn] second warning'));

  const testWarnJsonCap = capture({
    test: async () => ({ success: true, output: 'ok', warnings: ['[warn] a'] }),
  });
  const testWarnJsonCode = await nginxCommand('test', [], {
    flags: new Set(['json']), deps: testWarnJsonCap.deps,
  });
  const testWarnJson = parseJson(testWarnJsonCap.stdout());
  check('nginx test --json carries warnings and success',
    testWarnJsonCode === 0 && testWarnJson?.ok === true && testWarnJson?.success === true
    && testWarnJson?.warnings?.[0] === '[warn] a');

  const testFailCap = capture({
    test: async () => ({ success: false, output: 'nginx: [emerg] unknown directive', warnings: [] }),
  });
  const testFailCode = await nginxCommand('test', [], { flags: new Set(), deps: testFailCap.deps });
  check('nginx test failure exits 1 with the output',
    testFailCode === 1 && testFailCap.stderr().includes('nginx: [emerg] unknown directive'));

  const actions = [];
  const controlDeps = {
    ensureConfigDirAccess: allowAccess,
    start: async () => { actions.push('start'); return { success: true, output: '' }; },
    stop: async () => { actions.push('stop'); return { success: true, output: '' }; },
    restart: async () => { actions.push('restart'); return { success: true, output: '' }; },
    recordLocalAction: () => {},
  };
  const startCap = capture(controlDeps);
  const startCode = await nginxCommand('start', [], { flags: new Set(), deps: startCap.deps });
  const restartCap = capture(controlDeps);
  const restartCode = await nginxCommand('restart', [], { flags: new Set(), deps: restartCap.deps });
  const stopCap = capture(controlDeps);
  const stopCode = await nginxCommand('stop', [], { flags: new Set(['yes']), deps: stopCap.deps });
  check('nginx start/restart/stop use the injected service functions and print Applied lines',
    startCode === 0 && restartCode === 0 && stopCode === 0
    && startCap.stdout().includes('Applied — nginx started')
    && restartCap.stdout().includes('Applied — nginx restarted')
    && stopCap.stdout().includes('Applied — nginx stopped')
    && actions.join(',') === 'start,restart,stop');

  const nginxSource = fs.readFileSync(path.join(ROOT, 'src/cli/commands/nginx.js'), 'utf8');
  check('nginx command module keeps no direct platform nginx commands',
    !/core\/platform\.js/.test(nginxSource)
    && !/nginxReloadCmd|nginxTestCmd|nginxServiceReloadCmd|taskkill/.test(nginxSource));
}

// ─── 7. domains ─────────────────────────────────────────────────────────────

function addAnswers(ssl = false, certPath = '', keyPath = '') {
  return (questions) => {
    const values = {};
    for (const q of questions) {
      switch (q.name) {
        case 'name': values.name = 'add.example'; break;
        case 'backendHost': values.backendHost = '127.0.0.1'; break;
        case 'port': values.port = 3000; break;
        case 'upstreamType': values.upstreamType = 'http'; break;
        case 'www': values.www = false; break;
        case 'behindCloudflare': values.behindCloudflare = false; break;
        case 'sslEnabled': values.sslEnabled = ssl; break;
        case 'certPath': values.certPath = certPath; break;
        case 'keyPath': values.keyPath = keyPath; break;
        case 'redirect': values.redirect = true; break;
        case 'hsts': values.hsts = false; break;
        default: break;
      }
    }
    return values;
  };
}

function editAnswers({ ssl = false, certPath = 'C:\\new\\cert.pem', keyPath = 'C:\\new\\key.pem', port = 4000 } = {}) {
  return (questions) => {
    const values = {};
    for (const q of questions) {
      switch (q.name) {
        case 'backendHost': values.backendHost = '127.0.0.1'; break;
        case 'port': values.port = port; break;
        case 'upstreamType': values.upstreamType = 'http'; break;
        case 'www': values.www = false; break;
        case 'behindCloudflare': values.behindCloudflare = false; break;
        case 'sslEnabled': values.sslEnabled = ssl; break;
        case 'certPath': values.certPath = certPath; break;
        case 'keyPath': values.keyPath = keyPath; break;
        case 'redirect': values.redirect = true; break;
        case 'hsts': values.hsts = false; break;
        default: break;
      }
    }
    return values;
  };
}

async function testDomains() {
  setGroup('7. domains apply results, rewrite, list warnings, toggle/delete');
  const { domainsCommand } = await import(srcUrl('cli/commands/domains.js'));

  const addBase = {
    ensureConfigDirAccess: allowAccess,
    findDomain: () => undefined,
    missingCertFiles: async () => null,
    withCertificateLifecycleLock: async (fn) => fn(),
    getDomains: () => [],
    saveDomains: () => {},
    nginxDomainError: () => null,
    recordLocalAction: () => {},
  };

  const addWrites = [];
  const addAppliedCap = capture({
    ...addBase,
    prompt: addAnswers(false),
    writeConfWithTest: async (domain, opts) => {
      addWrites.push({ domain, opts });
      return {
        ok: true, applied: true, saved: true, reloaded: true, pendingApply: null,
        warnings: [], backupId: 'bk-add', confPath: '/tmp/add.example.conf',
      };
    },
  });
  const addAppliedCode = await domainsCommand('add', ['add.example'], {
    flags: new Set(), deps: addAppliedCap.deps,
  });
  check('domains add success prints Applied — nginx reloaded and the backup line',
    addAppliedCode === 0
    && addAppliedCap.stdout().includes('Added domain "add.example". Applied — nginx reloaded')
    && addAppliedCap.stdout().includes('Backup: bk-add'));

  let savedAfterStop = null;
  const addStoppedCap = capture({
    ...addBase,
    prompt: addAnswers(false),
    getDomains: () => [],
    saveDomains: (list) => { savedAfterStop = list; },
    writeConfWithTest: async () => ({
      ok: true, saved: true, applied: false, reloaded: false, nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' }, warnings: [], backupId: 'bk-stop',
      message: 'Saved; nginx is not running, it will use this when it starts',
    }),
  });
  const addStoppedCode = await domainsCommand('add', ['add.example'], {
    flags: new Set(), deps: addStoppedCap.deps,
  });
  check('domains add with nginx stopped saves and prints Saved; nginx is not running… (exit 0)',
    addStoppedCode === 0
    && addStoppedCap.stdout().includes('Saved; nginx is not running, it will use this when it starts.')
    && Array.isArray(savedAfterStop) && savedAfterStop.length === 1);

  let savedAfterReloadFail = null;
  const addReloadFailCap = capture({
    ...addBase,
    prompt: addAnswers(false),
    saveDomains: (list) => { savedAfterReloadFail = list; },
    writeConfWithTest: async () => ({
      ok: false, code: 'reload_failed', saved: true, applied: false, reloaded: false,
      pendingApply: { reason: 'reload_failed' }, restored: false,
      output: 'Access is denied',
      error: 'Saved, but nginx did not take it — reload failed: Access is denied (ezz nginx owner-fix)',
      warnings: ['[warn] w'],
    }),
  });
  const addReloadFailCode = await domainsCommand('add', ['add.example'], {
    flags: new Set(['json']), deps: addReloadFailCap.deps,
  });
  const addReloadFailJson = parseJson(addReloadFailCap.stdout());
  check('domains add reload_failed exits 1 with saved:true, applied:false, pendingApply and error',
    addReloadFailCode === 1 && addReloadFailJson?.ok === false
    && addReloadFailJson?.code === 'reload_failed'
    && addReloadFailJson?.saved === true && addReloadFailJson?.applied === false
    && addReloadFailJson?.pendingApply?.reason === 'reload_failed'
    && /Saved, but nginx did not take it — reload failed:/.test(addReloadFailJson?.error ?? '')
    && savedAfterReloadFail === null,
    JSON.stringify(addReloadFailJson));

  const addTestFailCap = capture({
    ...addBase,
    prompt: addAnswers(false),
    writeConfWithTest: async () => ({
      ok: false,
      error: 'nginx -t failed: nginx rejected the configuration in /tmp/add.example.conf. nginx output: [emerg]',
      restored: true,
      saved: false, applied: false, reloaded: false, warnings: [], output: '[emerg]',
    }),
  });
  const addTestFailCode = await domainsCommand('add', ['add.example'], {
    flags: new Set(), deps: addTestFailCap.deps,
  });
  check('domains add nginx -t failure prints the error and (previous config restored)',
    addTestFailCode === 1
    && addTestFailCap.stderr().includes('nginx -t failed:')
    && addTestFailCap.stderr().includes('(previous config restored)'));

  const addTestFailJsonCap = capture({
    ...addBase,
    prompt: addAnswers(false),
    writeConfWithTest: async () => ({
      ok: false,
      error: 'nginx -t failed: nginx rejected the configuration',
      restored: true,
      saved: false, applied: false, reloaded: false, warnings: [],
    }),
  });
  const addTestFailJsonCode = await domainsCommand('add', ['add.example'], {
    flags: new Set(['json']), deps: addTestFailJsonCap.deps,
  });
  const addTestFailJson = parseJson(addTestFailJsonCap.stdout());
  check('domains add test failure --json has ok:false, error and restored:true',
    addTestFailJsonCode === 1 && addTestFailJson?.ok === false
    && addTestFailJson?.restored === true
    && /^nginx -t failed:/.test(addTestFailJson?.error ?? ''));

  // Edit: applied, normalization of backslash cert paths, reload_failed.
  const editExisting = {
    name: 'edit.example', enabled: true, backendHost: '127.0.0.1', port: 3000, upstreamType: 'http',
    ssl: { enabled: true, certPath: 'C:\\old\\cert.pem', keyPath: 'C:\\old\\key.pem', redirect: true, hsts: false },
  };
  const editSaved = [];
  const editDomainSeen = [];
  const editCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    nginxDomainError: () => null,
    findDomain: () => editExisting,
    missingCertFiles: async () => null,
    withCertificateLifecycleLock: async (fn) => fn(),
    getDomains: () => [{ ...editExisting }],
    saveDomains: (list) => { editSaved.push(...list); },
    prompt: editAnswers({ ssl: true, certPath: 'C:\\new\\cert.pem', keyPath: 'C:\\new\\key.pem' }),
    writeConfWithTest: async (domain) => {
      editDomainSeen.push(domain);
      return {
        ok: true, applied: true, saved: true, reloaded: true, pendingApply: null,
        warnings: [], backupId: 'bk-edit', confPath: '/tmp/edit.example.conf',
      };
    },
    recordLocalAction: () => {},
  });
  const editCode = await domainsCommand('edit', ['edit.example'], {
    flags: new Set(), deps: editCap.deps,
  });
  check('domains edit success prints Applied — nginx reloaded',
    editCode === 0 && editCap.stdout().includes('Updated domain "edit.example". Applied — nginx reloaded'));
  check('domains edit normalizes backslash cert paths before saving and writing',
    editDomainSeen.length === 1
    && editDomainSeen[0].ssl.certPath === 'C:/new/cert.pem'
    && editDomainSeen[0].ssl.keyPath === 'C:/new/key.pem'
    && editSaved[0]?.ssl?.certPath === 'C:/new/cert.pem'
    && editSaved[0]?.ssl?.keyPath === 'C:/new/key.pem',
    JSON.stringify(editSaved[0]?.ssl));

  const editReloadCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    nginxDomainError: () => null,
    findDomain: () => ({ ...editExisting, ssl: { enabled: false } }),
    missingCertFiles: async () => null,
    withCertificateLifecycleLock: async (fn) => fn(),
    getDomains: () => [],
    saveDomains: () => {},
    prompt: editAnswers({ ssl: false }),
    writeConfWithTest: async () => ({
      ok: false, code: 'reload_failed', saved: true, applied: false, reloaded: false,
      pendingApply: { reason: 'reload_failed' },
      error: 'Saved, but nginx did not take it — reload failed: Access is denied',
      output: 'Access is denied', restored: false, warnings: [],
    }),
  });
  const editReloadCode = await domainsCommand('edit', ['edit.example'], {
    flags: new Set(['json']), deps: editReloadCap.deps,
  });
  const editReloadJson = parseJson(editReloadCap.stdout());
  check('domains edit reload_failed exits 1 with saved:true and pendingApply in --json',
    editReloadCode === 1 && editReloadJson?.code === 'reload_failed'
    && editReloadJson?.saved === true && editReloadJson?.applied === false
    && editReloadJson?.pendingApply?.reason === 'reload_failed');

  // Rewrite.
  const rewriteCalls = [];
  const rewriteCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    recordLocalAction: () => {},
    rewriteDomainConfig: async (name, options) => {
      rewriteCalls.push({ name, options });
      return {
        ok: true, applied: true, saved: true, reloaded: true, pendingApply: null,
        backupId: 'bk-rewrite', confPath: '/tmp/rewrite.example.conf',
        warnings: [], diff: '--- a\n+++ b',
      };
    },
  });
  const rewriteCode = await domainsCommand('rewrite', ['rewrite.example'], {
    flags: new Set(), deps: rewriteCap.deps,
  });
  check('domains rewrite success calls rewriteDomainConfig and prints Applied — nginx reloaded',
    rewriteCode === 0 && rewriteCalls.length === 1
    && rewriteCalls[0].name === 'rewrite.example' && rewriteCalls[0].options.overwrite === false
    && rewriteCap.stdout().includes('Rewrote domain "rewrite.example" from settings. Applied — nginx reloaded')
    && rewriteCap.stdout().includes('Backup: bk-rewrite'));

  const handError = Object.assign(
    new Error('The nginx config for hand.example was edited by hand. Save with overwrite: true (the manual version is backed up first).'),
    { code: 'hand_edited' },
  );
  const handCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    rewriteDomainConfig: async () => { throw handError; },
  });
  const handCode = await domainsCommand('rewrite', ['hand.example'], {
    flags: new Set(['json']), deps: handCap.deps,
  });
  const handJson = parseJson(handCap.stdout());
  check('domains rewrite on a hand-edited file refuses and tells the user to pass --overwrite',
    handCode === 1 && handJson?.code === 'hand_edited'
    && /--overwrite/.test(handJson?.error ?? '')
    && /backup/i.test(handJson?.error ?? ''),
    JSON.stringify(handJson));

  const owCalls = [];
  const owCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    recordLocalAction: () => {},
    rewriteDomainConfig: async (name, options) => {
      owCalls.push(options);
      return {
        ok: true, applied: true, saved: true, reloaded: true, pendingApply: null,
        backupId: 'bk-manual', warnings: [], diff: '--- a\n+++ b',
      };
    },
  });
  const owCode = await domainsCommand('rewrite', ['hand.example'], {
    flags: new Set(['overwrite', 'json']), deps: owCap.deps,
  });
  const owJson = parseJson(owCap.stdout());
  check('domains rewrite --overwrite passes overwrite:true and reports the backup',
    owCode === 0 && owJson?.ok === true && owJson?.backupId === 'bk-manual'
    && owCalls.length === 1 && owCalls[0].overwrite === true);

  const rewriteStopCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    recordLocalAction: () => {},
    rewriteDomainConfig: async () => ({
      ok: true, saved: true, applied: false, reloaded: false,
      pendingApply: { reason: 'nginx_stopped' }, warnings: [],
    }),
  });
  const rewriteStopCode = await domainsCommand('rewrite', ['rewrite.example'], {
    flags: new Set(), deps: rewriteStopCap.deps,
  });
  check('domains rewrite with nginx stopped prints Saved; nginx is not running…',
    rewriteStopCode === 0
    && rewriteStopCap.stdout().includes('Saved; nginx is not running, it will use this when it starts.'));

  // List: file-based sslPathWarning + matchesSettings hint.
  const forwardDomain = {
    name: 'forward.example', enabled: true, port: 3000, backendHost: '127.0.0.1', upstreamType: 'http',
    ssl: { enabled: true, certPath: 'C:\\ssl\\forward\\fullchain.pem', keyPath: 'C:\\ssl\\forward\\privkey.pem' },
  };
  const backDomain = {
    name: 'back.example', enabled: true, port: 3000, backendHost: '127.0.0.1', upstreamType: 'http',
    ssl: { enabled: true, certPath: 'C:/ssl/back/fullchain.pem', keyPath: 'C:/ssl/back/privkey.pem' },
  };
  const listDeps = {
    getDomains: () => [forwardDomain, backDomain],
    getCertExpiry: async () => null,
    // Simulates the real nginx file: settings backslashes do NOT trigger it.
    domainConfHasBackslashPaths: async (domain) => domain.name === 'back.example',
    confStatusForDomain: (domain) => ({
      matchesSettings: domain.name !== 'back.example',
      matches: domain.name === 'back.example' ? 'out-of-step' : 'ok',
    }),
  };
  const listJsonCap = capture(listDeps);
  const listJsonCode = await domainsCommand('list', [], {
    flags: new Set(['json']), deps: listJsonCap.deps,
  });
  const listJson = parseJson(listJsonCap.stdout());
  const forwardJson = listJson?.domains?.find((entry) => entry.name === 'forward.example');
  const backJson = listJson?.domains?.find((entry) => entry.name === 'back.example');
  check('domains list --json sslPathWarning comes from the real file, not settings',
    listJsonCode === 0 && forwardJson?.sslPathWarning === false && backJson?.sslPathWarning === true,
    JSON.stringify({ forward: forwardJson?.sslPathWarning, back: backJson?.sslPathWarning }));
  check('domains list --json carries matchesSettings',
    forwardJson?.matchesSettings === true && backJson?.matchesSettings === false);

  const listHumanCap = capture(listDeps);
  const listHumanCode = await domainsCommand('list', [], { flags: new Set(), deps: listHumanCap.deps });
  const listHuman = listHumanCap.stdout();
  check('domains list shows the out-of-step hint with ezz domains rewrite <name>',
    listHumanCode === 0
    && listHuman.includes('nginx file does not match settings — ezz domains rewrite back.example'));
  check('domains list does not warn for backslash settings when the file has forward slashes',
    !listHuman.split('\n').some((line) => line.includes('forward.example') && /backslash/i.test(line)));

  // Toggle: reload_failed + stopped.
  const toggleBase = {
    ensureConfigDirAccess: allowAccess,
    findDomain: () => ({ name: 't.example', enabled: true, configFile: '/tmp/t.example.conf' }),
  };
  const toggleReloadCap = capture({
    ...toggleBase,
    handleHubDomainCommand: async () => ({
      ok: true, action: 'toggle', domain: 't.example', enabled: false,
      saved: true, applied: false, reloaded: false, code: 'reload_failed',
      error: 'Saved, but nginx did not take it — reload failed: Access is denied',
      pendingApply: { reason: 'reload_failed' }, warnings: [],
    }),
  });
  const toggleReloadCode = await domainsCommand('disable', ['t.example'], {
    flags: new Set(['json']), deps: toggleReloadCap.deps,
  });
  const toggleReloadJson = parseJson(toggleReloadCap.stdout());
  check('domains disable reload_failed exits 1 and reports the pending state',
    toggleReloadCode === 1 && toggleReloadJson?.code === 'reload_failed'
    && toggleReloadJson?.saved === true && toggleReloadJson?.applied === false
    && toggleReloadJson?.pendingApply?.reason === 'reload_failed'
    && /Saved, but nginx did not take it — reload failed:/.test(toggleReloadJson?.error ?? ''),
    JSON.stringify(toggleReloadJson));

  const toggleStopCap = capture({
    ...toggleBase,
    handleHubDomainCommand: async () => ({
      ok: true, action: 'toggle', domain: 't.example', enabled: false,
      saved: true, applied: false, reloaded: false,
      pendingApply: { reason: 'nginx_stopped' }, warnings: [],
    }),
  });
  const toggleStopCode = await domainsCommand('disable', ['t.example'], {
    flags: new Set(), deps: toggleStopCap.deps,
  });
  check('domains disable with nginx stopped prints Saved; nginx is not running… and exits 0',
    toggleStopCode === 0
    && toggleStopCap.stdout().includes('Saved; nginx is not running, it will use this when it starts.'));

  // Delete.
  const deleteBase = {
    ensureConfigDirAccess: allowAccess,
    findDomain: () => ({ name: 'd.example', configFile: '/tmp/d.example.conf' }),
  };
  const deleteLog = [];
  const deleteReloadCap = capture({
    ...deleteBase,
    recordLocalAction: (entry) => deleteLog.push(entry),
    handleHubDomainCommand: async () => ({
      ok: true, action: 'delete', domain: 'd.example', deleted: 'd.example',
      saved: true, applied: false, reloaded: false, code: 'reload_failed',
      error: 'Saved, but nginx did not take it — reload failed: Access is denied',
      pendingApply: { reason: 'reload_failed' }, warnings: [],
    }),
  });
  const deleteReloadCode = await domainsCommand('delete', ['d.example'], {
    flags: new Set(['yes', 'json']), deps: deleteReloadCap.deps,
  });
  const deleteReloadJson = parseJson(deleteReloadCap.stdout());
  check('domains delete reload_failed exits 1 with saved:true, applied:false and pendingApply',
    deleteReloadCode === 1 && deleteReloadJson?.ok === false
    && deleteReloadJson?.code === 'reload_failed'
    && deleteReloadJson?.saved === true && deleteReloadJson?.applied === false
    && deleteReloadJson?.pendingApply?.reason === 'reload_failed',
    JSON.stringify(deleteReloadJson));

  const deleteHumanCap = capture({
    ...deleteBase,
    handleHubDomainCommand: async () => ({
      ok: true, action: 'delete', domain: 'd.example', deleted: 'd.example',
      saved: true, applied: true, reloaded: true, pendingApply: null, warnings: [],
    }),
  });
  const deleteHumanCode = await domainsCommand('delete', ['d.example'], {
    flags: new Set(['yes']), deps: deleteHumanCap.deps,
  });
  check('domains delete success prints Applied — nginx reloaded',
    deleteHumanCode === 0
    && deleteHumanCap.stdout().includes('Domain "d.example" deleted. Applied — nginx reloaded'));

  // Static manager rules.
  const managerSource = fs.readFileSync(path.join(ROOT, 'src/cli/managers/domain-manager.js'), 'utf8');
  check('domain-manager no longer warns from stored settings (no findBackslashCertPaths)',
    !/findBackslashCertPaths/.test(managerSource) && !/backslash certificate paths/.test(managerSource));
  check('domain-manager routes delete/toggle through apply semantics, not raw unlink/reload',
    !/reloadNginxAfterChange/.test(managerSource)
    && !/nginxReloadCmd|nginxTestCmd/.test(managerSource)
    && !/fs\.unlink|unlink\(/.test(managerSource)
    && /handleHubDomainCommand/.test(managerSource)
    && /normalizeDomainCertPaths/.test(managerSource));
}

// ─── 8. ssl ─────────────────────────────────────────────────────────────────

async function testSsl() {
  setGroup('8. ssl list reasons, unmanaged, take-over, renew, delete');
  const { sslCommand } = await import(srcUrl('cli/commands/ssl.js'));

  const stored = nowPlusDays(40);
  const servedDate = nowPlusDays(10);
  const unmanagedEntry = {
    certFile: 'C:/certbot/live/a/fullchain.pem',
    keyFile: 'C:/certbot/live/a/privkey.pem',
    names: ['a.example'],
    notAfter: nowPlusDays(3),
    daysLeft: 3,
    expired: false,
    nearExpiry: true,
    usedBy: ['C:/nginx/conf.d/a.conf'],
  };
  const servedDeps = {
    listAllCerts: async () => [
      { domain: 'no-https.example', expiry: stored, daysLeft: 40, status: 'valid' },
      { domain: 'other.example', expiry: stored, daysLeft: 40, status: 'valid' },
      { domain: 'fp.example', expiry: stored, daysLeft: 40, status: 'valid' },
    ],
    describeCertificate: async (domain) => {
      if (domain === 'no-https.example') {
        return {
          served: {
            notAfter: servedDate, fingerprintMatches: false,
            reason: 'no-https-server-block', servingFile: 'C:/nginx/conf.d/other.conf',
          },
        };
      }
      if (domain === 'other.example') {
        return {
          served: {
            notAfter: servedDate, fingerprintMatches: false,
            reason: 'other-file-serves', servingFile: 'C:/nginx/conf.d/old.conf',
          },
        };
      }
      return {
        served: {
          notAfter: servedDate, fingerprintMatches: false,
          reason: 'fingerprint-differs', servingFile: 'C:/nginx/conf.d/fp.example.conf',
        },
      };
    },
    failingRenewals: () => [],
    getAutoRenewState: () => ({}),
    listUnmanagedCertificates: async () => [unmanagedEntry],
  };
  const listHumanCap = capture(servedDeps);
  const listHumanCode = await sslCommand('list', [], { flags: new Set(), deps: listHumanCap.deps });
  const listHuman = listHumanCap.stdout();
  check('ssl list shows no-https-server-block reason with the serving file',
    listHumanCode === 0
    && listHuman.includes('no HTTPS server block for this domain; another file\'s certificate is served (C:/nginx/conf.d/other.conf)'));
  check('ssl list shows other-file-serves and fingerprint-differs reasons',
    listHuman.includes('another file\'s certificate is served (C:/nginx/conf.d/old.conf)')
    && listHuman.includes('the served certificate differs from the certificate on disk (fingerprint differs)'));
  check('ssl list marks the unmanaged certificate count and near-expiry warning',
    listHuman.includes('UNMANAGED CERTIFICATES: 1')
    && listHuman.includes('C:/certbot/live/a/fullchain.pem')
    && listHuman.includes('expires soon'));

  const listJsonCap = capture(servedDeps);
  const listJsonCode = await sslCommand('list', [], { flags: new Set(['json']), deps: listJsonCap.deps });
  const listJson = parseJson(listJsonCap.stdout());
  check('ssl list --json carries servedReasonText and unmanaged',
    listJsonCode === 0
    && listJson?.certificates?.[0]?.servedReason === 'no-https-server-block'
    && /another file's certificate is served/.test(listJson?.certificates?.[0]?.servedReasonText ?? '')
    && listJson?.unmanaged?.length === 1 && listJson?.unmanagedCount === 1,
    JSON.stringify({ reason: listJson?.certificates?.[0]?.servedReason, unmanaged: listJson?.unmanagedCount }));

  // ssl unmanaged.
  const unmanagedList = [
    {
      certFile: 'C:/certbot/live/old/fullchain.pem',
      names: ['old.example'],
      notAfter: nowPlusDays(-5),
      daysLeft: -5,
      expired: true,
      nearExpiry: false,
      usedBy: ['C:/nginx/conf.d/old.conf'],
    },
    {
      certFile: 'C:/certbot/live/soon/fullchain.pem',
      names: ['soon.example', 'www.soon.example'],
      notAfter: nowPlusDays(4),
      daysLeft: 4,
      expired: false,
      nearExpiry: true,
      usedBy: ['C:/nginx/conf.d/soon.conf'],
    },
  ];
  const unmanagedCap = capture({ listUnmanagedCertificates: async () => unmanagedList });
  const unmanagedCode = await sslCommand('unmanaged', [], { flags: new Set(), deps: unmanagedCap.deps });
  const unmanagedOut = unmanagedCap.stdout();
  check('ssl unmanaged exits 0 and lists certFile, names, expiry, days, used-by count and warnings',
    unmanagedCode === 0
    && unmanagedOut.includes('C:/certbot/live/old/fullchain.pem')
    && unmanagedOut.includes('old.example')
    && unmanagedOut.includes('old.example')
    && unmanagedOut.includes('EXPIRED')
    && unmanagedOut.includes('expires soon')
    && unmanagedOut.includes('used by: 1 file'),
    unmanagedOut.split('\n')[1]);

  const unmanagedJsonCap = capture({ listUnmanagedCertificates: async () => unmanagedList });
  const unmanagedJsonCode = await sslCommand('unmanaged', [], {
    flags: new Set(['json']), deps: unmanagedJsonCap.deps,
  });
  const unmanagedJson = parseJson(unmanagedJsonCap.stdout());
  check('ssl unmanaged --json is {ok, certificates} and exits 0 with warnings',
    unmanagedJsonCode === 0 && unmanagedJson?.ok === true
    && Array.isArray(unmanagedJson?.certificates) && unmanagedJson.certificates.length === 2
    && unmanagedJson.certificates[0].expired === true);

  // ssl take-over.
  const takeoverEntries = [{
    certFile: 'C:/certbot/live/take/fullchain.pem',
    names: ['take.example'],
    notAfter: nowPlusDays(20), daysLeft: 20, expired: false, nearExpiry: false,
    usedBy: ['C:/nginx/conf.d/take.conf'],
  }];
  let takeCalls = 0;
  const takeoverRefuse = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    listUnmanagedCertificates: async () => takeoverEntries,
    takeOverUnmanagedCertificate: async () => { takeCalls += 1; return { ok: true }; },
  });
  const refuseCode = await sslCommand('take-over', ['take.example'], {
    flags: new Set(), deps: takeoverRefuse.deps,
  });
  check('ssl take-over without --confirm refuses and calls nothing',
    refuseCode === 1 && takeCalls === 0 && /needs confirmation/.test(takeoverRefuse.stderr()));

  let yesTakePrompted = false;
  let yesTakeCalls = 0;
  const takeoverYes = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async () => { yesTakePrompted = true; return { confirm: false }; },
    listUnmanagedCertificates: async () => takeoverEntries,
    takeOverUnmanagedCertificate: async () => { yesTakeCalls += 1; return { ok: true }; },
  });
  const yesTakeCode = await sslCommand('take-over', ['take.example'], {
    flags: new Set(['yes']), deps: takeoverYes.deps,
  });
  check('--yes does not imply ssl take-over confirmation (the prompt still runs)',
    yesTakeCode === 1 && yesTakeCalls === 0 && yesTakePrompted === true);

  const takeArgs = [];
  const takeoverCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: false,
    recordLocalAction: () => {},
    listUnmanagedCertificates: async () => takeoverEntries,
    takeOverUnmanagedCertificate: async (args) => {
      takeArgs.push(args);
      return {
        ok: true,
        domain: 'take.example',
        certFile: 'C:/nginx/conf.d/take.conf',
        managedCertPath: 'C:/ssl/take.example/fullchain.pem',
        keyPath: 'C:/ssl/take.example/privkey.pem',
        backupId: 'bk-take',
        reloaded: true,
      };
    },
  });
  const takeCode = await sslCommand('take-over', ['take.example'], {
    flags: new Set(['confirm']), deps: takeoverCap.deps,
  });
  check('ssl take-over resolves a domain to its using config file and prints the managed path',
    takeCode === 0 && takeArgs.length === 1
    && takeArgs[0].file === 'C:/nginx/conf.d/take.conf'
    && takeArgs[0].domain === 'take.example'
    && takeArgs[0].confirm === true
    && takeoverCap.stdout().includes('C:/ssl/take.example/fullchain.pem')
    && takeoverCap.stdout().includes('(nginx reloaded)'));

  const fileArgs = [];
  const takeoverFileCap = capture({
    ensureConfigDirAccess: allowAccess,
    listUnmanagedCertificates: async () => takeoverEntries,
    takeOverUnmanagedCertificate: async (args) => {
      fileArgs.push(args);
      return { ok: true, domain: 'other.example', certFile: args.file, managedCertPath: 'C:/ssl/other/fullchain.pem', reloaded: true };
    },
    recordLocalAction: () => {},
  });
  const takeoverFileCode = await sslCommand('take-over', ['C:/nginx/conf.d/take.conf'], {
    flags: new Set(['confirm', 'json']),
    options: { domain: 'other.example' },
    deps: takeoverFileCap.deps,
  });
  const takeoverFileJson = parseJson(takeoverFileCap.stdout());
  check('ssl take-over accepts a file path with --domain and supports --json',
    takeoverFileCode === 0 && fileArgs[0].file === 'C:/nginx/conf.d/take.conf'
    && fileArgs[0].domain === 'other.example'
    && takeoverFileJson?.ok === true && takeoverFileJson?.reloaded === true);

  let promptQ = null;
  const promptTakeCalls = [];
  const takeoverPromptCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async (questions) => { promptQ = questions[0]; return { confirm: true }; },
    listUnmanagedCertificates: async () => takeoverEntries,
    takeOverUnmanagedCertificate: async (args) => { promptTakeCalls.push(args); return { ok: true, domain: 'take.example', managedCertPath: 'm', reloaded: true }; },
    recordLocalAction: () => {},
  });
  const takeoverPromptCode = await sslCommand('take-over', ['take.example'], {
    flags: new Set(), deps: takeoverPromptCap.deps,
  });
  check('ssl take-over asks with default No and proceeds after yes',
    takeoverPromptCode === 0 && promptQ?.default === false && promptTakeCalls.length === 1);

  const takeoverFailCap = capture({
    ensureConfigDirAccess: allowAccess,
    listUnmanagedCertificates: async () => takeoverEntries,
    takeOverUnmanagedCertificate: async () => ({
      ok: false,
      code: 'issue_failed',
      domain: 'take.example',
      error: 'Certificate issuance failed: DNS not ready',
      fix: 'Fix DNS and try again.',
      restored: false,
    }),
  });
  const takeoverFailCode = await sslCommand('take-over', ['take.example'], {
    flags: new Set(['confirm', 'json']), deps: takeoverFailCap.deps,
  });
  const takeoverFailJson = parseJson(takeoverFailCap.stdout());
  check('ssl take-over failure exits 1 with code, error and fix',
    takeoverFailCode === 1 && takeoverFailJson?.ok === false
    && takeoverFailJson?.code === 'issue_failed'
    && /DNS not ready/.test(takeoverFailJson?.error ?? '')
    && takeoverFailJson?.fix === 'Fix DNS and try again.');

  // renew unused.
  const unusedMessage = 'not used: SSL is off for this domain (or no file uses it)';
  const renewUnusedDeps = {
    ensureConfigDirAccess: allowAccess,
    loadConfig: () => ({ acmeEmail: 'ops@example.com' }),
    listAllCerts: async () => [{ domain: 'unused.example', daysLeft: 5 }],
    renewCertificate: async () => ({
      success: false,
      skipped: 'unused',
      notUsed: true,
      message: unusedMessage,
      error: null,
    }),
  };
  const renewUnusedJsonCap = capture(renewUnusedDeps);
  const renewUnusedJsonCode = await sslCommand('renew', ['unused.example'], {
    flags: new Set(['json']), deps: renewUnusedJsonCap.deps,
  });
  const renewUnusedJson = parseJson(renewUnusedJsonCap.stdout());
  check('ssl renew unused exits 0 with skipped:unused, notUsed:true and the exact message',
    renewUnusedJsonCode === 0 && renewUnusedJson?.ok === true
    && renewUnusedJson?.skipped === 'unused' && renewUnusedJson?.notUsed === true
    && renewUnusedJson?.message === unusedMessage,
    JSON.stringify(renewUnusedJson));

  const renewUnusedHumanCap = capture(renewUnusedDeps);
  const renewUnusedHumanCode = await sslCommand('renew', ['unused.example'], {
    flags: new Set(), deps: renewUnusedHumanCap.deps,
  });
  check('ssl renew unused human output prints the exact message and exit 0',
    renewUnusedHumanCode === 0 && renewUnusedHumanCap.stdout().includes(unusedMessage));

  const renewAllUnusedCap = capture(renewUnusedDeps);
  const renewAllUnusedCode = await sslCommand('renew', [], {
    flags: new Set(['all', 'json']), deps: renewAllUnusedCap.deps,
  });
  const renewAllUnusedJson = parseJson(renewAllUnusedCap.stdout());
  check('ssl renew --all treats an unused certificate as a note, not a failure',
    renewAllUnusedCode === 0 && renewAllUnusedJson?.ok === true
    && renewAllUnusedJson?.results?.[0]?.notUsed === true
    && renewAllUnusedJson?.results?.[0]?.message === unusedMessage);

  const renewFailCap = capture({
    ensureConfigDirAccess: allowAccess,
    loadConfig: () => ({ acmeEmail: 'ops@example.com' }),
    listAllCerts: async () => [{ domain: 'fail.example', daysLeft: 5 }],
    renewCertificate: async () => ({
      success: false,
      error: {
        step: 'served certificate',
        cause: 'nginx reload failed: Access is denied (nginx is owned by OMAR, not the Easy DevOps service)',
        fix: 'Run ezz nginx owner-fix from an Administrator PowerShell.',
      },
    }),
  });
  const renewFailCode = await sslCommand('renew', ['fail.example'], {
    flags: new Set(['json']), deps: renewFailCap.deps,
  });
  const renewFailJson = parseJson(renewFailCap.stdout());
  check('ssl renew failure exits 1 and carries the exact access-denied cause and fix',
    renewFailCode === 1 && renewFailJson?.ok === false
    && /Access is denied/.test(renewFailJson?.error ?? '')
    && /ezz nginx owner-fix/.test(renewFailJson?.fix ?? ''),
    JSON.stringify(renewFailJson));

  // delete / replace / remove-https apply fields.
  const delAppliedCap = capture({
    ensureConfigDirAccess: allowAccess,
    recordLocalAction: () => {},
    deleteCertificate: async () => ({
      ok: true, domain: 'x.example', directory: '/ssl/x.example',
      changedDomains: ['x.example'], applied: true, reloaded: true,
      saved: true, pendingApply: null, warnings: [],
    }),
  });
  const delAppliedCode = await sslCommand('delete', ['x.example'], {
    flags: new Set(['yes']), options: { 'in-use': 'remove-https' }, deps: delAppliedCap.deps,
  });
  check('ssl delete --in-use=remove-https applied prints Applied — nginx reloaded',
    delAppliedCode === 0
    && delAppliedCap.stdout().includes('Deleted certificate for x.example. Applied — nginx reloaded'));

  const delReloadCap = capture({
    ensureConfigDirAccess: allowAccess,
    recordLocalAction: () => {},
    deleteCertificate: async () => ({
      ok: true, domain: 'x.example', directory: '/ssl/x.example',
      changedDomains: ['x.example'], saved: true, applied: false, reloaded: false,
      code: 'reload_failed',
      error: 'Saved, but nginx did not take it — reload failed: Access is denied',
      pendingApply: { reason: 'reload_failed' }, restored: false, warnings: [],
    }),
  });
  const delReloadCode = await sslCommand('delete', ['x.example'], {
    flags: new Set(['yes', 'json']), options: { 'in-use': 'replace' },
    deps: delReloadCap.deps,
  });
  const delReloadJson = parseJson(delReloadCap.stdout());
  check('ssl delete reload failure exits 1 with saved:true, applied:false and pendingApply',
    delReloadCode === 1 && delReloadJson?.ok === false
    && delReloadJson?.code === 'reload_failed' && delReloadJson?.saved === true
    && delReloadJson?.applied === false
    && delReloadJson?.pendingApply?.reason === 'reload_failed',
    JSON.stringify(delReloadJson));

  const delReloadHumanCap = capture({
    ensureConfigDirAccess: allowAccess,
    deleteCertificate: async () => ({
      ok: true, domain: 'x.example', directory: '/ssl/x.example',
      changedDomains: ['x.example'], saved: true, applied: false, reloaded: false,
      code: 'reload_failed',
      error: 'Saved, but nginx did not take it — reload failed: Access is denied',
      pendingApply: { reason: 'reload_failed' }, restored: false, warnings: [],
    }),
  });
  const delReloadHumanCode = await sslCommand('delete', ['x.example'], {
    flags: new Set(['yes']), options: { 'in-use': 'remove-https' }, deps: delReloadHumanCap.deps,
  });
  const delReloadHuman = delReloadHumanCap.all();
  check('ssl delete reload failure human output does not claim success and adds the pending note',
    delReloadHumanCode === 1
    && !/Deleted certificate for x\.example/.test(delReloadHuman)
    && delReloadHuman.includes('Saved, but nginx did not take it — reload failed: Access is denied')
    && delReloadHuman.includes('Saved changes not applied yet — nginx has not reloaded them (reload_failed). Run: ezz nginx reload'));

  const delStoppedCap = capture({
    ensureConfigDirAccess: allowAccess,
    recordLocalAction: () => {},
    deleteCertificate: async () => ({
      ok: true, domain: 'x.example', directory: '/ssl/x.example', changedDomains: ['x.example'],
      saved: true, applied: false, reloaded: false,
      pendingApply: { reason: 'nginx_stopped' }, warnings: [],
    }),
  });
  const delStoppedCode = await sslCommand('delete', ['x.example'], {
    flags: new Set(['yes']), options: { 'in-use': 'remove-https' }, deps: delStoppedCap.deps,
  });
  check('ssl delete with nginx stopped prints Saved; nginx is not running… and exits 0',
    delStoppedCode === 0
    && delStoppedCap.stdout().includes('Saved; nginx is not running, it will use this when it starts.'));

  // Static: ssl/manager rules.
  const sslManagerSource = fs.readFileSync(path.join(ROOT, 'src/cli/managers/ssl-manager.js'), 'utf8');
  check('ssl-manager has no direct nginx stop/start/reload commands',
    !/nginxServiceReloadCmd|nginxServiceStopCmd|nginxServiceStartCmd|systemctl (reload|stop|start) nginx/.test(sslManagerSource));
  const nginxManagerSource = fs.readFileSync(path.join(ROOT, 'src/cli/managers/nginx-manager.js'), 'utf8');
  check('nginx-manager routes control through nginx-service and has no raw platform commands',
    /nginx-service\.js/.test(nginxManagerSource)
    && !/nginxReloadCmd|nginxTestCmd|powerShellCall|taskkill \/f \/IM nginx\.exe/.test(nginxManagerSource)
    && /printWarnings/.test(nginxManagerSource));
}

// ─── 9. service status lines + json ─────────────────────────────────────────

async function testServiceStatus() {
  setGroup('9. service status operator helper, nginx owner, pending apply, --json');
  const menu = await import(srcUrl('cli/menus/service.js'));

  const status = {
    platform: 'win32',
    mode: 'server',
    mechanism: 'winsw',
    dataDir: 'C:\\ProgramData\\easy-devops',
    serverMode: true,
    serviceInstalled: true,
    serviceVersion: '1.4.11',
    cliVersion: '1.4.11',
    service: { installed: true, registered: true, running: true, enabledOnBoot: true, state: 'running', restarts: 0 },
    daemon: { running: true, pid: 10, startedAt: Date.now() - 1000, detail: 'ok' },
    operator: { name: 'OMAR', sid: 'S-1', serviceControl: true, dataDir: true, verified: true },
    warnings: [],
    operatorHelper: {
      supported: true,
      installed: true,
      running: true,
      state: 'running',
      version: '1.4.11',
      expectedVersion: '1.4.11',
      text: 'Operator helper: running (v1.4.11)',
    },
    nginxOwner: {
      managed: true,
      startWithService: true,
      running: true,
      owner: 'service',
      ownerName: 'NT SERVICE\\EasyDevOps',
      isService: true,
      startupEntries: [
        { kind: 'shortcut', name: 'nginx.lnk', file: 'C:/Startup/nginx.lnk' },
        { kind: 'task', name: 'StartNginx' },
      ],
      text: 'Nginx owner: NT SERVICE\\EasyDevOps\nNginx startup entry: shortcut nginx.lnk\nNginx startup entry: task StartNginx',
      fix: null,
    },
    pendingNginxApply: { pending: true, reason: 'reload_failed', detail: 'Access is denied' },
  };

  const out = menu.buildStatusLines(status, {
    operatorConfigAccess: { ok: true, dirs: [], fix: null },
    failingRenewals: [],
  }).join('\n');
  check('service status prints Operator helper text', out.includes('Operator helper: running (v1.4.11)'));
  check('service status prints Nginx owner and startup entries once each',
    out.includes('Nginx owner: NT SERVICE\\EasyDevOps')
    && (out.match(/Nginx startup entry: shortcut nginx\.lnk/g) || []).length === 1
    && (out.match(/Nginx startup entry: task StartNginx/g) || []).length === 1);
  check('service status prints the pending apply line and detail',
    out.includes('Saved changes not applied yet — nginx has not reloaded them (reload_failed). Run: ezz nginx reload')
    && out.includes('Access is denied'));

  const unsupported = menu.buildStatusLines({
    ...status,
    operatorHelper: { supported: false, installed: false, state: 'unsupported', text: 'should not print' },
  }).join('\n');
  check('unsupported operator helper prints no helper line', !/should not print/.test(unsupported));

  const jsonOut = [];
  const jsonCode = await menu.serviceCommand('status', {
    json: true,
    deps: {
      status: async () => status,
      recordedState: {},
      serviceInstallState: async () => null,
      failingRenewals: [],
      stdout: (text) => jsonOut.push(String(text)),
    },
  });
  const parsed = parseJson(jsonOut.join(''));
  check('service status --json carries operatorHelper, nginxOwner and pendingNginxApply',
    jsonCode === 0 && parsed?.ok === true
    && parsed?.operatorHelper?.text === 'Operator helper: running (v1.4.11)'
    && parsed?.nginxOwner?.ownerName === 'NT SERVICE\\EasyDevOps'
    && parsed?.pendingNginxApply?.pending === true
    && parsed?.pendingNginxApply?.reason === 'reload_failed',
    JSON.stringify({ helper: parsed?.operatorHelper?.state, owner: parsed?.nginxOwner?.ownerName, pending: parsed?.pendingNginxApply?.pending }));
}

// ─── 10. entrypoint help/json + static rules ────────────────────────────────

async function testEntrypointAndStatic() {
  setGroup('10. entrypoint help/json and static checks');
  const dataDir = scratch('entrypoint-1411');

  const help = await runCli(['--help'], { dataDir });
  check('--help exits 0', help.code === 0, `exit ${help.code}`);
  check('--help lists the 1.4.11 actions and --confirm',
    /domains .*rewrite/s.test(help.out) && /ssl .*unmanaged/s.test(help.out)
    && /take-over/.test(help.out) && /nginx conflicts/.test(help.out)
    && /owner-fix/.test(help.out) && /startup-cleanup/.test(help.out)
    && /--confirm/.test(help.out));

  const listed = await runCli(['domains', 'list', '--json'], { dataDir });
  const parsed = parseJson(listed.stdout);
  check('domains list --json still prints one JSON document',
    listed.code === 0 && parsed !== null && Array.isArray(parsed.domains)
    && listed.stdout.trim().split(/\r?\n/).length === 1);

  const unmanaged = await runCli(['ssl', 'unmanaged', '--json'], { dataDir });
  const unmanagedJson = parseJson(unmanaged.stdout);
  check('ssl unmanaged --json works through the CLI entrypoint without touching real nginx',
    unmanaged.code === 0 && unmanagedJson?.ok === true
    && Array.isArray(unmanagedJson?.certificates)
    && unmanagedJson.certificates.length === 0,
    unmanaged.stdout.trim().slice(0, 140));

  const staticFiles = {
    domains: fs.readFileSync(path.join(ROOT, 'src/cli/commands/domains.js'), 'utf8'),
    ssl: fs.readFileSync(path.join(ROOT, 'src/cli/commands/ssl.js'), 'utf8'),
    nginx: fs.readFileSync(path.join(ROOT, 'src/cli/commands/nginx.js'), 'utf8'),
  };
  check('command modules still import their required core modules',
    staticFiles.domains.includes('domains-db.js') && staticFiles.domains.includes('nginx-apply.js')
    && staticFiles.domains.includes('cert-paths.js')
    && staticFiles.ssl.includes('cert-renewal.js') && staticFiles.ssl.includes('cert-usage.js')
    && staticFiles.ssl.includes('ssl-issuer.js') && staticFiles.ssl.includes('nginx-apply.js')
    && staticFiles.ssl.includes('unmanaged-certs.js')
    && staticFiles.nginx.includes('nginx-service.js') && staticFiles.nginx.includes('nginx-catchall.js')
    && staticFiles.nginx.includes('nginx-conflicts.js') && staticFiles.nginx.includes('nginx-pending.js'));
  check('command modules do not write files directly',
    !/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|renameSync|rename|rmSync)\s*\(/.test(
      `${staticFiles.domains}\n${staticFiles.ssl}\n${staticFiles.nginx}`));
}

async function main() {
  process.stdout.write('\nCLI commands 1.4.11\n');
  process.stdout.write(`data dir: ${TEST_DATA_DIR}\n`);

  setGroup('0. the test environment');
  const dataDir = process.env.EASY_DEVOPS_DATA_DIR;
  check('the runner gave this suite a temporary data directory',
    Boolean(dataDir) && fs.existsSync(dataDir), dataDir);

  await testNginxStatus();
  await testOwnerFix();
  await testStartupCleanup();
  await testConflicts();
  await testRejectUnknownResults();
  await testNginxControl();
  await testDomains();
  await testSsl();
  await testServiceStatus();
  await testEntrypointAndStatic();

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) {
      process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` — ${f.detail}` : ''}\n`);
    }
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(String(error?.stack || error) + '\n');
  process.exit(1);
});
