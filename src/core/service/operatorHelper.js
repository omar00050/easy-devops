/**
 * core/service/operatorHelper.js
 *
 * The Windows Server operator helper's install/status/refresh side (Part A,
 * 1.4.11): the key file and its verified ACL, the copied pipe host script,
 * the scheduled task XML, and the CLI operations behind `ezz operator ...`.
 *
 * Nothing here spawns or changes anything unless it is called explicitly:
 * install/start/stop/restart/uninstall are user commands; refresh is only a
 * no-op unless the service-state record says the helper was installed, and it
 * never installs the helper by itself. Every collaborator (runFile, clock,
 * sleep, elevation, operator) is injectable so the suite never runs a real
 * schtasks, icacls, PowerShell, PM2 or service.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runFile as shellRunFile } from '../shell.js';
import { isWindows, isServerMode, neutralCwd } from '../platform.js';
import { renameWithRetry } from '../atomicState.js';
import { dbGet, dbSet } from '../db.js';
import { parseIcaclsListing, systemTool } from './acl.js';
import { operatorHelperPaths, packageVersion } from '../helper/run.js';
import { HELPER_TASK_NAME } from '../helper/protocol.js';
import { runtimeNodePath, runtimeDir } from './runtime.js';
import { SERVICE_ACCOUNT } from './winsw.js';
import * as windowsService from './windowsService.js';
import { resolveOperator, isAccountSid } from './operator.js';
import { getServiceIdentity, serviceAccountLabel } from './identity.js';
import {
  stopHelperProcesses,
  clearHelperSuspension,
  isHelperSuspended,
} from './helperControl.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPE_HOST_SOURCE = path.resolve(HERE, '..', 'helper', 'pipe-host.ps1');

const STATE_KEY = 'service-state';
const WAIT_TIMEOUT_MS = 15_000;
const WAIT_POLL_MS = 250;
const STATUS_FRESH_MS = 30_000;

export const helperPaths = operatorHelperPaths;

export function helperKeyPath(dataDir) {
  return operatorHelperPaths(dataDir).keyPath;
}

function identityDepsFor(deps = {}) {
  const picked = {};
  for (const key of [
    'isWindows', 'serviceIdentity', 'identityDeps', 'queryServiceAccount', 'currentToken',
    'resolveSid', 'virtualAccountSid', 'identityRunFile', 'identityRun', 'account',
    'serviceProcess', 'underServiceManager', 'programData', 'xmlPath', 'fsApi', 'now',
  ]) {
    if (deps && Object.prototype.hasOwnProperty.call(deps, key)) picked[key] = deps[key];
  }
  return picked;
}

async function resolveLiveIdentity(dataDir, deps = {}) {
  if (deps.serviceIdentity && typeof deps.serviceIdentity === 'object') return deps.serviceIdentity;
  try {
    return await getServiceIdentity({ dataDir, fresh: true, deps: identityDepsFor(deps) });
  } catch {
    return null;
  }
}

export function helperStatusPath(dataDir) {
  return operatorHelperPaths(dataDir).statusPath;
}

/** This package's version, the version the helper must report. */
function currentVersion(deps = {}) {
  try {
    return deps.version ?? packageVersion();
  } catch {
    return '0.0.0';
  }
}

function valueOrCall(value, fallback) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer ?? fallback;
  } catch {
    return fallback;
  }
}

async function callMaybe(value, fallback, args) {
  const fn = value ?? fallback;
  try {
    return typeof fn === 'function' ? await fn(args ?? {}) : await fn;
  } catch {
    return null;
  }
}

function outputOf(result) {
  return `${result?.stdout ?? ''}${result?.stderr ? `${result?.stdout ? '\n' : ''}${result.stderr}` : ''}`.trim();
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? '';
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const TASK_NAMESPACE = 'http://schemas.microsoft.com/windows/2004/02/mit/task';
const TASK_VERSION = '1.3';
const TASK_XML_DECLARATION = '<?xml version="1.0" encoding="UTF-16"?>';

/**
 * A minimal, strict XML parser for the task document this module builds.
 * Returns the root element, or throws with the first well-formedness problem.
 * Entities are decoded so validation sees the real text values.
 */
function parseTaskXml(text) {
  const source = String(text ?? '');
  let at = 0;
  const stack = [];
  let root = null;
  const decode = (value) => value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name]));

  const pushText = (raw) => {
    if (!raw) return;
    if (stack.length === 0) {
      if (raw.trim()) throw new Error('text outside the root element');
      return;
    }
    if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(raw)) {
      throw new Error('an unescaped or unknown entity in the XML');
    }
    stack[stack.length - 1].children.push({ text: decode(raw) });
  };

  while (at < source.length) {
    const lt = source.indexOf('<', at);
    if (lt === -1) {
      pushText(source.slice(at));
      break;
    }
    pushText(source.slice(at, lt));
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2);
      if (end === -1) throw new Error('an unterminated XML declaration');
      const decl = source.slice(lt, end + 2);
      if (stack.length > 0 || root) throw new Error('an XML declaration inside the document');
      const match = /^<\?xml\s+version="1\.0"\s+encoding="([^"]+)"\?>$/.exec(decl);
      if (!match) throw new Error(`an unexpected XML declaration: ${decl}`);
      root = { declarationEncoding: match[1] };
      at = end + 2;
      continue;
    }
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) throw new Error('an unterminated comment');
      at = end + 3;
      continue;
    }
    const gt = source.indexOf('>', lt + 1);
    if (gt === -1) throw new Error('an unterminated tag');
    const raw = source.slice(lt + 1, gt);
    if (!raw) throw new Error('an empty tag');
    at = gt + 1;

    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) throw new Error(`mismatched closing tag </${name}>`);
      continue;
    }

    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1).trimEnd() : raw;
    const nameMatch = /^([A-Za-z_][\w.-]*)/.exec(body);
    if (!nameMatch) throw new Error(`an invalid tag <${raw}>`);
    const name = nameMatch[1];
    const attrs = {};
    let rest = body.slice(name.length);
    const attrPattern = /^\s+([A-Za-z_][\w.-]*)="([^"]*)"/;
    while (rest.trim()) {
      const attrMatch = attrPattern.exec(rest);
      if (!attrMatch) throw new Error(`an invalid attribute on <${name}>`);
      if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(attrMatch[2])) {
        throw new Error(`an unescaped or unknown entity in an attribute of <${name}>`);
      }
      attrs[attrMatch[1]] = decode(attrMatch[2]);
      rest = rest.slice(attrMatch[0].length);
    }
    const node = { name, attrs, children: [] };
    if (stack.length > 0) stack[stack.length - 1].children.push(node);
    else if (root && root.node) throw new Error('more than one root element');
    else if (!root) root = { declarationEncoding: null, node };
    else root.node = node;
    if (!selfClosing) stack.push(node);
  }
  if (stack.length > 0) throw new Error(`unclosed element <${stack[stack.length - 1].name}>`);
  if (!root?.node) throw new Error('no root element');
  return root;
}

function elementChildren(node, name) {
  return (node?.children ?? []).filter((child) => child.name === name);
}

function elementText(node, name) {
  const child = elementChildren(node, name)[0];
  if (!child) return null;
  return child.children.filter((c) => typeof c.text === 'string').map((c) => c.text).join('');
}

