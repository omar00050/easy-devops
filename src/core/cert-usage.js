/**
 * core/cert-usage.js
 *
 * Who uses a certificate, whether a domain's certificate files exist, and
 * deleting a certificate safely. Shared by the dashboard's SSL and domain
 * controllers and by the Hub agent, so the two cannot drift: the same refusal
 * protects a certificate whichever side asks to delete it.
 */

import fs from 'fs/promises';
import path from 'path';
import { X509Certificate } from 'node:crypto';
import { loadConfig } from './config.js';
import { listAllCerts } from './cert-reader.js';
import { getDomains, saveDomains } from './domains-db.js';
import { dbGet, dbSet, dbDelete } from './db.js';
import {
  getDefaultCertPaths,
  buildConf,
  withManagedHeader,
  confStatus,
  getConfDDir,
  deployHookPortFor,
} from './nginx-conf-generator.js';
import { snapshotFiles, backupFile } from './nginxBackups.js';
import { createHash, randomBytes } from 'node:crypto';
import { test as defaultNginxTest, reload as defaultNginxReload } from './nginx-service.js';
import { getDataDir, isWindows } from './platform.js';
import {
  acquireArtifactLock,
  SSL_ARTIFACT_LIFECYCLE_LOCK,
} from './ssl/artifact-lock.js';
import { removeManagedCertificateDomain } from './ssl/managed-artifacts.js';

// nginx writes its logs and scratch files here; those can grow large and never
// contain certificate paths.
const NGINX_SKIP_DIRS = new Set([
  'logs', 'temp', 'client_body_temp', 'proxy_temp', 'fastcgi_temp', 'uwsgi_temp', 'scgi_temp',
]);

/**
 * Flattens a path so nginx configs written with forward slashes, Windows
 * backslashes or doubled separators all compare equal.
 */
