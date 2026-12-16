/**
 * core/nginx-apply.js
 *
 * The single place where a generated nginx config is written, tested and —
 * if the test fails — rolled back. The CLI, the dashboard API and the Hub
 * command path all go through `writeConfWithTest()`, so the write/test/restore
 * behaviour cannot drift between them.
 *
 * Why this is separate from nginx-conf-generator.js: the generator stays a
 * pure config builder with no subprocess execution. This module is the part
 * that touches nginx.
 *
 * Windows certificate-path handling
 * ---------------------------------
 * nginx's config lexer treats `\` as an escape character, so an unquoted
 * `C:\nginx\test\certs\a.pem` has its \n and \t read as a newline and a tab.
 * Configs are therefore written with forward slashes first. Only if nginx
 * rejects THIS config file for a certificate-loading reason do we retry once
 * with quoted, escaped backslashes. Linux never retries and never changes.
 */

import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { loadConfig } from './config.js';
import { run } from './shell.js';
import {
  isWindows,
  isCertPathErrorFor,
  parseNginxErrorFiles,
  nginxIsRunningCmd,
  isNginxRunning,
} from './platform.js';
import {
  generateConf,
  getConfDDir,
  CERT_PATH_STYLES,
  NginxFieldError,
  confStatus,
  buildConf,
  withManagedHeader,
  insertChallengeLocation,
  hasChallengeLocation,
  DEFAULT_ACME_CHALLENGE_PORT,
  deployHookPortFor,
} from './nginx-conf-generator.js';
import { backupFile, snapshotFiles } from './nginxBackups.js';
import { unifiedDiff } from './textDiff.js';
import {
  runNginxTest,
  runNginxReload,
} from './nginx-service.js';
import {
  readPendingApply,
  setPendingApply,
  clearPendingApply,
  reloadFailureMeansNginxStopped,
} from './nginx-pending.js';

export { reloadFailureMeansNginxStopped };

/**
 * Builds the error message for a failed apply, naming the file nginx blamed.
 * @param {string} confPath
 * @param {Array<{ style: string, output: string }>} attempts
 * @returns {string}
 */
function describeFailure(confPath, attempts) {
  const last = attempts[attempts.length - 1];
  const blamed = parseNginxErrorFiles(last.output);

  // Prefer the file nginx actually named; fall back to the one we wrote.
  const file = blamed.length > 0 ? blamed.join(', ') : confPath;
  const sameFile =
    blamed.length === 0 ||
    blamed.some((f) => f.replace(/\\/g, '/').toLowerCase() === confPath.replace(/\\/g, '/').toLowerCase());

  const lines = [`nginx rejected the configuration in ${file}.`];

  if (!sameFile) {
    lines.push(
      `Note: the error is in a different file than the one just written (${confPath}), ` +
        'so it is probably pre-existing and unrelated to this change.'
    );
  }

  if (attempts.length > 1) {
    lines.push(
      'Both certificate path forms were tried (forward slashes, then escaped backslashes) ' +
        'and both were rejected, so the path format is not the cause — check that the ' +
        'certificate files exist and are readable.'
    );
  }

  lines.push('', 'nginx output:', last.output || '(no output)');
  return lines.join('\n');
}

// ─── Defaults and injected collaborators ─────────────────────────────────────

function backupOptions(reason, deps = {}) {
  const options = { reason };
  if (deps?.dataDir !== undefined) options.dataDir = deps.dataDir;
  if (deps?.fsApi !== undefined) options.fsApi = deps.fsApi;
  if (deps?.now !== undefined) options.now = deps.now;
  return options;
}

/**
 * True when nginx is currently running, for the apply pipeline (D.9).
 *
 * `deps.nginxRunning` may be a boolean or an async function. Otherwise the
 * platform probe runs through `deps.run` (or the real shell runner). On any
 * error we assume nginx is running: the reload is then attempted and its exact
 * error is reported instead of wrongly saying nginx is stopped.
 *
 * @param {Object} [deps]
 * @returns {Promise<boolean>}
 */
export async function nginxRunningNow(deps = {}) {
  const source = deps?.nginxRunning;
  if (typeof source === 'function') {
    try {
      const value = await source(deps);
      if (value === undefined || value === null) return true;
      return Boolean(value);
    } catch {
      return true;
    }
  }
  if (source !== undefined && source !== null) return Boolean(source);
  try {
    const runner = typeof deps?.run === 'function' ? deps.run : run;
    const result = await runner(nginxIsRunningCmd());
    return Boolean(isNginxRunning(result));
  } catch {
    return true;
  }
}

/**
 * The exact reload-failure message (D.9). A failed reload keeps the tested
 * configuration on disk; the operator gets the real output and, for the
 * Windows access-denied case, the cause and the one-click owner fix.
 *
 * @param {string} output
 * @returns {string}
 */
