import {
  getStatus,
  reload,
  restart,
  start,
  stop,
  test,
  listConfigs,
  getConfig,
  saveConfig,
  previewSave,
  listConfigBackups,
  restoreConfigBackup,
  getLogs,
  NginxNotFoundError,
  NginxConfigError,
  InvalidFilenameError,
} from '../../core/nginx-service.js';
import {
  catchAllStatus,
  enableCatchAll,
  disableCatchAll,
  unknownHostsSeen,
} from '../../core/nginx-catchall.js';
import { listServerNameConflicts, moveLegacyConflict } from '../../core/nginx-conflicts.js';
import { readPendingApply, clearPendingApply } from '../../core/nginx-pending.js';
import { describeReloadFailure } from '../../core/nginx-apply.js';
import { loadConfig } from '../../core/config.js';
import { isWindows } from '../../core/platform.js';
import { isElevated } from '../../core/service/windowsService.js';
import { sendAccessDenied } from '../lib/accessErrors.js';

class NginxController {
  /**
   * `deps` is injectable so a suite can mount the real routes in-process with
   * fake test/reload/owner/elevation collaborators and never run nginx.
   */
  constructor(deps = {}) {
    this.deps = deps ?? {};
    this._ownerModule = undefined;
  }

  fn(name, fallback) {
    return typeof this.deps[name] === 'function' ? this.deps[name] : fallback;
  }

  isWindowsNow() {
    const configured = this.deps.isWindows;
    if (typeof configured === 'function') return Boolean(configured());
    if (configured !== undefined) return Boolean(configured);
    return isWindows;
  }

  async elevatedNow() {
    const probe = typeof this.deps.isElevated === 'function' ? this.deps.isElevated : isElevated;
    try {
      return (await probe({})) === true;
    } catch {
      return false;
    }
  }

  loadConfigNow() {
    try {
      return this.fn('loadConfig', loadConfig)() ?? {};
    } catch {
      return {};
    }
  }

  readPending() {
    try {
      return this.fn('readPendingApply', readPendingApply)();
    } catch {
      return { pending: false };
    }
  }

  clearPending() {
    try {
      return this.fn('clearPendingApply', clearPendingApply)();
    } catch {
      return false;
    }
  }

  async ownerModule() {
    if (this._ownerModule !== undefined) return this._ownerModule;
    try {
      this._ownerModule = await import('../../core/nginx-owner.js');
    } catch {
      this._ownerModule = null;
    }
    return this._ownerModule;
  }

  async ownerFn(name) {
    if (typeof this.deps[name] === 'function') return this.deps[name];
    const mod = await this.ownerModule();
    return typeof mod?.[name] === 'function' ? mod[name] : null;
  }

  accessDeniedBody(res, command, message) {
    const fix = `Open PowerShell with "Run as administrator" (Administrator PowerShell) and run: ${command}`;
    return res.status(403).json({
      error: 'elevation_required',
      code: 'elevation_required',
      message: message ?? `This action needs an Administrator PowerShell. Run: ${command}`,
      command,
      shell: 'Administrator PowerShell',
      fix,
    });
  }

