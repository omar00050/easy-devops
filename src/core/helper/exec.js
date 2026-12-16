/**
 * core/helper/exec.js
 *
 * The service side of the operator helper channel (Part A, 1.4.11):
 * a per-process persistent connection (one authenticated service channel),
 * cached helper info, helper-backed pm2/npm/git execution with the same
 * CommandResult shape as core/shell.js, and the small helperAvailable() check
 * runner.pm2Access() uses.
 *
 * Everything is injectable (`deps.connectHelper`, `deps.connect`, `deps.dataDir`,
 * `deps.version`) and `setServiceHelperForTests`/`resetServiceHelper` let the
 * suite replace the singleton with a fake channel. No connection attempt is
 * ever fatal; a missing helper leaves the 1.4.10 behaviour in place.
 */

import crypto from 'node:crypto';

import { connectHelper } from './client.js';
import { HELPER_PIPE_PATH } from './protocol.js';
import { helperKeyPath } from '../service/operatorHelper.js';
import { packageVersion as helperPackageVersion } from './run.js';

const INFO_CACHE_MS = 10_000;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;

let singleton = null;
let singletonInjected = false;

function versionOf(deps = {}) {
  try {
    return deps.version ?? helperPackageVersion();
  } catch {
    return '0.0.0';
  }
}

function failure(code, message, fix) {
  return { ok: false, code, message, fix };
}

function helperFixForCode(code) {
  if (code === 'version_mismatch') {
    return 'Run ezz service repair from an Administrator PowerShell (it refreshes the operator helper).';
  }
  if (code === 'key_missing' || code === 'helper_not_installed') {
    return 'Run ezz operator install from an Administrator PowerShell to install the operator helper.';
  }
  return 'Start the operator helper with ezz operator start (Administrator PowerShell), then try again.';
}

