/**
 * Upgrade-proof fixtures for Easy DevOps 1.4.0 ... 1.4.10 -> the CLI under test.
 *
 * 1.4.0 ... 1.4.9 come straight from `materializeUpgrade1410Fixtures` (the
 * healthy states of the 1.4.10 proof), then get the 1.4.11 proof's real-server
 * details: forward-slash certificate paths in every nginx file, stored settings
 * that still carry backslashes on Windows Server (the D.10 state), the
 * operator's Startup `start-nginx.cmd`, a deploy app folder, certificate
 * metadata and 0600 private keys.
 *
 * 1.4.10 is materialised from the same layout and upgraded to what 1.4.10
 * itself wrote: service-state with operator + operatorConfigAccess + pm2Boot,
 * config with pm2RestoreAfterReboot, managed domain confs carrying the managed
 * header and the port-443 ACME challenge location, certificate directories
 * with metadata, nginx backups and a deploy app folder.
 *
 * Only disposable files below the caller's test root are written. This module
 * never imports src/, never runs a process and never touches a real ACL.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  UPGRADE_1410_VERSIONS,
  SHAPES,
  materializeUpgrade1410Fixtures,
  OPERATOR,
  CURRENT_USER,
  SERVICE_ACCOUNT,
  TRUSTEES,
} from './upgrade-1410.mjs';

export {
  SHAPES,
  OPERATOR,
  CURRENT_USER,
  SERVICE_ACCOUNT,
  TRUSTEES,
};

const require = createRequire(import.meta.url);

/** 1.4.0 ... 1.4.9 from the 1.4.10 proof, plus the 1.4.10 state. */
export const UPGRADE_1411_VERSIONS = Object.freeze([...UPGRADE_1410_VERSIONS, '1.4.10']);

/** The domain whose stored settings keep backslashes on Windows Server (D.10). */
export const BACKSLASH_DOMAIN = 'secure.example.com';

/** The Startup script the operator wrote; 1.4.11 must never delete it. */
export const START_NGINX_FILE = 'start-nginx.cmd';

