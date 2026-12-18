/**
 * dashboard/lib/actionLogMiddleware.js
 *
 * Records a LOCAL dashboard action after a mutating /api request finishes 2xx
 * (1.4.10 Part D P1). The Hub agent tails <dataDir>/action-log.jsonl and sends
 * each entry as `action:log`.
 *
 * The route table is explicit: an endpoint that is not listed is never
 * recorded, and auth routes are not in the table at all. The target is only
 * the matched route parameter — never a request body, config text or token.
 */

import { recordLocalAction } from '../../core/actionLog.js';

/**
 * Method + path pattern -> action id (fixed string or a function of the
 * match). `targetIndex` names the capture group whose value is the target;
 * omitted means the action has no target.
 */
const ACTIONS = [
  // Nginx control and configuration
  ['POST', /^\/api\/nginx\/reload\/?$/, 'nginx.reload'],
  ['POST', /^\/api\/nginx\/restart\/?$/, 'nginx.restart'],
  ['POST', /^\/api\/nginx\/start\/?$/, 'nginx.start'],
  ['POST', /^\/api\/nginx\/stop\/?$/, 'nginx.stop'],
  ['POST', /^\/api\/nginx\/test\/?$/, 'nginx.test'],
  ['POST', /^\/api\/nginx\/reject-unknown\/?$/, 'nginx.reject-unknown'],
  ['POST', /^\/api\/nginx\/config\/([^/]+)\/?$/, 'nginx.config.save', 1],
  ['POST', /^\/api\/nginx\/config\/([^/]+)\/restore\/?$/, 'nginx.config.restore', 1],

  // Domains
  ['POST', /^\/api\/domains\/?$/, 'domains.create'],
  ['PUT', /^\/api\/domains\/([^/]+)\/toggle\/?$/, 'domains.toggle', 1],
  ['POST', /^\/api\/domains\/([^/]+)\/reload\/?$/, 'domains.reload', 1],
  ['PUT', /^\/api\/domains\/([^/]+)\/notifications\/?$/, 'domains.notifications', 1],
  ['PUT', /^\/api\/domains\/([^/]+)\/?$/, 'domains.edit', 1],
  ['DELETE', /^\/api\/domains\/([^/]+)\/?$/, 'domains.delete', 1],

  // SSL
  ['POST', /^\/api\/ssl\/create\/?$/, 'ssl.issue'],
  ['POST', /^\/api\/ssl\/create-confirm\/?$/, 'ssl.issue-confirm'],
  ['POST', /^\/api\/ssl\/create-cancel\/?$/, 'ssl.issue-cancel'],
  ['POST', /^\/api\/ssl\/renew-all\/?$/, 'ssl.renew-all'],
  ['POST', /^\/api\/ssl\/renew\/([^/]+)\/?$/, 'ssl.renew', 1],
  ['POST', /^\/api\/ssl\/fix-challenge\/([^/]+)\/?$/, 'ssl.fix-challenge', 1],
  ['DELETE', /^\/api\/ssl\/([^/]+)\/?$/, 'ssl.delete', 1],

  // Processes and the native service
  ['POST', /^\/api\/processes\/([^/]+)\/(start|stop|restart|reload)\/?$/, (m) => `processes.${m[2]}`, 1],
  ['POST', /^\/api\/service\/(start|stop|restart)\/?$/, (m) => `service.${m[1]}`],
  ['POST', /^\/api\/pm2\/install\/?$/, 'pm2.install'],

  // Windows Server features (1.4.12)
  ['POST', /^\/api\/server\/features\/enable-all\/?$/, 'server.enable-all'],
  ['POST', /^\/api\/server\/features\/undo\/?$/, 'server.undo'],

  // Deployments
  ['PUT', /^\/api\/deployments\/hook\/?$/, 'deploy.hook-settings'],
  ['POST', /^\/api\/deployments\/?$/, 'deploy.create'],
  ['PUT', /^\/api\/deployments\/([^/]+)\/?$/, 'deploy.edit', 1],
  ['DELETE', /^\/api\/deployments\/([^/]+)\/?$/, 'deploy.delete', 1],
  ['PUT', /^\/api\/deployments\/([^/]+)\/domain\/?$/, 'deploy.link-domain', 1],
  ['DELETE', /^\/api\/deployments\/([^/]+)\/domain\/?$/, 'deploy.unlink-domain', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/move\/?$/, 'deploy.move', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/deploy\/?$/, 'deploy.run', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/rollback\/?$/, 'deploy.rollback', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/start\/?$/, 'deploy.start', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/stop\/?$/, 'deploy.stop', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/restart\/?$/, 'deploy.restart', 1],
  ['DELETE', /^\/api\/deployments\/([^/]+)\/releases\/[^/]+\/?$/, 'deploy.release-delete', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/hook-token\/?$/, 'deploy.hook-token', 1],
  ['DELETE', /^\/api\/deployments\/([^/]+)\/hook-token\/?$/, 'deploy.hook-token-revoke', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/deploy-key\/?$/, 'deploy.key', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/deploy-key\/test\/?$/, 'deploy.key-test', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/deploy-key\/github\/?$/, 'deploy.key-github', 1],
  ['POST', /^\/api\/deployments\/([^/]+)\/github\/apply\/?$/, 'deploy.github-apply', 1],
];

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Finds the explicit action record for a request.
 * @returns {{ action: string, target: string|null } | null}
 */
export function matchAction(method, pathname) {
  const upper = String(method ?? '').toUpperCase();
  for (const [routeMethod, pattern, action, targetIndex] of ACTIONS) {
    if (routeMethod !== upper) continue;
    const match = pattern.exec(pathname);
    if (!match) continue;
    const resolved = typeof action === 'function' ? action(match) : action;
    const target = targetIndex && match[targetIndex]
      ? safeDecode(match[targetIndex])
      : null;
    return { action: resolved, target };
  }
  return null;
}

/** The session's username when one exists; auth currently has only a flag. */
function sessionActor(req) {
  const session = req?.session;
  if (!session || typeof session !== 'object') return null;
  if (typeof session.username === 'string' && session.username.trim()) return session.username;
  if (typeof session.user?.username === 'string' && session.user.username.trim()) return session.user.username;
  if (typeof session.user === 'string' && session.user.trim()) return session.user;
  return null;
}

/**
 * Express middleware, mounted on '/api' before the routers.
 *
 * Only POST/PUT/DELETE/PATCH requests that match the table are considered, and
 * only a 2xx response is recorded. An unlisted path is passed straight through
 * and never logged.
 */
export function actionLogMiddleware() {
  return (req, res, next) => {
    const method = String(req.method ?? '').toUpperCase();
    if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) return next();

    const pathname = String(req.originalUrl ?? req.url ?? '').split('?')[0];
    const match = matchAction(method, pathname);
    if (!match) return next();

    const actor = sessionActor(req);

    res.on('finish', () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      try {
        recordLocalAction({
          source: 'dashboard',
          actor,
          action: match.action,
          target: match.target,
        });
      } catch { /* recording must never affect the response */ }
    });

    return next();
  };
}

export default actionLogMiddleware;
