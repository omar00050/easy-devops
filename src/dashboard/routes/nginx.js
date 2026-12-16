import express from 'express';
import NginxController from '../controllers/nginxController.js';
import { requireAuth } from '../lib/requireAuth.js';

/**
 * Builds the router. `controller` is injectable so a suite can mount the real
 * route table in-process with fake collaborator seams. The default export
 * below is the one the server mounts.
 *
 * @param {NginxController} [controller]
 */
export function createNginxRouter(controller = new NginxController()) {
  const router = express.Router();

  /**
   * Every route below requires a dashboard session. See lib/requireAuth.js —
   * this is the single gate, and removing it exposes these endpoints to anyone
   * who can reach the dashboard port.
   */
  router.use(requireAuth);

  router.get('/status', (req, res, next) => controller.status(req, res, next));
  router.post('/reload', (req, res, next) => controller.reload(req, res, next));
  router.post('/restart', (req, res, next) => controller.restart(req, res, next));
  router.post('/start', (req, res, next) => controller.start(req, res, next));
  router.post('/stop', (req, res, next) => controller.stop(req, res, next));
  router.post('/test', (req, res, next) => controller.test(req, res, next));
  router.get('/owner', (req, res, next) => controller.ownerStatus(req, res, next));
  router.post('/owner-fix', (req, res, next) => controller.ownerFix(req, res, next));
  router.post('/startup-cleanup', (req, res, next) => controller.startupCleanup(req, res, next));
  router.get('/conflicts', (req, res, next) => controller.conflicts(req, res, next));
  router.post('/conflicts/resolve', (req, res, next) => controller.resolveConflict(req, res, next));
  router.get('/configs', (req, res, next) => controller.listConfigs(req, res, next));
  router.get('/config/:filename', (req, res, next) => controller.getConfig(req, res, next));
  router.post('/config/:filename', (req, res, next) => controller.saveConfig(req, res, next));
  router.post('/config/:filename/preview', (req, res, next) => controller.previewConfig(req, res, next));
  router.get('/config/:filename/backups', (req, res, next) => controller.listConfigBackups(req, res, next));
  router.post('/config/:filename/restore', (req, res, next) => controller.restoreConfigBackup(req, res, next));
  router.get('/reject-unknown', (req, res, next) => controller.rejectUnknownStatus(req, res, next));
  router.post('/reject-unknown', (req, res, next) => controller.rejectUnknownSet(req, res, next));
  router.get('/logs', (req, res, next) => controller.getLogs(req, res, next));

  return router;
}

export default createNginxRouter();
