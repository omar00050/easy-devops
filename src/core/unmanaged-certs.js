/**
 * core/unmanaged-certs.js
 *
 * Certificates that nginx is serving from outside Easy DevOps' sslDir (for
 * example certbot's /etc/letsencrypt/live/...), and taking one over with a
 * managed certificate.
 *
 * Also holds the small read-only nginx config scanner shared by cert-renewal
 * (unused-certificate check and served-certificate diagnosis) so those rules
 * do not need nginx-apply (which imports back into the certificate modules).
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';

import { isWindows, toNginxPath } from './platform.js';
import { getConfDDir } from './nginx-conf-generator.js';
import { loadConfig } from './config.js';
import { backupFile, snapshotFiles } from './nginxBackups.js';
import { runNginxTest, runNginxReload } from './nginx-service.js';
import { issueCertificate } from './ssl-issuer.js';

const DAY_MS = 86_400_000;

/** Forward-slash path used for nginx and for path comparisons. */
export function slashPath(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

/** Comparable form: forward slashes, collapsed duplicates, lowercase on Windows. */
export function comparablePath(value) {
  let s = slashPath(value).replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.replace(/\/+$/, '');
  return isWindows ? s.toLowerCase() : s;
}

/** True when `candidate` is `dir` itself or lies inside it. */
export function pathInside(candidate, dir) {
  if (!candidate || !dir) return false;
  const c = comparablePath(candidate);
  const d = comparablePath(dir);
  if (c === d) return true;
  return d === '/' ? c.startsWith('/') : c.startsWith(`${d}/`);
}

/** Resolves an nginx certificate path (absolute or relative to nginxDir). */
export function resolveNginxPath(value, nginxDir) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  return path.resolve(path.isAbsolute(raw) ? raw : path.join(nginxDir, raw));
}

/** Normalises a path for display/return: absolute with forward slashes. */
export function displayPath(value) {
  return toNginxPath(path.resolve(value));
}

/**
 * Active nginx config files: nginx.conf, conf.d/*.conf and sites-enabled/*
 * (excluding *.disabled). Missing directories simply contribute no files.
 */
export function listActiveNginxFiles(nginxDir) {
  if (!nginxDir) return [];
  const files = [];
  const seen = new Set();
  const add = (candidate) => {
    const resolved = path.resolve(candidate);
    const key = comparablePath(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    files.push(resolved);
  };
  const addIfFile = (candidate) => {
    try {
      if (fsSync.statSync(candidate).isFile()) add(candidate);
    } catch { /* missing or unreadable */ }
  };

  if (isWindows) {
    addIfFile(path.join(nginxDir, 'conf', 'nginx.conf'));
    addIfFile(path.join(nginxDir, 'nginx.conf'));
  } else {
    addIfFile(path.join(nginxDir, 'nginx.conf'));
    addIfFile(path.join(nginxDir, 'conf', 'nginx.conf'));
  }

  const confDirs = [];
  try { confDirs.push(getConfDDir(nginxDir)); } catch { /* ignore */ }
  for (const dir of [path.join(nginxDir, 'conf.d'), path.join(nginxDir, 'conf', 'conf.d')]) {
    if (!confDirs.some((existing) => comparablePath(existing) === comparablePath(dir))) confDirs.push(dir);
  }
  for (const dir of confDirs) {
    let entries;
    try { entries = fsSync.readdirSync(dir).sort(); } catch { continue; }
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.conf')) continue;
      addIfFile(path.join(dir, entry));
    }
  }

  const siteDirs = [path.join(nginxDir, 'sites-enabled'), path.join(nginxDir, 'conf', 'sites-enabled')];
  const seenDirs = new Set();
  for (const dir of siteDirs) {
    const key = comparablePath(dir);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    let entries;
    try { entries = fsSync.readdirSync(dir).sort(); } catch { continue; }
    for (const entry of entries) {
      if (entry.toLowerCase().endsWith('.disabled')) continue;
      addIfFile(path.join(dir, entry));
    }
  }
  return files;
}

