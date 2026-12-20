/**
 * core/helper/client.js
 *
 * Node client for the operator helper's named pipe (Part A, 1.4.11).
 *
 *  - role 'service' keeps a persistent authenticated connection: it waits for
 *    the helper's hello, answers with the keyed HMAC proof, verifies the
 *    helper's proof in return, then sends `exec`/`info` requests and receives
 *    `operator-request`s.
 *  - role 'operator' is one short command: it waits for hello (the PowerShell
 *    host already checked its Windows identity), compares versions, and sends
 *    one `nginx-*` operator-request. It sends no authentication message.
 *
 * Every failure resolves as { ok:false, code, message, fix } — message says
 * what happened, fix says what to run next. Nothing here throws on a pipe that
 * is missing, denied, squatted or closes mid-handshake.
 */

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  HELPER_PIPE_PATH,
  HELPER_PROTOCOL_VERSION,
  OPERATOR_NGINX_COMMANDS,
  generateNonce,
  clientProof,
  helperProof,
  proofsMatch,
  lineReader,
  encodeLine,
} from './protocol.js';

/**
 * Largest helper-to-service message line accepted. Step results carry a
 * bounded tail of the step's stdout/stderr (see helper/run.js), so 32 MiB
 * leaves headroom for JSON escaping while keeping a reply line from being
 * dropped silently.
 */
export const MAX_HELPER_REPLY_LINE_BYTES = 32 * 1024 * 1024;

/** This package's version, read relative to this file. */
export function packageVersion() {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    return String(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
  } catch {
    return '0.0.0';
  }
}

function failure(code, message, fix) {
  return { ok: false, code, message, fix };
}

function mapConnectError(err, timeoutMs) {
  const code = err?.code;
  if (code === 'ENOENT') {
    return failure(
      'helper_not_installed',
      'The operator helper is not running (its pipe does not exist).',
      'Install it with ezz operator install from an Administrator PowerShell (optional; see Settings → Service), then try again.',
    );
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return failure(
      'helper_access_denied',
      'This account is not allowed to open the operator helper pipe.',
      'Run ezz operator install from an Administrator PowerShell as the operator, then try again.',
    );
  }
  if (code === 'ETIMEDOUT' || code === 'helper_timeout') {
    return failure(
      'helper_timeout',
      `The operator helper did not answer within ${timeoutMs} ms.`,
      'Check that the helper is running (ezz operator status), or restart it with ezz operator restart, then try again.',
    );
  }
  return failure(
    'helper_unreachable',
    `Could not reach the operator helper: ${err?.message ?? 'unknown error'}.`,
    'Check that the helper is running (ezz operator status), then try again.',
  );
}

/**
 * Connects to the operator helper pipe and completes its handshake.
 *
 * @param {{
 *   role?: 'service'|'operator',
 *   pipePath?: string,
 *   keyPath?: string,
 *   version?: string,
 *   timeoutMs?: number,
 *   deps?: { connect?: (pipePath: string) => import('node:net').Socket },
 * }} [options]
 * @returns {Promise<
 *   | { ok: true, role: string, version: string, helperVersion: string,
 *       send: (msg: Object) => boolean,
 *       onMessage: (cb: (msg: Object) => void) => () => void,
 *       request: (msg: Object, timeoutMs?: number) => Promise<Object>,
 *       close: () => void,
 *       closed: Promise<Object> }
 *   | { ok: false, code: string, message: string, fix: string }
 * >}
 */