function createServiceHelper({ deps = {} } = {}) {
  const version = versionOf(deps);
  const getDataDir = deps.getDataDir;
  let dataDirValue = deps.dataDir ?? null;
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());

  let connection = null;
  let connecting = null;
  let reconnectTimer = null;
  let reconnectDelay = RECONNECT_BASE_MS;
  let stopped = false;
  let seq = 0;

  let lastError = null;
  let lastCode = null;
  let versionMismatch = false;
  let infoOk = true;
  let infoCache = null; // { at, value }

  const listeners = new Set();

  const ensureDataDir = async () => {
    if (dataDirValue) return dataDirValue;
    if (typeof getDataDir === 'function') {
      dataDirValue = await getDataDir();
      return dataDirValue;
    }
    const { getDataDir: platformDataDir } = await import('../platform.js');
    dataDirValue = platformDataDir();
    return dataDirValue;
  };

  const dispatch = (msg) => {
    for (const cb of [...listeners]) {
      try { cb(msg); } catch { /* a listener cannot break the channel */ }
    }
  };

  const failState = (result) => {
    lastCode = result?.code ?? 'helper_unreachable';
    lastError = result?.message ?? 'The operator helper is not reachable.';
    versionMismatch = lastCode === 'version_mismatch';
    infoOk = false;
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(RECONNECT_MAX_MS, reconnectDelay * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (stopped) return;
      connect().catch(() => { /* retried by scheduleReconnect */ });
    }, delay);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  };

  const refreshInfoInternal = async () => {
    if (!connection) return null;
    const id = `info-${++seq}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      const reply = await connection.request({ id, type: 'info' }, 6000);
      if (!reply || reply.type !== 'info') throw new Error('the helper returned no info');
      infoCache = { at: now(), value: reply };
      infoOk = true;
      lastError = null;
      lastCode = null;
      return reply;
    } catch (error) {
      lastError = error?.message ?? String(error);
      lastCode = error?.code ?? 'helper_error';
      infoOk = false;
      return null;
    }
  };

  const handleReady = (conn) => {
    connection = conn;
    lastError = null;
    lastCode = null;
    versionMismatch = false;
    infoOk = true;
    reconnectDelay = RECONNECT_BASE_MS;

    try {
      conn.onMessage?.((msg) => dispatch(msg));
    } catch { /* a connection without listeners still works */ }

    if (conn.closed && typeof conn.closed.then === 'function') {
      conn.closed.then(() => {
        if (connection === conn) {
          connection = null;
          infoOk = false;
          scheduleReconnect();
        }
      }).catch(() => {
        if (connection === conn) {
          connection = null;
          infoOk = false;
          scheduleReconnect();
        }
      });
    }

    // Cache the helper info once the connection is authenticated. Failure is
    // not fatal: the channel still works and the next info() retries.
    refreshInfoInternal().catch(() => {});
  };

  const connect = async () => {
    if (stopped) return null;
    if (connection) return connection;
    if (connecting) return connecting;
    connecting = (async () => {
      try {
        const dir = await ensureDataDir();
        const keyPath = typeof deps.keyPath === 'function'
          ? await deps.keyPath(dir)
          : (deps.keyPath ?? helperKeyPath(dir));
        const opts = {
          role: 'service',
          pipePath: deps.pipePath ?? HELPER_PIPE_PATH,
          keyPath,
          version,
          ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
        };
        let result;
        if (typeof deps.connectHelper === 'function') {
          result = await deps.connectHelper(opts);
        } else {
          result = await connectHelper({
            ...opts,
            deps: deps.connect ? { connect: deps.connect } : {},
          });
        }
        if (result?.ok === true) {
          handleReady(result);
          return result;
        }
        failState(result);
        scheduleReconnect();
        return null;
      } catch (error) {
        failState(failure('helper_unreachable', error?.message ?? String(error), helperFixForCode('helper_unreachable')));
        scheduleReconnect();
        return null;
      } finally {
        connecting = null;
      }
    })();
    return connecting;
  };

  const state = () => {
    const connected = Boolean(connection);
    return {
      available: connected && !versionMismatch && infoOk !== false,
      connected,
      versionMismatch: Boolean(versionMismatch),
      lastError,
      lastCode,
      info: infoCache?.value ?? null,
    };
  };

  const info = async ({ fresh = false } = {}) => {
    if (!connection) return null;
    if (!fresh && infoCache && (now() - infoCache.at) < INFO_CACHE_MS) return infoCache.value;
    return refreshInfoInternal();
  };

  const exec = async ({ cmd, argv, env, timeoutMs } = {}) => {
    if (!connection) {
      const code = lastCode ?? 'helper_not_connected';
      return failure(
        code,
        lastError ?? 'The operator helper is not connected.',
        helperFixForCode(code),
      );
    }
    const id = `exec-${++seq}-${crypto.randomBytes(4).toString('hex')}`;
    const payload = {
      id,
      type: 'exec',
      cmd,
      argv: Array.isArray(argv) ? argv : [],
      ...(env && typeof env === 'object' && Object.keys(env).length > 0 ? { env } : {}),
      ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    };
    try {
      const reply = await connection.request(payload, (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60_000) + 5_000);
      if (!reply || typeof reply !== 'object') {
        return failure('helper_error', 'The operator helper returned an empty reply.', helperFixForCode('helper_error'));
      }
      const ok = reply.ok === true;
      return {
        ok,
        code: reply.code ?? (ok ? 'ok' : 'command_failed'),
        stdout: typeof reply.stdout === 'string' ? reply.stdout : '',
        stderr: typeof reply.stderr === 'string' ? reply.stderr : '',
      };
    } catch (error) {
      const code = error?.code === 'timeout' ? 'helper_timeout' : (error?.code ?? 'helper_error');
      const message = code === 'helper_timeout'
        ? 'The operator helper did not answer in time.'
        : (error?.message ?? 'The operator helper channel failed.');
      return failure(code, message, helperFixForCode(code));
    }
  };

  const send = (msg) => {
    if (!connection) return false;
    try {
      return Boolean(connection.send(msg));
    } catch {
      return false;
    }
  };

  const onMessage = (cb) => {
    if (typeof cb !== 'function') return () => {};
    listeners.add(cb);
    return () => listeners.delete(cb);
  };

  const stop = () => {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const conn = connection;
    connection = null;
    if (conn && typeof conn.close === 'function') {
      try { conn.close(); } catch { /* already closed */ }
    }
    listeners.clear();
  };

  return {
    state,
    info,
    exec,
    send,
    onMessage,
    connect,
    stop,
    get connection() { return connection; },
    get version() { return version; },
  };
}

/**
 * The per-process service helper controller. Lazily starts its persistent
 * connection attempt and reconnects with 2 s doubling to 30 s (unref'd).
 */
export function getServiceHelper({ deps = {} } = {}) {
  if (singleton) return singleton;
  singleton = createServiceHelper({ deps });
  // Begin connecting in the background; a missing helper is not fatal.
  singleton.connect().catch(() => {});
  return singleton;
}

/** Test seam: replace (or clear) the process-wide controller. */
export function setServiceHelperForTests(controller) {
  if (singleton && singleton !== controller && typeof singleton.stop === 'function') {
    try { singleton.stop(); } catch { /* fake */ }
  }
  if (controller && typeof controller.connect === 'function') {
    try { controller.connect().catch?.(() => {}); } catch { /* fake */ }
  }
  singleton = controller ?? null;
  singletonInjected = Boolean(controller);
  return singleton;
}

/** Test seam: drop the controller and its timers so the next call reconnects. */
export function resetServiceHelper() {
  if (singleton && typeof singleton.stop === 'function') {
    try { singleton.stop(); } catch { /* fake */ }
  }
  singleton = null;
  singletonInjected = false;
}

/** Whether the service-side helper channel is authenticated and usable. */
export function helperAvailable({ deps = {} } = {}) {
  try {
    if (typeof deps.helperAvailableOverride === 'function') {
      return Boolean(deps.helperAvailableOverride());
    }
    if (process.env.EZ_TEST === '1' && !singletonInjected) return false;
    return Boolean(getServiceHelper({ deps }).state().available);
  } catch {
    return false;
  }
}

/**
 * Runs one allow-listed command through the helper and returns the same
 * CommandResult shape core/shell.js returns (minus streaming).
 *
 * @param {{ cmd: string, argv: string[], env?: Object, timeoutMs?: number, deps?: Object }} opts
 * @returns {Promise<{ success: boolean, stdout: string, stderr: string,
 *   exitCode: number|null, command: string, truncated: { stdout: number, stderr: number } }>}
 */
export async function helperExecCommand({ cmd, argv = [], env, timeoutMs, deps = {} } = {}) {
  const command = `${cmd} ${argv.join(' ')}`.trim();
  let controller = deps.controller ?? deps.helper ?? null;
  if (!controller) {
    if (typeof deps.exec === 'function') {
      controller = { exec: deps.exec };
    } else {
      controller = getServiceHelper({ deps });
    }
  }

  let reply;
  try {
    reply = typeof controller.exec === 'function'
      ? await controller.exec({ cmd, argv, env, timeoutMs })
      : failure('helper_not_connected', 'The operator helper is not configured.', 'Run ezz operator install from an Administrator PowerShell.');
  } catch (error) {
    reply = failure('helper_error', error?.message ?? String(error), helperFixForCode('helper_error'));
  }

  const ok = reply?.ok === true;
  const stdout = typeof reply?.stdout === 'string' ? reply.stdout : '';
  let stderr = typeof reply?.stderr === 'string' ? reply.stderr : '';
  if (!ok) {
    const parts = [];
    if (stderr) parts.push(stderr);
    if (reply?.message) parts.push(reply.message);
    if (reply?.fix) parts.push(`Fix: ${reply.fix}`);
    if (parts.length === 0) parts.push(reply?.code ?? 'command_failed');
    stderr = parts.join('\n');
  }
  return {
    success: ok,
    stdout,
    stderr,
    exitCode: ok ? 0 : null,
    command,
    truncated: { stdout: 0, stderr: 0 },
  };
}
