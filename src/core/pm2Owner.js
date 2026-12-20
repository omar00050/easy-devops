/**
 * core/pm2Owner.js
 *
 * Who owns a PM2 process, and can this process control it?
 *
 * PM2 keeps one process list per OS user, so an app's owner (PM2 reports
 * `env.username`) decides how it can be reached:
 *
 *   - the owner is this process's own OS user      → direct;
 *   - the owner is the live service identity (1.4.13) → direct;
 *   - the owner is the operator recorded for the operator helper and the
 *     helper is connected to the service          → through the helper;
 *   - anything else                                → refuse with the real
 *     owner, the recorded operator, the live service identity and the helper
 *     state.
 *
 * The old check compared the app's owner with `runner.currentUser()` — the
 * service process's raw OS username — so on a Windows Server whose service
 * runs as LocalSystem, every app in the operator's (helper-served) PM2 was
 * refused with "… belongs to OS user admin, not SYSTEM. Sign in as that user".
 *
 * Every comparison here is against the live service identity and the recorded
 * operator, never a fixed account name. The routing itself stays
 * `runner.pm2Access()`: this module only says whether the owner may be acted
 * on and which route the caller should expect (`via: 'helper' | 'direct'`).
 */

import os from 'node:os';

import { isWindows, isServerMode, currentAccount } from './platform.js';
import { dbGet } from './db.js';
import {
  getServiceIdentitySync,
  normalizeAccountName,
} from './service/identity.js';
import { helperAvailable, helperConnectionFailure } from './helper/exec.js';

function valueOrCall(value, fallback) {
  try {
    const answer = typeof value === 'function' ? value() : value;
    return answer ?? fallback;
  } catch {
    return fallback;
  }
}

function currentUsername() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME || process.env.USER || null;
  }
}

function accountParts(name) {
  const text = String(name ?? '').trim();
  const idx = text.lastIndexOf('\\');
  if (idx === -1) return { domain: '', account: text.toLowerCase() };
  return {
    domain: text.slice(0, idx).toLowerCase(),
    account: text.slice(idx + 1).toLowerCase(),
  };
}

/**
 * True when two account names can be the same OS user.
 *
 * Case-insensitive; Windows aliases (LocalSystem / SYSTEM / NT AUTHORITY\SYSTEM)
 * go through identity.normalizeAccountName; PM2 records a bare username while
 * the operator record may carry `MACHINE\user`, so a missing domain compares
 * the bare account name; two different domains with the same name do not.
 */
export function sameOsUser(a, b) {
  const left = normalizeAccountName(a);
  const right = normalizeAccountName(b);
  if (!left || !right) return false;
  if (left.toLowerCase() === right.toLowerCase()) return true;
  const l = accountParts(left);
  const r = accountParts(right);
  if (l.account !== r.account) return false;
  if (!l.domain || !r.domain) return true;
  return l.domain === r.domain;
}

/**
 * The operator recorded for the helper: `service-state.operator` and
 * `service-state.operatorHelper`. Never throws.
 */
export function readOperatorInfo(deps = {}) {
  let state = null;
  try {
    if (deps.serviceState && typeof deps.serviceState === 'object') state = deps.serviceState;
    else if (typeof deps.readServiceState === 'function') state = deps.readServiceState();
    else if (typeof deps.dbGet === 'function') state = deps.dbGet('service-state');
    else state = dbGet('service-state');
  } catch {
    state = null;
  }
  const operator = deps.operator !== undefined ? deps.operator : (state?.operator ?? null);
  const operatorHelper = deps.operatorHelper !== undefined
    ? deps.operatorHelper
    : (state?.operatorHelper ?? null);

  const candidates = [operator?.user, operator?.name, operatorHelper?.user]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim());
  const names = [];
  for (const candidate of candidates) {
    if (!names.some((existing) => sameOsUser(existing, candidate))) names.push(candidate);
  }
  const label = candidates[0] ?? null;
  return { operator, operatorHelper, names, label };
}

