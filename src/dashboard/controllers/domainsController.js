import { run } from '../../core/shell.js';
import { loadConfig } from '../../core/config.js';
import { getDomains, saveDomains, findDomain, createDomain, DOMAIN_DEFAULTS } from '../../core/domains-db.js';
import {
  writeConfWithTest,
  removeConfWithApply,
  rewriteDomainConfig,
  confStatusForDomain,
  nginxRunningNow,
  describeReloadFailure,
  markNginxStopped,
  markReloadFailed,
  markReloadOk,
} from '../../core/nginx-apply.js';
import { runNginxTest, runNginxReload } from '../../core/nginx-service.js';
import { normalizeDomainCertPaths, domainConfHasBackslashPaths } from '../../core/cert-paths.js';
import { nginxDomainError } from '../../core/nginx-fields.js';
import {
  missingCertFiles, CERT_MISSING_HINT,
  withCertificateLifecycleLock, deleteCertificateUnderLock,
} from '../../core/cert-usage.js';
import { getCertExpiry } from '../../core/cert-reader.js';
import { findCertificateForDomain } from '../../core/cert-suggest.js';
import { isWindows, nginxTestCmd, nginxReloadCmd, isNginxTestOk } from '../../core/platform.js';
import {
  validateDomainName, validatePort, validateUpstreamType,
  validateMaxBodySize, validateBehindCloudflare,
} from '../../core/validators.js';
import { getDomainNotifConfig, saveDomainNotifConfig } from '../../core/domainNotifier.js';
import { renameWithRetryAsync } from '../../core/atomicState.js';
import { isAccessDenied, sendAccessDenied } from '../lib/accessErrors.js';

function sendHandEdited(res, error) {
  return res.status(409).json({
    error: 'hand_edited',
    code: 'hand_edited',
    message: error?.message ?? 'The nginx config for this domain was edited by hand.',
    fix: 'Save with overwrite: true to replace the generated config, or keep the manual version '
      + '(it is backed up first).',
  });
}

/**
 * D.5: a domain behind Cloudflare with the HTTP → HTTPS redirect on can loop
 * when Cloudflare's SSL/TLS mode is Flexible. Additive warning only; never
 * blocks saving.
 */
function cloudflareWarnings(domain) {
  if (domain?.behindCloudflare === true && domain?.ssl?.redirect === true) {
    return [{
      code: 'cloudflare_redirect_loop',
      message: "This domain is behind Cloudflare with the HTTP → HTTPS redirect on. If Cloudflare's SSL/TLS mode is Flexible the redirect loops.",
      fix: 'Set Cloudflare SSL/TLS encryption mode to Full (strict).',
    }];
  }
  return [];
}

/**
 * Maps a failed writeConfWithTest() result to an API error body, preserving
 * the Linux permissions hint that the old inline checks surfaced.
 * @param {{ error: string|null, output: string, testFailed?: boolean,
 *   restored?: boolean, warnings?: string[] }} applied
 */
function applyErrorResponse(applied) {
  const output = applied.output || '';
  const isTestFailure = applied.testFailed === true
    || /^nginx -t failed:/i.test(String(applied.error ?? ''));
  if (!isTestFailure) {
    if (!isWindows && output.includes('password is required')) {
      return {
        error: 'nginx -t failed: Linux permissions not configured. Open Settings → Setup Linux Permissions.',
        details: applied.error,
        restored: applied.restored === true,
        output,
        warnings: Array.isArray(applied.warnings) ? applied.warnings : [],
      };
    }
    return {
      error: applied.error ?? 'nginx config test failed',
      details: applied.error,
      restored: applied.restored === true,
      output,
      warnings: Array.isArray(applied.warnings) ? applied.warnings : [],
    };
  }
  return {
    error: 'nginx -t failed',
    details: applied.error,
    restored: applied.restored === true,
    output,
    warnings: Array.isArray(applied.warnings) ? applied.warnings : [],
  };
}

function isAppliedAccessDenied(applied) {
  return isAccessDenied({ message: `${applied?.error ?? ''}\n${applied?.output ?? ''}` });
}

/**
 * The additive apply fields shared by create, update, rewrite and delete
 * (D.9). A reload failure is saved: applied is false and code/error say why.
 */
