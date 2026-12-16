/**
 * core/nginx-conflicts.js — duplicate `server_name` detection and safe
 * resolution of legacy duplicate files (1.4.11 Part D.3).
 *
 * nginx loads server blocks in a fixed order and uses the FIRST block that
 * defines a name on an address:port; later definitions are ignored with a
 * `[warn] conflicting server name ...` line. This module parses those
 * warnings, scans the active config files itself to find every definition, and
 * can move a non-winning legacy duplicate into
 * `<nginxDir>/conf/easy-devops-backup/<YYYY-MM-DD>/`, leaving it on disk for
 * the operator to inspect. The file is tested before and after the reload and
 * put back byte for byte on any failure.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { loadConfig } from './config.js';
import { isWindows } from './platform.js';
import {
  MANAGED_HEADER_PREFIX,
  CATCHALL_FILENAME,
  getConfDDir,
  confStatus,
  deployHookPortFor,
} from './nginx-conf-generator.js';
import { runNginxTest, runNginxReload } from './nginx-service.js';
import { renameWithRetry } from './atomicState.js';
import { writeExact } from './nginxBackups.js';

function samePath(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(String(a));
  const rb = path.resolve(String(b));
  return isWindows ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function fileExists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
}

function normalizeName(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\.$/, '');
}

function portFromAddress(address) {
  const match = /:(\d+)$/.exec(String(address ?? '').trim());
  return match ? Number(match[1]) : null;
}

/**
 * Parses nginx `[warn] conflicting server name "NAME" on ADDR, ignored`
 * lines. `address` keeps the address token nginx printed (for example
 * `0.0.0.0:443`, `[::]:443`, `*:443`) and `port` is extracted from it.
 *
 * @param {string} output Combined nginx -t output
 * @returns {Array<{ name: string, address: string, port: number|null }>}
 */