  handleError(err, res) {
    if (sendAccessDenied(err, res)) return;
    if (err instanceof NginxNotFoundError) {
      return res.status(503).json({ error: 'nginx not installed' });
    }
    if (err instanceof NginxConfigError) {
      return res.status(400).json({ success: false, output: err.output });
    }
    if (err instanceof InvalidFilenameError) {
      return res.status(400).json({ error: 'Invalid filename' });
    }
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'Config file not found' });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }

  /**
   * The 1.4.11 save/restore error mapping. The core throws NginxConfigError
   * with structured fields:
   *   code 'reload_failed'   + saved:true, pendingApply:true  (the file IS saved)
   *   code 'nginx_test_failed' + restored:true               (the file is back)
   * Returns true when it answered.
   */
  sendConfigFailure(err, res) {
    const code = err?.code;
    const message = String(err?.message ?? '');
    const isReloadFailed = code === 'reload_failed'
      || (err instanceof NginxConfigError && err?.saved === true && err?.pendingApply);
    if (isReloadFailed) {
      res.json({
        ok: false,
        success: false,
        code: 'reload_failed',
        saved: true,
        applied: false,
        reloaded: false,
        pendingApply: true,
        error: message,
        output: err?.reloadOutput ?? err?.output ?? null,
      });
      return true;
    }
    const isTestFailed = code === 'nginx_test_failed'
      || (err instanceof NginxConfigError
        && (/^nginx -t failed:/i.test(message) || err?.restored === true));
    if (isTestFailed) {
      res.status(422).json({
        success: false,
        error: 'nginx -t failed',
        code: 'nginx_test_failed',
        restored: err?.restored !== false,
        details: message,
        output: err?.output ?? message,
        warnings: Array.isArray(err?.warnings) ? err.warnings : [],
      });
      return true;
    }
    return false;
  }

  sendConfigSuccess(res, result) {
    const reloaded = result?.reloaded === true;
    const pending = result?.pendingApply ?? null;
    const body = {
      ...(result && typeof result === 'object' ? result : {}),
      success: true,
      ok: true,
      output: result?.output ?? '',
      backupId: result?.backupId ?? null,
      reloaded,
      applied: result?.applied === true || (reloaded && pending === null),
      warnings: Array.isArray(result?.warnings) ? result.warnings : [],
      pendingApply: pending,
    };
    return res.json(body);
  }

  async status(req, res, next) {
    try {
      const status = await this.fn('getStatus', getStatus)();
      const detect = await this.ownerFn('detectNginxOwner');
      let owner = null;
      if (detect) {
        try {
          owner = await detect({});
        } catch {
          owner = null;
        }
      }
      res.json({
        ...(status && typeof status === 'object' ? status : {}),
        owner,
        pendingApply: this.readPending(),
      });
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async reload(req, res, next) {
    try {
      const result = await this.fn('reload', reload)();
      const ok = result?.success === true || result?.ok === true;
      if (ok) {
        this.clearPending();
        return res.json({
          ...(result && typeof result === 'object' ? result : {}),
          ok: true,
          success: true,
          output: result?.output ?? '',
          applied: true,
          pendingApply: null,
        });
      }
      const output = String(result?.output ?? '');
      return res.status(500).json({
        ...(result && typeof result === 'object' ? result : {}),
        ok: false,
        success: false,
        code: typeof result?.code === 'string' && result.code ? result.code : 'reload_failed',
        error: describeReloadFailure(output),
        output,
      });
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async restart(req, res, next) {
    try {
      const result = await this.fn('restart', restart)();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async start(req, res, next) {
    try {
      const result = await this.fn('start', start)();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async stop(req, res, next) {
    try {
      const result = await this.fn('stop', stop)();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async test(req, res, next) {
    try {
      const result = await this.fn('test', test)();
      res.json({
        ...(result && typeof result === 'object' ? result : { success: Boolean(result) }),
        warnings: Array.isArray(result?.warnings) ? result.warnings : [],
      });
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async listConfigs(req, res, next) {
    try {
      const configs = await this.fn('listConfigs', listConfigs)();
      res.json(configs);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async getConfig(req, res, next) {
    try {
      const result = await this.fn('getConfig', getConfig)(req.params.filename);
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  configOptions() {
    if (this.deps.configDeps !== undefined) return { deps: this.deps.configDeps };
    return {};
  }

  async saveConfig(req, res, next) {
    try {
      if (typeof req.body.content !== 'string') {
        return res.status(400).json({ error: 'content must be a string' });
      }
      const result = await this.fn('saveConfig', saveConfig)(
        req.params.filename,
        req.body.content,
        this.configOptions(),
      );
      return this.sendConfigSuccess(res, result);
    } catch (err) {
      if (this.sendConfigFailure(err, res)) return;
      this.handleError(err, res);
    }
  }

  /**
   * POST /api/nginx/config/:filename/preview
   * Body { content } -> { diff, exists, status }. Writes nothing.
   */
  async previewConfig(req, res, next) {
    try {
      if (typeof req.body?.content !== 'string') {
        return res.status(400).json({ error: 'content must be a string' });
      }
      const result = await this.fn('previewSave', previewSave)(req.params.filename, req.body.content);
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  /** GET /api/nginx/config/:filename/backups -> newest first. */
  async listConfigBackups(req, res, next) {
    try {
      res.json(this.fn('listConfigBackups', listConfigBackups)(req.params.filename));
    } catch (err) {
      this.handleError(err, res);
    }
  }

  /** POST /api/nginx/config/:filename/restore { id }. */
  async restoreConfigBackup(req, res, next) {
    try {
      const id = req.body?.id;
      if (typeof id !== 'string' || !id.trim()) {
        return res.status(400).json({ error: 'id is required' });
      }
      const result = await this.fn('restoreConfigBackup', restoreConfigBackup)(
        req.params.filename,
        id.trim(),
        this.configOptions(),
      );
      return this.sendConfigSuccess(res, result);
    } catch (err) {
      if (this.sendConfigFailure(err, res)) return;
      if (err instanceof NginxConfigError || err instanceof InvalidFilenameError) {
        return this.handleError(err, res);
      }
      if (/backup/i.test(err?.message ?? '')) {
        return res.status(400).json({ error: err.message });
      }
      this.handleError(err, res);
    }
  }

  /** GET /api/nginx/reject-unknown */
  async rejectUnknownStatus(req, res, next) {
    try {
      const status = await this.fn('catchAllStatus', catchAllStatus)();
      const seen = await this.fn('unknownHostsSeen', unknownHostsSeen)({ days: 7 });
      res.json({
        ...status,
        unknownHostsSeen: seen,
        hosts: seen.hosts,
        source: seen.source,
        note: seen.note,
        notice: status.notice === true,
      });
    } catch (err) {
      this.handleError(err, res);
    }
  }

  /** POST /api/nginx/reject-unknown { enabled, confirmDisableDistroDefault? } */
  async rejectUnknownSet(req, res, next) {
    try {
      const body = req.body ?? {};
      if (typeof body.enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled must be true or false' });
      }
      const result = body.enabled
        ? await this.fn('enableCatchAll', enableCatchAll)({
          confirmDisableDistroDefault: body.confirmDisableDistroDefault === true,
        })
        : await this.fn('disableCatchAll', disableCatchAll)();

      if (result?.ok === true) return res.json(result);

      const code = result?.code ?? 'reject_unknown_failed';
      const status = code === 'default_server_conflict' || code === 'needs_confirmation'
        ? 409
        : code === 'needs_root' || code === 'needs_permission'
          ? 403
          : code === 'config_incomplete'
            ? 400
            : 500;
      return res.status(status).json({
        ...result,
        error: code,
        code,
        message: result?.error ?? 'The reject-unknown setting could not be changed.',
        fix: result?.fix ?? 'Fix the reported problem and try again.',
      });
    } catch (err) {
      this.handleError(err, res);
    }
  }

  // ─── Part B / D.3: nginx owner and startup entries (1.4.11) ──────────────

  async collectOwner() {
    const config = this.loadConfigNow();
    const detect = await this.ownerFn('detectNginxOwner');
    let detected = null;
    if (detect) {
      try {
        detected = await detect({});
      } catch {
        detected = null;
      }
    }
    const serviceManagedFn = await this.ownerFn('serviceManagedNginx');
    let managed;
    if (serviceManagedFn) {
      try {
        managed = Boolean(await serviceManagedFn());
      } catch {
        managed = config.nginxManagedByService === true;
      }
    } else {
      managed = detected?.managed !== undefined
        ? detected.managed === true
        : config.nginxManagedByService === true;
    }
    const startWithService = detected?.startWithService !== undefined
      ? detected.startWithService === true
      : config.nginxStartWithService === true;
    const base = {
      running: detected?.running === true,
      pids: Array.isArray(detected?.pids) ? detected.pids : [],
      owner: detected?.owner ?? (detected?.running === true ? null : 'none'),
      ownerName: detected?.ownerName ?? null,
      isService: detected?.isService === true,
      startupEntries: Array.isArray(detected?.startupEntries) ? detected.startupEntries : [],
      ...(detected && typeof detected === 'object' ? detected : {}),
      managed,
      startWithService,
    };
    let text = typeof base.text === 'string' && base.text ? base.text : '';
    if (!text) {
      const textFn = await this.ownerFn('nginxOwnerStatusText');
      if (textFn) {
        try {
          const generated = await textFn(base);
          if (typeof generated === 'string') text = generated;
        } catch { /* fall back to a local sentence */ }
      }
    }
    if (!text) {
      if (!base.running) text = 'nginx is not running.';
      else if (base.isService) text = 'nginx is running as the Easy DevOps service.';
      else if (base.ownerName) text = `nginx is running as ${base.ownerName}, not the Easy DevOps service.`;
      else text = 'nginx is running, but its owner could not be determined.';
    }
    return { ...base, fix: base.fix ?? null, text };
  }

  /** GET /api/nginx/owner */
  async ownerStatus(req, res, next) {
    try {
      res.json(await this.collectOwner());
    } catch (err) {
      if (sendAccessDenied(err, res)) return;
      this.handleError(err, res);
    }
  }

  /** POST /api/nginx/owner-fix { confirm } */
  async ownerFix(req, res, next) {
    try {
      if (req.body?.confirm !== true) {
        return res.status(409).json({
          ok: false,
          error: 'needs_confirmation',
          code: 'needs_confirmation',
          message: 'nginx will be stopped for a few seconds while it is moved under the Easy DevOps service.',
          fix: 'Retry with confirm: true (CLI: ezz nginx owner-fix --confirm).',
        });
      }
      const command = 'ezz nginx owner-fix --confirm';
      if (this.isWindowsNow() && !(await this.elevatedNow())) {
        return this.accessDeniedBody(
          res,
          command,
          `Moving nginx under the Easy DevOps service needs an Administrator PowerShell. Run: ${command}`,
        );
      }
      const fixFn = await this.ownerFn('fixNginxOwner');
      if (!fixFn) {
        return res.status(500).json({
          ok: false,
          code: 'not_available',
          error: 'The nginx owner fix is not available in this build.',
          restored: false,
          fix: `Run ${command} from an Administrator PowerShell.`,
        });
      }
      const result = await fixFn({ confirm: true });
      if (result?.ok === true) {
        return res.json({ ...(result && typeof result === 'object' ? result : {}), ok: true });
      }
      const code = typeof result?.code === 'string' && result.code ? result.code : 'owner_fix_failed';
      const status = code === 'needs_confirmation' ? 409 : code === 'elevation_required' ? 403 : 500;
      return res.status(status).json({
        ...(result && typeof result === 'object' ? result : {}),
        ok: false,
        code,
        error: result?.error ?? result?.message ?? 'The nginx owner fix failed. Nothing was changed.',
        restored: result?.restored === true,
        fix: result?.fix ?? `Check the nginx state, then run ${command} from an Administrator PowerShell.`,
      });
    } catch (err) {
      if (sendAccessDenied(err, res)) return;
      this.handleError(err, res);
    }
  }

  /** POST /api/nginx/startup-cleanup { confirm, entries? } */
  async startupCleanup(req, res, next) {
    try {
      const body = req.body ?? {};
      if (body.confirm !== true) {
        return res.status(409).json({
          ok: false,
          error: 'needs_confirmation',
          code: 'needs_confirmation',
          message: 'nginx startup entries will be moved to the Easy DevOps backup folder and disabled.',
          fix: 'Retry with confirm: true (CLI: ezz nginx startup-cleanup --confirm).',
        });
      }
      const command = 'ezz nginx startup-cleanup --confirm';
      if (this.isWindowsNow() && !(await this.elevatedNow())) {
        return this.accessDeniedBody(
          res,
          command,
          `Cleaning up nginx startup entries needs an Administrator PowerShell. Run: ${command}`,
        );
      }
      const cleanupFn = await this.ownerFn('cleanupNginxStartup');
      if (!cleanupFn) {
        return res.status(500).json({
          ok: false,
          code: 'not_available',
          moved: [],
          restored: false,
          error: 'The nginx startup cleanup is not available in this build.',
          fix: `Run ${command} from an Administrator PowerShell.`,
        });
      }
      const options = {
        confirm: true,
        ...(Array.isArray(body.entries) ? { entries: body.entries } : {}),
      };
      const result = await cleanupFn(options);
      if (result?.ok === true) {
        return res.json({
          ...(result && typeof result === 'object' ? result : {}),
          ok: true,
          moved: Array.isArray(result?.moved) ? result.moved : [],
          restored: result?.restored === true,
          error: result?.error ?? null,
          fix: result?.fix ?? null,
        });
      }
      const code = typeof result?.code === 'string' && result.code ? result.code : 'startup_cleanup_failed';
      const status = code === 'needs_confirmation' ? 409 : code === 'elevation_required' ? 403 : 500;
      return res.status(status).json({
        ...(result && typeof result === 'object' ? result : {}),
        ok: false,
        code,
        moved: Array.isArray(result?.moved) ? result.moved : [],
        restored: result?.restored === true,
        error: result?.error ?? result?.message ?? 'Could not clean up the nginx startup entries.',
        fix: result?.fix ?? `Check the entries and permissions, then run ${command} from an Administrator PowerShell.`,
      });
    } catch (err) {
      if (sendAccessDenied(err, res)) return;
      this.handleError(err, res);
    }
  }

  // ─── Part D.3: conflicting server names (1.4.11) ─────────────────────────

  /** GET /api/nginx/conflicts */
  async conflicts(req, res, next) {
    try {
      const config = this.loadConfigNow();
      const options = { nginxDir: config.nginxDir };
      if (this.deps.conflictDeps !== undefined) options.deps = this.deps.conflictDeps;
      const result = await this.fn('listServerNameConflicts', listServerNameConflicts)(options);
      res.json({
        conflicts: Array.isArray(result?.conflicts)
          ? result.conflicts
          : (Array.isArray(result) ? result : []),
      });
    } catch (err) {
      if (sendAccessDenied(err, res)) return;
      this.handleError(err, res);
    }
  }

  /** POST /api/nginx/conflicts/resolve { name, file, confirm? } */
  async resolveConflict(req, res, next) {
    try {
      const body = req.body ?? {};
      if (typeof body.name !== 'string' || !body.name.trim()
        || typeof body.file !== 'string' || !body.file.trim()) {
        return res.status(400).json({
          ok: false,
          code: 'bad_request',
          error: 'name and file are required.',
          fix: 'Send { name, file, confirm } from GET /api/nginx/conflicts.',
        });
      }
      const options = {
        name: body.name,
        file: body.file,
        confirm: body.confirm === true,
      };
      const config = this.loadConfigNow();
      if (typeof config.nginxDir === 'string' && config.nginxDir) options.nginxDir = config.nginxDir;
      if (this.deps.conflictDeps !== undefined) options.deps = this.deps.conflictDeps;
      const result = await this.fn('moveLegacyConflict', moveLegacyConflict)(options);
      if (result?.ok === true) {
        return res.json({
          ...(result && typeof result === 'object' ? result : {}),
          ok: true,
        });
      }
      const code = typeof result?.code === 'string' && result.code
        ? result.code
        : 'conflict_resolve_failed';
      const status = code === 'needs_confirmation' ? 409
        : code === 'not_found' ? 404
          : code === 'bad_request' ? 400
            : 500;
      return res.status(status).json({
        ...(result && typeof result === 'object' ? result : {}),
        ok: false,
        code,
        error: result?.error ?? result?.message ?? 'Could not resolve the server-name conflict.',
        restored: result?.restored === true,
        fix: result?.fix ?? 'Check the conflict list and try again.',
      });
    } catch (err) {
      if (sendAccessDenied(err, res)) return;
      this.handleError(err, res);
    }
  }

  /**
   * GET /api/nginx/logs?file=error|access&lines=N
   *
   * Both parameters are additive: the previous endpoint took none and always
   * returned 100 lines of the ERROR log, which is what the defaults still do.
   * The access log was simply unreachable before — the contract has always
   * described this endpoint as "access/error lines", so the gap was here.
   *
   * `file` is echoed back so a client cannot mistake which log it is showing.
   */
  async getLogs(req, res, next) {
    try {
      const which = req.query?.file === 'access' ? 'access' : 'error';

      // Clamped rather than rejected, matching the clamp in core/runner.js for
      // process logs: an out-of-range number is a client bug, not a reason to
      // show the operator an error instead of their logs.
      const requested = Number(req.query?.lines);
      const lines = Math.max(1, Math.min(5000, Number.isFinite(requested) ? requested : 100));

      const result = await this.fn('getLogs', getLogs)(lines, which);
      res.json({ ...result, file: which });
    } catch (err) {
      this.handleError(err, res);
    }
  }
}

export default NginxController;