const CHALLENGE_LOCATION = [
  ' # ACME HTTP-01 challenge - answered by Easy DevOps so nginx never stops.',
  ' location ^~ /.well-known/acme-challenge/ {',
  ' proxy_pass http://127.0.0.1:8089;',
  ' proxy_set_header Host $host;',
  ' }',
].join('\n');

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function write(file, contents) {
  mkdir(path.dirname(file));
  fs.writeFileSync(file, contents);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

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

// ─── Database helpers ───────────────────────────────────────────────────────

function updateDatabase(file, mutate) {
  let Database;
  try {
    Database = require('better-sqlite3');
  } catch (error) {
    throw new Error(`the upgrade fixture needs better-sqlite3 to update a real database: ${error.message}`);
  }
  const handle = new Database(file);
  try {
    const rows = handle.prepare('SELECT key, value FROM gooddb').all();
    const entries = {};
    for (const row of rows) entries[String(row.key)] = JSON.parse(String(row.value));
    mutate(entries);
    const update = handle.prepare('UPDATE gooddb SET value = ? WHERE key = ?');
    for (const [key, value] of Object.entries(entries)) {
      update.run(JSON.stringify(value), key);
    }
  } finally {
    handle.close();
  }
}

function normalisePathValue(value) {
  return typeof value === 'string' ? value.replace(/\\/g, '/') : value;
}

function backslashPathValue(value) {
  return typeof value === 'string' ? value.replace(/\//g, '\\') : value;
}

function normaliseDomainCertPaths(domain) {
  if (!domain || typeof domain !== 'object') return domain;
  const copy = clone(domain);
  for (const key of ['certPath', 'keyPath']) {
    if (typeof copy[key] === 'string') copy[key] = normalisePathValue(copy[key]);
  }
  if (copy.ssl && typeof copy.ssl === 'object') {
    for (const key of ['certPath', 'keyPath']) {
      if (typeof copy.ssl[key] === 'string') copy.ssl[key] = normalisePathValue(copy.ssl[key]);
    }
  }
  return copy;
}

function backslashDomainCertPaths(domain) {
  const copy = clone(domain);
  if (copy.ssl && typeof copy.ssl === 'object') {
    for (const key of ['certPath', 'keyPath']) {
      if (typeof copy.ssl[key] === 'string') copy.ssl[key] = backslashPathValue(copy.ssl[key]);
    }
  }
  return copy;
}

// ─── Nginx fixture text helpers ─────────────────────────────────────────────

/** Rewrites certificate directives that contain backslashes to forward slashes. */
function normaliseConfCertDirectives(text) {
  return text.replace(
    /^([ \t]*ssl_certificate(?:_key)?[ \t]+)("[^"]*"|[^;]*?)([ \t]*;)/gm,
    (line, prefix, rawValue, semi) => {
      let raw = String(rawValue).trim();
      if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
      if (!raw.includes('\\')) return line;
      const forward = raw.replace(/\\+/g, '/');
      return `${prefix}${forward}${semi}`;
    },
  );
}

function insertPort443Challenge(body) {
  const sslIndex = body.indexOf('listen 443 ssl;');
  if (sslIndex === -1) return body;
  const keyMatch = /ssl_certificate_key[^\n]*\n/.exec(body.slice(sslIndex));
  if (!keyMatch) return body;
  const insertAt = sslIndex + keyMatch.index + keyMatch[0].length;
  return `${body.slice(0, insertAt)}\n${CHALLENGE_LOCATION}\n${body.slice(insertAt)}`;
}

function crossPlatformChmod(file, mode) {
  try { fs.chmodSync(file, mode); } catch { /* not meaningful on every host */ }
}

function decorateFixture(fixture) {
  // 1. Every nginx conf file uses forward-slash certificate paths, in every
  //    version and shape — the D.10 file state stays byte-identical on upgrade.
  for (const file of walkFiles(fixture.nginxDir)) {
    if (!file.endsWith('.conf')) continue;
    const text = fs.readFileSync(file, 'utf8');
    const normalised = normaliseConfCertDirectives(text);
    if (normalised !== text) fs.writeFileSync(file, normalised);
  }

  // 2. Stored domains: forward slashes everywhere, except one Windows Server
  //    domain whose settings still carry the backslashes an operator typed in
  //    1.4.10 while its nginx file is already forward-slash.
  updateDatabase(fixture.dbPath, (entries) => {
    const domains = Array.isArray(entries.domains)
      ? entries.domains.map((domain) => normaliseDomainCertPaths(domain))
      : [];
    if (fixture.shape === 'windows-server') {
      const index = domains.findIndex((domain) => domain?.name === BACKSLASH_DOMAIN);
      if (index !== -1) domains[index] = backslashDomainCertPaths(domains[index]);
    }
    entries.domains = domains;

    if (fixture.version === '1.4.10') {
      entries.config = {
        ...(entries.config ?? {}),
        pm2RestoreAfterReboot: true,
      };
      const state = { ...(entries['service-state'] ?? {}) };
      if (fixture.shape === 'windows-server') {
        state.operatorConfigAccess = {
          ok: true,
          dirs: [
            { dir: fixture.nginxDir, status: 'granted', reason: null, restored: null },
            { dir: fixture.sslDir, status: 'granted', reason: null, restored: null },
          ],
          fix: null,
          at: '2026-11-24T15:40:00.000Z',
        };
      }
      state.pm2Boot = 'daemon';
      entries['service-state'] = state;
    }
  });

  // 3. Certificate metadata (ez-cert.json) and 0600 private keys.
  for (const entry of fixture.keyPaths ?? []) {
    const dir = entry.dir;
    if (!fs.existsSync(dir)) continue;
    if (entry.domain !== '.account') {
      write(path.join(dir, 'ez-cert.json'), `${JSON.stringify({
        domain: entry.domain,
        altNames: [entry.domain],
        validationMethod: 'http',
        staging: false,
        issuedAt: '2026-11-24T15:30:00.000Z',
        fixtureVersion: fixture.version,
        shape: fixture.shape,
      }, null, 2)}\n`);
    }
    if (fs.existsSync(entry.keyFile)) crossPlatformChmod(entry.keyFile, 0o600);
  }

  // 4. A deploy app folder with a recorded release, inside the data directory.
  const deployRoot = path.join(fixture.dataDir, 'ez_deploys', 'blog-app');
  write(path.join(deployRoot, 'state.json'), `${JSON.stringify({
    appId: 'blog-app',
    current: `r-${fixture.version}`,
    previous: null,
    updatedAt: '2026-11-24T15:35:00.000Z',
  }, null, 2)}\n`);
  write(path.join(deployRoot, 'releases', `r-${fixture.version}`, 'package.json'),
    `${JSON.stringify({ name: 'blog-app', version: '1.0.0', private: true }, null, 2)}\n`);
  write(path.join(deployRoot, 'releases', `r-${fixture.version}`, 'index.js'),
    `// fixture deploy release ${fixture.version} (${fixture.shape})\nmodule.exports = 'blog-app';\n`);
  write(path.join(deployRoot, 'logs', 'fixture.log'), `fixture deploy log ${fixture.version}\n`);
  fixture.deployAppDir = deployRoot;

  // 5. Windows Server: the operator's Startup script that starts nginx.
  if (fixture.shape === 'windows-server') {
    const startupDir = path.join(
      fixture.userHome,
      'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup',
    );
    const startNginxPath = path.join(startupDir, START_NGINX_FILE);
    write(startNginxPath, [
      '@echo off',
      `rem Operator logon script left by fixture ${fixture.version} (${fixture.shape}).`,
      'rem Starts nginx for the operator account; never removed by an upgrade.',
      `start "" /D "${fixture.nginxDir}" nginx.exe`,
      'exit /b 0',
      '',
    ].join('\r\n'));
    fixture.startupDir = startupDir;
    fixture.operatorStartupDir = startupDir;
    fixture.startNginxPath = startNginxPath;
    fixture.edition = 'Server';
  } else if (fixture.shape === 'windows-personal') {
    fixture.edition = 'Client';
  }

  // 6. 1.4.10 wrote managed configs with the header and the port-443
  //    challenge location, plus nginx backups stored in the data directory.
  if (fixture.version === '1.4.10') {
    const handEdited = path.resolve(fixture.handEditedConf);
    for (const file of walkFiles(path.join(fixture.nginxDir, 'conf.d'))) {
      if (!file.endsWith('.conf') || path.resolve(file) === handEdited) continue;
      let body = fs.readFileSync(file, 'utf8');
      if (body.includes('listen 443 ssl;')) body = insertPort443Challenge(body);
      const digest = crypto.createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16);
      fs.writeFileSync(file, `# Managed by Easy DevOps. sha256:${digest}\n${body}`, 'utf8');
    }
    const backupDir = path.join(fixture.dataDir, 'nginx-backups', 'secure.example.com.conf-fixture');
    const backupConf = path.join(
      path.join(fixture.nginxDir, 'conf.d'),
      `${BACKSLASH_DOMAIN}.conf`,
    );
    if (fs.existsSync(backupConf)) {
      const bytes = fs.readFileSync(backupConf);
      write(path.join(backupDir, '2026-11-24T15-30-00-000Z-fixture.conf'), bytes);
      write(path.join(backupDir, '2026-11-24T15-30-00-000Z-fixture.json'), `${JSON.stringify({
        source: backupConf,
        reason: 'fixture',
        at: '2026-11-24T15:30:00.000Z',
        size: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      }, null, 2)}\n`);
    }
  }

  // Settle Windows-style paths in service-state when present (the 1410
  // fixture already builds them from the target directories).
  fixture.helperScriptPath = path.join(fixture.dataDir, 'operator-helper', 'pipe-host.ps1');
  return fixture;
}

/**
 * Materializes every requested version/shape below `root`.
 *
 * @param {string} root absolute directory inside the test data root
 * @param {{ versions?: string[], shapes?: string[] }} [options]
 * @returns {Array<Object>}
 */
export function materializeUpgrade1411Fixtures(root, {
  versions = UPGRADE_1411_VERSIONS,
  shapes = SHAPES,
} = {}) {
  if (!root || !path.isAbsolute(root)) throw new Error('fixture root must be absolute');
  mkdir(root);
  const fixtures = materializeUpgrade1410Fixtures(root, { versions, shapes });
  for (const fixture of fixtures) decorateFixture(fixture);
  return fixtures;
}