export function parseServerNameConflicts(output) {
  const text = String(output ?? '');
  const found = [];
  const seen = new Set();
  const re = /\[warn\]\s+conflicting server name\s+"([^"]+)"\s+on\s+([^\s,]+)\s*,\s*ignored/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const name = match[1].trim();
    const address = match[2].replace(/,$/, '').trim();
    const port = portFromAddress(address);
    const key = `${name.toLowerCase()}|${address.toLowerCase()}|${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ name, address, port });
  }
  return found;
}

// ─── Minimal nginx tokenizer and server-block scanner ───────────────────────

function tokenize(text) {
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
      tokens.push({ type: 'string', value, start });
      continue;
    }
    if (ch === '{' || ch === '}' || ch === ';') {
      tokens.push({ type: 'symbol', value: ch, start: i });
      i += 1;
      continue;
    }
    const start = i;
    while (i < text.length && !/[\s{};#]/.test(text[i])) i += 1;
    tokens.push({ type: 'word', value: text.slice(start, i), start });
  }
  return tokens;
}

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function parseListenSpec(spec) {
  if (!spec || /^unix:/i.test(spec)) return null;
  let match = String(spec).match(/^\[[^\]]+\](?::(\d+))?$/);
  if (match) return match[1] ? Number(match[1]) : 80;
  if (/^\d+$/.test(spec)) return Number(spec);
  match = String(spec).match(/:(\d+)$/);
  if (match) return Number(match[1]);
  if (/^[^:]+$/.test(spec)) return 80;
  return null;
}

/**
 * Extracts server blocks with their server_name tokens (and line numbers) and
 * listen ports. Comments and quoted strings are handled by the tokenizer.
 *
 * @param {string} text
 * @returns {Array<{ line: number, names: Array<{ name: string, line: number }>, ports: number[] }>}
 */
function parseServerBlocks(text) {
  const source = String(text ?? '');
  const tokens = tokenize(source);
  const blocks = [];
  const stack = [];
  let directive = [];

  for (const token of tokens) {
    if (token.type === 'word' || token.type === 'string') {
      directive.push(token);
      continue;
    }
    if (token.value === ';') {
      const top = stack[stack.length - 1];
      if (top?.type === 'server' && directive.length > 0) {
        const head = directive[0].value;
        if (head === 'server_name') {
          for (const nameToken of directive.slice(1)) {
            top.block.names.push({
              name: normalizeName(nameToken.value),
              line: lineAt(source, nameToken.start),
            });
          }
        } else if (head === 'listen' && directive.length > 1) {
          const port = parseListenSpec(directive[1].value);
          if (port !== null && Number.isFinite(port)) top.block.ports.add(port);
        }
      }
      directive = [];
      continue;
    }
    if (token.value === '{') {
      if (directive.length === 1 && directive[0].value === 'server') {
        const block = {
          line: lineAt(source, directive[0].start),
          names: [],
          ports: new Set(),
        };
        blocks.push(block);
        stack.push({ type: 'server', block });
      } else {
        stack.push({ type: 'other' });
      }
      directive = [];
      continue;
    }
    if (token.value === '}') {
      stack.pop();
      directive = [];
    }
  }

  return blocks.map((block) => ({
    line: block.line,
    names: block.names,
    ports: block.ports.size > 0 ? [...block.ports] : [80],
  }));
}

function serverNameMatches(token, name) {
  if (!token || !name) return false;
  if (token === name) return true;
  if (token.startsWith('*.')) {
    const suffix = token.slice(1);
    return name.endsWith(suffix) && name.length > suffix.length;
  }
  return false;
}

// ─── Active config files in nginx load order ────────────────────────────────

function nginxConfPath(nginxDir) {
  const primary = isWindows
    ? path.join(nginxDir, 'conf', 'nginx.conf')
    : path.join(nginxDir, 'nginx.conf');
  if (fileExists(primary)) return primary;
  const alternate = isWindows
    ? path.join(nginxDir, 'nginx.conf')
    : path.join(nginxDir, 'conf', 'nginx.conf');
  return fileExists(alternate) ? alternate : primary;
}

function sitesEnabledDirs(nginxDir) {
  const candidates = [
    path.join(nginxDir, 'sites-enabled'),
    path.join(nginxDir, 'conf', 'sites-enabled'),
  ];
  return candidates.filter((dir, index) => candidates.indexOf(dir) === index && fileExists(dir));
}

/** conf: nginx.conf, then conf.d/*.conf sorted, then sites-enabled/* sorted. */
function listConfigFiles(nginxDir) {
  const files = [];
  const seen = new Set();
  const add = (file) => {
    if (!file) return;
    if (path.basename(file) === CATCHALL_FILENAME) return;
    const key = isWindows ? path.resolve(file).toLowerCase() : path.resolve(file);
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };

  add(nginxConfPath(nginxDir));

  try {
    const confDir = getConfDDir(nginxDir);
    for (const entry of fs.readdirSync(confDir).sort()) {
      if (!entry.endsWith('.conf')) continue;
      add(path.join(confDir, entry));
    }
  } catch { /* conf.d may not exist */ }

  for (const dir of sitesEnabledDirs(nginxDir)) {
    let entries = [];
    try { entries = fs.readdirSync(dir).sort(); } catch { continue; }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      if (entry.endsWith('.disabled')) continue;
      if (entry === CATCHALL_FILENAME) continue;
      const file = path.join(dir, entry);
      try {
        // statSync follows symlinks on purpose: nginx reads the target.
        if (!fs.statSync(file).isFile()) continue;
      } catch {
        continue;
      }
      add(file);
    }
  }
  return files;
}

// ─── Managed / legacy classification ────────────────────────────────────────

function managedHeaderMatches(text) {
  if (typeof text !== 'string' || !text.startsWith(MANAGED_HEADER_PREFIX)) return null;
  const newline = text.indexOf('\n');
  if (newline === -1) return false;
  const headerLine = text.slice(0, newline).replace(/\r$/, '');
  const digest = headerLine.slice(MANAGED_HEADER_PREFIX.length).trim();
  const body = text.slice(newline + 1);
  const actual = crypto.createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16);
  return /^[0-9a-f]{16}$/.test(digest) && digest === actual;
}

function makeDomainLoader(deps) {
  let loaded = null;
  return async () => {
    if (loaded !== null) return loaded;
    try {
      let list = null;
      if (Array.isArray(deps?.domains)) list = deps.domains;
      else if (typeof deps?.getDomains === 'function') list = await deps.getDomains();
      else {
        const db = await import('./domains-db.js');
        list = db.getDomains();
      }
      loaded = Array.isArray(list) ? list : [];
    } catch {
      loaded = [];
    }
    return loaded;
  };
}

async function classifyFileManaged(text, file, config, getDomains) {
  if (typeof text !== 'string') return false;
  const headerResult = managedHeaderMatches(text);
  if (headerResult !== null) return headerResult;

  // No managed header: only a domain record with a verified generated match
  // counts as managed; everything else is conservatively legacy.
  const domains = await getDomains();
  if (domains.length === 0) return false;
  const base = path.basename(file).replace(/\.disabled$/i, '').replace(/\.conf$/i, '');
  const domain = domains.find((entry) => entry && typeof entry.name === 'string'
    && (entry.name === base || `${entry.name}.conf` === path.basename(file)));
  if (!domain) return false;
  try {
    const verdict = confStatus(text, {
      domain,
      nginxDir: config.nginxDir,
      sslDir: config.sslDir,
      options: {
        acmeChallengePort: config.acmeChallengePort,
        deployHookPort: deployHookPortFor(domain.name, config),
      },
    });
    return verdict?.status === 'managed';
  } catch {
    return false;
  }
}

// ─── Listing conflicts ──────────────────────────────────────────────────────

/**
 * Lists every duplicate `server_name` definition for the requested names (or
 * for the names in the current `nginx -t` warnings when omitted).
 *
 * @param {{ nginxDir?: string, config?: Object, names?: string[], deps?: Object }} [options]
 * @returns {Promise<{ conflicts: Array<{
 *   name: string,
 *   port: number,
 *   definitions: Array<{ file: string, line: number, managed: boolean, legacy: boolean, used: boolean }>,
 *   usedFile: string,
 *   duplicates: Array<Object>,
 * }> }>}
 */
export async function listServerNameConflicts({ nginxDir, config, names, deps = {} } = {}) {
  let loadedConfig = config ?? null;
  if (!loadedConfig) {
    try {
      loadedConfig = typeof deps?.loadConfig === 'function' ? deps.loadConfig() : loadConfig();
    } catch {
      loadedConfig = {};
    }
  }
  loadedConfig = loadedConfig ?? {};
  const resolvedNginxDir = nginxDir ?? loadedConfig.nginxDir;
  const effectiveConfig = { ...loadedConfig, nginxDir: resolvedNginxDir };

  let requested;
  if (names === undefined || names === null) {
    const tested = await runNginxTest(resolvedNginxDir, deps);
    const warningText = Array.isArray(tested.warnings)
      ? tested.warnings.join('\n')
      : String(tested.output ?? '');
    requested = parseServerNameConflicts(warningText).map((entry) => entry.name);
  } else {
    requested = Array.isArray(names) ? names : [names];
  }

  const wanted = [];
  const wantedSeen = new Set();
  for (const entry of requested) {
    const raw = typeof entry === 'object' && entry !== null ? entry.name : entry;
    const normalized = normalizeName(raw);
    if (!normalized || wantedSeen.has(normalized)) continue;
    wantedSeen.add(normalized);
    wanted.push(normalized);
  }

  if (wanted.length === 0) return { conflicts: [] };

  const files = listConfigFiles(resolvedNginxDir);
  const getDomains = makeDomainLoader(deps);
  const byNamePort = new Map();

  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const managed = await classifyFileManaged(text, file, effectiveConfig, getDomains);
    const blocks = parseServerBlocks(text);
    for (const block of blocks) {
      for (const requestedName of wanted) {
        const matched = block.names.find((entry) => serverNameMatches(entry.name, requestedName));
        if (!matched) continue;
        for (const port of block.ports) {
          const key = `${requestedName}|${port}`;
          const list = byNamePort.get(key) ?? [];
          const duplicateOfBlock = list.some((definition) => samePath(definition.file, file)
            && definition.line === matched.line && definition.port === port);
          if (duplicateOfBlock) continue;
          list.push({
            name: requestedName,
            port,
            file,
            line: matched.line,
            managed,
            legacy: !managed,
            used: false,
          });
          byNamePort.set(key, list);
        }
      }
    }
  }

  const conflicts = [];
  for (const name of wanted) {
    const ports = [...byNamePort.keys()]
      .filter((key) => key.startsWith(`${name}|`))
      .map((key) => byNamePort.get(key)[0].port)
      .sort((a, b) => a - b);
    for (const port of ports) {
      const list = byNamePort.get(`${name}|${port}`) ?? [];
      if (list.length < 2) continue;
      const definitions = list.map((definition, index) => ({
        file: definition.file,
        line: definition.line,
        managed: definition.managed,
        legacy: definition.legacy,
        used: index === 0,
      }));
      const usedFile = definitions.find((definition) => definition.used)?.file ?? null;
      conflicts.push({
        name,
        port,
        definitions,
        usedFile,
        duplicates: definitions.filter((definition) => !definition.used),
      });
    }
  }

  return { conflicts };
}

// ─── Moving a legacy duplicate ──────────────────────────────────────────────

function exists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function moveFileSafely(from, to) {
  try {
    renameWithRetry(from, to);
    return;
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
  }
  const bytes = fs.readFileSync(from);
  fs.writeFileSync(to, bytes, { flag: 'wx' });
  if (!fs.readFileSync(to).equals(bytes)) {
    try { fs.rmSync(to, { force: true }); } catch { /* best effort */ }
    throw new Error(`Could not verify the copy of ${from}; the original was left in place.`);
  }
  fs.rmSync(from, { force: true });
}

function restoreMovedFile(movedTo, source, originalBytes) {
  try {
    if (exists(source)) fs.rmSync(source, { force: true });
    moveFileSafely(movedTo, source);
  } catch {
    try { writeExact(source, originalBytes); } catch { /* verified below */ }
  }
  try {
    return fs.readFileSync(source).equals(originalBytes);
  } catch {
    return false;
  }
}

function dayFolder(deps) {
  const raw = typeof deps?.now === 'function' ? deps.now() : deps?.now;
  const date = raw === undefined || raw === null ? new Date() : new Date(raw);
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  return valid.toISOString().slice(0, 10);
}

function uniqueDestination(dir, filename) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  let candidate = path.join(dir, filename);
  let suffix = 2;
  while (exists(candidate)) {
    candidate = path.join(dir, `${stem}-${suffix}${ext}`);
    suffix += 1;
  }
  return candidate;
}

/**
 * Moves a non-winning legacy duplicate config into the Easy DevOps backup
 * folder, then tests and reloads nginx. The file is never deleted; on a failed
 * test or reload it is moved back byte for byte and nginx is tested again.
 *
 * @param {{ name: string, file: string, confirm?: boolean, nginxDir?: string, deps?: Object }} options
 */
export async function moveLegacyConflict({ name, file, confirm = false, nginxDir, deps = {} } = {}) {
  const normalizedName = normalizeName(name);
  if (!normalizedName || !file) {
    return {
      ok: false,
      code: 'not_found',
      error: 'A server name and a config file path are required. Pass name and file from the conflicts list.',
    };
  }

  const { conflicts } = await listServerNameConflicts({
    nginxDir,
    config: deps?.config,
    names: [normalizedName],
    deps,
  });

  const matchingConflicts = conflicts.filter((entry) => entry.definitions.some((definition) => samePath(definition.file, file)));
  if (matchingConflicts.length === 0) {
    return {
      ok: false,
      code: 'not_found',
      error: `No duplicate definition for ${normalizedName} was found in ${file}. Reload the conflicts list and try again.`,
    };
  }

  if (matchingConflicts.some((entry) => entry.definitions.some((definition) => definition.used && samePath(definition.file, file)))) {
    return {
      ok: false,
      code: 'used_definition',
      error: `${file} is the definition nginx is using for ${normalizedName}. Easy DevOps only moves a non-winning duplicate; remove or rename the name in the winning file instead.`,
    };
  }

  const conflict = matchingConflicts.find((entry) => entry.definitions.some((definition) => !definition.used && samePath(definition.file, file)));
  const target = conflict?.definitions.find((definition) => !definition.used && samePath(definition.file, file));
  if (!target) {
    return {
      ok: false,
      code: 'not_found',
      error: `No duplicate definition for ${normalizedName} was found in ${file}. Reload the conflicts list and try again.`,
    };
  }
  if (!target.legacy) {
    return {
      ok: false,
      code: 'not_legacy',
      error: `${file} is a managed Easy DevOps config, not a legacy duplicate. Edit the domain in Easy DevOps (or delete the extra domain) instead of moving the file by hand.`,
    };
  }

  if (confirm !== true) {
    return {
      ok: false,
      code: 'needs_confirmation',
      message: `Move ${file} to the Easy DevOps backup folder? nginx will be tested and reloaded.`,
      fix: 'Call moveLegacyConflict with confirm: true (or run the resolve command with --confirm) to move the duplicate file into the backup folder, test and reload nginx.',
    };
  }

  const resolvedNginxDir = nginxDir ?? deps?.config?.nginxDir ?? loadSafeConfig().nginxDir;
  const source = target.file;

  let originalBytes;
  try {
    originalBytes = fs.readFileSync(source);
  } catch (error) {
    return {
      ok: false,
      code: 'not_found',
      error: `Could not read ${source}: ${error?.message ?? String(error)}. Check the file exists and is readable, then try again.`,
    };
  }

  const backupDir = path.join(resolvedNginxDir, 'conf', 'easy-devops-backup', dayFolder(deps));
  let movedTo;
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    movedTo = uniqueDestination(backupDir, path.basename(source));
    moveFileSafely(source, movedTo);
  } catch (error) {
    return {
      ok: false,
      code: 'move_failed',
      restored: false,
      error: `Could not move ${source} to ${backupDir}: ${error?.message ?? String(error)}. Nothing was changed; check permissions on ${backupDir} and try again.`,
    };
  }

  const putBack = async () => {
    const restored = restoreMovedFile(movedTo, source, originalBytes);
    try { await runNginxTest(resolvedNginxDir, deps); } catch { /* best effort recheck */ }
    return restored;
  };

  const tested = await runNginxTest(resolvedNginxDir, deps);
  if (!tested.ok) {
    const restored = await putBack();
    return {
      ok: false,
      code: 'nginx_test_failed',
      restored,
      error: tested.output || 'nginx -t failed after moving the file.',
      fix: 'The moved file was put back. Fix the nginx configuration error shown above, then try again.',
    };
  }

  const reloaded = await runNginxReload(resolvedNginxDir, deps);
  if (!reloaded.ok) {
    const restored = await putBack();
    return {
      ok: false,
      code: 'nginx_reload_failed',
      restored,
      error: reloaded.output || 'nginx reload failed after moving the file.',
      fix: 'The moved file was put back. Check that nginx is running, then reload or restart nginx and try again.',
    };
  }

  const warnings = [...new Set([
    ...(Array.isArray(tested.warnings) ? tested.warnings : []),
    ...(Array.isArray(reloaded.warnings) ? reloaded.warnings : []),
  ])];

  return {
    ok: true,
    movedTo,
    reloaded: true,
    warnings,
  };
}

function loadSafeConfig() {
  try {
    return loadConfig() ?? {};
  } catch {
    return {};
  }
}
