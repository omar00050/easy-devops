import express from 'express';
import DomainsController from '../controllers/domainsController.js';
import { requireAuth } from '../lib/requireAuth.js';

/**
 * Builds the router. `controller` is injectable so a suite can mount the real
 * route table in-process with stubs. The default export below is the one the
 * server mounts.
 *
 * @param {DomainsController} [controller]
 */
export function createDomainsRouter(controller = new DomainsController()) {
  const router = express.Router();

  /**
   * Every route below requires a dashboard session. See lib/requireAuth.js —
   * this is the single gate, and removing it exposes these endpoints to anyone
   * who can reach the dashboard port.
   */
  router.use(requireAuth);

  router.get('/', (req, res, next) => controller.list(req, res, next));
  router.post('/', (req, res, next) => controller.create(req, res, next));
  router.get('/:name/config-status', (req, res, next) => controller.configStatus(req, res, next));
  router.post('/:name/rewrite-config', (req, res, next) => controller.rewriteConfig(req, res, next));
  router.get('/:name/ssl-suggestion', (req, res, next) => controller.sslSuggestion(req, res, next));
  router.get('/:name/notifications', (req, res, next) => controller.getNotifications(req, res, next));
  router.put('/:name/notifications', (req, res, next) => controller.updateNotifications(req, res, next));
  router.get('/:name', (req, res, next) => controller.get(req, res, next));
  router.put('/:name', (req, res, next) => controller.update(req, res, next));
  router.delete('/:name', (req, res, next) => controller.delete(req, res, next));
  router.put('/:name/toggle', (req, res, next) => controller.toggle(req, res, next));
  router.post('/:name/reload', (req, res, next) => controller.reload(req, res, next));

  return router;
}

export default createDomainsRouter();