const ISO_DURATION = /^P(?=\d|T)(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/;
const BOOLEANS = new Set(['true', 'false']);

/**
 * Validates the generated task XML against the requirements this module
 * relies on (the deployment suite additionally validates the same output
 * against the official Task Scheduler XSD fixture). Never throws.
 *
 * @param {string} xml
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function validateHelperTaskXml(xml) {
  const problems = [];
  let parsed;
  try {
    parsed = parseTaskXml(xml);
  } catch (error) {
    return { ok: false, problems: [error?.message ?? String(error)] };
  }
  if (parsed.declarationEncoding !== 'UTF-16') {
    problems.push('the XML declaration must say encoding="UTF-16"');
  }
  const task = parsed.node;
  if (task.name !== 'Task') problems.push(`the root element must be Task, got ${task.name}`);
  if (task.attrs.xmlns !== TASK_NAMESPACE) problems.push('the task namespace is missing or wrong');
  if (task.attrs.version !== TASK_VERSION) problems.push(`the Task version must be ${TASK_VERSION}`);
  const allowedRootChildren = new Set(['RegistrationInfo', 'Triggers', 'Principals', 'Settings', 'Data', 'Actions']);
  for (const child of task.children) {
    if (child.name && !allowedRootChildren.has(child.name)) {
      problems.push(`unknown Task element ${child.name}`);
    }
  }

  const principals = elementChildren(task, 'Principals')[0];
  const principal = elementChildren(principals, 'Principal')[0];
  if (!principal) problems.push('Principals/Principal is missing');
  else {
    if (principal.attrs.id !== 'Author') problems.push('Principal id must be Author');
    const userId = elementText(principal, 'UserId');
    if (!userId || !userId.trim()) problems.push('UserId must not be empty');
    if (elementText(principal, 'LogonType') !== 'S4U') problems.push('LogonType must be S4U');
    if (elementText(principal, 'RunLevel') !== 'LeastPrivilege') problems.push('RunLevel must be LeastPrivilege');
  }

  const bootstrap = elementChildren(elementChildren(task, 'Triggers')[0], 'BootTrigger')[0];
  if (!bootstrap) problems.push('Triggers/BootTrigger is missing');

  const settings = elementChildren(task, 'Settings')[0];
  if (!settings) problems.push('Settings is missing');
  else {
    const allowedSettings = new Set([
      'AllowStartOnDemand', 'RestartOnFailure', 'MultipleInstancesPolicy',
      'DisallowStartIfOnBatteries', 'StopIfGoingOnBatteries', 'AllowHardTerminate',
      'StartWhenAvailable', 'NetworkProfileName', 'RunOnlyIfNetworkAvailable',
      'WakeToRun', 'Enabled', 'Hidden', 'DeleteExpiredTaskAfter', 'IdleSettings',
      'NetworkSettings', 'ExecutionTimeLimit', 'Priority', 'RunOnlyIfIdle',
      'UseUnifiedSchedulingEngine', 'DisallowStartOnRemoteAppSession',
    ]);
    for (const node of settings.children) {
      if (!node.name) continue;
      if (!allowedSettings.has(node.name)) {
        problems.push(`unknown Settings element ${node.name}`);
        continue;
      }
      if (['DisallowStartIfOnBatteries', 'StopIfGoingOnBatteries', 'AllowHardTerminate', 'StartWhenAvailable',
        'RunOnlyIfNetworkAvailable', 'AllowStartOnDemand', 'Enabled', 'Hidden', 'RunOnlyIfIdle', 'WakeToRun']
        .includes(node.name)) {
        const text = node.children.map((c) => c.text ?? '').join('');
        if (!BOOLEANS.has(text)) problems.push(`Settings/${node.name} must be lowercase true or false`);
      }
    }
    const priority = String(elementText(settings, 'Priority') ?? '').trim();
    if (!/^(?:10|[0-9])$/.test(priority)) problems.push('Settings/Priority must be a number from 0 to 10');
    const policy = elementText(settings, 'MultipleInstancesPolicy');
    if (policy !== 'IgnoreNew') problems.push('MultipleInstancesPolicy must be IgnoreNew');
    const limit = elementText(settings, 'ExecutionTimeLimit');
    if (!limit || !ISO_DURATION.test(limit)) problems.push('ExecutionTimeLimit must be an ISO 8601 duration (PT0S)');
    const restart = elementChildren(settings, 'RestartOnFailure')[0];
    if (!restart) problems.push('Settings/RestartOnFailure is missing');
    else {
      const interval = elementText(restart, 'Interval');
      if (!interval || !ISO_DURATION.test(interval)) problems.push('RestartOnFailure/Interval must be an ISO 8601 duration');
      const count = elementText(restart, 'Count');
      if (!/^(?:[1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-5])$/.test(String(count ?? ''))) {
        problems.push('RestartOnFailure/Count must be a number from 1 to 255');
      }
    }
  }

  const actions = elementChildren(task, 'Actions')[0];
  const exec = elementChildren(actions, 'Exec')[0];
  if (!actions) problems.push('Actions is missing');
  else if (!exec) problems.push('Actions/Exec is missing');
  else {
    if (actions.attrs.Context !== 'Author') problems.push('Actions Context must be Author');
    const command = elementText(exec, 'Command');
    if (!command || !command.trim()) problems.push('Exec/Command must not be empty');
    else if (command.length > 260) problems.push('Exec/Command must be at most 260 characters (pathType)');
    const args = elementText(exec, 'Arguments');
    if (!args || !args.trim()) problems.push('Exec/Arguments must not be empty');
    if (argumentsQuoted(args) === false) problems.push('Exec/Arguments must quote the entry script path');
    const cwd = elementText(exec, 'WorkingDirectory');
    if (cwd !== null && !cwd.trim()) problems.push('Exec/WorkingDirectory must not be empty when present');
    if (cwd !== null && cwd.length > 260) problems.push('Exec/WorkingDirectory must be at most 260 characters (pathType)');
  }
  return { ok: problems.length === 0, problems };
}

function argumentsQuoted(args) {
  if (typeof args !== 'string') return false;
  return /^"[^"]+" _operator-helper$/.test(args);
}

/** UTF-16 LE with a BOM: the encoding schtasks.exe /Create /XML reads. */
export function encodeHelperTaskXml(xml) {
  const text = String(xml ?? '');
  const body = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(body, 'utf16le')]);
}