/** Small nginx tokenizer that keeps token spans for byte-exact rewrites. */
export function tokenizeNginxConfig(text) {
  const tokens = [];
  const input = String(text ?? '');
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '#') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let value = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < input.length) {
          value += input[i + 1];
          i += 2;
        } else {
          value += input[i];
          i += 1;
        }
      }
      if (i < input.length) i += 1;
      tokens.push({ type: 'string', value, start, end: i });
      continue;
    }
    if (ch === '{' || ch === '}' || ch === ';') {
      tokens.push({ type: 'symbol', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    const start = i;
    while (i < input.length && !/[\s{};#]/.test(input[i])) i += 1;
    tokens.push({ type: 'word', value: input.slice(start, i), start, end: i });
  }
  return tokens;
}

/** Parses a config into a tree of blocks with direct directives. */
export function parseNginxConfig(text) {
  const tokens = tokenizeNginxConfig(text);
  let nextId = 1;
  const root = { id: 0, name: 'root', args: [], directives: [], blocks: [], parent: null };
  let node = root;
  const stack = [root];
  let pending = [];

  for (const token of tokens) {
    if (token.type === 'word' || token.type === 'string') {
      pending.push(token);
      continue;
    }
    if (token.value === ';') {
      if (pending.length > 0) {
        node.directives.push({
          name: pending[0].value,
          args: pending.slice(1).map((t) => t.value),
          argTokens: pending.slice(1),
          start: pending[0].start,
          end: token.end,
        });
      }
      pending = [];
      continue;
    }
    if (token.value === '{') {
      const child = {
        id: nextId++,
        name: pending[0]?.value ?? '',
        args: pending.slice(1).map((t) => t.value),
        directives: [],
        blocks: [],
        parent: node,
      };
      node.blocks.push(child);
      stack.push(child);
      node = child;
      pending = [];
      continue;
    }
    if (token.value === '}') {
      if (stack.length > 1) {
        stack.pop();
        node = stack[stack.length - 1];
      }
      pending = [];
    }
  }
  return root;
}

function listenPort(spec) {
  if (!spec || /^unix:/i.test(spec)) return null;
  const value = String(spec);
  let match = value.match(/^\[[^\]]+\](?::(\d+))?$/);
  if (match) return match[1] ? Number(match[1]) : 80;
  if (/^\d+$/.test(value)) return Number(value);
  match = value.match(/:(\d+)$/);
  if (match) return Number(match[1]);
  if (/^[^:]+$/.test(value)) return 80;
  return null;
}

function walkBlocks(node, fn) {
  if (!node) return;
  fn(node);
  for (const child of node.blocks ?? []) walkBlocks(child, fn);
}

/** Port-443 server blocks with their names and certificate directives. */
export function scanServerBlocks(text) {
  const root = parseNginxConfig(text);
  const blocks = [];
  walkBlocks(root, (node) => {
    if (node.name !== 'server') return;
    let port443 = false;
    let default443 = false;
    const listens = [];
    const serverNames = [];
    const certificates = [];
    const keys = [];
    for (const directive of node.directives) {
      if (directive.name === 'listen') {
        listens.push(directive.args);
        const port = listenPort(directive.args[0]);
        if (port === 443) {
          port443 = true;
          if (directive.args.some((a) => a === 'default_server' || a === 'default')) default443 = true;
        }
      } else if (directive.name === 'server_name') {
        for (const arg of directive.args) serverNames.push(String(arg).toLowerCase());
      } else if (directive.name === 'ssl_certificate' && directive.args[0]) {
        certificates.push(directive.args[0]);
      } else if (directive.name === 'ssl_certificate_key' && directive.args[0]) {
        keys.push(directive.args[0]);
      }
    }
    blocks.push({
      blockId: node.id,
      listens,
      port443,
      default443,
      serverNames,
      certificates,
      keys,
    });
  });
  return blocks;
}

/** Every ssl_certificate / ssl_certificate_key directive with token spans. */
export function scanSslDirectives(text) {
  const root = parseNginxConfig(text);
  const out = [];
  const visit = (node) => {
    for (const directive of node.directives) {
      if (directive.name !== 'ssl_certificate' && directive.name !== 'ssl_certificate_key') continue;
      const token = directive.argTokens?.[0];
      if (!token) continue;
      out.push({
        name: directive.name,
        value: token.value,
        blockId: node.id,
        tokenStart: token.start,
        tokenEnd: token.end,
      });
    }
    for (const child of node.blocks ?? []) visit(child);
  };
  visit(root);
  return out;
}

function namesFromCertificate(cert) {
  const names = [];
  const push = (value) => {
    const clean = String(value ?? '').trim().replace(/^"(.*)"$/, '$1');
    if (clean && !names.includes(clean)) names.push(clean);
  };
  try {
    const subject = String(cert.subject ?? '');
    const cn = subject.match(/(?:^|[\n,]\s*)CN=([^\n,]+)/i);
    if (cn) push(cn[1]);
  } catch { /* ignore */ }
  try {
    const san = String(cert.subjectAltName ?? '');
    for (const match of san.matchAll(/DNS:([^,\n]+)/gi)) push(match[1]);
  } catch { /* ignore */ }
  return names.length > 0 ? names : ['(unknown)'];
}

function nowMs(deps = {}) {
  if (typeof deps.now === 'function') return deps.now();
  if (typeof deps.now === 'number') return deps.now;
  return Date.now();
}

/**
 * Lists certificates referenced by active nginx configs from outside sslDir.
 */
export async function listUnmanagedCertificates({ nginxDir, sslDir, warnDays = 14, deps = {} } = {}) {
  const config = loadConfig();
  const nginxRoot = nginxDir ?? config.nginxDir;
  const sslRoot = sslDir ?? config.sslDir;
  const readFile = deps.readFile ?? fs.readFile;
  const now = nowMs(deps);
  const files = listActiveNginxFiles(nginxRoot);
  const groups = new Map();

  for (const file of files) {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch { continue; }
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
    const directives = scanSslDirectives(text);
    const certs = directives.filter((d) => d.name === 'ssl_certificate');
    const keys = directives.filter((d) => d.name === 'ssl_certificate_key');
    for (const certDir of certs) {
      const resolvedCert = resolveNginxPath(certDir.value, nginxRoot);
      if (!resolvedCert || pathInside(resolvedCert, sslRoot)) continue;
      const key = comparablePath(resolvedCert);
      let group = groups.get(key);
      if (!group) {
        group = {
          fsPath: resolvedCert,
          certFile: displayPath(resolvedCert),
          keyFile: null,
          usedBy: new Set(),
        };
        groups.set(key, group);
      }
      group.usedBy.add(displayPath(file));
      if (!group.keyFile) {
        let keyDirective = keys.find((entry) => entry.blockId === certDir.blockId);
        if (!keyDirective && certs.length === 1) keyDirective = keys[0] ?? null;
        if (keyDirective) {
          const resolvedKey = resolveNginxPath(keyDirective.value, nginxRoot);
          if (resolvedKey) group.keyFile = displayPath(resolvedKey);
        }
      }
    }
  }

  const entries = [];
  for (const group of groups.values()) {
    const entry = {
      certFile: group.certFile,
      keyFile: group.keyFile ?? null,
      names: [],
      notAfter: null,
      daysLeft: null,
      expired: false,
      nearExpiry: false,
      usedBy: [...group.usedBy].sort(),
    };
    try {
      const pem = await readFile(group.fsPath, 'utf8');
      const cert = new X509Certificate(pem);
      const notAfterDate = new Date(cert.validTo);
      if (Number.isNaN(notAfterDate.getTime())) throw new Error('certificate expiry could not be read');
      entry.notAfter = notAfterDate.toISOString();
      entry.daysLeft = Math.floor((notAfterDate.getTime() - now) / DAY_MS);
      entry.names = namesFromCertificate(cert);
      entry.expired = entry.daysLeft < 0;
      entry.nearExpiry = entry.daysLeft !== null && entry.daysLeft <= warnDays;
    } catch (err) {
      entry.error = `Could not read or parse ${entry.certFile}: ${err?.message ?? String(err)}`;
      entry.names = [];
      entry.notAfter = null;
      entry.daysLeft = null;
      entry.expired = false;
      entry.nearExpiry = false;
    }
    entries.push(entry);
  }

  entries.sort((a, b) => {
    if (a.daysLeft === null && b.daysLeft === null) return a.certFile.localeCompare(b.certFile);
    if (a.daysLeft === null) return 1;
    if (b.daysLeft === null) return -1;
    if (a.daysLeft !== b.daysLeft) return a.daysLeft - b.daysLeft;
    return a.certFile.localeCompare(b.certFile);
  });
  return entries;
}

function nginxPathLiteral(value) {
  const text = toNginxPath(value);
  return /[\s;{}#"']/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

function applyTextEdits(text, edits) {
  const ordered = [...edits.values()].sort((a, b) => b.start - a.start);
  let out = text;
  for (const edit of ordered) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

/**
 * Issues a managed certificate for a domain served by an unmanaged certificate
 * and points the nginx file at the managed paths, with backup/test/reload and
 * byte-exact restore on failure.
 */
export async function takeOverUnmanagedCertificate({ file, domain, confirm = false, deps = {} } = {}) {
  const config = loadConfig();
  const nginxDir = deps.nginxDir ?? config.nginxDir;
  const sslDir = deps.sslDir ?? config.sslDir;
  if (!file) {
    return {
      ok: false,
      code: 'missing_file',
      error: 'The nginx config file is required.',
      fix: 'Pass the config file that references the unmanaged certificate (see listUnmanagedCertificates).',
    };
  }
  const fsFile = path.resolve(String(file));

  let entry = null;
  if (!domain) {
    const entries = await listUnmanagedCertificates({ nginxDir, sslDir, deps });
    const sameFile = entries.filter((item) => item.usedBy
      .some((used) => comparablePath(path.resolve(used)) === comparablePath(fsFile)));
    entry = sameFile[0] ?? null;
  }
  const resolvedDomain = domain
    ? String(domain).trim()
    : (entry?.names ?? []).find((name) => name && name !== '(unknown)') ?? null;
  if (!resolvedDomain) {
    return {
      ok: false,
      code: 'no_domain',
      error: `Could not determine a domain name from the certificate used by ${file}.`,
      fix: 'Pass the domain explicitly: takeOverUnmanagedCertificate({ file, domain, confirm: true }).',
    };
  }

  const confirmMessage = `Issue and install a managed certificate for ${resolvedDomain}, then point ${file} at it? Backup, nginx -t, reload, restore on failure.`;
  if (confirm !== true) {
    return {
      ok: false,
      code: 'needs_confirmation',
      domain: resolvedDomain,
      message: confirmMessage,
    };
  }

  // Read the file and work out the matching pair before issuing, so a file
  // with nothing to rewrite never causes a rate-limited issuance.
  let originalBytes;
  let originalText;
  try {
    originalBytes = await fs.readFile(fsFile);
    originalText = originalBytes.toString('utf8');
  } catch (err) {
    return {
      ok: false,
      code: 'unreadable_file',
      domain: resolvedDomain,
      error: `Could not read ${file}: ${err.message}`,
      fix: 'Check the file path and permissions, then try again.',
    };
  }

  if (!entry) {
    const entries = await listUnmanagedCertificates({ nginxDir, sslDir, deps });
    entry = entries.find((item) => item.usedBy
      .some((used) => comparablePath(path.resolve(used)) === comparablePath(fsFile))) ?? null;
  }
  const directives = scanSslDirectives(originalText);
  const certDirectives = directives.filter((d) => d.name === 'ssl_certificate');
  const keyDirectives = directives.filter((d) => d.name === 'ssl_certificate_key');
  let oldCertPath = entry?.certFile ?? null;
  const unmanagedInFile = certDirectives.find((d) => {
    const resolved = resolveNginxPath(d.value, nginxDir);
    return resolved && !pathInside(resolved, sslDir);
  });
  if (!oldCertPath && unmanagedInFile) oldCertPath = displayPath(resolveNginxPath(unmanagedInFile.value, nginxDir));
  if (!oldCertPath || !unmanagedInFile) {
    return {
      ok: false,
      code: 'no_ssl_directive',
      domain: resolvedDomain,
      error: `No unmanaged ssl_certificate directive was found in ${file}.`,
      fix: 'Choose an nginx config file that references the unmanaged certificate, then try again.',
    };
  }
  const oldCertKey = comparablePath(path.resolve(oldCertPath));
  const oldKeyKey = entry?.keyFile ? comparablePath(path.resolve(entry.keyFile)) : null;
  const matchingCertDirectives = certDirectives.filter((d) => {
    const resolved = resolveNginxPath(d.value, nginxDir);
    return resolved && comparablePath(resolved) === oldCertKey;
  });
  if (matchingCertDirectives.length === 0) {
    return {
      ok: false,
      code: 'no_ssl_directive',
      domain: resolvedDomain,
      error: `The certificate ${oldCertPath} is not referenced by an ssl_certificate directive in ${file}.`,
      fix: 'Check the config file, then try again.',
    };
  }

  const issueFn = deps.issue ?? issueCertificate;
  let issued;
  try {
    issued = await issueFn(resolvedDomain, {
      validationMethod: 'http',
      ...(deps.opId ? { opId: deps.opId } : {}),
      allowStop: false,
      manageNginx: true,
    });
  } catch (err) {
    issued = { success: false, error: { cause: err?.message ?? String(err) } };
  }
  if (!issued?.success) {
    const error = issued?.error?.cause ?? issued?.error?.message ?? 'Certificate issuance failed.';
    const fix = issued?.error?.fix
      ?? 'Fix the certificate issuance error (check DNS and the domain settings), then run the take-over again.';
    return {
      ok: false,
      code: 'issue_failed',
      domain: resolvedDomain,
      certFile: file,
      error,
      fix,
    };
  }

  const managedCertPath = path.join(sslDir, resolvedDomain, 'fullchain.pem');
  const keyPath = path.join(sslDir, resolvedDomain, 'privkey.pem');
  const newCertLiteral = nginxPathLiteral(managedCertPath);
  const newKeyLiteral = nginxPathLiteral(keyPath);
  const edits = new Map();
  const replacedBlocks = new Set();
  for (const certDir of matchingCertDirectives) {
    edits.set(certDir.tokenStart, {
      start: certDir.tokenStart,
      end: certDir.tokenEnd,
      text: newCertLiteral,
    });
    const blockKeys = keyDirectives.filter((k) => k.blockId === certDir.blockId);
    if (blockKeys.length === 0 || replacedBlocks.has(certDir.blockId)) continue;
    replacedBlocks.add(certDir.blockId);
    const matchingOld = oldKeyKey
      ? blockKeys.filter((k) => {
        const resolved = resolveNginxPath(k.value, nginxDir);
        return resolved && comparablePath(resolved) === oldKeyKey;
      })
      : [];
    const targets = matchingOld.length > 0 ? matchingOld : blockKeys;
    for (const keyDir of targets) {
      edits.set(keyDir.tokenStart, {
        start: keyDir.tokenStart,
        end: keyDir.tokenEnd,
        text: newKeyLiteral,
      });
    }
  }
  const newText = applyTextEdits(originalText, edits);

  const backupOptions = { reason: 'take-over-unmanaged' };
  if (deps?.dataDir !== undefined) backupOptions.dataDir = deps.dataDir;
  if (deps?.fsApi !== undefined) backupOptions.fsApi = deps.fsApi;
  if (deps?.now !== undefined && typeof deps.now === 'number') backupOptions.now = deps.now;
  let backupId = null;
  try {
    const saved = backupFile(fsFile, backupOptions);
    backupId = saved?.id ?? null;
  } catch (err) {
    return {
      ok: false,
      code: 'backup_failed',
      domain: resolvedDomain,
      error: `${err.message} Nothing was changed.`,
      fix: 'Fix the backup folder permissions, then try again.',
      restored: false,
    };
  }

  const snapshot = snapshotFiles([fsFile], { fsApi: deps?.fsApi });
  try {
    await fs.writeFile(fsFile, newText, 'utf8');
  } catch (err) {
    const restored = snapshot.restore();
    return {
      ok: false,
      code: 'write_failed',
      domain: resolvedDomain,
      backupId,
      restored: restored.ok,
      error: `Could not write ${file}: ${err.message}`,
      fix: 'Check the file permissions, then try again.',
    };
  }

  const tested = await runNginxTest(nginxDir, deps);
  if (!tested.ok) {
    const restored = snapshot.restore();
    return {
      ok: false,
      code: 'nginx_test_failed',
      domain: resolvedDomain,
      backupId,
      restored: restored.ok,
      error: tested.output || 'nginx rejected the updated configuration.',
      fix: 'The previous configuration was restored. Run nginx -t, fix the reported problem, then try again.',
    };
  }

  const reloaded = await runNginxReload(nginxDir, deps);
  if (!reloaded.ok) {
    const restored = snapshot.restore();
    const recheck = await runNginxTest(nginxDir, deps);
    const lines = [
      `nginx accepted the configuration in ${file} but the reload failed.`,
      restored.ok
        ? 'The previous configuration was restored and tested again.'
        : 'WARNING: the previous configuration could not be restored; check the file by hand.',
      `Reload failure:\n${reloaded.output || '(no output)'}`,
      `Config test after restoring: ${recheck.ok ? 'ok' : 'FAILED'}${recheck.output ? `\n${recheck.output}` : ''}`,
      'Check nginx, then try the take-over again.',
    ];
    return {
      ok: false,
      code: 'nginx_reload_failed',
      domain: resolvedDomain,
      backupId,
      restored: restored.ok,
      error: lines.join('\n'),
      fix: 'Fix the nginx reload error, then try the take-over again.',
    };
  }

  return {
    ok: true,
    domain: resolvedDomain,
    certFile: file,
    managedCertPath,
    keyPath,
    backupId,
    reloaded: true,
  };
}