function appliedFields(result, domain = null) {
  const warnings = [
    ...(Array.isArray(result?.warnings) ? result.warnings : []),
    ...cloudflareWarnings(domain),
  ];
  return {
    applied: result?.applied === true,
    saved: result?.saved === true,
    reloaded: result?.reloaded === true,
    pendingApply: result?.pendingApply ?? null,
    warnings,
    ...(result?.nginxRunning !== undefined ? { nginxRunning: result.nginxRunning } : {}),
    ...(result?.message ? { message: result.message } : {}),
    ...(result?.code ? { code: result.code } : {}),
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.backupId ? { backupId: result.backupId } : {}),
  };
}

function deleteFailureBody(applied) {
  const output = applied.output || '';
  const isTestFailure = applied.testFailed === true
    || /^nginx -t failed:/i.test(String(applied.error ?? ''));
  return {
    error: isTestFailure ? 'nginx -t failed' : (applied.error ?? 'Failed to delete conf file'),
    ...(isTestFailure
      ? { code: applied.code ?? 'nginx_test_failed' }
      : (applied.code ? { code: applied.code } : {})),
    details: applied.error ?? null,
    restored: applied.restored === true,
    output,
    warnings: Array.isArray(applied.warnings) ? applied.warnings : [],
  };
}

function certMissingBody({ certPath, keyPath }) {
  return { error: 'cert_missing', certPath, keyPath, hint: CERT_MISSING_HINT };
}

function publicCertificateOutcome(result) {
  if (result.ok) return { certDeleted: true, certificate: result.domain };
  const references = Array.isArray(result.references)
    ? result.references.map((reference) => ({
      file: String(reference.file ?? '').split(/[\\/]/).pop(),
      line: Number(reference.line) || null,
    }))
    : [];
  return {
    certDeleted: false,
    certRetained: true,
    certReason: result.code ?? 'delete_failed',
    certMessage: result.code === 'cert_in_use'
      ? 'The domain was deleted, but its certificate is still used by another domain or nginx configuration and was retained.'
      : result.code === 'cert_not_managed'
        ? 'The domain was deleted, but Easy DevOps did not create that certificate, so it was retained.'
        : 'The domain was deleted, but its certificate could not be removed safely and was retained.',
    usedBy: Array.isArray(result.usedBy) ? result.usedBy : [],
    references,
  };
}

class DomainsController {
  /**
   * `deps.applyDeps` is passed through to the nginx apply pipeline (test,
   * reload, nginxRunning, dataDir) so a suite can exercise the real routes with
   * fakes and never run nginx. Other keys are injectable seams for tests.
   */
  constructor(deps = {}) {
    this.deps = deps ?? {};
  }

  fn(name, fallback) {
    return typeof this.deps[name] === 'function' ? this.deps[name] : fallback;
  }

  applyOptions(extra = {}) {
    return {
      ...extra,
      ...(this.deps.applyDeps !== undefined ? { deps: this.deps.applyDeps } : {}),
    };
  }

  async decorateDomain(domain) {
    const { expiry, daysLeft } = await this.fn('getCertExpiry', getCertExpiry)(domain.name);
    const notifications = this.fn('getDomainNotifConfig', getDomainNotifConfig)(domain.name);
    // D.10: the warning comes from the REAL nginx file, never the stored
    // settings — a file already using forward slashes has nothing to warn about.
    const sslPathWarning = await this.fn('domainConfHasBackslashPaths', domainConfHasBackslashPaths)(domain);
    let configStatus = null;
    try {
      const status = this.fn('confStatusForDomain', confStatusForDomain)(domain);
      if (status && typeof status === 'object') {
        configStatus = {
          matches: status.matches,
          matchesSettings: status.matchesSettings === true,
        };
      }
    } catch {
      configStatus = null;
    }
    return { ...domain, certExpiry: expiry, daysLeft, notifications, sslPathWarning, configStatus };
  }

