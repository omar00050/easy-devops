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
import { sendAccessDenied } from '../lib/accessErrors.js';

class NginxController {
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

  async status(req, res, next) {
    try {
      const status = await getStatus();
      res.json(status);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async reload(req, res, next) {
    try {
      const result = await reload();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async restart(req, res, next) {
    try {
      const result = await restart();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async start(req, res, next) {
    try {
      const result = await start();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async stop(req, res, next) {
    try {
      const result = await stop();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async test(req, res, next) {
    try {
      const result = await test();
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async listConfigs(req, res, next) {
    try {
      const configs = await listConfigs();
      res.json(configs);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async getConfig(req, res, next) {
    try {
      const result = await getConfig(req.params.filename);
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  async saveConfig(req, res, next) {
    try {
      if (typeof req.body.content !== 'string') {
        return res.status(400).json({ error: 'content must be a string' });
      }
      const result = await saveConfig(req.params.filename, req.body.content);
      res.json({
        ...result,
        backupId: result?.backupId ?? null,
        reloaded: result?.reloaded === true,
      });
    } catch (err) {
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
      const result = await previewSave(req.params.filename, req.body.content);
      res.json(result);
    } catch (err) {
      this.handleError(err, res);
    }
  }

  /** GET /api/nginx/config/:filename/backups -> newest first. */
  async listConfigBackups(req, res, next) {
    try {
      res.json(listConfigBackups(req.params.filename));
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
      const result = await restoreConfigBackup(req.params.filename, id.trim());
      res.json({
        ...result,
        backupId: result?.backupId ?? null,
        reloaded: result?.reloaded === true,
      });
    } catch (err) {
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
      const status = await catchAllStatus();
      const seen = await unknownHostsSeen({ days: 7 });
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
        ? await enableCatchAll({ confirmDisableDistroDefault: body.confirmDisableDistroDefault === true })
        : await disableCatchAll();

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

      const result = await getLogs(lines, which);
      res.json({ ...result, file: which });
    } catch (err) {
      this.handleError(err, res);
    }
  }
}

export default NginxController;