export function connectHelper({
  role = 'service',
  pipePath = HELPER_PIPE_PATH,
  keyPath,
  version,
  timeoutMs = 5000,
  deps = {},
} = {}) {
  const ownVersion = version ?? packageVersion();

  return new Promise((resolve) => {
    let settled = false;
    let ready = false;
    let socket = null;
    let timer = null;
    let authSent = false;
    let nonceH = null;
    let nonceS = null;
    let helperVersion = null;

    const listeners = [];
    const buffered = [];
    const pending = new Map();
    let closedResolved = false;
    let closeResolve = null;
    const closed = new Promise((resolveClosedPromise) => { closeResolve = resolveClosedPromise; });

    const resolveClosed = (info) => {
      if (closedResolved) return;
      closedResolved = true;
      if (closeResolve) closeResolve(info ?? {});
    };

    const rejectPending = (err) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const fail = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket?.destroy?.(); } catch { /* already gone */ }
      resolve(result);
      resolveClosed({ ok: false, code: result.code });
    };

    let key = null;
    if (role === 'service') {
      try {
        if (!keyPath) throw new Error('no key path');
        key = fs.readFileSync(keyPath, 'utf8').trim();
        if (!key) throw new Error('empty key file');
      } catch {
        const result = failure(
          'key_missing',
          `The operator helper key could not be read${keyPath ? ` at ${keyPath}` : ''}.`,
          'Run ezz operator install from an Administrator PowerShell (it creates the helper key), or ezz service repair, then try again.',
        );
        settled = true;
        resolve(result);
        resolveClosed({ ok: false, code: result.code });
        return;
      }
    }

    const writeFrame = (msg) => {
      if (!socket || socket.destroyed || socket.writable === false) return false;
      try { return socket.write(encodeLine(msg)); } catch { return false; }
    };

    const send = (msg) => {
      if (!ready) throw new Error('connectHelper: send() called before the handshake finished.');
      return writeFrame(msg);
    };

    const routeMessage = (msg) => {
      const idValue = msg.reqId !== undefined ? msg.reqId : (msg.id !== undefined ? msg.id : null);
      if (idValue !== null) {
        const keyId = String(idValue);
        const entry = pending.get(keyId);
        if (entry) {
          pending.delete(keyId);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      }
      if (listeners.length === 0) {
        buffered.push(msg);
        if (buffered.length > 1000) buffered.shift();
        return;
      }
      for (const cb of [...listeners]) {
        try { cb(msg); } catch { /* a listener cannot break the connection */ }
      }
    };

    const onMessage = (cb) => {
      if (typeof cb !== 'function') return () => {};
      listeners.push(cb);
      if (buffered.length > 0) {
        const queued = buffered.splice(0, buffered.length);
        for (const msg of queued) {
          try { cb(msg); } catch { /* ignore */ }
        }
      }
      return () => {
        const index = listeners.indexOf(cb);
        if (index !== -1) listeners.splice(index, 1);
      };
    };

    const request = (msg, requestTimeoutMs = 5000) => new Promise((resolveReq, rejectReq) => {
      if (!ready) {
        rejectReq(Object.assign(new Error('connectHelper: request() called before the handshake finished.'), { code: 'not_connected' }));
        return;
      }
      const idValue = msg && msg.reqId !== undefined ? msg.reqId : msg?.id;
      if (idValue === undefined || idValue === null) {
        rejectReq(Object.assign(new Error('request() needs msg.id or msg.reqId set by the caller.'), { code: 'invalid_request' }));
        return;
      }
      const idKey = String(idValue);
      if (pending.has(idKey)) {
        rejectReq(Object.assign(new Error(`A request with id "${idKey}" is already waiting.`), { code: 'duplicate_request' }));
        return;
      }
      const timeout = setTimeout(() => {
        if (!pending.has(idKey)) return;
        pending.delete(idKey);
        rejectReq(Object.assign(new Error('The operator helper did not answer in time.'), { code: 'timeout' }));
      }, requestTimeoutMs);
      pending.set(idKey, { resolve: resolveReq, reject: rejectReq, timer: timeout });
      if (!writeFrame(msg)) {
        pending.delete(idKey);
        clearTimeout(timeout);
        rejectReq(Object.assign(new Error('The operator helper connection is closed.'), { code: 'closed' }));
      }
    });

    const close = () => {
      rejectPending(Object.assign(new Error('The operator helper connection closed before the reply arrived.'), { code: 'closed' }));
      try { if (socket && typeof socket.destroy === 'function') socket.destroy(); } catch { /* already closed */ }
      if (socket?.destroyed) resolveClosed({ ok: true, code: 'closed' });
    };

    const finishHandshake = () => {
      if (settled) return;
      settled = true;
      ready = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: true,
        role,
        version: ownVersion,
        helperVersion,
        send,
        onMessage,
        request,
        close,
        closed,
      });
    };

    const handleMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (!ready) {
        if (msg.type === 'hello') {
          if (msg.proto !== HELPER_PROTOCOL_VERSION) {
            fail(failure(
              'protocol_mismatch',
              `The operator helper speaks protocol ${String(msg.proto)} but this program speaks protocol ${HELPER_PROTOCOL_VERSION}.`,
              'Run ezz service repair from an Administrator PowerShell (it refreshes the operator helper), or reinstall it with ezz operator install.',
            ));
            return;
          }
          if (msg.version !== ownVersion) {
            fail(failure(
              'version_mismatch',
              `The operator helper is v${String(msg.version)} but this program is v${String(ownVersion)}.`,
              'Run ezz service repair from an Administrator PowerShell (it refreshes the operator helper), or reinstall it with ezz operator install.',
            ));
            return;
          }
          if (typeof msg.nonceH !== 'string' || !/^[a-f0-9]{32}$/i.test(msg.nonceH)) {
            fail(failure(
              'helper_unverified',
              'Another program is answering on the operator helper pipe.',
              'Stop it and restart the helper: ezz operator restart.',
            ));
            return;
          }
          nonceH = msg.nonceH;
          helperVersion = msg.version;
          if (role === 'operator') {
            finishHandshake();
            return;
          }
          nonceS = generateNonce();
          authSent = true;
          writeFrame({
            type: 'auth',
            version: ownVersion,
            nonceS,
            proof: clientProof(key, nonceH, nonceS, ownVersion),
          });
          return;
        }
        if (msg.type === 'auth-ok' && role === 'service' && authSent) {
          const expected = helperProof(key, nonceS, nonceH, helperVersion);
          if (typeof msg.proof !== 'string' || !proofsMatch(msg.proof, expected)) {
            fail(failure(
              'helper_unverified',
              'Another program is answering on the operator helper pipe.',
              'Stop it and restart the helper: ezz operator restart.',
            ));
            return;
          }
          finishHandshake();
        }
        return;
      }
      routeMessage(msg);
    };

    // Step results carry up to a bounded tail of the step's stdout/stderr as
    // one JSON line; the default 2 MiB line cap silently dropped a large one
    // and the request then hung until its timeout.
    const reader = lineReader((msg) => handleMessage(msg), {
      maxLine: MAX_HELPER_REPLY_LINE_BYTES,
      onError: () => { /* ignore malformed frames */ },
    });

    try {
      socket = typeof deps.connect === 'function' ? deps.connect(pipePath) : net.connect(pipePath);
    } catch (err) {
      fail(mapConnectError(err, timeoutMs));
      return;
    }

    if (socket && typeof socket.on === 'function') {
      socket.on('data', (chunk) => reader.push(chunk));
      socket.on('error', (err) => {
        if (!settled) {
          fail(mapConnectError(err, timeoutMs));
          return;
        }
        // After the handshake an error surfaces through 'close'.
      });
      socket.on('close', () => {
        if (timer) clearTimeout(timer);
        rejectPending(Object.assign(new Error('The operator helper connection closed before the reply arrived.'), { code: 'closed' }));
        if (!settled) {
          if (authSent) {
            fail(failure(
              'auth_failed',
              'The operator helper rejected the service connection (wrong key or the helper is not the one installed here).',
              'Run ezz operator install from an Administrator PowerShell to refresh the helper key, then try again.',
            ));
          } else {
            fail(failure(
              'helper_closed',
              'The operator helper closed the connection before the handshake finished.',
              'Restart the helper with ezz operator restart, then try again.',
            ));
          }
          return;
        }
        resolveClosed({ ok: true, code: 'closed' });
      });
    }

    timer = setTimeout(() => {
      fail(failure(
        'helper_timeout',
        `The operator helper did not answer within ${timeoutMs} ms.`,
        'Check that the helper is running (ezz operator status), or restart it with ezz operator restart, then try again.',
      ));
    }, timeoutMs);
  });
}