function comparablePath(value) {
  const slashed = String(value ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return isWindows ? slashed.toLowerCase() : slashed;
}

function resolveAgainst(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return path.resolve(base, value);
}

async function canonicalPath(value) {
  const resolved = path.resolve(value);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

async function pointsAtPath(candidate, target) {
  if (!candidate || !target) return false;
  const [left, right] = await Promise.all([canonicalPath(candidate), canonicalPath(target)]);
  if (comparablePath(left) === comparablePath(right)) return true;
  try {
    // bigint: Windows file indexes are 64-bit and lose their low bits as JS
    // Numbers, which made two different files compare equal (false cert_in_use).
    const [a, b] = await Promise.all([
      fs.stat(left, { bigint: true }),
      fs.stat(right, { bigint: true }),
    ]);
    return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/**
 * Collects every nginx configuration file under `dir` — the main nginx.conf,
 * domain configs, and the `.conf.disabled` copies a disabled domain leaves.
 */
async function collectConfigFiles(dir, state = null) {
  const current = state ?? {
    found: [],
    directories: new Set(),
    files: new Set(),
  };

  let canonicalDir;
  try {
    canonicalDir = await fs.realpath(dir);
  } catch {
    return current.found;
  }
  const dirKey = comparablePath(canonicalDir);
  if (current.directories.has(dirKey)) return current.found;
  current.directories.add(dirKey);

  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return current.found;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (NGINX_SKIP_DIRS.has(entry.name.toLowerCase())) continue;

    let kind = entry;
    if (entry.isSymbolicLink()) {
      try {
        kind = await fs.stat(full);
      } catch {
        continue;
      }
    }
    if (kind.isDirectory()) {
      await collectConfigFiles(full, current);
      continue;
    }
    if (!kind.isFile()) continue;
    const name = entry.name.toLowerCase();
    if (!name.endsWith('.conf') && !name.endsWith('.conf.disabled')) continue;
    let canonicalFile;
    try {
      canonicalFile = await fs.realpath(full);
    } catch {
      continue;
    }
    const fileKey = comparablePath(canonicalFile);
    if (current.files.has(fileKey)) continue;
    current.files.add(fileKey);
    current.found.push(full);
  }

  return current.found;
}

/**
 * Finds every nginx config line that points at a file inside the certificate's
 * directory, so deletion cannot leave nginx referencing missing files.
 *
 * @returns {Promise<Array<{ file: string, line: number, text: string }>>}
 */
export async function findCertReferences(domain, config = loadConfig()) {
  const directory = path.join(config.sslDir, domain);
  const target = `${comparablePath(directory).replace(/\/+$/, '')}/`;
  const targetFiles = [
    path.join(directory, 'fullchain.pem'),
    path.join(directory, 'privkey.pem'),
  ];
  const files = await collectConfigFiles(config.nginxDir);
  const references = [];

  for (const file of files) {
    let content;
    try {
      content = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }

    for (const [index, text] of content.split(/\r?\n/).entries()) {
      let matched = comparablePath(text).includes(target);
      if (!matched) {
        const candidates = new Set();
        for (const match of text.matchAll(/(["'])(.*?)\1|(?:^|\s)([^\s;{}]+)/g)) {
          const value = (match[2] ?? match[3] ?? '').trim().replace(/[;,]+$/, '');
          if (value.includes('/') || value.includes('\\')) candidates.add(value);
        }
        for (const candidate of candidates) {
          const clean = candidate.replace(/['"]/g, '');
          if (candidate.includes('$') || candidate.includes('%')) {
            // A dynamic path can still live under this certificate's directory
            // (for example /ssl/name/$file/fullchain.pem), but a URL such as
            // https://name$request_uri in a redirect is not a certificate
            // reference merely because it contains the domain name.
            // Deletion safety errs towards "in use": the 1.4.9 rule (the
            // domain name inside a dynamic path) stays. Only a URL is excluded,
            // because a URL is never a file nginx reads.
            if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) continue;
            matched = comparablePath(clean).includes(comparablePath(domain));
            if (matched) break;
            continue;
          }
          const resolved = resolveAgainst(clean, config.nginxDir);
          for (const certificateFile of targetFiles) {
            if (await pointsAtPath(resolved, certificateFile)) {
              matched = true;
              break;
            }
          }
          if (matched) break;
        }
      }
      if (matched) {
        references.push({ file, line: index + 1, text: text.trim() });
      }
    }
  }

  return references;
}

/**
 * The enabled domains with SSL on whose configured certificate lives in the
 * directory for `certDomain` (or that are named `certDomain` themselves).
 *
 * @returns {string[]} domain names
 */
export async function domainsUsingCert(certDomain, config = loadConfig()) {
  const dir = comparablePath(path.join(config.sslDir, certDomain)).replace(/\/+$/, '');
  const targetFiles = [
    path.join(config.sslDir, certDomain, 'fullchain.pem'),
    path.join(config.sslDir, certDomain, 'privkey.pem'),
  ];
  const inside = (p) => {
    if (typeof p !== 'string' || !p.trim()) return false;
    const value = comparablePath(path.resolve(config.nginxDir, p));
    return value === dir || value.startsWith(`${dir}/`);
  };

  const usedBy = [];
  for (const domain of getDomains().filter((entry) => entry.enabled !== false && entry.ssl?.enabled)) {
    const defaults = getDefaultCertPaths(domain.name, isWindows ? 'win32' : 'linux', config.sslDir);
    const certPath = domain.ssl?.certPath || defaults.certPath;
    const keyPath = domain.ssl?.keyPath || defaults.keyPath;
    if (inside(certPath) || inside(keyPath)) {
      usedBy.push(domain.name);
      continue;
    }

    const candidates = [
      resolveAgainst(certPath, config.nginxDir),
      resolveAgainst(keyPath, config.nginxDir),
    ].filter(Boolean);
    let matches = false;
    for (const candidate of candidates) {
      for (const targetFile of targetFiles) {
        if (await pointsAtPath(candidate, targetFile)) {
          matches = true;
          break;
        }
      }
      if (matches) break;
    }
    if (matches) usedBy.push(domain.name);
  }
  return usedBy;
}

/**
 * Resolves the paths nginx will load and reports them when either file is
 * missing. Blank fields use the same `${sslDir}/${name}` fallback as the
 * config generator, so this check matches the generated config.
 *
 * @param {{ name: string, ssl?: { enabled?: boolean, certPath?: string, keyPath?: string } }} domain
 * @returns {Promise<{ certPath: string, keyPath: string } | null>}
 */
export async function missingCertFiles(domain) {
  if (!domain?.ssl?.enabled) return null;

  const { sslDir } = loadConfig();
  const defaults = getDefaultCertPaths(domain.name, isWindows ? 'win32' : 'linux', sslDir);
  const certPath = domain.ssl.certPath || defaults.certPath;
  const keyPath = domain.ssl.keyPath || defaults.keyPath;

  try {
    await fs.access(certPath, fs.constants.F_OK);
    await fs.access(keyPath, fs.constants.F_OK);
    return null;
  } catch {
    return { certPath, keyPath };
  }
}

export const CERT_MISSING_HINT =
  'The SSL certificate files do not exist at the configured paths. Create the certificate first, or disable SSL.';

/**
 * Runs a certificate-reference mutation while holding the same cross-process
 * lock used by issuance, deletion and purge.
 */
export async function withCertificateLifecycleLock(fn, {
  dataDir = getDataDir(),
  timeoutMs = 60_000,
} = {}) {
  const lifecycle = await acquireArtifactLock({
    dataDir,
    key: SSL_ARTIFACT_LIFECYCLE_LOCK,
    timeoutMs,
  });
  try {
    return await fn(lifecycle);
  } finally {
    lifecycle.release();
  }
}

/**
 * Deletes one certificate directory under sslDir while the caller holds the
 * lifecycle lock.
 *
 * The directory name is taken from listAllCerts(), never from the caller:
 * listAllCerts() only returns direct children of sslDir, so a name such as
 * `..` or `a/../../etc` simply is not found. This is the guard against path
 * traversal and must stay that way — the caller's string never reaches fs.rm.
 *
 * Refuses while the certificate is in use: an enabled domain with SSL points
 * at it, or any nginx config line references a file inside it (that covers
 * disabled domains' `.conf.disabled` copies and hand-written configs too).
 *
 * @param {string} domain
 * @returns {Promise<
 *   { ok: true, domain: string, directory: string } |
 *   { ok: false, code: 'cert_not_found', domain: string } |
 *   { ok: false, code: 'cert_in_use', domain: string, directory: string, usedBy: string[], references: Array<{ file: string, line: number, text: string }> } |
 *   { ok: false, code: 'delete_failed', domain: string, directory: string, detail: string }
 * >}
 */
export async function deleteCertificateUnderLock(domain, lifecycle, {
  dataDir = getDataDir(),
  config = loadConfig(),
} = {}) {
  if (!lifecycle?.isOwner?.()) {
    return {
      ok: false,
      code: 'delete_failed',
      domain: String(domain ?? ''),
      detail: 'The certificate lifecycle lock is not held by this operation.',
    };
  }

  const certs = await listAllCerts({ sslDir: config.sslDir, includeUnusable: true });
  const cert = typeof domain === 'string' ? certs.find((entry) => entry.domain === domain) : null;
  if (!cert) return { ok: false, code: 'cert_not_found', domain: String(domain ?? '') };

  const directory = path.join(config.sslDir, cert.domain);
  const usedBy = await domainsUsingCert(cert.domain, config);
  const references = await findCertReferences(cert.domain, config);

  if (usedBy.length > 0 || references.length > 0) {
    return { ok: false, code: 'cert_in_use', domain: cert.domain, directory, usedBy, references };
  }

  // Release rule: never delete a certificate without a verified backup.
  let backup;
  try {
    backup = await backupCertificateDirectory(directory, { dataDir, domain: cert.domain });
  } catch (error) {
    return {
      ok: false,
      code: 'backup_failed',
      domain: cert.domain,
      directory,
      detail: `${error.message} The certificate was not deleted.`,
    };
  }

  const removed = removeManagedCertificateDomain({
    dataDir,
    sslDir: config.sslDir,
    domain: cert.domain,
  });
  if (!removed.ok) {
    return {
      ...removed,
      domain: cert.domain,
      directory,
      detail: removed.detail ?? 'The certificate could not be deleted safely.',
    };
  }
  return {
    ok: true,
    domain: cert.domain,
    directory,
    removedFiles: removed.removedFiles,
    backup: backup.dir,
  };
}

/**
 * Copies every regular file of a certificate directory into
 * <dataDir>/cert-backups/<domain>/<stamp>/ (keys 0600, the folder 0700), then
 * re-reads and hashes each copy. Throws, naming the file, unless every copy
 * verified; the caller then deletes nothing. The data directory is already
 * where Easy DevOps keeps secrets (session secret, deploy keys), and on a
 * Windows Server it is the ACL-protected ProgramData folder.
 */
export async function backupCertificateDirectory(directory, { dataDir = getDataDir(), domain } = {}) {
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const safeName = String(domain ?? path.basename(directory)).replace(/[^A-Za-z0-9._*-]/g, '_');
  const dir = path.join(dataDir, 'cert-backups', safeName, stamp);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw new Error(`Could not read ${directory} to back it up (${error.code ?? error.message}).`);
  }
  const copied = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const from = path.join(directory, entry.name);
    const to = path.join(dir, entry.name);
    const bytes = await fs.readFile(from);
    await fs.writeFile(to, bytes, { flag: 'wx', mode: 0o600 });
    const check = await fs.readFile(to);
    const want = createHash('sha256').update(bytes).digest('hex');
    if (createHash('sha256').update(check).digest('hex') !== want) {
      throw new Error(`The backup of ${from} did not verify.`);
    }
    copied.push(entry.name);
  }
  return { dir, files: copied };
}

// ─── Deleting a certificate in use (G.10) ───────────────────────────────────

function nginxCallOk(result) {
  if (result === true) return true;
  if (!result || typeof result !== 'object') return false;
  return result.success === true || result.ok === true;
}

function nginxCallOutput(result) {
  return typeof result?.output === 'string' ? result.output : '';
}

/**
 * Every stored domain record whose SSL configuration points at this
 * certificate, enabled or disabled. Unlike domainsUsingCert (which answers
 * "is a live site serving it?"), this is the set a transaction must update:
 * a disabled domain's `.conf.disabled` copy is still an nginx reference.
 */
async function domainRecordsUsingCert(certDomain, config = loadConfig()) {
  const dir = comparablePath(path.join(config.sslDir, certDomain)).replace(/\/+$/, '');
  const targetFiles = [
    path.join(config.sslDir, certDomain, 'fullchain.pem'),
    path.join(config.sslDir, certDomain, 'privkey.pem'),
  ];
  const inside = (p) => {
    if (typeof p !== 'string' || !p.trim()) return false;
    const value = comparablePath(path.resolve(config.nginxDir, p));
    return value === dir || value.startsWith(`${dir}/`);
  };

  const records = [];
  for (const domain of getDomains().filter((entry) => entry.ssl?.enabled)) {
    const defaults = getDefaultCertPaths(domain.name, isWindows ? 'win32' : 'linux', config.sslDir);
    const certPath = domain.ssl?.certPath || defaults.certPath;
    const keyPath = domain.ssl?.keyPath || defaults.keyPath;
    if (inside(certPath) || inside(keyPath)) {
      records.push(domain);
      continue;
    }
    const candidates = [
      resolveAgainst(certPath, config.nginxDir),
      resolveAgainst(keyPath, config.nginxDir),
    ].filter(Boolean);
    let matches = false;
    for (const candidate of candidates) {
      for (const targetFile of targetFiles) {
        if (await pointsAtPath(candidate, targetFile)) {
          matches = true;
          break;
        }
      }
      if (matches) break;
    }
    if (matches) records.push(domain);
  }
  return records;
}

function confFilePathForDomain(domain, config) {
  if (typeof domain.configFile === 'string' && domain.configFile.trim()) {
    return path.resolve(domain.configFile);
  }
  const filename = domain.enabled === false
    ? `${domain.name}.conf.disabled`
    : `${domain.name}.conf`;
  return path.join(getConfDDir(config.nginxDir), filename);
}

function confOptionsFor(domain, config) {
  return {
    acmeChallengePort: config.acmeChallengePort,
    deployHookPort: deployHookPortFor(domain.name, config),
  };
}

function buildDomainConfText(domain, config) {
  const body = buildConf(domain, config.nginxDir, config.sslDir, confOptionsFor(domain, config));
  return withManagedHeader(body);
}

async function fileIdentity(file) {
  const resolved = path.resolve(file);
  let canonical = resolved;
  try {
    canonical = await fs.realpath(resolved);
  } catch { /* missing file: compare the resolved path */ }
  return comparablePath(canonical);
}

function requiredDomainNames(domain) {
  const name = String(domain.name ?? '').toLowerCase();
  const names = [name];
  if (domain.www) names.push(`www.${name}`);
  if (domain.wildcard) names.push(`*.${name}`);
  return [...new Set(names.filter(Boolean))];
}

/** DNS subjectAltName entries from the first certificate in a PEM bundle. */
function certificateSanNames(pem) {
  const match = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(String(pem ?? ''));
  if (!match) throw new Error('the certificate file does not contain a PEM certificate');
  const cert = new X509Certificate(match[0]);
  const san = String(cert.subjectAltName ?? '');
  const names = [];
  for (const part of san.split(',')) {
    const token = part.trim();
    if (/^DNS:/i.test(token)) {
      const name = token.slice(4).trim().toLowerCase();
      if (name) names.push(name);
    }
  }
  return names;
}

function sanCoversName(sans, required) {
  if (sans.has(required)) return true;
  if (required.startsWith('*.')) return false;
  const dot = required.indexOf('.');
  if (dot <= 0) return false;
  // RFC 6125: *.example.com covers one label in front of .example.com.
  return sans.has(`*${required.slice(dot)}`);
}

function coverageGaps(records, sansList) {
  const sans = new Set(sansList.map((name) => String(name).toLowerCase()));
  const uncovered = [];
  const mismatches = [];
  for (const record of records) {
    const missing = requiredDomainNames(record).filter((name) => !sanCoversName(sans, name));
    if (missing.length > 0) {
      mismatches.push({ domain: record.name, uncovered: missing });
      for (const name of missing) {
        if (!uncovered.includes(name)) uncovered.push(name);
      }
    }
  }
  return { uncovered, mismatches };
}

/**
 * Deletes one managed certificate directory under the lifecycle lock.
 *
 * With `inUse: 'refuse'` (the default) an in-use certificate is refused with
 * `{ ok: false, code: 'cert_in_use', usedBy, domains, choices: ['renew', 'replace',
 * 'remove-https'] }`. The other two choices are one transaction: snapshot the
 * affected domain configs and the domains record, detach the domains from the
 * certificate, test and reload nginx, then delete the certificate. Any failure
 * restores every byte, reloads nginx onto the restored config and keeps the
 * certificate.
 *
 * `deps` may inject `test`/`nginxTest` and `reload`/`nginxReload` (the
 * nginx-service functions are the defaults), plus `config` and `dataDir`.
 *
 * @param {string} domain
 * @param {{ inUse?: 'refuse'|'remove-https'|'replace', replacement?: string|null, deps?: Object }} [options]
 */
export async function deleteCertificate(domain, options = {}) {
  const {
    inUse = 'refuse',
    replacement = null,
    deps = {},
  } = options ?? {};
  const mode = inUse ?? 'refuse';
  const dataDir = deps.dataDir ?? getDataDir();
  const testNginx = deps.test ?? deps.nginxTest ?? defaultNginxTest;
  const reloadNginx = deps.reload ?? deps.nginxReload ?? defaultNginxReload;

  if (!['refuse', 'remove-https', 'replace'].includes(mode)) {
    return {
      ok: false,
      code: 'invalid_option',
      error: `Unknown inUse choice "${mode}". Use "refuse", "remove-https" or "replace".`,
      domains: [],
      changedDomains: [],
    };
  }

  return withCertificateLifecycleLock(async (lifecycle) => {
    const config = deps.config ?? loadConfig();
    const certs = await listAllCerts({ sslDir: config.sslDir, includeUnusable: true });
    const cert = typeof domain === 'string' ? certs.find((entry) => entry.domain === domain) : null;
    if (!cert) {
      return {
        ok: false,
        code: 'cert_not_found',
        domain: String(domain ?? ''),
        domains: [],
        changedDomains: [],
      };
    }

    const directory = path.join(config.sslDir, cert.domain);
    const usedByDomains = await domainsUsingCert(cert.domain, config);
    const references = await findCertReferences(cert.domain, config);
    const inUse = usedByDomains.length > 0 || references.length > 0;

    // Not in use: the 1.4.9 behaviour, unchanged.
    if (!inUse) {
      const result = await deleteCertificateUnderLock(cert.domain, lifecycle, { dataDir, config });
      return { ...result, domains: [], changedDomains: [] };
    }

    if (mode === 'refuse') {
      return {
        ok: false,
        // The 1.4.9 code and usedBy stay, so an older Hub keeps understanding
        // the refusal; domains and choices are the 1.4.10 additions.
        code: 'cert_in_use',
        domain: cert.domain,
        directory,
        usedBy: usedByDomains,
        domains: usedByDomains,
        choices: ['renew', 'replace', 'remove-https'],
        references,
        changedDomains: [],
      };
    }

    const affectedRecords = await domainRecordsUsingCert(cert.domain, config);
    const affectedNames = affectedRecords.map((record) => record.name);

    // ── Validate the replacement before touching anything ───────────────────
    let replacementPaths = null;
    if (mode === 'replace') {
      const replaceName = typeof replacement === 'string' ? replacement : '';
      const replaceEntry = replaceName
        ? certs.find((entry) => entry.domain === replaceName)
        : null;
      let sans = null;
      let detail = null;
      if (!replaceName) {
        detail = 'No replacement certificate was named.';
      } else if (replaceName === cert.domain) {
        detail = 'The replacement must be a different certificate from the one being deleted.';
      } else if (!replaceEntry || replaceEntry.status === 'not_issued' || replaceEntry.status === 'unreadable') {
        detail = `No usable certificate named ${replaceName} exists on this server.`;
      } else {
        const certPath = path.join(config.sslDir, replaceEntry.domain, 'fullchain.pem');
        const keyPath = path.join(config.sslDir, replaceEntry.domain, 'privkey.pem');
        try {
          await fs.access(certPath, fs.constants.R_OK);
          await fs.access(keyPath, fs.constants.R_OK);
        } catch {
          detail = `The replacement certificate ${replaceName} is missing fullchain.pem or privkey.pem.`;
        }
        if (!detail) {
          try {
            sans = certificateSanNames(await fs.readFile(certPath, 'utf8'));
          } catch (error) {
            detail = `The replacement certificate ${replaceName} could not be read: ${error.message}.`;
          }
        }
        if (!detail) replacementPaths = { certPath, keyPath };
      }

      if (detail) {
        const required = [...new Set(affectedRecords.flatMap(requiredDomainNames))];
        return {
          ok: false,
          code: 'replacement_mismatch',
          domain: cert.domain,
          directory,
          replacement: replaceName || null,
          uncovered: required,
          mismatches: affectedRecords.map((record) => ({
            domain: record.name,
            uncovered: requiredDomainNames(record),
          })),
          error: `${detail} Choose another certificate; nothing was changed and ${cert.domain} was kept.`,
          domains: [],
          changedDomains: [],
        };
      }

      const { uncovered, mismatches } = coverageGaps(affectedRecords, sans);
      if (uncovered.length > 0) {
        return {
          ok: false,
          code: 'replacement_mismatch',
          domain: cert.domain,
          directory,
          replacement: replaceEntry.domain,
          uncovered,
          mismatches,
          error:
            `The replacement certificate ${replaceEntry.domain} does not cover: ${uncovered.join(', ')}. `
            + `Choose a certificate that covers every name; nothing was changed and ${cert.domain} was kept.`,
          domains: [],
          changedDomains: [],
        };
      }
    }

    // ── Hand-edited / foreign references refuse before anything is written ──
    const confEntries = [];
    const seenFiles = new Set();
    for (const record of affectedRecords) {
      const file = confFilePathForDomain(record, config);
      const key = await fileIdentity(file);
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      confEntries.push({ record, file });
    }

    const otherReferenceFiles = [];
    const seenOther = new Set();
    for (const reference of references) {
      const key = await fileIdentity(reference.file);
      if (seenFiles.has(key) || seenOther.has(key)) continue;
      seenOther.add(key);
      otherReferenceFiles.push(reference.file);
    }

    const handEdited = [];
    for (const entry of confEntries) {
      let text;
      try {
        text = await fs.readFile(entry.file, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        return {
          ok: false,
          code: 'delete_failed',
          domain: cert.domain,
          directory,
          error: `Could not read ${entry.file} to check whether it was edited by hand: ${error.message}. Nothing was changed; fix the file permissions and try again.`,
          restored: true,
          domains: [],
          changedDomains: [],
        };
      }
      const verdict = confStatus(text, {
        domain: entry.record,
        nginxDir: config.nginxDir,
        sslDir: config.sslDir,
        options: confOptionsFor(entry.record, config),
      });
      if (verdict.status !== 'managed') {
        handEdited.push({ file: entry.file, domain: entry.record.name, reason: verdict.reason });
      }
    }
    for (const file of otherReferenceFiles) {
      handEdited.push({
        file,
        domain: null,
        reason: 'another nginx configuration references this certificate and is not one of the domains being changed',
      });
    }
    if (handEdited.length > 0) {
      return {
        ok: false,
        code: 'hand_edited',
        domain: cert.domain,
        directory,
        files: handEdited.map((entry) => entry.file),
        details: handEdited,
        error:
          `These nginx config files were edited by hand or are not managed by Easy DevOps: ${handEdited.map((entry) => entry.file).join(', ')}. `
          + 'Edit them by hand or restore a managed version, then try again; nothing was changed.',
        domains: [],
        changedDomains: [],
      };
    }

    // ── Build every new config before writing any of them ──────────────────
    const nowIso = new Date().toISOString();
    const updatedByName = new Map();
    for (const record of affectedRecords) {
      const ssl = mode === 'remove-https'
        ? { ...record.ssl, enabled: false }
        : { ...record.ssl, enabled: true, certPath: replacementPaths.certPath, keyPath: replacementPaths.keyPath };
      updatedByName.set(record.name, { ...record, ssl, updatedAt: nowIso });
    }
    const planned = [];
    for (const entry of confEntries) {
      const updated = updatedByName.get(entry.record.name);
      try {
        planned.push({ file: entry.file, content: buildDomainConfText(updated, config) });
      } catch (error) {
        return {
          ok: false,
          code: 'delete_failed',
          domain: cert.domain,
          directory,
          error: `Could not build the new nginx config for ${entry.record.name}: ${error.message}. Nothing was changed and ${cert.domain} was kept.`,
          restored: true,
          domains: [],
          changedDomains: [],
        };
      }
    }

    // ── Snapshot configs and the domains record, then transact ─────────────
    const confFiles = planned.map((entry) => entry.file);
    let snapshot;
    try {
      snapshot = snapshotFiles(confFiles);
    } catch (error) {
      return {
        ok: false,
        code: 'delete_failed',
        domain: cert.domain,
        directory,
        error: `${error.message} Nothing was changed and ${cert.domain} was kept.`,
        restored: true,
        domains: [],
        changedDomains: [],
      };
    }

    // A persistent, verified backup of every config as well, so even a crash
    // mid-transaction leaves the previous version on disk.
    try {
      for (const file of confFiles) backupFile(file, { reason: `cert-delete-${mode}`, dataDir });
    } catch (error) {
      return {
        ok: false,
        code: 'backup_failed',
        domain: cert.domain,
        directory,
        error: `${error.message} Nothing was changed and ${cert.domain} was kept.`,
        restored: true,
        domains: [],
        changedDomains: [],
      };
    }

    const rawDomainsBefore = dbGet('domains');
    const hadDomainsKey = rawDomainsBefore !== undefined;
    const domainsSnapshot = hadDomainsKey
      ? JSON.parse(JSON.stringify(rawDomainsBefore))
      : undefined;

    const rollback = async (message, code) => {
      const restoredFiles = snapshot.restore();
      let restoredRecord = true;
      try {
        if (hadDomainsKey) dbSet('domains', JSON.parse(JSON.stringify(domainsSnapshot)));
        else dbDelete('domains');
      } catch {
        restoredRecord = false;
      }
      let reloaded = false;
      try {
        reloaded = nginxCallOk(await reloadNginx());
      } catch {
        reloaded = false;
      }
      const restored = restoredFiles.ok && restoredRecord;
      const failedFiles = restoredFiles.failed?.map((entry) => entry.file) ?? [];
      const notes = [];
      if (!restored) {
        notes.push(
          'Some files could not be restored byte for byte'
          + (failedFiles.length ? ` (${failedFiles.join(', ')})` : '')
          + '; restore them from the nginx backup folder before changing anything else.',
        );
      }
      if (!reloaded) notes.push('Reload nginx by hand onto the restored configuration.');
      return {
        ok: false,
        code,
        domain: cert.domain,
        directory,
        error: `${message}${notes.length ? ` ${notes.join(' ')}` : ''}`,
        restored,
        reloaded,
        domains: [],
        changedDomains: [],
      };
    };

    let mutated = false;
    try {
      // 1. Write every regenerated config.
      mutated = true;
      for (const entry of planned) {
        await fs.mkdir(path.dirname(entry.file), { recursive: true });
        await fs.writeFile(entry.file, entry.content, 'utf8');
      }

      // 2. Save the updated domains record (through the domain store).
      const baseDomains = Array.isArray(rawDomainsBefore) ? rawDomainsBefore : [];
      const nextDomains = baseDomains.map((entry) => {
        const updated = updatedByName.get(entry?.name);
        if (!updated) return entry;
        return {
          ...entry,
          ssl: { ...(entry.ssl ?? {}), ...updated.ssl },
          updatedAt: updated.updatedAt,
        };
      });
      saveDomains(nextDomains);

      // 3. nginx -t
      const testResult = await testNginx();
      if (!nginxCallOk(testResult)) {
        const output = nginxCallOutput(testResult);
        return await rollback(
          `nginx rejected the regenerated configuration${output ? `:\n${output}` : '.'} `
          + `Nothing was changed and ${cert.domain} was kept. Fix the nginx configuration and try again.`,
          'nginx_test_failed',
        );
      }

      // 4. Reload
      const reloadResult = await reloadNginx();
      if (!nginxCallOk(reloadResult)) {
        const output = nginxCallOutput(reloadResult);
        return await rollback(
          `nginx could not be reloaded${output ? `:\n${output}` : '.'} `
          + `The configuration was restored and ${cert.domain} was kept. Fix nginx and try again.`,
          'nginx_reload_failed',
        );
      }

      // 5. Only now delete the certificate.
      const deleted = await deleteCertificateUnderLock(cert.domain, lifecycle, { dataDir, config });
      if (!deleted.ok) {
        return await rollback(
          `The certificate could not be deleted after the domains were detached: `
          + `${deleted.detail ?? deleted.code ?? 'unknown error'}. `
          + `The configuration was restored and ${cert.domain} was kept. Fix the cause and try again.`,
          deleted.code ?? 'delete_failed',
        );
      }

      return {
        ...deleted,
        action: mode,
        domains: affectedNames,
        changedDomains: affectedNames,
      };
    } catch (error) {
      if (!mutated) {
        return {
          ok: false,
          code: 'delete_failed',
          domain: cert.domain,
          directory,
          error: `${error.message}. Nothing was changed and ${cert.domain} was kept.`,
          restored: true,
          domains: [],
          changedDomains: [],
        };
      }
      return await rollback(
        `${error.message}. The configuration was restored and ${cert.domain} was kept.`,
        'delete_failed',
      );
    }
  }, { dataDir });
}