export function describeReloadFailure(output) {
  const raw = output || '(no output)';
  const accessDenied = /Access is denied|OpenEvent\(.*\) failed/i.test(raw);
  const cause = accessDenied
    ? [
      'Access denied: nginx is running as another account than the Easy DevOps service, '
        + 'so it cannot be signalled (it must be started by the service).',
      raw,
      'Turn on "nginx is managed by the service" and use the one-click owner fix '
        + '(ezz nginx owner-fix), or run the reload from the account that started nginx.',
    ].join('\n')
    : raw;
  return `Saved, but nginx did not take it — reload failed: ${cause}`;
}


/** Thin wrappers other nginx writers use to record the apply state (D.9). */
export function markReloadFailed({ detail = null, files = [], dataDir } = {}) {
  return setPendingApply({ reason: 'reload_failed', detail, files, dataDir });
}

export function markNginxStopped({ files = [], dataDir } = {}) {
  return setPendingApply({ reason: 'nginx_stopped', files, dataDir });
}

export function markReloadOk({ dataDir } = {}) {
  return clearPendingApply({ dataDir });
}

function confOptions(domain, config) {
  const name = typeof domain === 'string' ? domain : domain?.name;
  return {
    acmeChallengePort: config.acmeChallengePort,
    deployHookPort: name ? deployHookPortFor(name, config) : null,
  };
}

function classifyConfText(text, domain, config) {
  try {
    const verdict = confStatus(text, {
      domain: domain && typeof domain === 'object' ? domain : undefined,
      nginxDir: config.nginxDir,
      sslDir: config.sslDir,
      options: confOptions(domain, config),
    });
    if (verdict && typeof verdict.status === 'string') return verdict;
  } catch (err) {
    return { status: 'hand-edited', reason: `could not classify the file (${err.message})` };
  }
  return { status: 'hand-edited', reason: 'the file could not be classified' };
}

// ─── Minimal nginx server-block scanner (read-only analysis) ─────────────────