/**
 * Sends one allow-listed nginx control request from the operator account to
 * the service through the helper pipe.
 *
 * @param {string} action start|stop|restart|reload|test
 * @param {{ pipePath?: string, version?: string, keyPath?: string, timeoutMs?: number, deps?: Object }} [options]
 * @returns {Promise<{ ok: boolean, output: string, code?: string, message?: string, fix?: string }>}
 */
export async function requestNginxControl(action, {
  pipePath = HELPER_PIPE_PATH,
  version,
  keyPath,
  timeoutMs = 8000,
  deps = {},
} = {}) {
  const ownVersion = version ?? packageVersion();
  const cmd = `nginx-${String(action)}`;
  if (!OPERATOR_NGINX_COMMANDS.includes(cmd)) {
    return {
      ok: false,
      output: '',
      code: 'command_not_allowed',
      message: `The operator helper does not support the nginx action "${String(action)}".`,
      fix: 'Use one of: start, stop, restart, reload, test.',
    };
  }

  const startedAt = Date.now();
  const connection = await connectHelper({
    role: 'operator',
    pipePath,
    version: ownVersion,
    timeoutMs,
    deps,
  });
  if (!connection.ok) {
    return {
      ok: false,
      output: '',
      code: connection.code,
      message: connection.message,
      fix: connection.fix,
    };
  }

  const reqId = crypto.randomBytes(8).toString('hex');
  try {
    const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
    const reply = await connection.request({
      type: 'operator-request',
      reqId,
      cmd,
    }, remaining);
    const output = typeof reply?.output === 'string' ? reply.output : '';
    if (reply && reply.ok === true) {
      return { ok: true, output, ...(reply.code !== undefined ? { code: reply.code } : {}) };
    }
    return {
      ok: false,
      output,
      code: reply?.code ?? 'command_failed',
      message: reply?.message ?? (output || 'The operator helper refused the nginx request.'),
      fix: reply?.fix ?? 'Start the Easy DevOps service and the operator helper (ezz operator start), then try again.',
    };
  } catch (err) {
    if (err?.code === 'timeout') {
      return {
        ok: false,
        output: '',
        code: 'service_unreachable',
        message: 'The Easy DevOps service did not answer through the operator helper.',
        fix: 'Start the Easy DevOps service and the operator helper (ezz operator start), then try again.',
      };
    }
    return {
      ok: false,
      output: '',
      code: 'service_unreachable',
      message: 'The Easy DevOps service did not answer through the operator helper.',
      fix: 'Start the Easy DevOps service and the operator helper (ezz operator start), then try again.',
    };
  } finally {
    connection.close();
  }
}