/** The helper state this process can actually use, plus the helper's own status. */
function resolveHelperState({ access, deps }) {
  const viaAccess = Boolean(access && access.ok === true && access.via === 'helper');
  const explicit = deps.helper && typeof deps.helper === 'object' ? deps.helper : null;

  let detail = null;
  if (explicit) {
    detail = explicit;
  } else {
    try {
      if (typeof deps.helperConnectionFailure === 'function') {
        detail = deps.helperConnectionFailure({ deps });
      } else if (deps.helperConnectionFailure && typeof deps.helperConnectionFailure === 'object') {
        detail = deps.helperConnectionFailure;
      } else {
        detail = helperConnectionFailure({
          dataDir: typeof deps.dataDir === 'string' ? deps.dataDir : null,
          deps: {
            ...(deps.helperAvailable !== undefined ? { helperAvailable: deps.helperAvailable } : {}),
            ...(deps.readHelperStatus !== undefined ? { readHelperStatus: deps.readHelperStatus } : {}),
            ...(deps.dbGet !== undefined ? { dbGet: deps.dbGet } : {}),
            ...(deps.controllerState !== undefined ? { controllerState: deps.controllerState } : {}),
          },
        });
      }
    } catch {
      detail = null;
    }
  }

  let connected = viaAccess;
  if (!access) {
    if (explicit && explicit.connected !== undefined) {
      connected = explicit.connected === true;
    } else if (deps.helperAvailable !== undefined) {
      try {
        connected = typeof deps.helperAvailable === 'function'
          ? Boolean(deps.helperAvailable({ deps }))
          : Boolean(deps.helperAvailable);
      } catch {
        connected = false;
      }
    } else {
      try { connected = Boolean(helperAvailable({ deps })); } catch { connected = false; }
    }
  }

  const running = connected || detail?.running === true;
  const installed = running || detail?.installed === true;
  const reason = typeof detail?.reason === 'string' && detail.reason.trim()
    ? detail.reason.trim()
    : null;
  return { connected, running, installed, reason };
}

/**
 * The one owner decision every surface shares (Hub, dashboard, CLI, engine).
 *
 * @param {{ name?: string, appUser?: string|null, access?: Object|null, deps?: Object }} [opts]
 * @returns {{
 *   ok: boolean, via: 'helper'|'direct', ownerKind: 'none'|'current'|'service'|'operator',
 *   owner: string|null, operator: string|null, serviceAccount: string|null,
 *   helper: { connected: boolean, installed: boolean, running: boolean, reason: string|null },
 *   code?: string, reason?: string, message?: string, fix?: string, helperState?: string,
 * }}
 */