function nginxTokens(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let value = '';
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < text.length) {
          value += text[i + 1];
          i += 2;
        } else {
          value += text[i];
          i += 1;
        }
      }
      if (i < text.length) i += 1;
      tokens.push({ type: 'string', value, start, end: i });
      continue;
    }
    if (ch === '{' || ch === '}' || ch === ';') {
      tokens.push({ type: 'symbol', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    const start = i;
    while (i < text.length && !/[\s{};#]/.test(text[i])) i += 1;
    tokens.push({ type: 'word', value: text.slice(start, i), start, end: i });
  }
  return tokens;
}

function parseListenPort(spec) {
  if (!spec || /^unix:/i.test(spec)) return null;
  let match = spec.match(/^\[[^\]]+\](?::(\d+))?$/);
  if (match) return match[1] ? Number(match[1]) : 80;
  if (/^\d+$/.test(spec)) return Number(spec);
  match = spec.match(/:(\d+)$/);
  if (match) return Number(match[1]);
  if (/^[^:]+$/.test(spec)) return 80;
  return null;
}

function nginxServerBlocks(text) {
  if (typeof text !== 'string') return [];
  const tokens = nginxTokens(text);
  const blocks = [];
  const stack = [];
  let directive = [];

  for (const token of tokens) {
    if (token.type === 'word' || token.type === 'string') {
      directive.push(token.value);
      continue;
    }
    if (token.value === ';') {
      if (stack[stack.length - 1]?.type === 'server' && directive[0] === 'listen') {
        stack[stack.length - 1].block.listens.push(directive.slice(1));
      }
      directive = [];
      continue;
    }
    if (token.value === '{') {
      if (directive.length === 1 && directive[0] === 'server') {
        const block = { openBrace: token.start, closeBrace: null, listens: [] };
        blocks.push(block);
        stack.push({ type: 'server', block });
      } else {
        stack.push({ type: 'other' });
      }
      directive = [];
      continue;
    }
    if (token.value === '}') {
      const context = stack.pop();
      if (context?.type === 'server') context.block.closeBrace = token.start;
      directive = [];
    }
  }

  return blocks.map((block) => {
    const body = block.closeBrace !== null
      ? text.slice(block.openBrace, block.closeBrace + 1)
      : text.slice(block.openBrace);
    const stripped = body.replace(/#[^\n]*/g, '');
    const has443 = block.listens.some((tokensForListen) => {
      const spec = tokensForListen[0];
      return parseListenPort(spec) === 443;
    });
    return { ...block, body, has443, hasChallenge: hasChallengeLocation(stripped) };
  });
}

/**
 * True when every port-443 server block in the text has the ACME challenge
 * location (or there is no 443 block and one is not required).
 */
export function confServes443Challenge(text, { require443 = false } = {}) {
  const tlsBlocks = nginxServerBlocks(text).filter((block) => block.has443);
  if (tlsBlocks.length === 0) return !require443;
  return tlsBlocks.every((block) => block.hasChallenge);
}

// ─── Classification for a stored domain ──────────────────────────────────────

/**
 * Classifies a domain's config file synchronously.
 *
 * D.4 additions: a managed-unmodified file is compared with the config built
 * from the stored settings. `matches` says 'ok', 'out-of-step', 'hand-edited'
 * or 'missing'; `matchesSettings` is the boolean and `diff` is the unified diff
 * when out-of-step (else null). `status` keeps its 1.4.10 values
 * ('managed', 'hand-edited', 'missing') so existing callers are unchanged.
 *
 * @returns {{ file: string|null, exists: boolean, status: string, reason: string,
 *   matches: 'ok'|'out-of-step'|'hand-edited'|'missing', matchesSettings: boolean,
 *   diff: string|null, certPathStyle?: string }}
 */
export function confStatusForDomain(domain) {
  const config = loadConfig();
  const name = typeof domain === 'string' ? domain : domain?.name;
  if (!name || typeof name !== 'string') {
    return {
      file: null,
      exists: false,
      status: 'missing',
      reason: 'no domain name was given',
      matches: 'missing',
      matchesSettings: false,
      diff: null,
    };
  }
  const file = path.join(getConfDDir(config.nginxDir), `${name}.conf`);
  let text;
  try {
    text = fsSync.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {
        file,
        exists: false,
        status: 'missing',
        reason: 'the config file does not exist',
        matches: 'missing',
        matchesSettings: false,
        diff: null,
      };
    }
    return {
      file,
      exists: true,
      status: 'hand-edited',
      reason: `could not read the config file (${err.code ?? err.message})`,
      matches: 'hand-edited',
      matchesSettings: false,
      diff: null,
    };
  }
  const domainObj = typeof domain === 'object' && domain ? domain : { name };
  const verdict = classifyConfText(text, domainObj, config);
  const base = {
    file,
    exists: true,
    status: verdict.status,
    reason: verdict.reason,
    ...(verdict.certPathStyle ? { certPathStyle: verdict.certPathStyle } : {}),
  };

  if (verdict.status !== 'managed') {
    return { ...base, matches: 'hand-edited', matchesSettings: false, diff: null };
  }

  let expected = null;
  if (typeof domain === 'object' && domain) {
    try {
      expected = withManagedHeader(buildConf(domainObj, config.nginxDir, config.sslDir, {
        ...confOptions(domainObj, config),
        certPathStyle: verdict.certPathStyle ?? CERT_PATH_STYLES.FORWARD,
      }));
    } catch {
      expected = null;
    }
  }

  if (expected === null) {
    return { ...base, matches: 'ok', matchesSettings: true, diff: null };
  }
  if (text === expected) {
    return { ...base, matches: 'ok', matchesSettings: true, diff: null };
  }
  return {
    ...base,
    status: 'managed',
    matches: 'out-of-step',
    matchesSettings: false,
    diff: unifiedDiff(text, expected, { oldName: `${name}.conf`, newName: `${name}.conf` }),
  };
}

// ─── Write / test / restore a domain config ──────────────────────────────────

/**
 * Writes a domain's config, tests it, and restores the previous content on
 * failure. Restores are byte-exact through snapshotFiles().
 *
 * A hand-edited file is refused with an Error whose code is `hand_edited`
 * unless `overwrite: true` is passed; with overwrite the manual version is
 * backed up into the shared backup store first.
 *
 * On Windows, if the test fails specifically because nginx could not load this
 * config's certificates, the config is rewritten once with escaped backslash
 * paths and tested again.
 *
 * Part D.9: the whole pipeline lives here — backup, write, `nginx -t`,
 * reload, confirm. A failed test restores byte for byte and never reloads.
 * A passed test saves; when nginx is stopped no reload runs and a pending
 * marker is written; when the reload fails the tested file stays and the
 * pending marker records the exact reload output.
 *
 * @param {Object} domain Domain object (v2 schema); its configFile/updatedAt are set on success
 * @param {{ overwrite?: boolean, reload?: boolean, deps?: Object }} [options]
 */
export async function writeConfWithTest(domain, { overwrite = false, reload: shouldReload = true, deps = {} } = {}) {
  const config = loadConfig();
  const { nginxDir } = config;

  // Resolve the target path without writing, so we can snapshot it first.
  const confPath = path.join(getConfDDir(nginxDir), `${domain.name}.conf`);

  const snapshotTool = snapshotFiles([confPath], { fsApi: deps?.fsApi });
  const previousEntry = snapshotTool.entries[0];
  const existed = previousEntry.bytes !== null;
  let backupId = null;

  if (existed) {
    const verdict = classifyConfText(previousEntry.bytes.toString('utf8'), domain, config);
    const handEdited = verdict.status === 'hand-edited';
    if (handEdited && !overwrite) {
      // Refused before anything is touched: no write, no backup, no test.
      const err = new Error(
        `The nginx config for ${domain.name} (${confPath}) was edited by hand. `
        + 'To keep your changes, copy the manual version or keep it as a backup and '
        + 'edit the domain settings there; to replace it with the generated config, '
        + 'save with overwrite: true (the manual version is backed up first).',
      );
      err.code = 'hand_edited';
      throw err;
    }
    // Release rule: one verified, persistent backup before any overwrite (the
    // in-memory snapshot alone would not survive a crash).
    try {
      const saved = backupFile(confPath, backupOptions(handEdited ? 'overwrite-hand-edited' : 'domain-save', deps));
      backupId = saved?.id ?? null;
    } catch (err) {
      return {
        ok: false, confPath: null, style: null, output: '',
        error: `${err.message} The domain config was not changed.`, restored: false, existed,
        saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
      };
    }
  }

  // Windows gets a fallback attempt; Linux behaviour is unchanged.
  const styles = isWindows
    ? [CERT_PATH_STYLES.FORWARD, CERT_PATH_STYLES.ESCAPED]
    : [CERT_PATH_STYLES.FORWARD];

  const attempts = [];
  let lastTested = null;

  for (let i = 0; i < styles.length; i++) {
    const style = styles[i];

    try {
      await generateConf(domain, { certPathStyle: style });
    } catch (err) {
      // Field validation runs before the generator writes anything.
      if (err instanceof NginxFieldError && i === 0) {
        return {
          ok: false, confPath: null, style: null, output: '', error: err.message,
          restored: false, existed, saved: false, applied: false, reloaded: false,
          warnings: [], testFailed: false,
        };
      }
      const restored = snapshotTool.restore();
      return {
        ok: false,
        confPath: null,
        style: null,
        output: '',
        error: `Failed to write ${confPath}: ${err.message}`,
        restored: restored.ok,
        existed,
        saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
      };
    }

    lastTested = await runNginxTest(nginxDir, deps);
    const { ok, output } = lastTested;
    const warnings = lastTested?.warnings ?? [];
    attempts.push({ style, output });

    if (ok) {
      if (!existed) {
        // On a new install, the first domain config also writes the catch-all.
        // Optional until the catch-all module exists; never fail the domain write.
        try {
          const catchAll = await import('./nginx-catchall.js');
          if (typeof catchAll.ensureCatchAllForNewInstall === 'function') {
            await catchAll.ensureCatchAllForNewInstall({
              nginxDir,
              sslDir: config.sslDir,
              config,
              deps,
            });
          }
        } catch { /* optional: never fail the domain write */ }
      }

      const base = {
        ok: true,
        confPath,
        style,
        output,
        error: null,
        restored: false,
        existed,
        ...(backupId ? { backupId } : {}),
        saved: true,
        applied: false,
        reloaded: false,
        nginxRunning: null,
        warnings,
        pendingApply: null,
        applyError: null,
      };

      if (shouldReload === false) {
        return base;
      }

      const running = await nginxRunningNow(deps);
      if (!running) {
        markNginxStopped({ files: [confPath], dataDir: deps?.dataDir });
        return {
          ...base,
          applied: false,
          reloaded: false,
          nginxRunning: false,
          pendingApply: { reason: 'nginx_stopped' },
          message: 'Saved; nginx is not running, it will use this when it starts',
        };
      }

      const reloaded = await runNginxReload(nginxDir, deps);
      if (!reloaded.ok) {
        const reloadOutput = String(reloaded.output ?? '');
        if (reloadFailureMeansNginxStopped(reloadOutput)) {
          markNginxStopped({ files: [confPath], dataDir: deps?.dataDir });
          return {
            ...base,
            nginxRunning: false,
            pendingApply: { reason: 'nginx_stopped' },
            message: 'Saved; nginx is not running, it will use this when it starts',
          };
        }
        const reloadError = describeReloadFailure(reloadOutput);
        markReloadFailed({ detail: reloadOutput, files: [confPath], dataDir: deps?.dataDir });
        return {
          ...base,
          ok: false,
          code: 'reload_failed',
          output: reloadOutput,
          error: reloadError,
          saved: true,
          applied: false,
          reloaded: false,
          nginxRunning: true,
          pendingApply: { reason: 'reload_failed' },
          applyError: reloadError,
        };
      }

      markReloadOk({ dataDir: deps?.dataDir });
      return {
        ...base,
        applied: true,
        reloaded: true,
        nginxRunning: true,
        pendingApply: null,
        applyError: null,
      };
    }

    const isLastAttempt = i === styles.length - 1;
    // Only retry when nginx blamed THIS file's certificate directives — a cert
    // error in someone else's config must not trigger a path rewrite here.
    if (isLastAttempt || !isCertPathErrorFor(output, confPath)) break;
  }

  const restored = snapshotTool.restore();
  const failureText = describeFailure(confPath, attempts);
  const testError = `nginx -t failed: ${failureText}`;
  return {
    ok: false,
    confPath,
    style: null,
    output: attempts[attempts.length - 1]?.output ?? '',
    error: testError,
    restored: restored.ok,
    existed,
    saved: false,
    applied: false,
    reloaded: false,
    warnings: lastTested?.warnings ?? [],
    testFailed: true,
    applyError: testError,
  };
}

/**
 * Safely regenerates managed domain configs (contract G.4): classify every
 * enabled domain file, skip hand-edited files, back up every file it touches,
 * write all, run ONE `nginx -t`, and on failure restore every file byte for
 * byte with no reload. Files whose bytes are unchanged are not written.
 *
 * @param {{ reason?: string, domains?: Array<Object>, deps?: Object }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   regenerated: string[],
 *   skippedHandEdited: Array<{ file: string, domain: string }>,
 *   unchanged: string[],
 *   restored: boolean,
 *   error: string|null
 * }>}
 */
export async function regenerateManagedConfs({ reason = 'regenerate', domains, deps = {} } = {}) {
  const config = loadConfig();
  const { nginxDir } = config;
  const confDir = getConfDDir(nginxDir);

  let list = domains;
  if (!Array.isArray(list)) {
    try {
      const db = await import('./domains-db.js');
      list = db.getDomains();
    } catch (err) {
      return {
        ok: false,
        regenerated: [],
        skippedHandEdited: [],
        unchanged: [],
        restored: false,
        error: `Could not read the stored domains: ${err.message}`,
        saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
      };
    }
  }

  const enabled = list.filter((domain) => domain && typeof domain.name === 'string' && domain.enabled !== false);
  const skippedHandEdited = [];
  const unchanged = [];
  const plan = [];

  for (const domain of enabled) {
    const file = path.join(confDir, `${domain.name}.conf`);
    let bytes;
    try {
      bytes = await fs.readFile(file);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      return {
        ok: false,
        regenerated: [],
        skippedHandEdited,
        unchanged,
        restored: false,
        error: `Could not read ${file}: ${err.message}`,
        saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
      };
    }
    const text = bytes.toString('utf8');
    const verdict = classifyConfText(text, domain, config);
    if (verdict.status === 'hand-edited') {
      skippedHandEdited.push({ file, domain: domain.name });
      continue;
    }
    let newText;
    try {
      // Keep the certificate path style the file already uses (Windows may
      // have needed the escaped fallback); forward when it cannot be told.
      newText = withManagedHeader(buildConf(domain, nginxDir, config.sslDir, {
        ...confOptions(domain, config),
        certPathStyle: verdict.certPathStyle ?? CERT_PATH_STYLES.FORWARD,
      }));
    } catch (err) {
      // A domain that cannot build a config is left alone, like hand-edited.
      skippedHandEdited.push({ file, domain: domain.name });
      continue;
    }
    if (newText === text) {
      unchanged.push(file);
      continue;
    }
    plan.push({ file, content: newText });
  }

  if (plan.length === 0) {
    const pending = readPendingApply({ dataDir: deps?.dataDir });
    return {
      ok: true,
      regenerated: [],
      skippedHandEdited,
      unchanged,
      restored: false,
      error: null,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: [],
      pendingApply: pending.pending ? pending : null,
    };
  }

  const files = plan.map((entry) => entry.file);
  const snapshot = snapshotFiles(files, { fsApi: deps?.fsApi });

  // Back up every file before any write. A failed backup throws and writes nothing.
  try {
    for (const file of files) {
      backupFile(file, backupOptions(reason, deps));
    }
  } catch (err) {
    return {
      ok: false,
      regenerated: [],
      skippedHandEdited,
      unchanged,
      restored: false,
      error: `${err.message} Nothing was changed.`,
      saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
    };
  }

  try {
    await fs.mkdir(confDir, { recursive: true });
    for (const entry of plan) {
      await fs.writeFile(entry.file, entry.content, 'utf8');
    }
  } catch (err) {
    const restored = snapshot.restore();
    return {
      ok: false,
      regenerated: [],
      skippedHandEdited,
      unchanged,
      restored: restored.ok,
      error: `Could not write the regenerated configuration: ${err.message}`,
      saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
    };
  }

  const tested = await runNginxTest(nginxDir, deps);
  if (!tested.ok) {
    const restored = snapshot.restore();
    return {
      ok: false,
      regenerated: [],
      skippedHandEdited,
      unchanged,
      restored: restored.ok,
      error: `nginx -t failed: ${tested.output || 'nginx rejected the regenerated configuration.'}`,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: tested?.warnings ?? [],
      testFailed: true,
      pendingApply: null,
    };
  }

  const warnings = tested?.warnings ?? [];
  const running = await nginxRunningNow(deps);
  if (!running) {
    markNginxStopped({ files, dataDir: deps?.dataDir });
    return {
      ok: true,
      regenerated: files,
      skippedHandEdited,
      unchanged,
      restored: false,
      error: null,
      saved: true,
      applied: false,
      reloaded: false,
      nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' },
      warnings,
      message: 'Saved; nginx is not running, it will use this when it starts',
    };
  }

  const reloaded = await runNginxReload(nginxDir, deps);
  if (!reloaded.ok) {
    const reloadOutput = String(reloaded.output ?? '');
    if (reloadFailureMeansNginxStopped(reloadOutput)) {
      markNginxStopped({ files, dataDir: deps?.dataDir });
      return {
        ok: true,
        regenerated: files,
        skippedHandEdited,
        unchanged,
        restored: false,
        error: null,
        saved: true,
        applied: false,
        reloaded: false,
        nginxRunning: false,
        pendingApply: { reason: 'nginx_stopped' },
        warnings,
        message: 'Saved; nginx is not running, it will use this when it starts',
      };
    }
    // D.9 supersedes the 1.4.10 restore-on-reload-failure here: the config
    // passed `nginx -t`, so it stays on disk and the marker tracks it.
    const reloadError = describeReloadFailure(reloadOutput);
    markReloadFailed({ detail: reloadOutput, files, dataDir: deps?.dataDir });
    return {
      ok: false,
      code: 'reload_failed',
      regenerated: files,
      skippedHandEdited,
      unchanged,
      restored: false,
      saved: true,
      applied: false,
      reloaded: false,
      nginxRunning: true,
      pendingApply: { reason: 'reload_failed' },
      error: reloadError,
      applyError: reloadError,
      output: reloadOutput,
      warnings,
    };
  }

  markReloadOk({ dataDir: deps?.dataDir });
  return {
    ok: true,
    regenerated: files,
    skippedHandEdited,
    unchanged,
    restored: false,
    error: null,
    saved: true,
    applied: true,
    reloaded: true,
    nginxRunning: true,
    pendingApply: null,
    warnings,
    applyError: null,
  };
}

/**
 * One-click fix for "nginx answered but does not route the challenge" (G.5).
 *
 * A managed-unmodified file is regenerated; a hand-edited file gets the
 * challenge location inserted as the first line of each matching server block
 * without touching any other byte. `confirm: false` only previews the diff.
 *
 * @param {string} domainName
 * @param {{ confirm?: boolean, deps?: Object }} [options]
 */
export async function addChallengeLocation(domainName, { confirm = false, deps = {} } = {}) {
  const config = loadConfig();
  const { nginxDir } = config;
  const file = path.join(getConfDDir(nginxDir), `${domainName}.conf`);

  let record = null;
  try {
    const db = await import('./domains-db.js');
    record = db.findDomain(domainName) ?? null;
  } catch {
    record = null;
  }

  let originalBytes;
  try {
    originalBytes = await fs.readFile(file);
  } catch (err) {
    if (!confirm) {
      return { diff: '', file, mode: 'insert', changed: false };
    }
    return {
      ok: false,
      diff: '',
      file,
      backupId: null,
      error: err.code === 'ENOENT'
        ? `No nginx config exists for ${domainName} (${file}). Save the domain to generate one, then try again.`
        : `Could not read ${file}: ${err.message}`,
    };
  }

  const text = originalBytes.toString('utf8');
  const verdict = classifyConfText(text, record ?? undefined, config);
  const mode = verdict.status === 'managed' ? 'regenerate' : 'insert';

  let newText;
  let changed = false;

  if (mode === 'regenerate') {
    if (!record) {
      const message = `Easy DevOps has no stored domain named ${domainName}; save the domain to regenerate its config.`;
      if (!confirm) return { diff: '', file, mode, changed: false };
      return { ok: false, diff: '', file, backupId: null, error: message };
    }
    newText = withManagedHeader(buildConf(record, nginxDir, config.sslDir, {
      ...confOptions(record, config),
      certPathStyle: verdict.certPathStyle ?? CERT_PATH_STYLES.FORWARD,
    }));
    changed = newText !== text;
  } else {
    const names = [domainName, `www.${domainName}`];
    const port = Number(config.acmeChallengePort) || DEFAULT_ACME_CHALLENGE_PORT;
    const inserted = insertChallengeLocation(text, names, port);
    newText = inserted.text;
    changed = inserted.changed && newText !== text;
  }

  const diff = changed
    ? unifiedDiff(text, newText, { oldName: `${domainName}.conf`, newName: `${domainName}.conf` })
    : '';

  if (!confirm) {
    return { diff, file, mode, changed };
  }

  if (!changed) {
    return { ok: true, diff: '', file, backupId: null, error: null, saved: false, applied: false, reloaded: false, warnings: [], pendingApply: null };
  }

  let backupId = null;
  try {
    const backup = backupFile(
      file,
      backupOptions(mode === 'regenerate' ? 'regenerate' : 'add-challenge-location', deps),
    );
    backupId = backup?.id ?? null;
  } catch (err) {
    return {
      ok: false,
      diff,
      file,
      backupId: null,
      error: `${err.message} Nothing was changed.`,
      saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
    };
  }

  const snapshot = snapshotFiles([file], { fsApi: deps?.fsApi });

  try {
    await fs.writeFile(file, newText, 'utf8');
  } catch (err) {
    const restored = snapshot.restore();
    return {
      ok: false,
      diff,
      file,
      backupId,
      restored: restored.ok,
      error: `Could not write ${file}: ${err.message}${restored.ok ? ' The previous file was restored.' : ''}`,
      saved: false, applied: false, reloaded: false, warnings: [], testFailed: false,
    };
  }

  const tested = await runNginxTest(nginxDir, deps);
  if (!tested.ok) {
    // D.9: a failed test restores byte for byte and never reloads nginx.
    const restored = snapshot.restore();
    const error = [
      `nginx -t failed: ${tested.output || `nginx rejected the configuration for ${domainName}.`}`,
      restored.ok
        ? 'The previous configuration was restored.'
        : 'WARNING: the previous configuration could not be restored; check the file by hand.',
      'Fix the config or choose a different fix, then try again.',
    ].join('\n');
    return {
      ok: false,
      diff,
      file,
      backupId,
      restored: restored.ok,
      error,
      saved: false,
      applied: false,
      reloaded: false,
      warnings: tested?.warnings ?? [],
      testFailed: true,
      pendingApply: null,
    };
  }

  const warnings = tested?.warnings ?? [];
  const running = await nginxRunningNow(deps);
  if (!running) {
    markNginxStopped({ files: [file], dataDir: deps?.dataDir });
    return {
      ok: true,
      diff,
      file,
      backupId,
      error: null,
      restored: false,
      saved: true,
      applied: false,
      reloaded: false,
      nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' },
      warnings,
      message: 'Saved; nginx is not running, it will use this when it starts',
    };
  }

  const reloaded = await runNginxReload(nginxDir, deps);
  if (!reloaded.ok) {
    const reloadOutput = String(reloaded.output ?? '');
    if (reloadFailureMeansNginxStopped(reloadOutput)) {
      markNginxStopped({ files: [file], dataDir: deps?.dataDir });
      return {
        ok: true,
        diff,
        file,
        backupId,
        error: null,
        restored: false,
        saved: true,
        applied: false,
        reloaded: false,
        nginxRunning: false,
        pendingApply: { reason: 'nginx_stopped' },
        warnings,
        message: 'Saved; nginx is not running, it will use this when it starts',
      };
    }
    // D.9: the tested file stays; the exact reload error is reported and the
    // pending marker tracks that nginx still serves the previous config.
    const reloadError = describeReloadFailure(reloadOutput);
    markReloadFailed({ detail: reloadOutput, files: [file], dataDir: deps?.dataDir });
    return {
      ok: false,
      code: 'reload_failed',
      diff,
      file,
      backupId,
      restored: false,
      saved: true,
      applied: false,
      reloaded: false,
      nginxRunning: true,
      pendingApply: { reason: 'reload_failed' },
      error: reloadError,
      applyError: reloadError,
      output: reloadOutput,
      warnings,
    };
  }

  markReloadOk({ dataDir: deps?.dataDir });
  return {
    ok: true,
    diff,
    file,
    backupId,
    error: null,
    restored: false,
    saved: true,
    applied: true,
    reloaded: true,
    nginxRunning: true,
    pendingApply: null,
    warnings,
    applyError: null,
  };
}

/**
 * "Rewrite from settings" (D.4): loads the stored domain, reports the
 * out-of-step diff before writing, then runs the shared write/test/reload
 * pipeline. Hand-edited files are still refused unless `overwrite: true`.
 *
 * @param {string} domainName
 * @param {{ overwrite?: boolean, deps?: Object }} [options]
 */
export async function rewriteDomainConfig(domainName, { overwrite = false, deps = {} } = {}) {
  let domain = null;
  try {
    const db = await import('./domains-db.js');
    domain = db.findDomain(domainName) ?? null;
  } catch (err) {
    return {
      ok: false,
      code: 'not_found',
      error: `Could not read the stored domain ${domainName}: ${err.message}. Check the database, then try again.`,
      diff: null,
    };
  }
  if (!domain) {
    return {
      ok: false,
      code: 'not_found',
      error: `No stored domain named ${domainName}. Save the domain first, then rewrite its nginx config.`,
      diff: null,
    };
  }
  const before = confStatusForDomain(domain);
  const diff = before.matches === 'out-of-step' ? before.diff : null;
  const result = await writeConfWithTest(domain, { overwrite, reload: true, deps });
  return { ...result, diff };
}

/**
 * Removes a config file through the same apply pipeline (D.9): backup, remove,
 * `nginx -t`, reload. A failed test restores the file byte for byte; a stopped
 * nginx or failed reload keeps the tested removal and writes the marker.
 *
 * @param {string} confPath
 * @param {{ reason?: string, deps?: Object }} [options]
 */
export async function removeConfWithApply(confPath, { reason = 'domain-delete', deps = {} } = {}) {
  const config = loadConfig();
  const { nginxDir } = config;

  const snapshot = snapshotFiles([confPath], { fsApi: deps?.fsApi });
  const existed = snapshot.entries[0]?.bytes !== null;

  try {
    backupFile(confPath, backupOptions(reason, deps));
  } catch (err) {
    return {
      ok: false,
      saved: false,
      applied: false,
      reloaded: false,
      restored: false,
      error: `${err.message} Nothing was changed.`,
      warnings: [],
    };
  }

  try {
    if (existed) await fs.unlink(confPath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      const restored = snapshot.restore();
      return {
        ok: false,
        saved: false,
        applied: false,
        reloaded: false,
        restored: restored.ok,
        error: `Could not remove ${confPath}: ${err.message}${restored.ok ? ' The previous file was restored.' : ''}`,
        warnings: [],
      };
    }
  }

  const tested = await runNginxTest(nginxDir, deps);
  if (!tested.ok) {
    const restored = snapshot.restore();
    return {
      ok: false,
      saved: false,
      applied: false,
      reloaded: false,
      restored: restored.ok,
      testFailed: true,
      error: `nginx -t failed: ${tested.output || `nginx rejected the removal of ${confPath}.`}`,
      warnings: tested?.warnings ?? [],
      pendingApply: null,
    };
  }

  const warnings = tested?.warnings ?? [];
  const running = await nginxRunningNow(deps);
  if (!running) {
    markNginxStopped({ files: [confPath], dataDir: deps?.dataDir });
    return {
      ok: true,
      saved: true,
      applied: false,
      reloaded: false,
      nginxRunning: false,
      pendingApply: { reason: 'nginx_stopped' },
      warnings,
      error: null,
      message: 'Saved; nginx is not running, it will use this when it starts',
    };
  }

  const reloaded = await runNginxReload(nginxDir, deps);
  if (!reloaded.ok) {
    const reloadOutput = String(reloaded.output ?? '');
    if (reloadFailureMeansNginxStopped(reloadOutput)) {
      markNginxStopped({ files: [confPath], dataDir: deps?.dataDir });
      return {
        ok: true,
        saved: true,
        applied: false,
        reloaded: false,
        nginxRunning: false,
        pendingApply: { reason: 'nginx_stopped' },
        warnings,
        error: null,
        message: 'Saved; nginx is not running, it will use this when it starts',
      };
    }
    const reloadError = describeReloadFailure(reloadOutput);
    markReloadFailed({ detail: reloadOutput, files: [confPath], dataDir: deps?.dataDir });
    return {
      ok: false,
      code: 'reload_failed',
      saved: true,
      applied: false,
      reloaded: false,
      restored: false,
      nginxRunning: true,
      pendingApply: { reason: 'reload_failed' },
      error: reloadError,
      applyError: reloadError,
      output: reloadOutput,
      warnings,
    };
  }

  markReloadOk({ dataDir: deps?.dataDir });
  return {
    ok: true,
    saved: true,
    applied: true,
    reloaded: true,
    nginxRunning: true,
    pendingApply: null,
    warnings,
    restored: false,
    error: null,
    applyError: null,
  };
}

/**
 * Lists stored domains whose certificate paths still contain backslashes.
 *
 * Report-only: existing configs are never rewritten automatically. Regenerating
 * such a domain through the normal update path applies the fix, because that
 * path goes through writeConfWithTest().
 *
 * @param {Array<Object>} domains Domain objects (as stored)
 * @returns {Array<{ name: string, certPath: string, keyPath: string }>}
 */
export function findBackslashCertPaths(domains) {
  if (!Array.isArray(domains)) return [];

  return domains
    .filter((d) => d?.ssl?.enabled)
    .filter((d) => hasBackslash(d.ssl.certPath) || hasBackslash(d.ssl.keyPath))
    .map((d) => ({
      name: d.name,
      certPath: d.ssl.certPath ?? '',
      keyPath: d.ssl.keyPath ?? '',
    }));
}

function hasBackslash(p) {
  return typeof p === 'string' && p.includes('\\');
}