function safeKeyPath(value) {
  const text = String(value ?? '');
  if (!text || /["\x00-\x1f]/.test(text)) {
    throw new Error(`refusing an unusual helper path: ${JSON.stringify(value)}`);
  }
  return text;
}

// ─── Task XML and launch targets ─────────────────────────────────────────────

/**
 * The pinned runtime copy the helper task runs: `<ProgramData>/runtime/node.exe`
 * and `<ProgramData>/runtime/app/src/cli/index.js`. Both must exist.
 *
 * @param {{ dataDir?: string, deps?: Object }} [opts]
 * @returns {{ ok: true, nodeExe: string, entryScript: string, workingDir: string }
 *          | { ok: false, reason: string }}
 */
export function helperLaunchTargets({ dataDir, deps = {} } = {}) {
  try {
    const nodeExe = deps.nodeExe
      ?? (typeof deps.runtimeNodePath === 'function' ? deps.runtimeNodePath(dataDir) : runtimeNodePath(dataDir));
    const baseDir = typeof deps.runtimeDir === 'function'
      ? deps.runtimeDir(dataDir)
      : (deps.runtimeDir ?? runtimeDir(dataDir));
    const entryScript = deps.entryScript ?? path.join(baseDir, 'app', 'src', 'cli', 'index.js');
    const workingDir = deps.workingDir ?? neutralCwd();
    const exists = typeof deps.existsSync === 'function'
      ? deps.existsSync
      : (file) => fs.existsSync(file);

    if (!nodeExe || !exists(nodeExe)) {
      return {
        ok: false,
        reason: `the pinned runtime node.exe is missing at ${nodeExe || '(unknown)'}. Run ezz service repair from an Administrator PowerShell, then run ezz operator install again.`,
      };
    }
    if (!entryScript || !exists(entryScript)) {
      return {
        ok: false,
        reason: `the runtime copy's entry point is missing at ${entryScript || '(unknown)'}. Run ezz service repair from an Administrator PowerShell, then run ezz operator install again.`,
      };
    }
    return { ok: true, nodeExe, entryScript, workingDir };
  } catch (error) {
    return { ok: false, reason: `could not resolve the runtime copy: ${error?.message ?? error}` };
  }
}

/**
 * The Task Scheduler XML for the operator helper: S4U, least privilege, one
 * boot trigger, on-demand start, no execution time limit, restart on failure.
 * Every value is XML-escaped.
 *
 * @param {{ nodeExe: string, entryScript: string, operatorUserId: string,
 *   workingDir?: string }} opts
 * @returns {string}
 */
export function buildHelperTaskXml({ nodeExe, entryScript, operatorUserId, workingDir = neutralCwd() }) {
  const user = operatorUserId ?? '';
  const cwd = workingDir ?? neutralCwd();
  if (typeof nodeExe !== 'string' || !nodeExe.trim()) {
    throw new Error('the operator helper task needs a node.exe path');
  }
  if (typeof entryScript !== 'string' || !entryScript.trim()) {
    throw new Error('the operator helper task needs the entry script path');
  }
  if (typeof user !== 'string' || !user.trim()) {
    throw new Error('the operator helper task needs the operator account');
  }
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('the operator helper task needs a working directory');
  }
  const args = `"${entryScript}" _operator-helper`;
  return [
    TASK_XML_DECLARATION,
    `<Task version="${TASK_VERSION}" xmlns="${TASK_NAMESPACE}">`,
    '  <RegistrationInfo>',
    '    <Description>Easy DevOps operator helper: runs allow-listed PM2, npm and git commands for the background service.</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <BootTrigger>',
    '      <Enabled>true</Enabled>',
    '    </BootTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xmlEscape(user)}</UserId>`,
    '      <LogonType>S4U</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>3</Count>',
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(nodeExe)}</Command>`,
    `      <Arguments>${xmlEscape(args)}</Arguments>`,
    `      <WorkingDirectory>${xmlEscape(cwd)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

// ─── Key file, ACL and script copy ───────────────────────────────────────────

function normalizeTrustee(value) {
  return String(value ?? '').trim().replace(/^\*/, '').toUpperCase();
}

function trusteeMatches(aceTrustee, candidates) {
  const key = normalizeTrustee(aceTrustee);
  return candidates.map(normalizeTrustee).includes(key);
}

function hasAllowAce(aces, candidates, levels) {
  return aces.some((ace) => {
    if ((ace.permissions ?? []).some((permission) => /^deny$/i.test(permission))) return false;
    if (!trusteeMatches(ace.trustee, candidates)) return false;
    if (!levels) return true;
    return (ace.permissions ?? []).some((permission) => levels.test(String(permission ?? '').trim()));
  });
}

/**
 * Creates the helper key when missing (never rotates an existing one), applies
 * the restrictive ACL, reads it back and fails closed if any trustee is
 * missing or any other allow trustee is present. On a fresh failure the key it
 * created is deleted again and `restored` is true.
 *
 * @param {{ dataDir: string, operatorSid: string, operatorName?: string|null, deps?: Object }} opts
 * @returns {Promise<{ ok: boolean, reason?: string, restored?: boolean, created?: boolean,
 *   keyPath?: string, serviceTrustee?: string }>}
 */
export async function ensureHelperKey({ dataDir, operatorSid, operatorName = null, deps = {} } = {}) {
  if (!isAccountSid(operatorSid)) {
    return { ok: false, reason: 'no valid operator account SID is recorded, so the helper key cannot be locked to the operator', restored: false };
  }
  const runFile = deps.runFile ?? shellRunFile;
  if (process.env.EZ_TEST === '1' && !deps.runFile) {
    return { ok: false, reason: 'the helper key ACL cannot be verified in test mode without an injected runFile', restored: false };
  }

  const paths = operatorHelperPaths(dataDir);
  let keyPath;
  try {
    keyPath = safeKeyPath(paths.keyPath);
  } catch (error) {
    return { ok: false, reason: error.message, restored: false };
  }

  let created = false;
  let keyWritten = false;
  try {
    if (!fs.existsSync(keyPath)) {
      fs.mkdirSync(paths.dir, { recursive: true });
      const keyHex = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(keyPath, keyHex, { mode: 0o600, flag: 'wx' });
      keyWritten = true;
      created = true;
    }
  } catch (error) {
    return { ok: false, reason: `could not create the helper key at ${keyPath}: ${error?.message ?? error}`, restored: false };
  }

  const serviceTrustee = typeof deps.serviceAccountSid === 'string' && deps.serviceAccountSid.trim()
    ? `*${deps.serviceAccountSid.trim()}`
    : (typeof deps.serviceAccount === 'string' && deps.serviceAccount.trim()
      ? deps.serviceAccount.trim()
      : SERVICE_ACCOUNT);

  const serviceTrustees = [];
  const addServiceTrustee = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return;
    if (!serviceTrustees.some((entry) => normalizeTrustee(entry) === normalizeTrustee(text))) {
      serviceTrustees.push(text);
    }
  };
  addServiceTrustee(SERVICE_ACCOUNT);
  addServiceTrustee(serviceTrustee);
  if (deps.serviceIdentity && typeof deps.serviceIdentity === 'object') {
    if (deps.serviceIdentity.sid) addServiceTrustee(`*${deps.serviceIdentity.sid}`);
    if (deps.serviceIdentity.configuredAccount) addServiceTrustee(deps.serviceIdentity.configuredAccount);
  }
  const fullTrustees = new Set(['S-1-5-18', 'S-1-5-32-544']);
  const readTrustees = [];
  const coveredServiceTrustees = [];
  for (const trustee of [...serviceTrustees, `*${operatorSid}`]) {
    const key = normalizeTrustee(trustee);
    if (!key) continue;
    if (fullTrustees.has(key)) {
      if (trustee !== `*${operatorSid}` && !coveredServiceTrustees.includes(key)) coveredServiceTrustees.push(key);
      continue;
    }
    if (!readTrustees.some((entry) => normalizeTrustee(entry) === key)) readTrustees.push(trustee);
  }
  const grants = [
    '*S-1-5-18:F',
    '*S-1-5-32-544:F',
    ...readTrustees.map((trustee) => `${trustee}:R`),
  ];

  const cleanup = () => {
    if (!created) return false;
    try { fs.rmSync(keyPath, { force: true }); } catch { /* fail closed below either way */ }
    return true;
  };

  const icacls = systemTool('icacls.exe');
  let grantResult;
  try {
    grantResult = await runFile(icacls, [keyPath, '/inheritance:r', '/grant:r', ...grants, '/L', '/Q'], { timeout: 30_000 });
  } catch (error) {
    const restored = cleanup();
    return { ok: false, reason: `could not set the helper key permissions: ${error?.message ?? error}`, restored };
  }
  if (!grantResult?.success) {
    const restored = cleanup();
    return {
      ok: false,
      reason: `could not set the helper key permissions: ${firstLine(outputOf(grantResult)) || 'icacls failed'}`,
      restored,
    };
  }

  let readResult;
  try {
    readResult = await runFile(icacls, [keyPath, '/L', '/Q'], { timeout: 30_000 });
  } catch (error) {
    const restored = cleanup();
    return { ok: false, reason: `could not read back the helper key permissions: ${error?.message ?? error}`, restored };
  }
  if (!readResult?.success) {
    const restored = cleanup();
    return {
      ok: false,
      reason: `could not read back the helper key permissions: ${firstLine(outputOf(readResult)) || 'icacls failed'}`,
      restored,
    };
  }

  const entries = parseIcaclsListing(readResult.stdout ?? '');
  const entry = entries.find((candidate) => candidate.aces?.length > 0) ?? entries[0] ?? null;
  const aces = entry?.aces ?? [];
  const systemNames = ['NT AUTHORITY\\SYSTEM', 'SYSTEM', 'S-1-5-18', '*S-1-5-18'];
  const adminNames = ['BUILTIN\\Administrators', 'Administrators', 'S-1-5-32-544', '*S-1-5-32-544'];
  const serviceNames = [
    ...serviceTrustees,
    ...serviceTrustees.map((trustee) => (trustee.startsWith('*') ? trustee.slice(1) : `*${trustee}`)),
    SERVICE_ACCOUNT,
    ...(deps.serviceAccountSid ? [`*${deps.serviceAccountSid}`, deps.serviceAccountSid] : []),
    ...(coveredServiceTrustees.includes('S-1-5-18') ? systemNames : []),
    ...(coveredServiceTrustees.includes('S-1-5-32-544') ? adminNames : []),
  ];
  const operatorNames = [`*${operatorSid}`, operatorSid, ...(operatorName ? [operatorName] : [])];
  const allAllowed = [...systemNames, ...adminNames, ...serviceNames, ...operatorNames];
  const liveLabel = serviceAccountLabel(deps.serviceIdentity && typeof deps.serviceIdentity === 'object'
    ? deps.serviceIdentity
    : { configuredAccount: SERVICE_ACCOUNT }, SERVICE_ACCOUNT);

  let problem = null;
  if (!entry || aces.length === 0) {
    problem = `the helper key permissions could not be read back from ${keyPath}`;
  } else if (!hasAllowAce(aces, systemNames, /^(?:F|GA)$/i)) {
    problem = 'the helper key does not give SYSTEM full control';
  } else if (!hasAllowAce(aces, adminNames, /^(?:F|GA)$/i)) {
    problem = 'the helper key does not give Administrators full control';
  } else if (!hasAllowAce(aces, serviceNames, /^(?:R|RX|M|F|GA)$/i)) {
    problem = `the helper key does not give ${liveLabel} read access`;
  } else if (!hasAllowAce(aces, operatorNames, /^(?:R|RX|M|F|GA)$/i)) {
    problem = `the helper key does not give the operator (${operatorSid}) read access`;
  }
  if (!problem) {
    for (const ace of aces) {
      if ((ace.permissions ?? []).some((permission) => /^deny$/i.test(permission))) continue;
      if (!trusteeMatches(ace.trustee, allAllowed)) {
        problem = `the helper key gives ${ace.trustee} access, which is not allowed`;
        break;
      }
    }
  }

  if (problem) {
    const restored = cleanup();
    return { ok: false, reason: problem, restored };
  }
  return { ok: true, created, keyPath, serviceTrustee, keyWritten };
}

/**
 * Copies the packaged PowerShell pipe host to `<dataDir>/operator-helper/pipe-host.ps1`
 * atomically.
 *
 * @param {{ dataDir: string, deps?: Object }} opts
 * @returns {{ ok: boolean, path?: string, reason?: string }}
 */
export function copyHelperScript({ dataDir, deps = {} } = {}) {
  const paths = operatorHelperPaths(dataDir);
  const source = deps.pipeHostSource ?? PIPE_HOST_SOURCE;
  const target = paths.scriptPath;
  let temp = null;
  try {
    const body = fs.readFileSync(source);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    temp = path.join(path.dirname(target), `.pipe-host-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
    renameWithRetry(temp, target);
    temp = null;
    return { ok: true, path: target };
  } catch (error) {
    if (temp) {
      try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    }
    return { ok: false, reason: `could not copy the operator helper script to ${target}: ${error?.message ?? error}` };
  }
}

// ─── Status ──────────────────────────────────────────────────────────────────

function readHelperStateFile(dataDir) {
  try {
    const raw = fs.readFileSync(operatorHelperPaths(dataDir).statusPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function recordedHelper(deps = {}) {
  try {
    if (deps.record !== undefined) return deps.record;
    const state = typeof deps.dbGet === 'function' ? deps.dbGet(STATE_KEY) : dbGet(STATE_KEY);
    return state?.operatorHelper ?? null;
  } catch {
    return null;
  }
}

function readTaskStatus({ runFile, deps = {} } = {}) {
  try {
    if (process.env.EZ_TEST === '1' && !deps.runFile) return { installed: false, running: false, skipped: true };
    if (typeof deps.taskQuery === 'function') {
      const result = deps.taskQuery();
      if (!result?.success) return { installed: false, running: false };
      return {
        installed: true,
        running: /status\s*:\s*running/i.test(String(result.stdout ?? '')) || /^\s*running\s*$/im.test(String(result.stdout ?? '')),
      };
    }
    return null;
  } catch {
    return { installed: false, running: false };
  }
}

async function queryTask({ runFile, deps = {} } = {}) {
  const shortcut = readTaskStatus({ runFile, deps });
  if (shortcut) return shortcut;
  try {
    const result = await runFile(
      systemTool('schtasks.exe'),
      ['/Query', '/TN', HELPER_TASK_NAME, '/FO', 'LIST'],
      { timeout: 15_000 },
    );
    const text = String(result?.stdout ?? '');
    return {
      installed: result?.success === true,
      running: result?.success === true
        && (/status\s*:\s*running/i.test(text) || /^\s*running\s*$/im.test(text)),
    };
  } catch {
    return { installed: false, running: false };
  }
}

function helperText({ state, version, expectedVersion, lastError, fix, serviceConnected = false, serviceReason = null }) {
  if (state === 'not_installed') {
    return 'Operator helper: not installed (optional) — install with ezz operator install from an Administrator PowerShell (Settings → Service also offers it).';
  }
  if (state === 'running') {
    if (serviceConnected) return `Operator helper: running, service connected (v${version ?? expectedVersion})`;
    const reason = typeof serviceReason === 'string' && serviceReason.trim()
      ? serviceReason.trim()
      : 'the Easy DevOps service has not connected yet';
    return `Operator helper: running, service not connected: ${reason}`;
  }
  if (state === 'stopped') return 'Operator helper: stopped — start it with ezz operator start (Administrator PowerShell).';
  if (state === 'failed') {
    const detail = lastError === 'pipe_host_version_mismatch' && serviceReason
      ? serviceReason
      : lastError;
    return `Operator helper: failed — ${detail}. Fix: ${fix}`;
  }
  if (state === 'version_mismatch') {
    return `Operator helper: failed — version mismatch (helper v${version}, service v${expectedVersion}). Fix: run ezz service repair from an Administrator PowerShell.`;
  }
  return '';
}

function failureFix(lastError) {
  const code = String(lastError ?? '');
  if (/key_missing|operator_not_recorded/i.test(code)) {
    return 'run ezz operator install from an Administrator PowerShell.';
  }
  if (/version_mismatch|pipe_host_version_mismatch|stale pipe-host/i.test(code)) {
    return 'run ezz service repair from an Administrator PowerShell.';
  }
  return 'run ezz operator restart from an Administrator PowerShell.';
}

/**
 * What `ezz operator status`, `ezz service status` and the dashboard show.
 * Never throws and never spawns on Linux or Windows Personal mode.
 *
 * @param {{ dataDir?: string, deps?: Object }} [opts]
 * @returns {Promise<Object>}
 */
export async function helperStatus({ dataDir, deps = {} } = {}) {
  const expectedVersion = currentVersion(deps);
  const base = {
    supported: false,
    installed: false,
    installedByRecord: false,
    running: false,
    state: 'unsupported',
    version: null,
    expectedVersion,
    serviceConnected: false,
    serviceReason: null,
    serviceAccount: null,
    serviceSid: null,
    lastError: null,
    fix: null,
    text: '',
  };
  try {
    const windows = valueOrCall(deps.isWindows, isWindows);
    const server = valueOrCall(deps.isServerMode, isServerMode);
    if (!windows || !server) return base;

    const dir = dataDir ?? valueOrCall(deps.getDataDir, null)
      ?? (await import('../platform.js')).getDataDir();
    const record = recordedHelper(deps);
    const installedByRecord = record?.installed === true;
    const runFile = deps.runFile ?? shellRunFile;
    const task = await queryTask({ runFile, deps });
    const installed = task.installed === true;
    const status = readHelperStateFile(dir);
    const version = typeof status?.version === 'string' && status.version ? status.version : null;
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    const freshMs = Number.isFinite(deps.freshMs) ? deps.freshMs : STATUS_FRESH_MS;
    let atMs = null;
    if (status?.at) {
      const parsed = Date.parse(status.at);
      if (Number.isFinite(parsed)) atMs = parsed;
    }
    const fresh = atMs !== null && (now - atMs) <= freshMs;
    const lastError = typeof status?.lastError === 'string' && status.lastError
      ? status.lastError
      : (typeof status?.lastError === 'string' ? status.lastError : null);
    const serviceConnected = status?.serviceConnected === true;
    const serviceReason = typeof status?.serviceReason === 'string' && status.serviceReason
      ? status.serviceReason
      : null;
    const serviceAccount = typeof status?.serviceAccount === 'string' && status.serviceAccount
      ? status.serviceAccount
      : null;
    const serviceSid = typeof status?.serviceSid === 'string' && status.serviceSid
      ? status.serviceSid
      : null;
    const running = task.running === true || (fresh && status?.pipeReady === true);

    let state;
    if (!installed) state = 'not_installed';
    else if (version !== null && version !== expectedVersion) state = 'version_mismatch';
    else if (lastError === 'pipe_host_version_mismatch') state = 'failed';
    else if (lastError && !fresh) state = 'failed';
    else if (fresh && status?.pipeReady === true) state = 'running';
    else state = 'stopped';

    let fix = null;
    if (state === 'not_installed') fix = 'run ezz operator install from an Administrator PowerShell.';
    else if (state === 'stopped') fix = 'run ezz operator start from an Administrator PowerShell.';
    else if (state === 'failed') fix = failureFix(lastError);
    else if (state === 'version_mismatch') fix = 'run ezz service repair from an Administrator PowerShell.';

    const text = helperText({
      state,
      version,
      expectedVersion,
      lastError,
      fix,
      serviceConnected,
      serviceReason,
    });
    return {
      supported: true,
      installed,
      installedByRecord,
      running,
      state,
      version,
      expectedVersion,
      serviceConnected,
      serviceReason,
      serviceAccount,
      serviceSid,
      lastError: lastError || null,
      fix,
      text,
    };
  } catch (error) {
    return { ...base, lastError: error?.message ?? String(error) };
  }
}

/** A stable shape for `service.status().operatorHelper`. */
export function operatorHelperServiceState(status) {
  const s = status && typeof status === 'object' ? status : {};
  return {
    supported: s.supported === true,
    installed: s.installed === true,
    installedByRecord: s.installedByRecord === true,
    running: s.running === true,
    state: typeof s.state === 'string' ? s.state : 'unsupported',
    version: s.version ?? null,
    expectedVersion: s.expectedVersion ?? currentVersion(),
    serviceConnected: s.serviceConnected === true,
    serviceReason: s.serviceReason ?? null,
    serviceAccount: s.serviceAccount ?? null,
    serviceSid: s.serviceSid ?? null,
    lastError: s.lastError ?? null,
    fix: s.fix ?? null,
    text: typeof s.text === 'string' ? s.text : '',
  };
}

/**
 * Merges `service-state.operatorHelper` without touching any other key in the
 * service-state record.
 */
export function recordOperatorHelper(record) {
  const existing = dbGet(STATE_KEY) ?? {};
  const previous = existing.operatorHelper && typeof existing.operatorHelper === 'object'
    ? existing.operatorHelper
    : {};
  const next = { ...previous, ...(record ?? {}) };
  dbSet(STATE_KEY, { ...existing, operatorHelper: next });
  return next;
}

// ─── Elevation and waiting ───────────────────────────────────────────────────

async function elevationFailure(action, deps = {}) {
  const probe = deps.isElevated ?? windowsService.isElevated;
  let elevated = null;
  try {
    elevated = await callMaybe(probe, windowsService.isElevated, {});
  } catch {
    elevated = false;
  }
  if (elevated === true) return null;
  return {
    ok: false,
    code: 'elevation_required',
    needsElevation: true,
    command: `ezz operator ${action}`,
    shell: 'Administrator PowerShell',
    fix: `Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ezz operator ${action}`,
  };
}

async function waitForReady({ dataDir, expectedVersion, timeoutMs = WAIT_TIMEOUT_MS, pollMs = WAIT_POLL_MS, deps = {} }) {
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const sleep = typeof deps.sleep === 'function'
    ? deps.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const started = now();
  const statusPath = operatorHelperPaths(dataDir).statusPath;
  let last = null;
  for (;;) {
    try {
      const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      last = parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      last = null;
    }
    if (last && last.version === expectedVersion && last.pipeReady === true) {
      return { ready: true, status: last };
    }
    const elapsed = now() - started;
    if (elapsed >= timeoutMs) {
      const seconds = Math.max(1, Math.round(timeoutMs / 1000));
      const reason = last?.lastError
        ? `the operator helper did not become ready: ${last.lastError}`
        : `the operator helper did not write a ready status within ${seconds}s`;
      return { ready: false, status: last, reason };
    }
    const remaining = timeoutMs - elapsed;
    await sleep(Math.max(1, Math.min(pollMs, remaining)));
  }
}

// ─── Install / start / stop / restart / uninstall ───────────────────────────

/**
 * Installs the operator helper (Windows Server only, elevated). Creates the
 * key and its verified ACL, copies the pipe host script, registers the
 * scheduled task from the XML, starts it and waits for its first heartbeat.
 * Never called by service install, repair, recover or update.
 */
export async function installOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  const server = valueOrCall(deps.isServerMode, isServerMode);
  if (!windows || !server) {
    return {
      ok: false,
      code: 'unsupported',
      reason: 'The operator helper is only available on Windows Server in Server mode. Nothing was changed.',
      fix: 'Use PM2 from your own account (ezz processes) on this machine.',
    };
  }

  const denied = await elevationFailure('install', deps);
  if (denied) return denied;

  const runFile = deps.runFile ?? shellRunFile;
  let operator = deps.operator;
  if (!operator) {
    try {
      operator = await (deps.resolveOperator ?? resolveOperator)({});
    } catch (error) {
      operator = null;
    }
  }
  if (!operator || !isAccountSid(operator.sid)) {
    return {
      ok: false,
      code: 'operator_not_recorded',
      reason: 'No operator account with a SID is recorded yet, so the helper task cannot be created.',
      fix: 'Run ezz service repair from an Administrator PowerShell while signed in as the operator account, then run ezz operator install again.',
    };
  }

  const targets = helperLaunchTargets({ dataDir, deps });
  if (!targets.ok) {
    return {
      ok: false,
      code: 'runtime_missing',
      reason: targets.reason,
      fix: 'Run ezz service repair from an Administrator PowerShell to refresh the runtime copy, then run ezz operator install again.',
    };
  }

  const paths = operatorHelperPaths(dataDir);
  let xml;
  try {
    xml = buildHelperTaskXml({
      nodeExe: targets.nodeExe,
      entryScript: targets.entryScript,
      operatorUserId: operator.name || operator.sid,
      workingDir: targets.workingDir,
    });
  } catch (error) {
    return {
      ok: false,
      code: 'task_xml_invalid',
      reason: `could not build the operator helper task XML: ${error?.message ?? error}`,
      fix: 'Run ezz service repair from an Administrator PowerShell, then run ezz operator install again.',
    };
  }
  const validation = validateHelperTaskXml(xml);
  if (!validation.ok) {
    return {
      ok: false,
      code: 'task_xml_invalid',
      reason: `the operator helper task XML failed validation: ${validation.problems.join('; ')}. Nothing was registered.`,
      fix: 'Run ezz operator install --dry-run from an Administrator PowerShell to print the task definition.',
    };
  }
  const xmlBytes = encodeHelperTaskXml(xml);
  const launchHash = crypto.createHash('sha256').update(xml).digest('hex');

  // Snapshot what already exists so a registration failure removes only what
  // this attempt created and never a working helper's files.
  const keyExisted = fs.existsSync(paths.keyPath);
  const scriptExisted = fs.existsSync(paths.scriptPath);
  let previousScript = null;
  if (scriptExisted) {
    try { previousScript = fs.readFileSync(paths.scriptPath); } catch { previousScript = null; }
  }
  let hadTask = false;

  const rollbackHalfInstall = async () => {
    if (!keyExisted) {
      try { fs.rmSync(paths.keyPath, { force: true }); } catch { /* report through session below */ }
    }
    if (!scriptExisted) {
      try { fs.rmSync(paths.scriptPath, { force: true }); } catch { /* report through session below */ }
    } else if (previousScript) {
      try { fs.writeFileSync(paths.scriptPath, previousScript); } catch { /* pre-existing script kept as-is */ }
    }
    if (!hadTask) {
      let present = false;
      try { present = (await queryTask({ runFile, deps })).installed === true; } catch { present = false; }
      if (present) {
        try {
          await runFile(systemTool('schtasks.exe'), ['/Delete', '/TN', HELPER_TASK_NAME, '/F'], { timeout: 30_000 });
        } catch { /* the task is not half-installed either way */ }
      }
    }
    try { fs.rmdirSync(paths.dir); } catch { /* not empty or absent */ }
  };

  const identity = await resolveLiveIdentity(dataDir, deps);
  const key = await ensureHelperKey({
    dataDir,
    operatorSid: operator.sid,
    operatorName: operator.name ?? null,
    deps: {
      ...deps,
      ...(identity ? { serviceIdentity: identity } : {}),
      ...(identity?.sid ? { serviceAccountSid: identity.sid } : {}),
    },
  });
  if (!key.ok) {
    return {
      ok: false,
      code: 'key_acl_failed',
      reason: `${key.reason}. Nothing was registered.`,
      restored: key.restored === true,
      fix: 'Check that icacls works and the data directory is writable, then run ezz operator install from an Administrator PowerShell again.',
    };
  }

  const copied = copyHelperScript({ dataDir, deps });
  if (!copied.ok) {
    await rollbackHalfInstall();
    return {
      ok: false,
      code: 'script_copy_failed',
      reason: copied.reason,
      restored: true,
      fix: 'Check that the data directory is writable, then run ezz operator install from an Administrator PowerShell again.',
    };
  }

  // Snapshot whether the task already exists only now, right before
  // registration, so failures before this point never touch Task Scheduler.
  try { hadTask = (await queryTask({ runFile, deps })).installed === true; } catch { hadTask = false; }

  const tempXml = path.join(paths.dir, `.operator-helper-${process.pid}-${crypto.randomBytes(4).toString('hex')}.xml`);
  const schtasks = systemTool('schtasks.exe');
  const version = currentVersion(deps);
  let created = null;
  let createError = null;
  try {
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(tempXml, xmlBytes, { mode: 0o600, flag: 'wx' });
    created = await runFile(
      schtasks,
      ['/Create', '/TN', HELPER_TASK_NAME, '/XML', tempXml, '/F'],
      { timeout: 30_000 },
    );
  } catch (error) {
    createError = error?.message ?? String(error);
  } finally {
    try { fs.rmSync(tempXml, { force: true }); } catch { /* temp file */ }
  }
  if (createError !== null || !created?.success) {
    const output = createError !== null ? createError : (outputOf(created) || 'schtasks /Create failed');
    const kept = keepFailedTaskXml({ dataDir, bytes: xmlBytes, log });
    log(`operator helper task registration failed: ${output}`);
    if (kept.ok) log(`The generated task XML was kept at ${kept.path}`);
    else log(`warning: the operator helper task XML could not be kept at ${kept.path}: ${kept.error}`);
    await rollbackHalfInstall();
    return {
      ok: false,
      code: 'task_create_failed',
      reason: `could not register the operator helper task: ${output}. The generated XML was kept at ${kept.path}. Nothing was left behind.`,
      output,
      failedXmlPath: kept.path,
      keptXml: kept.ok,
      restored: true,
      fix: `Inspect the Task Scheduler error and the kept XML at ${kept.path} (ezz operator install --dry-run prints the same task definition), fix the cause, then run ezz operator install from an Administrator PowerShell again.`,
    };
  }

  recordOperatorHelper({
    installed: true,
    installedAt: new Date().toISOString(),
    version,
    user: operator.name ?? null,
    sid: operator.sid,
    serviceAccount: identity?.account ?? null,
    serviceSid: identity?.sid ?? null,
    launchHash,
  });

  let started = null;
  try {
    started = await runFile(schtasks, ['/Run', '/TN', HELPER_TASK_NAME], { timeout: 30_000 });
  } catch (error) {
    started = { success: false, stderr: error?.message ?? String(error) };
  }
  const ready = started?.success
    ? await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps })
    : { ready: false, reason: `could not start the helper task: ${firstLine(outputOf(started)) || 'schtasks /Run failed'}` };
  if (!ready.ready) {
    log(`warning: ${ready.reason}`);
    return {
      ok: false,
      installed: true,
      code: 'helper_not_running',
      reason: ready.reason,
      fix: 'Check ezz operator logs; start it with ezz operator start (Administrator PowerShell).',
    };
  }

  const status = await helperStatus({ dataDir, deps });
  return { ok: true, installed: true, status, version };
}

/**
 * The failed-registration XML artifact lives in the data directory's logs
 * folder (C:\ProgramData\easy-devops\logs in Server mode). It contains no
 * key, secret or password — only the task definition.
 */
function keepFailedTaskXml({ dataDir, bytes, log = () => {} }) {
  const target = path.join(dataDir, 'logs', 'operator-task-failed.xml');
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { mode: 0o600 });
    return { ok: true, path: target };
  } catch (error) {
    const message = error?.message ?? String(error);
    try { log(`warning: could not keep the failed operator task XML at ${target}: ${message}`); } catch { /* ignore */ }
    return { ok: false, path: target, error: message };
  }
}

/**
 * `ezz operator install --dry-run`: builds, validates and returns the task
 * definition and account without creating a key, script, task or record.
 * Needs no elevation; Windows Server only.
 */
export async function dryRunOperatorInstall({ dataDir, deps = {} } = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  const server = valueOrCall(deps.isServerMode, isServerMode);
  if (!windows || !server) {
    return {
      ok: false,
      code: 'unsupported',
      reason: 'The operator helper is only available on Windows Server in Server mode. Nothing was changed.',
      fix: 'Use PM2 from your own account (ezz processes) on this machine.',
    };
  }
  let operator = deps.operator;
  if (!operator) {
    try {
      operator = await (deps.resolveOperator ?? resolveOperator)({});
    } catch {
      operator = null;
    }
  }
  if (!operator || !isAccountSid(operator.sid)) {
    return {
      ok: false,
      code: 'operator_not_recorded',
      reason: 'No operator account with a SID is recorded yet, so no task definition can be built.',
      fix: 'Run ezz service repair from an Administrator PowerShell while signed in as the operator account, then run ezz operator install --dry-run again.',
    };
  }
  const targets = helperLaunchTargets({ dataDir, deps });
  if (!targets.ok) {
    return {
      ok: false,
      code: 'runtime_missing',
      reason: targets.reason,
      fix: 'Run ezz service repair from an Administrator PowerShell to refresh the runtime copy, then run ezz operator install --dry-run again.',
    };
  }
  let xml;
  try {
    xml = buildHelperTaskXml({
      nodeExe: targets.nodeExe,
      entryScript: targets.entryScript,
      operatorUserId: operator.name || operator.sid,
      workingDir: targets.workingDir,
    });
  } catch (error) {
    return {
      ok: false,
      code: 'task_xml_invalid',
      reason: `could not build the operator helper task XML: ${error?.message ?? error}`,
      fix: 'Run ezz service repair from an Administrator PowerShell, then try again.',
    };
  }
  const validation = validateHelperTaskXml(xml);
  if (!validation.ok) {
    return {
      ok: false,
      code: 'task_xml_invalid',
      reason: `the operator helper task XML failed validation: ${validation.problems.join('; ')}`,
      problems: validation.problems,
      xml,
      fix: 'Report this output; nothing was registered.',
    };
  }
  const bytes = encodeHelperTaskXml(xml);
  return {
    ok: true,
    dryRun: true,
    valid: true,
    taskName: HELPER_TASK_NAME,
    account: {
      user: operator.name ?? null,
      sid: operator.sid,
      userId: operator.name || operator.sid,
    },
    launch: {
      nodeExe: targets.nodeExe,
      entryScript: targets.entryScript,
      arguments: `"${targets.entryScript}" _operator-helper`,
      workingDir: targets.workingDir,
    },
    registration: {
      method: 'schtasks.exe /Create /XML',
      encoding: 'UTF-16 LE with BOM',
      declaration: TASK_XML_DECLARATION,
      byteLength: bytes.length,
    },
    xml,
    note: 'Dry run — nothing was created, registered or changed.',
  };
}

async function requireTaskAction(action, dataDir, deps = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  const server = valueOrCall(deps.isServerMode, isServerMode);
  if (!windows || !server) {
    return {
      error: {
        ok: false,
        code: 'unsupported',
        reason: 'The operator helper is only available on Windows Server in Server mode.',
        fix: 'Nothing was changed.',
      },
    };
  }
  const denied = await elevationFailure(action, deps);
  if (denied) return { error: denied };
  return { runFile: deps.runFile ?? shellRunFile };
}

async function schtasks(runFile, args, deps = {}) {
  try {
    return await runFile(systemTool('schtasks.exe'), args, { timeout: 30_000 });
  } catch (error) {
    return { success: false, stdout: '', stderr: error?.message ?? String(error) };
  }
}

export async function startOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('start', dataDir, deps);
  if (check.error) return check.error;
  const run = await schtasks(check.runFile, ['/Run', '/TN', HELPER_TASK_NAME], deps);
  if (!run.success) {
    return {
      ok: false,
      code: 'task_start_failed',
      reason: `could not start the operator helper task: ${firstLine(outputOf(run)) || 'schtasks /Run failed'}`,
      fix: 'Install it first with ezz operator install from an Administrator PowerShell, then try again.',
    };
  }
  const version = currentVersion(deps);
  const ready = await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps });
  if (!ready.ready) {
    log(`warning: ${ready.reason}`);
    return {
      ok: false,
      code: 'helper_not_running',
      reason: ready.reason,
      fix: 'Check ezz operator logs; run ezz operator restart from an Administrator PowerShell.',
    };
  }
  return { ok: true, status: await helperStatus({ dataDir, deps }) };
}

export async function stopOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('stop', dataDir, deps);
  if (check.error) return check.error;
  const stopped = await stopHelperProcesses({ dataDir, log, deps });
  if (!stopped.ok) {
    return {
      ok: false,
      code: stopped.code ?? 'task_stop_failed',
      reason: stopped.reason ?? 'could not stop the operator helper processes',
      remaining: stopped.remaining ?? [],
      fix: 'Run ezz operator stop from an Administrator PowerShell again, or end the listed processes in Task Manager.',
      status: await helperStatus({ dataDir, deps }),
    };
  }
  clearHelperSuspension(dataDir, { deps });
  return { ok: true, killed: stopped.killed, status: await helperStatus({ dataDir, deps }) };
}

export async function restartOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('restart', dataDir, deps);
  if (check.error) return check.error;
  clearHelperSuspension(dataDir, { deps });
  // Ending a task that is not running can fail harmlessly; the process stop
  // makes sure the old node.exe and pipe host are really gone before the new
  // helper starts (and re-reads the live service identity).
  await stopHelperProcesses({ dataDir, log, deps });
  const run = await schtasks(check.runFile, ['/Run', '/TN', HELPER_TASK_NAME], deps);
  if (!run.success) {
    return {
      ok: false,
      code: 'task_start_failed',
      reason: `could not restart the operator helper task: ${firstLine(outputOf(run)) || 'schtasks /Run failed'}`,
      fix: 'Install it first with ezz operator install from an Administrator PowerShell, then try again.',
    };
  }
  const version = currentVersion(deps);
  const ready = await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps });
  if (!ready.ready) {
    log(`warning: ${ready.reason}`);
    return {
      ok: false,
      code: 'helper_not_running',
      reason: ready.reason,
      fix: 'Check ezz operator logs; run ezz operator restart from an Administrator PowerShell.',
    };
  }
  return { ok: true, status: await helperStatus({ dataDir, deps }) };
}

/**
 * Removes the helper: stops its processes, deletes the scheduled task, removes
 * the helper directory's key, script, status and markers, and records
 * `installed:false`. Never touches PM2 apps, nginx or certificates.
 */
export async function uninstallOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  const check = await requireTaskAction('uninstall', dataDir, deps);
  if (check.error) return check.error;
  const stopped = await stopHelperProcesses({ dataDir, log, deps });
  if (!stopped.ok) {
    return {
      ok: false,
      code: stopped.code ?? 'task_stop_failed',
      reason: stopped.reason ?? 'could not stop the operator helper processes before uninstalling',
      remaining: stopped.remaining ?? [],
      fix: 'Run ezz operator stop from an Administrator PowerShell, then run ezz operator uninstall again.',
    };
  }
  const deleted = await schtasks(check.runFile, ['/Delete', '/TN', HELPER_TASK_NAME, '/F'], deps);
  const deleteText = outputOf(deleted);
  if (!deleted?.success && !/(?:cannot find|does not exist|not found|error:\s*the system cannot find)/i.test(deleteText)) {
    return {
      ok: false,
      code: 'task_delete_failed',
      reason: `could not delete the operator helper task: ${firstLine(deleteText) || 'schtasks /Delete failed'}`,
      fix: 'Check Task Scheduler, then run ezz operator uninstall from an Administrator PowerShell again.',
    };
  }

  clearHelperSuspension(dataDir, { deps });
  const paths = operatorHelperPaths(dataDir);
  const removed = [];
  for (const file of [paths.keyPath, paths.scriptPath, paths.statusPath, path.join(paths.dir, 'suspended.json')]) {
    try {
      if (fs.existsSync(file)) {
        fs.rmSync(file, { force: true });
        removed.push(file);
      }
    } catch { /* report below through the remaining files */ }
  }
  try { fs.rmdirSync(paths.dir); } catch { /* not empty or gone */ }
  recordOperatorHelper({ installed: false, uninstalledAt: new Date().toISOString() });
  return {
    ok: true,
    removed,
    status: await helperStatus({ dataDir, deps }),
  };
}

/** The last `lines` lines of the helper log, or an empty tail when absent. */
export function readOperatorHelperLog({ dataDir, lines = 50, deps = {} } = {}) {
  const file = operatorHelperPaths(dataDir).logPath;
  const limit = Math.max(1, Math.min(5000, Number(lines) || 50));
  try {
    const text = fs.readFileSync(file, 'utf8');
    const all = text.replace(/\r\n/g, '\n').split('\n');
    if (all.length > 0 && all[all.length - 1] === '') all.pop();
    const tail = all.slice(-limit);
    return { ok: true, path: file, lines: tail, text: tail.join('\n') };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, path: file, lines: [], text: '' };
    return { ok: false, path: file, lines: [], text: '', error: error?.message ?? String(error) };
  }
}

// ─── Refresh (repair / recover / post-update) ────────────────────────────────

/**
 * Keeps an already-installed helper current after a service repair, recover or
 * package update. Opt-in: does nothing at all when the service-state record
 * does not say the helper was installed. Never installs a missing helper; a
 * deleted task is reported as a warning only. Never throws and callers never
 * fail because of it.
 */
export async function refreshOperatorHelper({ dataDir, log = () => {}, deps = {} } = {}) {
  try {
    const windows = valueOrCall(deps.isWindows, isWindows);
    const server = valueOrCall(deps.isServerMode, isServerMode);
    if (!windows || !server) return { ok: true, skipped: true };

    const record = recordedHelper(deps);
    if (record?.installed !== true) return { ok: true, skipped: true };

    const version = currentVersion(deps);
    const runFile = deps.runFile ?? shellRunFile;
    if (process.env.EZ_TEST === '1' && !deps.runFile) {
      return { ok: false, skipped: true, reason: 'test mode without an injected runFile' };
    }

    const task = await queryTask({ runFile, deps });
    if (!task.installed) {
      const reason = 'The operator helper task was not found in Task Scheduler, so it was not reinstalled automatically. Run ezz operator install from an Administrator PowerShell to restore it.';
      try { recordOperatorHelper({ installed: true, lastRefreshError: reason, lastRefreshAt: new Date().toISOString() }); } catch { /* record is advisory */ }
      log(`warning: ${reason}`);
      return { ok: false, skipped: true, reason };
    }

    let operator = deps.operator;
    if (!operator) {
      try {
        const state = typeof deps.dbGet === 'function' ? deps.dbGet(STATE_KEY) : dbGet(STATE_KEY);
        const recorded = state?.operator ?? null;
        if (recorded?.sid) {
          operator = { sid: recorded.sid, name: recorded.name ?? recorded.user ?? null };
        }
      } catch { operator = null; }
    }
    if (!operator) {
      try { operator = await (deps.resolveOperator ?? resolveOperator)({}); } catch { operator = null; }
    }
    if (!operator || !isAccountSid(operator.sid)) {
      const reason = 'No operator account with a SID is recorded, so the helper task could not be refreshed. Run ezz service repair from an Administrator PowerShell, then ezz operator install if needed.';
      log(`warning: ${reason}`);
      return { ok: false, reason };
    }

    const identity = await resolveLiveIdentity(dataDir, deps);
    const liveSid = identity?.sid ?? null;
    const liveAccount = identity?.account ?? null;
    const identityChanged = Boolean(
      liveSid
      && (String(record.serviceSid ?? '') !== String(liveSid)
        || (record.serviceAccount && liveAccount && record.serviceAccount !== liveAccount)),
    );

    const targets = helperLaunchTargets({ dataDir, deps });
    if (!targets.ok) {
      log(`warning: ${targets.reason}`);
      return { ok: false, reason: targets.reason };
    }

    if (identityChanged) {
      const key = await ensureHelperKey({
        dataDir,
        operatorSid: operator.sid,
        operatorName: operator.name ?? null,
        deps: {
          ...deps,
          ...(identity ? { serviceIdentity: identity } : {}),
          ...(liveSid ? { serviceAccountSid: liveSid } : {}),
        },
      });
      if (!key.ok) {
        const reason = `the operator helper key could not be updated for ${serviceAccountLabel(identity, SERVICE_ACCOUNT)}: ${key.reason}`;
        try { recordOperatorHelper({ lastRefreshError: reason, lastRefreshAt: new Date().toISOString() }); } catch { /* advisory */ }
        log(`warning: ${reason}`);
        return { ok: false, reason };
      }
    }

    const copied = copyHelperScript({ dataDir, deps });
    if (!copied.ok) {
      log(`warning: ${copied.reason}`);
      return { ok: false, reason: copied.reason };
    }

    let xml;
    try {
      xml = buildHelperTaskXml({
        nodeExe: targets.nodeExe,
        entryScript: targets.entryScript,
        operatorUserId: operator.name || operator.sid,
        workingDir: targets.workingDir,
      });
    } catch (error) {
      const reason = `could not build the operator helper task XML: ${error?.message ?? error}`;
      log(`warning: ${reason}`);
      return { ok: false, reason };
    }
    const validation = validateHelperTaskXml(xml);
    if (!validation.ok) {
      const reason = `the operator helper task XML failed validation: ${validation.problems.join('; ')}`;
      log(`warning: ${reason}`);
      return { ok: false, reason };
    }
    const xmlHash = crypto.createHash('sha256').update(xml).digest('hex');
    const xmlBytes = encodeHelperTaskXml(xml);
    const paths = operatorHelperPaths(dataDir);
    const tempXml = path.join(paths.dir, `.operator-helper-${process.pid}-${crypto.randomBytes(4).toString('hex')}.xml`);
    const schtasksTool = systemTool('schtasks.exe');
    let created = null;
    let createError = null;
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      fs.writeFileSync(tempXml, xmlBytes, { mode: 0o600, flag: 'wx' });
      created = await runFile(
        schtasksTool,
        ['/Create', '/TN', HELPER_TASK_NAME, '/XML', tempXml, '/F'],
        { timeout: 30_000 },
      );
    } catch (error) {
      createError = error?.message ?? String(error);
    } finally {
      try { fs.rmSync(tempXml, { force: true }); } catch { /* temp file */ }
    }
    if (createError !== null || !created?.success) {
      const output = createError !== null ? createError : (outputOf(created) || 'schtasks /Create failed');
      const kept = keepFailedTaskXml({ dataDir, bytes: xmlBytes, log });
      log(`warning: could not update the operator helper task: ${output}`);
      log(kept.ok
        ? `The generated task XML was kept at ${kept.path}`
        : `warning: the operator helper task XML could not be kept at ${kept.path}: ${kept.error}`);
      return {
        ok: false,
        reason: `could not update the operator helper task: ${output}. The generated XML was kept at ${kept.path}.`,
        failedXmlPath: kept.path,
      };
    }

    const launchChanged = record.launchHash !== xmlHash;
    const versionChanged = record.version !== version;
    const wasSuspended = isHelperSuspended(dataDir, { deps });
    const needRestart = launchChanged || versionChanged || identityChanged || wasSuspended;
    if (needRestart) {
      const stopped = await stopHelperProcesses({ dataDir, log, deps });
      if (!stopped.ok) {
        const reason = stopped.reason ?? 'could not stop the operator helper processes';
        try { recordOperatorHelper({ lastRefreshError: reason, lastRefreshAt: new Date().toISOString() }); } catch { /* advisory */ }
        log(`warning: ${reason}`);
        return { ok: false, code: stopped.code ?? 'helper_not_running', reason };
      }
      const run = await schtasks(runFile, ['/Run', '/TN', HELPER_TASK_NAME], deps);
      if (!run.success) {
        const reason = `could not restart the operator helper task: ${firstLine(outputOf(run)) || 'schtasks /Run failed'}`;
        try { recordOperatorHelper({ lastRefreshError: reason, lastRefreshAt: new Date().toISOString() }); } catch { /* advisory */ }
        log(`warning: ${reason}`);
        return { ok: false, reason };
      }
      const ready = await waitForReady({ dataDir, expectedVersion: version, timeoutMs: deps.helperReadyTimeoutMs ?? WAIT_TIMEOUT_MS, deps });
      if (!ready.ready) {
        try { recordOperatorHelper({ lastRefreshError: ready.reason, lastRefreshAt: new Date().toISOString() }); } catch { /* advisory */ }
        log(`warning: ${ready.reason}`);
        return { ok: false, code: 'helper_not_running', reason: ready.reason };
      }
      clearHelperSuspension(dataDir, { deps });
    }

    try {
      recordOperatorHelper({
        installed: true,
        version,
        user: operator.name ?? record.user ?? null,
        sid: operator.sid,
        serviceAccount: liveAccount ?? record.serviceAccount ?? null,
        serviceSid: liveSid ?? record.serviceSid ?? null,
        launchHash: xmlHash,
        refreshedAt: new Date().toISOString(),
        lastRefreshError: null,
      });
    } catch { /* record is advisory */ }
    return { ok: true, refreshed: true, version, status: await helperStatus({ dataDir, deps }) };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}
