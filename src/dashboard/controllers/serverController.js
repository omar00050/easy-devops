/**
 * dashboard/controllers/serverController.js
 *
 * Windows Server features (Part C, 1.4.12):
 *   GET  /api/server/features             state + plans (summary before confirm)
 *   POST /api/server/features/enable-all  run every step independently
 *   POST /api/server/features/undo        restore the 1.4.11 state
 *
 * The dashboard never elevates: when the action needs Administrator rights
 * the answer is 403 elevation_required with the exact command and shell.
 */

import {
  serverFeaturesSnapshot,
  enableAllServerFeatures,
} from '../../core/server-features.js';
import { getDataDir } from '../../core/platform.js';

const DEFAULTS = {
  snapshot: serverFeaturesSnapshot,
  enableAll: enableAllServerFeatures,
  getDataDir,
};

class ServerController {
  /**
   * @param {Object} [deps] Injectable for tests (snapshot, enableAll,
   *   getDataDir, featureDeps) so a route test never probes the real machine.
   */
  constructor(deps = {}) {
    this.api = { ...DEFAULTS, ...(deps ?? {}) };
  }

  dataDirNow() {
    try {
      return typeof this.api.dataDir === 'function'
        ? this.api.dataDir()
        : (typeof this.api.getDataDir === 'function' ? this.api.getDataDir() : getDataDir());
    } catch {
      return null;
    }
  }

  featureDeps() {
    return this.api.featureDeps ?? {};
  }

  async getFeatures(req, res) {
    try {
      const snapshot = await this.api.snapshot({
        dataDir: this.dataDirNow(),
        deps: this.featureDeps(),
      });
      return res.json({ ok: true, ...(snapshot ?? {}) });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: 'Could not read the Windows Server feature state.',
        detail: err?.message ?? String(err),
      });
    }
  }

  async runFeatureAction(req, res, undo) {
    const action = undo ? 'undo' : 'enableAll';
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (body.confirm !== undefined && typeof body.confirm !== 'boolean') {
        return res.status(400).json({
          ok: false,
          code: 'bad_request',
          action,
          error: 'confirm must be true or false.',
          fix: 'Send { "confirm": true } after showing the summary.',
        });
      }
      const result = await this.api.enableAll({
        dataDir: this.dataDirNow(),
        undo,
        confirm: body.confirm === true,
        deps: this.featureDeps(),
      });
      if (result?.code === 'needs_confirmation') {
        return res.status(400).json({ ok: false, ...result });
      }
      if (result?.code === 'elevation_required' || result?.needsElevation === true) {
        return res.status(403).json({ ok: false, ...result });
      }
      return res.json(result ?? { ok: false, action });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        action,
        code: 'server_features_failed',
        error: err?.message ?? 'The Windows Server feature action failed.',
        fix: 'Run ezz server status from an Administrator PowerShell, then try again.',
      });
    }
  }

  async enableAll(req, res) {
    return this.runFeatureAction(req, res, false);
  }

  async undo(req, res) {
    return this.runFeatureAction(req, res, true);
  }
}

export default ServerController;
export { ServerController };
