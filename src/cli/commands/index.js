/**
 * cli/commands/index.js — dispatch for the direct CLI subcommands added in
 * 1.4.10: domains, ssl, nginx, deploy, processes, notifications.
 */

import { domainsCommand } from './domains.js';
import { sslCommand } from './ssl.js';
import { nginxCommand } from './nginx.js';
import { deployCommand } from './deploy.js';
import { processesCommand } from './processes.js';
import { notificationsCommand } from './notifications.js';
import { operatorCommand } from './operator.js';
import { serverCommand } from './server.js';
import { makeIo, hasFlag } from './shared.js';

const HANDLERS = {
  domains: domainsCommand,
  ssl: sslCommand,
  nginx: nginxCommand,
  deploy: deployCommand,
  processes: processesCommand,
  notifications: notificationsCommand,
  operator: operatorCommand,
  server: serverCommand,
};

export async function runCommand(command, args = [], { flags = new Set(), options = {}, argv, deps } = {}) {
  const handler = HANDLERS[command];
  if (!handler) {
    const io = makeIo({ flags, deps });
    const message = `Unknown command: ${command}`;
    if (hasFlag(flags, 'json')) io.jsonOut({ ok: false, error: message });
    else process.stderr.write(`${message}\n`);
    return 1;
  }
  try {
    const defaultAction = command === 'operator' || command === 'server' ? 'status' : 'list';
    return await handler(args[0] ?? defaultAction, args.slice(1), { flags, options, argv, deps });
  } catch (error) {
    const io = makeIo({ flags, deps });
    const message = error?.message ?? String(error);
    if (hasFlag(flags, 'json')) io.jsonOut({ ok: false, error: message });
    else process.stderr.write(`${message}\n`);
    return 1;
  }
}
