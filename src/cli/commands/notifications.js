/**
 * cli/commands/notifications.js
 *
 * `ezz notifications list | test <channel>`
 *
 * Reads and sends through core/notifier.js — the same registry and
 * sendNotification() the dashboard uses. Channel credentials are never printed.
 */

import * as notifier from '../../core/notifier.js';
import { COMMAND_ACTIONS } from '../commandRegistry.js';
import { makeIo, emit, fail, recordAction, withQuietConsole } from './shared.js';

function defaults(deps = {}) {
  return {
    loadChannels: notifier.loadChannels,
    sendNotification: notifier.sendNotification,
    ...deps,
  };
}

function safeChannel(channel) {
  return {
    id: channel.id,
    name: channel.name ?? null,
    type: channel.type ?? null,
  };
}

function maskChannelSecrets(text, channel) {
  let out = String(text ?? '');
  for (const secret of [channel?.webhookUrl, channel?.botToken, channel?.token]) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

async function listChannels(d, io) {
  const channels = (d.loadChannels() ?? []).map(safeChannel);
  const payload = { ok: true, channels };
  if (io.json) return emit(io, 0, payload);
  if (channels.length === 0) {
    io.line('No notification channels configured.');
    return 0;
  }
  for (const channel of channels) {
    io.line(`  ${String(channel.id).padEnd(32)} ${String(channel.name ?? '').padEnd(24)} ${channel.type ?? ''}`);
  }
  return 0;
}

async function testChannel(idOrName, d, io, deps) {
  if (!idOrName) return fail(io, 'A channel id or name is required: ezz notifications test <channel>').code;
  const channels = d.loadChannels() ?? [];
  const channel = channels.find((entry) => entry.id === idOrName)
    ?? channels.find((entry) => entry.name === idOrName);
  if (!channel) return fail(io, `Channel not found: ${idOrName}`).code;

  const result = await withQuietConsole(() => d.sendNotification({
    type: 'test',
    message: 'Test notification from Easy DevOps. This channel is working correctly.',
    timestamp: new Date().toISOString(),
  }, [channel.id]));

  const failed = Array.isArray(result?.failed) ? result.failed : [];
  const delivered = Number(result?.delivered) || 0;
  const attempted = Number(result?.attempted);
  const ok = (Number.isFinite(attempted) ? attempted > 0 : true) && delivered > 0 && failed.length === 0;
  if (!ok) {
    const reason = failed.map((entry) => `${entry.name ?? entry.id ?? 'channel'}: ${maskChannelSecrets(entry.error ?? 'failed', channel)}`).join('; ')
      || 'The test notification was not delivered.';
    return fail(io, reason, { action: 'test', channel: safeChannel(channel) }).code;
  }

  recordAction(deps, 'notifications.test', channel.id);
  const payload = { ok: true, action: 'test', channel: safeChannel(channel), result: { attempted, delivered, failed: [] } };
  return emit(io, 0, payload, [`Test notification sent to ${channel.name ?? channel.id}.`]);
}

export async function notificationsCommand(action, args = [], opts = {}) {
  const deps = opts.deps ?? {};
  const d = defaults(deps);
  const io = makeIo(opts);

  if (!COMMAND_ACTIONS.notifications.includes(action)) {
    return fail(io, `Unknown notifications action: ${action}`, {}, [
      'Available: list, test <channel>',
    ]).code;
  }
  try {
    if (action === 'list') return await listChannels(d, io);
    return await testChannel(args[0], d, io, deps);
  } catch (error) {
    return fail(io, error?.message ?? String(error)).code;
  }
}