  async list(req, res, next) {
    try {
      const domains = getDomains();
      const result = await Promise.all(domains.map((domain) => this.decorateDomain(domain)));
      res.json(result);
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  /** GET /api/domains/:name — the same shape as one list item. */
  async get(req, res, next) {
    try {
      const domain = findDomain(req.params.name);
      if (!domain) {
        return res.status(404).json({ error: `Domain not found: ${req.params.name}` });
      }
      res.json(await this.decorateDomain(domain));
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  async create(req, res, next) {
    try {
      // D.10: normalise the cert paths before validation and storage.
      const body = normalizeDomainCertPaths(req.body ?? {});

      // Validate required fields
      const fieldError = nginxDomainError(body);
      if (fieldError) return res.status(400).json({ error: fieldError });
      const nameError = validateDomainName(body.name);
      if (nameError) {
        return res.status(400).json({ error: nameError });
      }

      // Port validation is skipped when backendHost is a full external URL
      const backendIsUrl = /^https?:\/\//i.test(body.backendHost ?? '');
      if (!backendIsUrl) {
        const portError = validatePort(body.port);
        if (portError) {
          return res.status(400).json({ error: portError });
        }
      }

      // Validate optional fields
      const upstreamError = validateUpstreamType(body.upstreamType);
      if (upstreamError) {
        return res.status(400).json({ error: upstreamError });
      }

      const maxSizeError = validateMaxBodySize(body.performance?.maxBodySize);
      if (maxSizeError) {
        return res.status(400).json({ error: maxSizeError });
      }

      const cloudflareError = validateBehindCloudflare(body.behindCloudflare);
      if (cloudflareError) {
        return res.status(400).json({ error: cloudflareError });
      }

      return await withCertificateLifecycleLock(async () => {
        // Recheck under the lifecycle lock: a concurrent create or certificate
        // deletion must not pass the same preflight and then race the write.
        if (findDomain(body.name)) {
          return res.status(409).json({ error: `Domain already exists: ${body.name}` });
        }

        // Build domain object with defaults
        const domain = normalizeDomainCertPaths(createDomain({
          name: body.name,
          port: backendIsUrl && body.port == null ? null : Number(body.port),
          backendHost: body.backendHost ?? DOMAIN_DEFAULTS.backendHost,
          upstreamType: body.upstreamType ?? DOMAIN_DEFAULTS.upstreamType,
          www: body.www ?? false,
          ssl: {
            enabled: body.ssl?.enabled ?? false,
            certPath: body.ssl?.certPath ?? '',
            keyPath: body.ssl?.keyPath ?? '',
            redirect: body.ssl?.redirect ?? true,
            hsts: body.ssl?.hsts ?? false,
            hstsMaxAge: body.ssl?.hstsMaxAge ?? DOMAIN_DEFAULTS.ssl.hstsMaxAge,
          },
          performance: {
            maxBodySize: body.performance?.maxBodySize ?? DOMAIN_DEFAULTS.performance.maxBodySize,
            readTimeout: body.performance?.readTimeout ?? DOMAIN_DEFAULTS.performance.readTimeout,
            connectTimeout: body.performance?.connectTimeout ?? DOMAIN_DEFAULTS.performance.connectTimeout,
            proxyBuffers: body.performance?.proxyBuffers ?? false,
            gzip: body.performance?.gzip ?? true,
            gzipTypes: body.performance?.gzipTypes ?? DOMAIN_DEFAULTS.performance.gzipTypes,
          },
          security: {
            rateLimit: body.security?.rateLimit ?? false,
            rateLimitRate: body.security?.rateLimitRate ?? DOMAIN_DEFAULTS.security.rateLimitRate,
            rateLimitBurst: body.security?.rateLimitBurst ?? DOMAIN_DEFAULTS.security.rateLimitBurst,
            securityHeaders: body.security?.securityHeaders ?? false,
            custom404: body.security?.custom404 ?? false,
            custom50x: body.security?.custom50x ?? false,
          },
          advanced: {
            accessLog: body.advanced?.accessLog ?? true,
            customLocations: body.advanced?.customLocations ?? '',
          },
          wildcard: body.wildcard ?? false,
          behindCloudflare: body.behindCloudflare ?? false,
          enabled: true,
        }));

        // Cert existence check (FR-001): prevent saving a config that references non-existent cert files
        const missingCert = await missingCertFiles(domain);
        if (missingCert) {
          return res.status(422).json(certMissingBody(missingCert));
        }

        // Shared core apply (D.9): writes, tests, reloads and tracks pending.
        const applied = await this.fn('writeConfWithTest', writeConfWithTest)(
          domain,
          this.applyOptions(),
        );
        const savedOk = applied.ok === true
          || (applied.saved === true && applied.code === 'reload_failed');
        if (!savedOk) {
          if (isAppliedAccessDenied(applied)) {
            return sendAccessDenied(
              new Error(applied.output || applied.error || 'EACCES: permission denied'),
              res,
            );
          }
          return res.status(500).json(applyErrorResponse(applied));
        }

        const domains = getDomains();
        domains.push(domain);
        saveDomains(domains);

        // Save per-domain notification config if provided
        if (body.notifications && typeof body.notifications === 'object') {
          try {
            saveDomainNotifConfig(domain.name, body.notifications);
          } catch { /* ignore validation errors — fall back to defaults */ }
        }

        return res.status(201).json({
          ...domain,
          notifications: getDomainNotifConfig(domain.name),
          ...appliedFields(applied, domain),
        });
      });
    } catch (error) {
      if (error?.code === 'hand_edited') return sendHandEdited(res, error);
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  async update(req, res, next) {
    try {
      const { name } = req.params;
      const existing = findDomain(name);
      if (!existing) {
        return res.status(404).json({ error: `Domain not found: ${name}` });
      }

      const body = normalizeDomainCertPaths(req.body ?? {});

      // Validate port if provided (skip when backendHost is a full external URL)
      const fieldError = nginxDomainError({ ...body, backendHost: body.backendHost ?? existing.backendHost, name: existing.name });
      if (fieldError) return res.status(400).json({ error: fieldError });
      const backendIsUrl = /^https?:\/\//i.test(body.backendHost ?? existing.backendHost ?? '');
      if (body.port !== undefined && !backendIsUrl) {
        const portError = validatePort(body.port);
        if (portError) {
          return res.status(400).json({ error: portError });
        }
        body.port = Number(body.port);
      }

      // Validate upstreamType if provided
      if (body.upstreamType !== undefined) {
        const upstreamError = validateUpstreamType(body.upstreamType);
        if (upstreamError) {
          return res.status(400).json({ error: upstreamError });
        }
      }

      // Validate behindCloudflare if provided
      if (body.behindCloudflare !== undefined) {
        const cloudflareError = validateBehindCloudflare(body.behindCloudflare);
        if (cloudflareError) {
          return res.status(400).json({ error: cloudflareError });
        }
      }

      return await withCertificateLifecycleLock(async () => {
        // Re-read and revalidate under the lifecycle lock so this write cannot
        // race a certificate deletion or overwrite a newer domain update.
        const current = findDomain(name);
        if (!current) {
          return res.status(404).json({ error: `Domain not found: ${name}` });
        }

        // name is immutable — merge everything except name, configFile, notifications and the overwrite flag
        const { name: _ignored, configFile: _cf, notifications, overwrite, ...updates } = body;
        const allowOverwrite = overwrite === true;

        // Deep merge nested objects
        const updatedDomain = normalizeDomainCertPaths({
          ...current,
          ...updates,
          ssl: { ...current.ssl, ...updates.ssl },
          performance: { ...current.performance, ...updates.performance },
          security: { ...current.security, ...updates.security },
          advanced: { ...current.advanced, ...updates.advanced },
          wildcard: updates.wildcard ?? current.wildcard ?? false,
          updatedAt: new Date().toISOString(),
        });

        // An update must not point nginx at certificate files that are not on disk.
        const mergedError = nginxDomainError(updatedDomain);
        if (mergedError) return res.status(400).json({ error: mergedError });
        const missingCert = await missingCertFiles(updatedDomain);
        if (missingCert) {
          return res.status(422).json(certMissingBody(missingCert));
        }

        // Shared core apply (D.9) — snapshots the current file and restores it exactly
        // if nginx -t fails; a reload failure keeps the tested file pending.
        const applied = await this.fn('writeConfWithTest', writeConfWithTest)(
          updatedDomain,
          this.applyOptions({ overwrite: allowOverwrite }),
        );
        const savedOk = applied.ok === true
          || (applied.saved === true && applied.code === 'reload_failed');
        if (!savedOk) {
          if (isAppliedAccessDenied(applied)) {
            return sendAccessDenied(
              new Error(applied.output || applied.error || 'EACCES: permission denied'),
              res,
            );
          }
          return res.status(500).json(applyErrorResponse(applied));
        }

        const domains = getDomains();
        const idx = domains.findIndex((d) => d.name === name);
        domains[idx] = updatedDomain;
        saveDomains(domains);

        // Save per-domain notification config if provided
        if (notifications && typeof notifications === 'object') {
          try {
            saveDomainNotifConfig(name, notifications);
          } catch { /* ignore validation errors — keep existing config */ }
        }

        return res.json({
          ...updatedDomain,
          notifications: getDomainNotifConfig(name),
          ...appliedFields(applied, updatedDomain),
        });
      });
    } catch (error) {
      if (error?.code === 'hand_edited') return sendHandEdited(res, error);
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  async delete(req, res, next) {
    try {
      const { name } = req.params;
      const deleteCert = req.query.deleteCert === 'true';
      return await withCertificateLifecycleLock(async (lifecycle) => {
        const domain = findDomain(name);
        if (!domain) {
          return res.status(404).json({ error: `Domain not found: ${name}` });
        }

        // D.9: removing the nginx file goes through the shared apply pipeline
        // while the certificate lifecycle lock is held. A failed test restores
        // the file byte for byte and keeps the domain record.
        let applied = null;
        if (domain.configFile) {
          applied = await this.fn('removeConfWithApply', removeConfWithApply)(
            domain.configFile,
            this.applyOptions(),
          );
          if (!applied.ok && applied.code !== 'reload_failed') {
            if (isAppliedAccessDenied(applied)) {
              return sendAccessDenied(
                new Error(applied.output || applied.error || 'EACCES: permission denied'),
                res,
              );
            }
            return res.status(500).json(deleteFailureBody(applied));
          }
        }

        saveDomains(getDomains().filter((d) => d.name !== name));

        let certificate = null;
        if (deleteCert && domain.ssl?.enabled) {
          const result = await deleteCertificateUnderLock(name, lifecycle);
          certificate = publicCertificateOutcome(result);
        }

        const fields = applied
          ? {
            applied: applied.applied === true,
            saved: applied.saved === true,
            reloaded: applied.reloaded === true,
            pendingApply: applied.pendingApply ?? null,
            warnings: Array.isArray(applied.warnings) ? applied.warnings : [],
            ...(applied.message ? { message: applied.message } : {}),
            ...(applied.code ? { code: applied.code } : {}),
            ...(applied.error ? { error: applied.error } : {}),
          }
          : {
            applied: true,
            saved: true,
            reloaded: false,
            pendingApply: null,
            warnings: [],
          };

        return res.json({
          deleted: name,
          certDeleted: certificate?.certDeleted ?? false,
          ...(certificate?.certRetained ? certificate : {}),
          ...fields,
        });
      });
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  async toggle(req, res, next) {
    try {
      const { name } = req.params;
      const domain = findDomain(name);
      if (!domain) {
        return res.status(404).json({ error: `Domain not found: ${name}` });
      }

      const { nginxDir } = loadConfig();
      const isEnabled = domain.enabled !== false;
      const confPath = domain.configFile;

      if (!confPath) {
        return res.status(400).json({ error: 'Domain has no config file path stored' });
      }

      // Normalise paths regardless of current stored extension
      const basePath = confPath.replace(/\.disabled$/, '');
      const enabledPath = basePath;
      const disabledPath = `${basePath}.disabled`;

      const dataDir = this.deps.applyDeps?.dataDir;
      const markOptions = (files, extra = {}) => ({
        ...extra,
        files,
        ...(dataDir !== undefined ? { dataDir } : {}),
      });
      const applyDeps = this.deps.applyDeps ?? {};

      // One rename, one nginx -t, one reload (D.9): the same test applies to
      // enabling and disabling. A failed test rolls the rename back.
      const from = isEnabled ? enabledPath : disabledPath;
      const to = isEnabled ? disabledPath : enabledPath;
      const targetEnabled = !isEnabled;
      try {
        await renameWithRetryAsync(from, to);
      } catch (err) {
        if (sendAccessDenied(err, res)) return;
        return res.status(500).json({ error: 'Failed to rename config file', details: err.message });
      }

      const tested = await this.fn('runNginxTest', runNginxTest)(nginxDir, applyDeps);
      if (!tested.ok) {
        await renameWithRetryAsync(to, from).catch(() => {});
        const output = tested.output || '';
        if (isAccessDenied({ message: output })) {
          return sendAccessDenied(new Error(output), res);
        }
        return res.status(500).json({
          error: 'nginx -t failed',
          code: 'nginx_test_failed',
          details: output,
          output,
          restored: true,
          warnings: Array.isArray(tested.warnings) ? tested.warnings : [],
        });
      }

      const warnings = Array.isArray(tested.warnings) ? tested.warnings : [];
      const domains = getDomains();
      const idx = domains.findIndex((d) => d.name === name);
      domains[idx] = {
        ...domain,
        enabled: targetEnabled,
        configFile: to,
        updatedAt: new Date().toISOString(),
      };
      saveDomains(domains);

      const running = await this.fn('nginxRunningNow', nginxRunningNow)(applyDeps);
      if (!running) {
        this.fn('markNginxStopped', markNginxStopped)(markOptions([to]));
        return res.json({
          enabled: targetEnabled,
          applied: false,
          saved: true,
          reloaded: false,
          nginxRunning: false,
          pendingApply: { reason: 'nginx_stopped' },
          warnings,
          message: 'Saved; nginx is not running, it will use this when it starts',
        });
      }

      const reloaded = await this.fn('runNginxReload', runNginxReload)(nginxDir, applyDeps);
      if (!reloaded.ok) {
        const reloadOutput = String(reloaded.output ?? '');
        const describeFailure = this.fn('describeReloadFailure', describeReloadFailure);
        const reloadError = describeFailure(reloadOutput);
        this.fn('markReloadFailed', markReloadFailed)(
          markOptions([to], { detail: reloadOutput }),
        );
        return res.json({
          enabled: targetEnabled,
          applied: false,
          saved: true,
          reloaded: false,
          nginxRunning: true,
          code: 'reload_failed',
          error: reloadError,
          pendingApply: { reason: 'reload_failed' },
          warnings,
        });
      }

      this.fn('markReloadOk', markReloadOk)(
        dataDir !== undefined ? { dataDir } : {},
      );
      return res.json({
        enabled: targetEnabled,
        applied: true,
        saved: true,
        reloaded: true,
        nginxRunning: true,
        pendingApply: null,
        warnings,
      });
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  /**
   * POST /api/domains/:name/rewrite-config { overwrite? }
   * D.4: regenerate a managed file from the stored settings through the shared
   * apply pipeline; a hand-edited file needs overwrite: true (409 otherwise).
   */
  async rewriteConfig(req, res, next) {
    try {
      const { name } = req.params;
      const overwrite = req.body?.overwrite === true;
      const result = await this.fn('rewriteDomainConfig', rewriteDomainConfig)(
        name,
        this.applyOptions({ overwrite }),
      );

      if (result?.code === 'not_found') {
        return res.status(404).json({
          ok: false,
          code: 'not_found',
          error: result.error ?? `Domain not found: ${name}`,
          fix: result.fix ?? 'Save the domain first, then rewrite its nginx config.',
        });
      }

      const domain = findDomain(name) ?? null;
      const file = result?.file ?? result?.confPath ?? null;
      const extra = {
        diff: result?.diff ?? null,
        ...(file ? { file } : {}),
        ...(result?.backupId !== undefined ? { backupId: result.backupId } : {}),
        ...(result?.style !== undefined ? { style: result.style } : {}),
      };

      if (result?.ok === true) {
        return res.json({
          ok: true,
          domain: name,
          ...appliedFields(result, domain),
          ...extra,
          ...(result.output !== undefined ? { output: result.output } : {}),
        });
      }
      if (result?.saved === true && result?.code === 'reload_failed') {
        return res.json({
          ok: false,
          domain: name,
          ...appliedFields(result, domain),
          ...extra,
        });
      }
      if (result?.testFailed === true
        || /^nginx -t failed:/i.test(String(result?.error ?? ''))) {
        return res.status(500).json({
          error: 'nginx -t failed',
          code: 'nginx_test_failed',
          details: result.error,
          restored: result.restored === true,
          output: result.output ?? '',
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
        });
      }
      if (isAccessDenied({ message: `${result?.error ?? ''}\n${result?.output ?? ''}` })) {
        return sendAccessDenied(
          new Error(result.output || result.error || 'EACCES: permission denied'),
          res,
        );
      }
      return res.status(500).json({
        ok: false,
        error: result?.error ?? 'Could not rewrite the nginx config.',
        code: result?.code ?? 'rewrite_failed',
        restored: result?.restored === true,
        warnings: Array.isArray(result?.warnings) ? result.warnings : [],
      });
    } catch (error) {
      if (error?.code === 'hand_edited') return sendHandEdited(res, error);
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  /** GET /api/domains/:name/config-status — settings vs nginx file (D.4). */
  async configStatus(req, res, next) {
    try {
      const { name } = req.params;
      const domain = findDomain(name);
      if (!domain) {
        return res.status(404).json({ error: `Domain not found: ${name}` });
      }
      res.json(this.fn('confStatusForDomain', confStatusForDomain)(domain));
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  async reload(req, res, next) {
    try {
      const { name } = req.params;
      if (!findDomain(name)) {
        return res.status(404).json({ error: `Domain not found: ${name}` });
      }

      const { nginxDir } = loadConfig();

      const testCmd = isWindows ? nginxTestCmd(nginxDir) : 'nginx -t';
      const testResult = await run(testCmd, { cwd: nginxDir });
      if (!isNginxTestOk(testResult)) {
        const output = testResult.stderr || testResult.stdout;
        if (isAccessDenied({ message: output })) {
          return sendAccessDenied(new Error(output), res);
        }
        const error = !isWindows && output.includes('password is required')
          ? 'Linux permissions not configured. Open Settings → Setup Linux Permissions.'
          : 'nginx config test failed';
        return res.status(500).json({ error, output });
      }

      const reloadCmd = isWindows ? nginxReloadCmd(nginxDir) : 'sudo -n /usr/bin/systemctl reload nginx';
      const reloadResult = await run(reloadCmd, { cwd: nginxDir });
      if (!reloadResult.success) {
        const output = reloadResult.stderr || reloadResult.stdout;
        if (isAccessDenied({ message: output })) {
          return sendAccessDenied(new Error(output), res);
        }
        const error = !isWindows && output.includes('password is required')
          ? 'Linux permissions not configured. Open Settings → Setup Linux Permissions.'
          : 'nginx reload failed';
        return res.status(500).json({ error, output });
      }

      res.json({ message: 'nginx reloaded successfully' });
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  async getNotifications(req, res, next) {
    try {
      const config = getDomainNotifConfig(req.params.name);
      res.json(config);
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  /**
   * Reports an existing certificate that could serve this domain, so the edit
   * modal can offer to fill the cert/key paths in. Read-only: nothing is
   * changed until the operator accepts and saves.
   */
  async sslSuggestion(req, res, next) {
    try {
      const { name } = req.params;
      if (!name || !name.trim()) {
        return res.status(400).json({ error: 'A domain name is required' });
      }
      // The deployments link dialog asks about a domain before it exists, so
      // an unknown name is not an error: the answer is simply "not found".
      res.json(await findCertificateForDomain(name));
    } catch (error) {
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }

  async updateNotifications(req, res, next) {
    try {
      saveDomainNotifConfig(req.params.name, req.body ?? {});
      res.json(getDomainNotifConfig(req.params.name));
    } catch (error) {
      if (error.message?.startsWith('Invalid') || error.message?.startsWith('Config') || error.message?.startsWith('Entry')) {
        return res.status(400).json({ error: error.message });
      }
      if (sendAccessDenied(error, res)) return;
      next(error);
    }
  }
}

export default DomainsController;
