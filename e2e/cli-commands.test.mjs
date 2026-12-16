/**
 * e2e/cli-commands.test.mjs
 *
 * Run with:  node e2e/run.mjs cli-commands
 *
 * 1.4.10 CLI coverage: the direct subcommands (domains, ssl, nginx, deploy,
 * processes, notifications), the G.2 folder-access gate, the G.7/G.8 CLI
 * behaviour and the extra `ezz service status` lines.
 *
 * Nothing real is touched: every nginx/SSL/PM2/ACME/deploy core call is
 * injected, the access probe and elevation flow are faked, and the only child
 * processes are `--help`, an unknown flag and a read-only `domains list --json`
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

// ─── 1. entrypoint: help, unknown flags, one JSON document ───────────────────

async function testEntrypoint(runCommand) {
  setGroup('1. entrypoint help, unknown flags and --json');
  const dataDir = scratch('entrypoint');

  const help = await runCli(['--help'], { dataDir });
  check('--help exits 0', help.code === 0, `exit ${help.code}`);
  check('--help lists the new commands',
    /domains <action>/.test(help.out) && /ssl <action>/.test(help.out)
    && /nginx <action>/.test(help.out) && /deploy <action>/.test(help.out)
    && /processes <action>/.test(help.out) && /notifications <action>/.test(help.out));
  check('--help lists the new flags',
    /--json/.test(help.out) && /--allow-stop/.test(help.out) && /--all/.test(help.out)
    && /--overwrite/.test(help.out) && /--disable-distro-default/.test(help.out)
    && /--in-use/.test(help.out) && /--replacement/.test(help.out) && /--lines/.test(help.out));

  const unknown = await runCli(['nginx', '--not-a-flag'], { dataDir });
  check('an unknown flag is still refused', unknown.code === 1 && /Unknown option: --not-a-flag/.test(unknown.stderr),
    unknown.stderr.trim().split('\n')[0]);

  const missing = await runCli(['ssl', 'delete', 'example.com', '--in-use'], { dataDir });
  check('a valued flag without a value is refused',
    missing.code === 1 && /--in-use \(missing its value\)/.test(missing.stderr),
    missing.stderr.trim().split('\n')[0]);

  const listed = await runCli(['domains', 'list', '--json'], { dataDir });
  const parsed = parseJson(listed.stdout);
  check('domains list --json exits 0', listed.code === 0, `exit ${listed.code}`);
  check('--json prints exactly one JSON document and nothing else',
    parsed !== null && Array.isArray(parsed.domains) && listed.stdout.trim().split(/\r?\n/).length === 1,
    listed.stdout.trim().slice(0, 120));
  check('the command dispatcher exports runCommand', typeof runCommand === 'function');
}

// ─── 2. domains: confirmations, --yes, action log, --json ────────────────────

async function testDomains() {
  setGroup('2. domains commands');
  const { domainsCommand } = await import(srcUrl('cli/commands/domains.js'));

  const domain = { name: 'example.com', configFile: '/tmp/example.com.conf', enabled: true };
  const actionLog = [];

  // Delete without --yes in a TTY asks, and a No changes nothing.
  let asked = null;
  let toggleCalls = 0;
  const noCap = capture({
    isInteractive: true,
    ensureConfigDirAccess: allowAccess,
    prompt: async (questions) => {
      asked = questions[0];
      return { confirm: false };
    },
    findDomain: () => domain,
    handleHubDomainCommand: async () => { toggleCalls += 1; return { ok: true }; },
  });
  const noCode = await domainsCommand('delete', ['example.com'], { flags: new Set(), deps: noCap.deps });
  check('delete asks for confirmation without --yes', noCode === 1 && asked?.type === 'confirm'
    && /Delete domain "example\.com"/.test(asked.message), String(asked?.message));
  check('a declined delete is not executed', toggleCalls === 0);

  // --yes skips the confirmation and records the local action.
  const yesCap = capture({
    isInteractive: true,
    ensureConfigDirAccess: allowAccess,
    prompt: async () => { throw new Error('prompt must not be called with --yes'); },
    findDomain: () => domain,
    handleHubDomainCommand: async () => ({ ok: true }),
    recordLocalAction: (entry) => actionLog.push(entry),
  });
  const yesCode = await domainsCommand('delete', ['example.com'], {
    flags: new Set(['yes', 'json']), deps: yesCap.deps,
  });
  const yesJson = parseJson(yesCap.stdout());
  check('--yes skips the confirmation', yesCode === 0 && yesJson?.ok === true);
  check('a successful delete records a local action without a payload',
    actionLog.length === 1 && actionLog[0].source === 'cli'
    && actionLog[0].action === 'domains.delete' && actionLog[0].target === 'example.com'
    && Object.keys(actionLog[0]).sort().join(',') === 'action,source,target',
    JSON.stringify(actionLog[0]));

  // Edit: the hand_edited refusal is honoured; --overwrite replaces and backs up.
  const baseDeps = {
    isInteractive: false,
    ensureConfigDirAccess: allowAccess,
    findDomain: () => ({ ...domain, backendHost: '127.0.0.1', port: 3000, upstreamType: 'http', ssl: { enabled: false } }),
    getDomains: () => [],
    saveDomains: () => {},
    missingCertFiles: async () => null,
    nginxDomainError: () => null,
    getConfig: () => ({}),
    recordLocalAction: () => {},
  };
  const editAnswers = (questions) => {
    const values = {};
    for (const q of questions) {
      if (q.name === 'backendHost') values.backendHost = '127.0.0.1';
      if (q.name === 'port') values.port = 4000;
      if (q.name === 'upstreamType') values.upstreamType = 'http';
      if (q.name === 'www') values.www = false;
      if (q.name === 'behindCloudflare') values.behindCloudflare = false;
      if (q.name === 'sslEnabled') values.sslEnabled = false;
    }
    return values;
  };
  const handError = Object.assign(new Error('The nginx config for example.com was edited by hand. Save with overwrite: true.'), { code: 'hand_edited' });
  const writes = [];
  const handCap = capture({
    ...baseDeps,
    prompt: async (questions) => editAnswers(questions),
    writeConfWithTest: async (_domain, options) => {
      writes.push(options);
      if (!options?.overwrite) throw handError;
      return { ok: true, backupId: 'backup-1', confPath: '/tmp/example.com.conf' };
    },
    getDomains: () => [{ name: 'example.com' }],
  });
  const refused = await domainsCommand('edit', ['example.com'], { flags: new Set(['json']), deps: handCap.deps });
  const refusedJson = parseJson(handCap.stdout());
  check('edit honours the hand_edited refusal', refused === 1
    && refusedJson?.code === 'hand_edited' && writes.length === 1 && writes[0].overwrite === false,
    JSON.stringify(refusedJson));

  const overwriteWrites = [];
  const owCap = capture({
    ...baseDeps,
    prompt: async (questions) => editAnswers(questions),
    writeConfWithTest: async (_domain, options) => {
      overwriteWrites.push(options);
      if (!options?.overwrite) throw handError;
      return { ok: true, backupId: 'backup-manual', confPath: '/tmp/example.com.conf' };
    },
    getDomains: () => [{ name: 'example.com' }],
  });
  const overwritten = await domainsCommand('edit', ['example.com'], {
    flags: new Set(['json', 'overwrite']), deps: owCap.deps,
  });
  const owJson = parseJson(owCap.stdout());
  check('edit --overwrite writes with overwrite:true and reports the backup',
    overwritten === 0 && owJson?.ok === true && owJson?.backupId === 'backup-manual'
    && overwriteWrites.length === 1 && overwriteWrites[0].overwrite === true,
    JSON.stringify(owJson));

  // Enable calls the shared core toggle and records the action.
  const toggleLog = [];
  const toggleCap = capture({
    ensureConfigDirAccess: allowAccess,
    findDomain: () => ({ name: 'example.com', enabled: false, configFile: '/tmp/example.com.conf.disabled' }),
    handleHubDomainCommand: async (payload) => {
      check('enable goes through the core toggle', payload.action === 'toggle' && payload.name === 'example.com');
      return { ok: true, enabled: true };
    },
    recordLocalAction: (entry) => toggleLog.push(entry),
  });
  const enableCode = await domainsCommand('enable', ['example.com'], {
    flags: new Set(['json']), deps: toggleCap.deps,
  });
  const enableJson = parseJson(toggleCap.stdout());
  check('enable succeeds and records domains.enable',
    enableCode === 0 && enableJson?.enabled === true && toggleLog[0]?.action === 'domains.enable');
}

// ─── 3. SSL list, stop confirmation, delete in use ───────────────────────────

async function testSsl() {
  setGroup('3. ssl list, stop confirmation and delete in use');
  const { sslCommand } = await import(srcUrl('cli/commands/ssl.js'));

  const stored = new Date(Date.now() + 40 * 86_400_000).toISOString();
  const servedDate = new Date(Date.now() + 10 * 86_400_000).toISOString();
  const listCap = capture({
    listAllCerts: async () => [{ domain: 'example.com', expiry: stored, daysLeft: 40, status: 'valid' }],
    describeCertificate: async () => ({ served: { notAfter: servedDate, fingerprintMatches: false } }),
    failingRenewals: () => [{ domain: 'example.com', lastError: 'port 80 busy', failures: 2, lastAttemptAt: Date.now() }],
    getAutoRenewState: () => ({ 'example.com': { lastResult: 'failed', lastError: 'port 80 busy', failures: 2, lastAttemptAt: Date.now() } }),
  });
  const listCode = await sslCommand('list', [], { flags: new Set(['json']), deps: listCap.deps });
  const listJson = parseJson(listCap.stdout());
  check('ssl list --json parses', listCode === 0 && listJson?.ok === true && listJson.certificates.length === 1);
  check('ssl list marks served certificate expiry when different',
    listJson.certificates[0].servedDiffers === true
    && listJson.certificates[0].servedExpiresOn === servedDate
    && listJson.certificates[0].failing === true);
  check('ssl list includes failure detail and the renewal object',
    listJson.failingRenewals.length === 1
    && listJson.certificates[0].renewal.lastResult === 'failed'
    && listJson.certificates[0].renewal.failures === 2
    && listJson.certificates[0].lastError === 'port 80 busy');

  const humanCap = capture({
    listAllCerts: async () => [{ domain: 'example.com', expiry: stored, daysLeft: 40, status: 'valid' }],
    describeCertificate: async () => ({ served: { notAfter: servedDate, fingerprintMatches: false } }),
    failingRenewals: () => [{ domain: 'example.com', lastError: 'port 80 busy', failures: 2, lastAttemptAt: Date.now() }],
    getAutoRenewState: () => ({ 'example.com': { lastResult: 'failed', lastError: 'port 80 busy', failures: 2, lastAttemptAt: Date.now() } }),
  });
  await sslCommand('list', [], { flags: new Set(), deps: humanCap.deps });
  check('human ssl list prints "served certificate expires on …" and failing renewals prominently',
    /served certificate expires on \d{4}-\d{2}-\d{2}/.test(humanCap.stdout())
    && /FAILING RENEWALS/.test(humanCap.stdout()) && /example\.com: port 80 busy/.test(humanCap.stdout()),
    humanCap.stdout().split('\n')[0]);

  // needs_stop_confirmation: --allow-stop passes allowStop:true immediately.
  const allowCalls = [];
  const allowCap = capture({
    ensureConfigDirAccess: allowAccess,
    loadConfig: () => ({ acmeEmail: 'ops@example.com' }),
    issueCertificate: async (_domain, options) => {
      allowCalls.push(options.allowStop);
      return { success: true, certPath: 'c.pem', keyPath: 'k.pem', mode: 'standalone' };
    },
    describeIssuance: () => 'standalone mode',
    recordLocalAction: () => {},
  });
  const allowed = await sslCommand('issue', ['example.com'], {
    flags: new Set(['json', 'allow-stop']), deps: allowCap.deps,
  });
  check('--allow-stop passes allowStop: true without a prompt',
    allowed === 0 && allowCalls.length === 1 && allowCalls[0] === true && parseJson(allowCap.stdout())?.ok === true);

  // --yes does NOT imply allow-stop (and does not silently stop nginx).
  const yesCalls = [];
  let yesPrompted = false;
  const stopResult = {
    success: false,
    code: 'needs_stop_confirmation',
    reason: 'Standalone mode stops nginx for a few seconds to answer the ACME HTTP-01 challenge for example.com.',
    error: { code: 'needs_stop_confirmation', cause: 'Standalone mode stops nginx for a few seconds', step: 'challenge mode' },
  };
  const stopYesCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    loadConfig: () => ({ acmeEmail: 'ops@example.com' }),
    prompt: async () => { yesPrompted = true; return { confirm: true }; },
    issueCertificate: async (_domain, options) => {
      yesCalls.push(options.allowStop);
      return stopResult;
    },
  });
  const stopYesCode = await sslCommand('issue', ['example.com'], {
    flags: new Set(['json', 'yes']), deps: stopYesCap.deps,
  });
  const stopYesJson = parseJson(stopYesCap.stdout());
  check('--yes alone does not imply allow-stop',
    stopYesCode === 1 && yesPrompted === false && yesCalls.length === 1 && yesCalls[0] === false
    && stopYesJson?.code === 'needs_stop_confirmation',
    JSON.stringify(stopYesJson));

  // In a TTY without --yes, it asks "Stop nginx for a few seconds?" (default No)
  // and retries with allowStop:true only after yes.
  const askCalls = [];
  let stopQuestion = null;
  const stopAskCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    loadConfig: () => ({ acmeEmail: 'ops@example.com' }),
    prompt: async (questions) => {
      stopQuestion = questions[0];
      return { confirm: true };
    },
    issueCertificate: async (_domain, options) => {
      askCalls.push(options.allowStop);
      if (options.allowStop !== true) return stopResult;
      return { success: true, certPath: 'c.pem', keyPath: 'k.pem', mode: 'standalone' };
    },
    describeIssuance: () => 'standalone mode',
    recordLocalAction: () => {},
  });
  const stopAskCode = await sslCommand('issue', ['example.com'], {
    flags: new Set(['json']), deps: stopAskCap.deps,
  });
  check('needs_stop_confirmation asks "Stop nginx for a few seconds?" with default No',
    stopQuestion?.message === 'Stop nginx for a few seconds?' && stopQuestion?.default === false,
    JSON.stringify(stopQuestion));
  check('answering yes retries with allowStop: true',
    stopAskCode === 0 && askCalls.length === 2 && askCalls[0] === false && askCalls[1] === true);

  // Certificate delete: in use with --yes and no --in-use refuses with choices.
  const inUse = {
    ok: false,
    code: 'cert_in_use',
    domain: 'example.com',
    usedBy: ['example.com'],
    domains: ['example.com', 'www.example.com'],
    choices: ['renew', 'replace', 'remove-https'],
  };
  const deleteCalls = [];
  const refuseCap = capture({
    ensureConfigDirAccess: allowAccess,
    deleteCertificate: async (_domain, options) => { deleteCalls.push(options); return inUse; },
  });
  const refuseCode = await sslCommand('delete', ['example.com'], {
    flags: new Set(['json', 'yes']), deps: refuseCap.deps,
  });
  const refuseJson = parseJson(refuseCap.stdout());
  check('in-use delete with --yes refuses with code, domains and choices',
    refuseCode === 1 && refuseJson?.code === 'cert_in_use'
    && Array.isArray(refuseJson?.domains) && refuseJson.domains.includes('www.example.com')
    && refuseJson?.choices?.join(',') === 'renew,replace,remove-https'
    && deleteCalls.length === 1 && deleteCalls[0].inUse === 'refuse',
    JSON.stringify(refuseJson));

  // --in-use=remove-https forwards the choice to the one core function.
  const removeCalls = [];
  const removedLog = [];
  const removeCap = capture({
    ensureConfigDirAccess: allowAccess,
    deleteCertificate: async (domain, options) => {
      removeCalls.push({ domain, options });
      return { ok: true, domain, changedDomains: ['example.com', 'www.example.com'] };
    },
    recordLocalAction: (entry) => removedLog.push(entry),
  });
  const removeCode = await sslCommand('delete', ['example.com'], {
    flags: new Set(['json', 'yes']), options: { 'in-use': 'remove-https' }, deps: removeCap.deps,
  });
  check('--in-use=remove-https calls deleteCertificate with the same option',
    removeCode === 0 && removeCalls.length === 1 && removeCalls[0].options.inUse === 'remove-https'
    && parseJson(removeCap.stdout())?.ok === true && removedLog[0]?.action === 'ssl.delete');

  // --in-use=replace passes --replacement.
  const replaceCalls = [];
  const replaceCap = capture({
    ensureConfigDirAccess: allowAccess,
    deleteCertificate: async (domain, options) => {
      replaceCalls.push({ domain, options });
      return { ok: true, domain, changedDomains: ['example.com'] };
    },
    recordLocalAction: () => {},
  });
  await sslCommand('delete', ['example.com'], {
    flags: new Set(['json', 'yes']),
    options: { 'in-use': 'replace', replacement: 'other.example.com' },
    deps: replaceCap.deps,
  });
  check('--in-use=replace passes --replacement to deleteCertificate',
    replaceCalls.length === 1 && replaceCalls[0].options.inUse === 'replace'
    && replaceCalls[0].options.replacement === 'other.example.com');

  // --in-use=renew takes the existing renewal path instead.
  const renewCalls = [];
  const renewLog = [];
  const renewChoiceCap = capture({
    ensureConfigDirAccess: allowAccess,
    loadConfig: () => ({ acmeEmail: 'ops@example.com' }),
    deleteCertificate: async (domain, options) => ({ ...inUse }),
    listAllCerts: async () => [{ domain: 'example.com', daysLeft: 5 }],
    renewCertificate: async (domain, options) => {
      renewCalls.push({ domain, options });
      return { success: true, mode: 'proxy', nginxReloaded: true, certPath: 'c', keyPath: 'k' };
    },
    describeRenewal: () => 'nginx reloaded',
    recordLocalAction: (entry) => renewLog.push(entry),
  });
  const renewChoiceCode = await sslCommand('delete', ['example.com'], {
    flags: new Set(['json', 'yes']), options: { 'in-use': 'renew' }, deps: renewChoiceCap.deps,
  });
  check('--in-use=renew calls renewCertificate and records ssl.renew',
    renewChoiceCode === 0 && renewCalls.length === 1 && renewCalls[0].domain === 'example.com'
    && parseJson(renewChoiceCap.stdout())?.success === true && renewLog[0]?.action === 'ssl.renew',
    JSON.stringify(parseJson(renewChoiceCap.stdout())));

  // Interactive delete of an in-use certificate lists the domains and offers choices.
  let choiceQuestion = null;
  const interactiveCalls = [];
  const interactiveCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async (questions) => {
      choiceQuestion = questions[0];
      return { choice: 'remove-https' };
    },
    deleteCertificate: async (_domain, options) => {
      interactiveCalls.push(options);
      if (interactiveCalls.length === 1) return inUse;
      return { ok: true, domain: 'example.com', changedDomains: ['example.com', 'www.example.com'] };
    },
    recordLocalAction: () => {},
  });
  const interactiveCode = await sslCommand('delete', ['example.com'], {
    flags: new Set(), deps: interactiveCap.deps,
  });
  const choicesText = JSON.stringify(choiceQuestion?.choices ?? []);
  check('in-use delete offers Renew / Replace / Delete and remove HTTPS with domains listed',
    /Renew/.test(choicesText) && /Replace with another certificate/.test(choicesText)
    && /Delete and remove HTTPS from these domains: example\.com, www\.example\.com/.test(choicesText),
    choicesText);
  check('choosing remove-https calls deleteCertificate with inUse remove-https',
    interactiveCode === 0 && interactiveCalls.length === 2 && interactiveCalls[1].inUse === 'remove-https');
}

// ─── 4. nginx reject-unknown and config backups/restore ──────────────────────

async function testNginx() {
  setGroup('4. nginx reject-unknown and config backups');
  const { nginxCommand } = await import(srcUrl('cli/commands/nginx.js'));

  const needsDistro = {
    ok: false,
    code: 'needs_confirmation',
    file: '/etc/nginx/sites-enabled/default',
    conflicts: [{ file: '/etc/nginx/sites-enabled/default', port: 80, distroDefault: true }],
    fix: '/etc/nginx/sites-enabled/default is the distribution default site. Retry with confirmDisableDistroDefault: true to back it up and disable it; the original is never deleted.',
  };
  const calls = [];
  const yesCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async () => { throw new Error('prompt must not run with --yes'); },
    enableCatchAll: async (options) => {
      calls.push(options);
      return needsDistro;
    },
  });
  const yesCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(['json', 'yes']), deps: yesCap.deps,
  });
  const yesJson = parseJson(yesCap.stdout());
  check('--yes does not imply disabling the distro default site',
    yesCode === 1 && calls.length === 1 && calls[0].confirmDisableDistroDefault === false
    && yesJson?.code === 'needs_confirmation' && /--disable-distro-default/.test(yesJson?.hint ?? ''),
    JSON.stringify(yesJson));

  const disableCalls = [];
  const disableLog = [];
  const disableCap = capture({
    ensureConfigDirAccess: allowAccess,
    enableCatchAll: async (options) => {
      disableCalls.push(options);
      if (!options.confirmDisableDistroDefault) return needsDistro;
      return { ok: true, enabled: true, mode: 'reject_handshake', disabledDistroDefaults: [{ file: '/etc/nginx/sites-enabled/default' }] };
    },
    recordLocalAction: (entry) => disableLog.push(entry),
  });
  const disableCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(['json', 'disable-distro-default']), deps: disableCap.deps,
  });
  check('--disable-distro-default passes confirmDisableDistroDefault: true and records the action',
    disableCode === 0 && disableCalls[0].confirmDisableDistroDefault === true
    && parseJson(disableCap.stdout())?.ok === true
    && disableLog[0]?.action === 'nginx.reject-unknown' && disableLog[0]?.target === 'on');

  let distroPrompt = null;
  const askCalls = [];
  const askCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async (questions) => {
      distroPrompt = questions[0];
      return { confirm: true };
    },
    enableCatchAll: async (options) => {
      askCalls.push(options);
      if (!options.confirmDisableDistroDefault) return needsDistro;
      return { ok: true, enabled: true, mode: 'reject_handshake' };
    },
    recordLocalAction: () => {},
  });
  const askCode = await nginxCommand('reject-unknown', ['on'], {
    flags: new Set(), deps: askCap.deps,
  });
  check('reject-unknown on asks before disabling the distro default, default No',
    distroPrompt?.type === 'confirm' && distroPrompt?.default === false
    && /distribution default site/i.test(distroPrompt?.message ?? ''),
    JSON.stringify(distroPrompt));
  check('accepting the distro prompt retries with confirmDisableDistroDefault: true',
    askCode === 0 && askCalls.length === 2
    && askCalls[0].confirmDisableDistroDefault === false
    && askCalls[1].confirmDisableDistroDefault === true,
    JSON.stringify({ askCode, askCalls }));

  const backups = [{ id: '2026-01-01T00-00-00-000Z-abcdef', at: '2026-01-01T00:00:00.000Z', reason: 'editor' }];
  const backupsCap = capture({
    listConfigBackups: (file) => { check('config backups names the file', file === 'example.com.conf'); return backups; },
  });
  const backupsCode = await nginxCommand('config', ['backups', 'example.com.conf'], {
    flags: new Set(['json']), deps: backupsCap.deps,
  });
  const backupsJson = parseJson(backupsCap.stdout());
  check('nginx config backups lists backup ids',
    backupsCode === 0 && backupsJson?.backups?.[0]?.id === backups[0].id);

  let restoreAsked = null;
  const restoreCalls = [];
  const restoreCap = capture({
    ensureConfigDirAccess: allowAccess,
    isInteractive: true,
    prompt: async (questions) => { restoreAsked = questions[0]; return { confirm: true }; },
    restoreConfigBackup: async (file, id) => {
      restoreCalls.push({ file, id });
      return { success: true, backupId: 'now', reloaded: true };
    },
    recordLocalAction: () => {},
  });
  const restoreCode = await nginxCommand('config', ['restore', 'example.com.conf', 'old-id'], {
    flags: new Set(), deps: restoreCap.deps,
  });
  check('nginx config restore confirms and calls restoreConfigBackup',
    restoreCode === 0 && restoreAsked?.default === false
    && restoreCalls.length === 1 && restoreCalls[0].file === 'example.com.conf' && restoreCalls[0].id === 'old-id');
}

// ─── 5. deploy: no secrets printed ───────────────────────────────────────────

async function testDeploy() {
  setGroup('5. deploy output never prints env values or tokens');
  const { deployCommand } = await import(srcUrl('cli/commands/deploy.js'));

  const ENV_SECRET = 'super-secret-env-value-42';
  const TOKEN_SECRET = 'ghp_secretTokenValue999999';
  const rawApp = {
    id: 'myapp',
    branch: 'main',
    repoUrl: 'https://github.com/example/myapp.git',
    env: { API_TOKEN: ENV_SECRET, NODE_ENV: 'production' },
    auth: { type: 'token', token: TOKEN_SECRET },
    warnings: [],
  };
  const publicView = {
    id: 'myapp',
    pm2Name: 'ez-myapp',
    branch: 'main',
    repoUrl: rawApp.repoUrl,
    authType: 'token',
    hasToken: true,
    // Deliberately leak both into the projection the command receives; the
    // command must scrub them itself.
    env: { API_TOKEN: ENV_SECRET },
    warnings: [`token ${TOKEN_SECRET} env ${ENV_SECRET}`],
    currentRelease: 'r1',
    process: { status: 'online', pid: 123 },
    domain: null,
  };

  const listCap = capture({
    describeApps: async () => [publicView],
    getApp: () => rawApp,
  });
  const listCode = await deployCommand('list', [], { flags: new Set(['json']), deps: listCap.deps });
  const listJson = parseJson(listCap.stdout());
  check('deploy list --json parses', listCode === 0 && listJson?.apps?.length === 1);
  check('deploy list masks env values and tokens',
    !listCap.stdout().includes(ENV_SECRET) && !listCap.stdout().includes(TOKEN_SECRET)
    && !listCap.all().includes(ENV_SECRET) && !listCap.all().includes(TOKEN_SECRET)
    && listJson.apps[0].envKeys.includes('API_TOKEN')
    && listJson.apps[0].env === undefined,
    listCap.stdout().slice(0, 160));

  const runData = {
    logSecurity: 'redacted-v1',
    error: `boom ${ENV_SECRET} ${TOKEN_SECRET}`,
    reason: `reason ${TOKEN_SECRET}`,
    warnings: [`warn ${ENV_SECRET}`],
    logTail: [`tail ${ENV_SECRET}`],
  };
  const logsCap = capture({
    getApp: () => rawApp,
    listRuns: () => [{ id: 'run1', status: 'failed', ...runData }],
    isRedactedDeployRun: (run) => run.logSecurity === 'redacted-v1',
    readLogTail: () => ({ text: `line one ${ENV_SECRET}\nline two ${TOKEN_SECRET}\n`, truncated: false }),
  });
  const logsCode = await deployCommand('logs', ['myapp'], {
    flags: new Set(['json', 'lines']), options: { lines: '10' }, deps: logsCap.deps,
  });
  const logsJson = parseJson(logsCap.stdout());
  check('deploy logs --json parses', logsCode === 0 && logsJson?.ok === true && logsJson.runId === 'run1');
  check('deploy logs masks env values and tokens everywhere',
    !logsCap.stdout().includes(ENV_SECRET) && !logsCap.stdout().includes(TOKEN_SECRET)
    && logsCap.stdout().includes('***'),
    logsCap.stdout().slice(0, 200));

  const actionLog = [];
  const runCap = capture({
    getApp: () => rawApp,
    startDeployment: (appId, options) => {
      check('deploy run passes actor cli', appId === 'myapp' && options.actor === 'cli');
      return {
        ok: true,
        runId: 'run2',
        done: Promise.resolve({ id: 'run2', status: 'success', logSecurity: 'redacted-v1', error: null }),
      };
    },
    recordLocalAction: (entry) => actionLog.push(entry),
  });
  const runCode = await deployCommand('run', ['myapp'], {
    flags: new Set(['json']), deps: runCap.deps,
  });
  check('deploy run waits for the run and records deploy.run',
    runCode === 0 && parseJson(runCap.stdout())?.ok === true
    && actionLog[0]?.action === 'deploy.run' && actionLog[0]?.target === 'myapp',
    JSON.stringify({ runCode, out: runCap.stdout(), actionLog }));

  const rollbackCap = capture({
    getApp: () => rawApp,
    startRollback: () => ({
      ok: true,
      runId: 'run3',
      done: Promise.resolve({ id: 'run3', status: 'failed', logSecurity: 'redacted-v1', error: `bad ${TOKEN_SECRET}` }),
    }),
    recordLocalAction: () => {},
  });
  const rollbackCode = await deployCommand('rollback', ['myapp'], {
    flags: new Set(['json']), deps: rollbackCap.deps,
  });
  const rollbackJson = parseJson(rollbackCap.stdout());
  check('a failed rollback exits 1 and still masks the token',
    rollbackCode === 1 && rollbackJson?.ok === false
    && !rollbackCap.stdout().includes(TOKEN_SECRET));
}

// ─── 6. processes: service-account refusal ───────────────────────────────────

async function testProcesses() {
  setGroup('6. processes through runner and the service-account refusal');
  const { processesCommand } = await import(srcUrl('cli/commands/processes.js'));

  const message = 'PM2 runs under the user omar; the Easy DevOps service (NT SERVICE\\EasyDevOps) cannot see it.';
  const fix = 'Manage these apps on the server as omar (the Easy DevOps dashboard there, or pm2 list).';
  let spawned = 0;
  const refusalDeps = {
    pm2Access: () => ({ ok: false, reason: 'service_account', user: 'omar', message, fix }),
    detect: async () => { spawned += 1; return { installed: true, path: 'pm2' }; },
    list: async () => { spawned += 1; return { ok: true, apps: [] }; },
    restart: async () => { spawned += 1; return { ok: true, output: '' }; },
    stop: async () => { spawned += 1; return { ok: true, output: '' }; },
    logs: async () => { spawned += 1; return { ok: true, lines: [] }; },
    stdout: () => {},
    stderr: () => {},
  };
  const listCap = capture(refusalDeps);
  const listCode = await processesCommand('list', [], { flags: new Set(['json']), deps: listCap.deps });
  const listJson = parseJson(listCap.stdout());
  check('processes list refuses as the service account with the 1.4.9 text',
    listCode === 1 && listJson?.reason === 'service_account'
    && listJson?.error === message && listJson?.fix === fix);

  const startCap = capture(refusalDeps);
  const startCode = await processesCommand('start', ['web'], {
    flags: new Set(['json', 'yes']), deps: startCap.deps,
  });
  check('processes start refuses before any spawn', startCode === 1 && spawned === 0
    && !startCap.stdout().includes('password'));

  const humanCap = capture(refusalDeps);
  await processesCommand('logs', ['web'], { flags: new Set(), deps: humanCap.deps });
  check('the refusal prints both the 1.4.9 message and the fix',
    humanCap.stderr().includes(message) && humanCap.stderr().includes(fix));

  // Outside the service account, start maps to runner.restart like the dashboard.
  const opsCalls = [];
  const opsCap = capture({
    pm2Access: () => ({ ok: true }),
    detect: async () => ({ installed: true, path: 'C:\\fake\\pm2.cmd' }),
    list: async () => ({ ok: true, apps: [{ name: 'web', status: 'stopped', managed: false }] }),
    restart: async (name, options) => {
      opsCalls.push({ name, options });
      return { ok: true, output: 'restarted' };
    },
    currentUser: () => 'omar',
    recordLocalAction: () => {},
  });
  const opsCode = await processesCommand('start', ['web'], {
    flags: new Set(['json']), deps: opsCap.deps,
  });
  check('processes start uses runner.restart',
    opsCode === 0 && opsCalls.length === 1 && opsCalls[0].name === 'web'
    && parseJson(opsCap.stdout())?.ok === true);
}

// ─── 7. G.2 folder-access gate and elevation ─────────────────────────────────

async function testAccessGate() {
  setGroup('7. G.2 folder-access gate and elevation');
  const { ensureConfigDirAccess } = await import(srcUrl('cli/commands/access.js'));

  const denied = { ok: false, failures: [{ dir: 'C:\\nginx', status: 'denied', code: 'EACCES' }], fix: 'FIX: run from an Administrator PowerShell' };
  const calls = [];
  const raised = [];
  const ttyGate = await ensureConfigDirAccess({
    args: ['nginx', 'reload'],
    what: 'Reloading nginx',
    deps: {
      loadConfig: () => ({ nginxDir: 'C:\\nginx', sslDir: 'C:\\ssl' }),
      isWindows: true,
      checkConfigDirAccess: () => denied,
      isInteractive: () => true,
      log: (line) => calls.push(line),
      requireElevation: async (opts) => {
        raised.push(opts);
        return { proceed: false, code: 0 };
      },
    },
  });
  check('Windows with a TTY offers the existing Relaunch as administrator flow with the same command',
    raised.length === 1 && raised[0].args.join(' ') === 'nginx reload'
    && raised[0].what === 'Reloading nginx' && raised[0].yes === false,
    JSON.stringify(raised[0]?.args));
  check('a hand-off exits 0 and prints no fix', ttyGate.proceed === false && ttyGate.code === 0);

  const noTtyLogs = [];
  let noTtyRaised = 0;
  const noTty = await ensureConfigDirAccess({
    args: ['ssl', 'renew', 'example.com'],
    deps: {
      loadConfig: () => ({ nginxDir: 'C:\\nginx', sslDir: 'C:\\ssl' }),
      isWindows: true,
      checkConfigDirAccess: () => denied,
      isInteractive: () => false,
      log: (line) => noTtyLogs.push(line),
      requireElevation: async () => { noTtyRaised += 1; return { proceed: false, code: 0 }; },
    },
  });
  check('Windows without a TTY prints the exact fix and exits 1 without elevation',
    noTty.code === 1 && noTtyRaised === 0 && noTtyLogs.join('\n').includes(denied.fix),
    noTtyLogs.join(' | '));

  const yesLogs = [];
  let yesRaised = 0;
  const withYes = await ensureConfigDirAccess({
    args: ['domains', 'delete', 'example.com'],
    yes: true,
    deps: {
      loadConfig: () => ({ nginxDir: 'C:\\nginx', sslDir: 'C:\\ssl' }),
      isWindows: true,
      checkConfigDirAccess: () => denied,
      isInteractive: () => true,
      log: (line) => yesLogs.push(line),
      requireElevation: async () => { yesRaised += 1; return { proceed: false, code: 0 }; },
    },
  });
  check('--yes prints the fix and exits 1, never relaunching',
    withYes.code === 1 && yesRaised === 0 && yesLogs.join('\n').includes(denied.fix));

  const linuxLogs = [];
  let linuxRaised = 0;
  const linux = await ensureConfigDirAccess({
    args: ['nginx', 'reload'],
    deps: {
      loadConfig: () => ({ nginxDir: '/etc/nginx', sslDir: '/etc/ssl' }),
      isWindows: false,
      checkConfigDirAccess: () => ({ ok: false, failures: [{ dir: '/etc/nginx', status: 'denied', code: 'EACCES' }], fix: null }),
      isInteractive: () => true,
      log: (line) => linuxLogs.push(line),
      requireElevation: async () => { linuxRaised += 1; return { proceed: true }; },
    },
  });
  const linuxText = linuxLogs.join('\n');
  check('Linux prints the sudo / Settings → Linux Permissions fix and never prompts',
    linux.code === 1 && linuxRaised === 0
    && /sudo ezz nginx reload/.test(linuxText) && /Settings → Linux Permissions/.test(linuxText),
    linuxText);

  // A write command runs the gate before calling core; denied stops it.
  const { domainsCommand } = await import(srcUrl('cli/commands/domains.js'));
  let coreCalled = false;
  const gateCap = capture({
    ensureConfigDirAccess: async () => ({ proceed: false, code: 1 }),
    findDomain: () => ({ name: 'example.com', enabled: false, configFile: 'x' }),
    handleHubDomainCommand: async () => { coreCalled = true; return { ok: true }; },
  });
  const gated = await domainsCommand('enable', ['example.com'], {
    flags: new Set(['json']), deps: gateCap.deps,
  });
  check('a write command refuses before core when the folder gate fails',
    gated === 1 && coreCalled === false);
}

// ─── 8. status lines ─────────────────────────────────────────────────────────

async function testStatusLines() {
  setGroup('8. service status additions');
  const menu = await import(srcUrl('cli/menus/service.js'));

  const serverStatus = {
    platform: 'win32',
    mode: 'server',
    mechanism: 'winsw',
    dataDir: 'C:\\ProgramData\\easy-devops',
    serverMode: true,
    serviceInstalled: true,
    registered: true,
    serviceVersion: '1.4.10',
    cliVersion: '1.4.10',
    service: { installed: true, registered: true, running: true, enabledOnBoot: true, state: 'running', restarts: 0 },
    daemon: { running: true, pid: 1, startedAt: Date.now() - 1000, detail: 'ok' },
    operator: { name: 'OMAR', sid: 'S-1', serviceControl: true, dataDir: true, verified: true },
    warnings: [],
  };

  const okOut = menu.buildStatusLines(serverStatus, {
    operatorConfigAccess: { ok: true, dirs: [{ dir: 'C:\\nginx', status: 'already' }], fix: null },
    failingRenewals: [],
  }).join('\n');
  check('Windows Server shows "Operator folder access: ok"', /Operator folder access: ok/.test(okOut));
  check('Windows Server omits the PM2-at-boot line (no PM2 access from the service account)',
    !/PM2 at boot:/.test(okOut));
  check('no failing-renewals line when there are none', !/Certificate renewals:/.test(okOut));

  const failedOut = menu.buildStatusLines(serverStatus, {
    operatorConfigAccess: {
      ok: false,
      dirs: [{ dir: 'C:\\nginx', status: 'failed', reason: 'read-back does not show the grant' }],
      fix: 'Run ezz service repair from an Administrator PowerShell.',
    },
    failingRenewals: [
      { domain: 'a.example.com', lastError: 'port 80 busy', failures: 3 },
      { domain: 'b.example.com', lastError: 'DNS failed\nmore detail', failures: 1 },
    ],
  }).join('\n');
  check('a failed operator folder access shows the reason and the fix',
    /Operator folder access: failed — C:\\nginx: read-back does not show the grant/.test(failedOut)
    && /Run ezz service repair from an Administrator PowerShell\./.test(failedOut));
  check('failing certificate renewals are printed with domain and reason',
    /Certificate renewals: 2 failing — a\.example\.com: port 80 busy; b\.example\.com: DNS failed/.test(failedOut));

  const linuxStatus = {
    ...serverStatus,
    platform: 'linux',
    mode: null,
    mechanism: 'systemd',
    serverMode: false,
    service: { installed: true, running: true, enabledOnBoot: true, state: 'active', restarts: 0 },
  };
  const daemonOut = menu.buildStatusLines(linuxStatus).join('\n');
  check('Linux shows "PM2 at boot: Easy DevOps daemon" by default',
    /PM2 at boot: Easy DevOps daemon/.test(daemonOut) && !/Operator folder access:/.test(daemonOut));
  const pm2Out = menu.buildStatusLines(linuxStatus, { pm2Boot: 'pm2-startup' }).join('\n');
  check('a recorded pm2-startup shows "PM2 at boot: pm2 startup"',
    /PM2 at boot: pm2 startup/.test(pm2Out));

  const personalStatus = {
    ...serverStatus,
    mode: 'personal',
    serverMode: false,
    mechanism: 'startup-supervisor',
    service: { installed: true, running: true, enabledOnBoot: false, state: 'running', restarts: 0 },
  };
  const personalOut = menu.buildStatusLines(personalStatus, { pm2Boot: 'pm2-startup' }).join('\n');
  check('Windows Personal also shows the PM2-at-boot line',
    /PM2 at boot: pm2 startup/.test(personalOut));
}

// ─── 9. static check: commands call core, not fs ─────────────────────────────

async function testStaticRules() {
  setGroup('9. static checks on src/cli/commands/*.js');
  const dir = path.join(ROOT, 'src', 'cli', 'commands');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
  check('the command modules exist', files.length >= 6, `${files.length} files: ${files.join(', ')}`);

  const bad = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    // No direct fs import at all in a command module: every write goes via core.
    if (/(?:from\s+|import\s*\(\s*)['"](?:node:)?fs(?:\/promises)?['"]/.test(text)) {
      bad.push(`${name}: imports fs directly`);
    }
    if (/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|renameSync|rename|rmSync)\s*\(/.test(text)) {
      bad.push(`${name}: calls an fs write function directly`);
    }
  }
  check('no command module imports fs or writes/renames nginx/SSL files itself',
    bad.length === 0, bad.join('; '));

  const required = {
    'domains.js': ['domains-db.js', 'nginx-apply.js'],
    'ssl.js': ['cert-renewal.js', 'cert-usage.js', 'ssl-issuer.js', 'nginx-apply.js'],
    'nginx.js': ['nginx-service.js', 'nginx-catchall.js'],
    'deploy.js': ['deploy/apps.js', 'deploy/status.js', 'deploy/engine.js', 'deploy/store.js'],
    'processes.js': ['runner.js'],
    'notifications.js': ['notifier.js'],
  };
  const missing = [];
  for (const [file, imports] of Object.entries(required)) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const core of imports) {
      if (!text.includes(core)) missing.push(`${file} -> ${core}`);
    }
  }
  check('each command module imports its shared core modules',
    missing.length === 0, missing.join('; '));
}

async function main() {
  process.stdout.write('\nCLI commands\n');
  process.stdout.write(`data dir: ${TEST_DATA_DIR}\n`);

  setGroup('0. the test environment');
  const dataDir = process.env.EASY_DEVOPS_DATA_DIR;
  check('the runner gave this suite a temporary data directory',
    Boolean(dataDir) && fs.existsSync(dataDir), dataDir);

  const commandIndex = await import(srcUrl('cli/commands/index.js'));

  await testEntrypoint(commandIndex.runCommand);
  await testDomains();
  await testSsl();
  await testNginx();
  await testDeploy();
  await testProcesses();
  await testAccessGate();
  await testStatusLines();
  await testStaticRules();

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