export function resolveProcessOwner({ name = null, appUser = null, access = null, deps = {} } = {}) {
  const windows = valueOrCall(deps.isWindows, isWindows);
  const serverMode = valueOrCall(deps.serverMode, isServerMode());
  const account = deps.account !== undefined ? deps.account : valueOrCall(currentAccount, null);
  const processUser = (() => {
    if (typeof deps.currentUser === 'string' && deps.currentUser.trim()) return deps.currentUser.trim();
    if (typeof deps.currentUser === 'function') {
      const answer = deps.currentUser();
      if (typeof answer === 'string' && answer.trim()) return answer.trim();
    }
    if (typeof account?.user === 'string' && account.user.trim()) return account.user.trim();
    return currentUsername();
  })();

  const serverContext = windows && serverMode;
  const identity = serverContext
    ? (deps.serviceIdentity && typeof deps.serviceIdentity === 'object'
      ? getServiceIdentitySync({ deps: { isWindows: true, serviceIdentity: deps.serviceIdentity } })
      : getServiceIdentitySync({
        ...(typeof deps.dataDir === 'string' ? { dataDir: deps.dataDir } : {}),
        deps: {
          isWindows: true,
          ...(deps.serviceIdentityDeps && typeof deps.serviceIdentityDeps === 'object'
            ? deps.serviceIdentityDeps
            : {}),
        },
      }))
    : null;
  const serviceAccount = typeof identity?.account === 'string' && identity.account.trim()
    ? identity.account.trim()
    : null;

  const opInfo = serverContext ? readOperatorInfo(deps) : { operator: null, operatorHelper: null, names: [], label: null };
  const operatorLabel = opInfo.label;
  const helper = serverContext
    ? resolveHelperState({ access, deps })
    : { connected: false, running: false, installed: false, reason: null };
  const processLabel = typeof name === 'string' && name.trim() ? name.trim() : 'That process';
  const owner = typeof appUser === 'string' && appUser.trim() ? appUser.trim() : null;

  const base = {
    owner,
    operator: operatorLabel,
    serviceAccount,
    processUser,
    helper: {
      connected: helper.connected,
      installed: helper.installed,
      running: helper.running,
      reason: helper.reason,
    },
  };
  const allowed = (via, ownerKind) => ({ ok: true, via, ownerKind, ...base });

  if (!owner) return allowed(helper.connected ? 'helper' : 'direct', 'none');

  // Linux and Windows Personal have one PM2 per user and no helper or service
  // identity: keep the original wording there.
  if (!serverContext) {
    if (sameOsUser(owner, processUser)) return allowed('direct', 'current');
    const message = `"${processLabel}" belongs to OS user "${owner}", not "${processUser}".`;
    return {
      ok: false,
      via: 'direct',
      ownerKind: 'other',
      code: 'owner_mismatch',
      reason: 'owner_mismatch',
      helperState: 'not_installed',
      message,
      fix: `PM2 keeps a separate process list per user. Sign in as ${owner} to control it.`,
      ...base,
    };
  }

  // The live service identity comes first: the process's raw username may be
  // a bare alias of it, and the owner check must compare against the live
  // identity, never a fixed name.
  if (serviceAccount && sameOsUser(owner, serviceAccount)) return allowed('direct', 'service');
  if (sameOsUser(owner, processUser)) return allowed('direct', 'current');

  if (opInfo.names.some((candidate) => sameOsUser(owner, candidate))) {
    if (helper.connected) return allowed('helper', 'operator');

    // A non-service process that reaches PM2 directly is simply a different
    // account from the operator: the helper belongs to the service, not here.
    if (access && access.ok === true && access.via !== 'helper') {
      const message = `"${processLabel}" belongs to the operator account "${owner}", not "${processUser}". `
        + 'PM2 keeps a separate process list per user, and the operator helper serves the Easy DevOps service.';
      return {
        ok: false,
        via: 'direct',
        ownerKind: 'operator',
        code: 'owner_mismatch',
        reason: 'owner_mismatch',
        helperState: helper.installed ? (helper.running ? 'running' : 'stopped') : 'not_installed',
        message,
        fix: `Run this action through the Hub (the Easy DevOps service with the operator helper), or as ${owner} on that server.`,
        ...base,
      };
    }

    let helperState;
    let phrase;
    let fix;
    if (helper.running) {
      helperState = 'not_connected';
      phrase = `the operator helper is running but the Easy DevOps service${serviceAccount ? ` (${serviceAccount})` : ''} is not connected to it${helper.reason ? `: ${helper.reason}` : ''}`;
      fix = 'Reconnect the operator helper with ezz operator restart from an Administrator PowerShell (check ezz operator status first).';
    } else if (helper.installed) {
      helperState = 'stopped';
      phrase = 'the operator helper is stopped';
      fix = 'Start the operator helper with ezz operator restart from an Administrator PowerShell.';
    } else if (helper.reason) {
      helperState = 'failed';
      phrase = `the operator helper is not available: ${helper.reason}`;
      fix = 'Restart the operator helper with ezz operator restart from an Administrator PowerShell.';
    } else {
      helperState = 'not_installed';
      phrase = 'the operator helper is not installed';
      fix = 'Install the operator helper with ezz operator install from an Administrator PowerShell, then try again.';
    }
    const message = `"${processLabel}" belongs to the operator account "${owner}", and ${phrase}.`;
    return {
      ok: false,
      via: 'direct',
      ownerKind: 'operator',
      code: 'helper_unavailable',
      reason: 'helper_unavailable',
      helperState,
      message,
      fix,
      ...base,
    };
  }

  const helperPhrase = helper.connected
    ? 'is connected'
    : helper.running
      ? `is running but the Easy DevOps service is not connected${helper.reason ? `: ${helper.reason}` : ''}`
      : helper.installed
        ? 'is stopped'
        : helper.reason
          ? `is not available: ${helper.reason}`
          : 'is not installed';
  const message = `"${processLabel}" belongs to OS user "${owner}", not the operator "${operatorLabel ?? 'unknown'}"`
    + `${serviceAccount ? ` (the Easy DevOps service runs as ${serviceAccount})` : ''}. `
    + `The operator helper ${helperPhrase}; it can only control ${operatorLabel ? `"${operatorLabel}"` : 'the operator'}'s PM2.`;
  const fix = `Control "${processLabel}" as ${owner} on that server, or run its PM2 under ${operatorLabel ?? 'the operator'} so the operator helper can reach it.`
    + (helper.installed && !helper.running ? ' To fix the helper: ezz operator restart from an Administrator PowerShell.' : '');
  return {
    ok: false,
    via: 'direct',
    ownerKind: 'other',
    code: 'owner_mismatch',
    reason: 'owner_mismatch',
    helperState: helper.connected ? 'connected' : helper.running ? 'not_connected' : helper.installed ? 'stopped' : 'not_installed',
    message,
    fix,
    ...base,
  };
}

/**
 * The refusal fields every surface carries, so the dashboard, the CLI and the
 * Hub refuse the same way.
 */
export function ownerRefusalFields(result) {
  return {
    code: result.code,
    reason: result.reason,
    owner: result.owner,
    operator: result.operator,
    serviceAccount: result.serviceAccount,
    helper: result.helper,
    helperState: result.helperState ?? null,
  };
}
