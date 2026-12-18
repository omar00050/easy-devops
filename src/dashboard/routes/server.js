import express from 'express';
import ServerController from '../controllers/serverController.js';
import { requireAuth } from '../lib/requireAuth.js';

/**
 * Builds the router for the Windows Server features (1.4.12).
 * `controller` is injectable so tests mount the real route table without
 * probing the machine.
 *
 * @param {ServerController} [controller]
 */
export function createServerRouter(controller = new ServerController()) {
  const router = express.Router();

  // Every route sits behind the shared session gate.
  router.use(requireAuth);

  router.get('/features', (req, res) => controller.getFeatures(req, res));
  router.post('/features/enable-all', (req, res) => controller.enableAll(req, res));
  router.post('/features/undo', (req, res) => controller.undo(req, res));

  return router;
}

export default createServerRouter();
