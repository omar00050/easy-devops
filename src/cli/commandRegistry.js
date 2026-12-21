/**
 * cli/commandRegistry.js
 *
 * The declarative command registry used by the CLI argument parser and the
 * documentation gate (`e2e/readme-docs-gate.test.mjs`). Command modules read
 * their action lists from here, so a README example cannot name an action or
 * flag the CLI does not implement.
 *
 * Pure data: no imports, no side effects, safe to import before the data
 * directory is chosen.
 */

const list = (value) => Object.freeze(value);

export const BOOLEAN_FLAGS = list([
  // Global / entry flags.
  'dash', 'dev', 'classic-ui', 'new-ui', 'help', 'version',
  // Command flags (must match the names the CLI parser accepts).
  'purge', 'yes', 'json', 'allow-stop', 'all', 'overwrite',
  'disable-distro-default', 'confirm', 'dry-run', 'undo',
  'adopt-existing-data', 'set-aside-existing-data',
]);

export const VALUE_FLAGS = list([
  'days', 'in-use', 'replacement', 'lines', 'domain',
]);

export const GLOBAL_FLAGS = list([
  'dash', 'dev', 'classic-ui', 'new-ui', 'help', 'version',
]);

export const SHORT_FLAGS = Object.freeze({ '-h': 'help', '-v': 'version' });

export const COMMAND_ACTIONS = Object.freeze({
  domains: list(['list', 'add', 'edit', 'enable', 'disable', 'delete', 'rewrite']),
  ssl: list(['list', 'issue', 'renew', 'delete', 'unmanaged', 'take-over']),
  nginx: list([
    'status', 'start', 'stop', 'restart', 'reload', 'test', 'reject-unknown',
    'config', 'conflicts', 'owner-fix', 'startup-cleanup', 'secure-dir',
  ]),
  deploy: list(['list', 'create', 'run', 'rollback', 'logs', 'status']),
  processes: list(['list', 'start', 'stop', 'restart', 'logs', 'boot-restore']),
  notifications: list(['list', 'test']),
  operator: list(['status', 'install', 'start', 'stop', 'restart', 'logs', 'uninstall']),
  server: list(['status', 'enable-all']),
  service: list(['install', 'uninstall', 'status', 'start', 'stop', 'restart', 'logs', 'repair', 'recover']),
  runtime: list(['status', 'update']),
  hub: list(['connect', 'status', 'unlink']),
  dashboard: list(['setup-code']),
});

export const COMMAND_FLAGS = Object.freeze({
  service: Object.freeze({
    '': list(['yes', 'json']),
    install: list(['yes', 'json', 'adopt-existing-data', 'set-aside-existing-data']),
    uninstall: list(['yes', 'json']),
    status: list(['json']),
    start: list(['json']),
    stop: list(['json']),
    restart: list(['json']),
    logs: list(['json']),
    repair: list(['yes', 'json']),
    recover: list(['yes', 'json']),
  }),
  runtime: Object.freeze({
    '': list(['yes', 'json']),
    status: list(['json']),
    update: list(['yes', 'json']),
  }),
  hub: Object.freeze({
    '': list(['json']),
    connect: list(['json']),
    status: list(['json']),
    unlink: list(['yes', 'json']),
  }),
  dashboard: Object.freeze({
    '': list(['json']),
    'setup-code': list(['json']),
  }),
  domains: Object.freeze({
    '': list(['json']),
    list: list(['json']),
    add: list(['yes', 'json']),
    edit: list(['yes', 'json', 'overwrite']),
    enable: list(['yes', 'json']),
    disable: list(['yes', 'json']),
    delete: list(['yes', 'json']),
    rewrite: list(['yes', 'json', 'overwrite']),
  }),
  ssl: Object.freeze({
    '': list(['json']),
    list: list(['json']),
    unmanaged: list(['json']),
    'take-over': list(['confirm', 'domain', 'json']),
    issue: list(['yes', 'allow-stop', 'json']),
    renew: list(['yes', 'allow-stop', 'all', 'json']),
    delete: list(['yes', 'in-use', 'replacement', 'json']),
  }),
  nginx: Object.freeze({
    '': list(['json']),
    status: list(['json']),
    start: list(['yes', 'json']),
    stop: list(['yes', 'json']),
    restart: list(['yes', 'json']),
    reload: list(['yes', 'json']),
    test: list(['json']),
    'reject-unknown': list(['yes', 'disable-distro-default', 'json']),
    config: list(['yes', 'json']),
    conflicts: list(['confirm', 'json']),
    'owner-fix': list(['confirm', 'json']),
    'startup-cleanup': list(['confirm', 'json']),
    'secure-dir': list(['confirm', 'json']),
  }),
  deploy: Object.freeze({
    '': list(['json']),
    list: list(['json']),
    create: list(['json']),
    run: list(['yes', 'json']),
    rollback: list(['yes', 'json']),
    logs: list(['lines', 'json']),
    status: list(['json']),
  }),
  processes: Object.freeze({
    '': list(['json']),
    list: list(['json']),
    start: list(['yes', 'json']),
    stop: list(['yes', 'json']),
    restart: list(['yes', 'json']),
    logs: list(['lines', 'json']),
    'boot-restore': list(['json']),
  }),
  notifications: Object.freeze({
    '': list(['json']),
    list: list(['json']),
    test: list(['json']),
  }),
  operator: Object.freeze({
    '': list(['json']),
    status: list(['json']),
    logs: list(['lines', 'json']),
    install: list(['yes', 'dry-run', 'json']),
    start: list(['yes', 'json']),
    stop: list(['yes', 'json']),
    restart: list(['yes', 'json']),
    uninstall: list(['yes', 'json']),
  }),
  server: Object.freeze({
    '': list(['json']),
    status: list(['json']),
    'enable-all': list(['undo', 'confirm', 'json']),
  }),
});

export const COMMANDS = Object.freeze({
  'system-info': Object.freeze({ actions: null, flags: Object.freeze({ '': list([]) }) }),
  daemon: Object.freeze({ actions: null, flags: Object.freeze({ '': list([]) }) }),
  update: Object.freeze({ actions: null, flags: Object.freeze({ '': list(['yes', 'json']) }) }),
  cleanup: Object.freeze({ actions: null, flags: Object.freeze({ '': list(['days', 'yes', 'json']) }) }),
  uninstall: Object.freeze({ actions: null, flags: Object.freeze({ '': list(['purge', 'yes', 'json']) }) }),
  service: Object.freeze({ actions: COMMAND_ACTIONS.service, flags: COMMAND_FLAGS.service }),
  runtime: Object.freeze({ actions: COMMAND_ACTIONS.runtime, flags: COMMAND_FLAGS.runtime }),
  hub: Object.freeze({ actions: COMMAND_ACTIONS.hub, flags: COMMAND_FLAGS.hub }),
  dashboard: Object.freeze({ actions: COMMAND_ACTIONS.dashboard, flags: COMMAND_FLAGS.dashboard }),
  domains: Object.freeze({ actions: COMMAND_ACTIONS.domains, flags: COMMAND_FLAGS.domains }),
  ssl: Object.freeze({ actions: COMMAND_ACTIONS.ssl, flags: COMMAND_FLAGS.ssl }),
  nginx: Object.freeze({ actions: COMMAND_ACTIONS.nginx, flags: COMMAND_FLAGS.nginx }),
  deploy: Object.freeze({ actions: COMMAND_ACTIONS.deploy, flags: COMMAND_FLAGS.deploy }),
  processes: Object.freeze({ actions: COMMAND_ACTIONS.processes, flags: COMMAND_FLAGS.processes }),
  notifications: Object.freeze({ actions: COMMAND_ACTIONS.notifications, flags: COMMAND_FLAGS.notifications }),
  operator: Object.freeze({ actions: COMMAND_ACTIONS.operator, flags: COMMAND_FLAGS.operator }),
  server: Object.freeze({ actions: COMMAND_ACTIONS.server, flags: COMMAND_FLAGS.server }),
});

export const SCRIPTED_COMMANDS = list(Object.keys(COMMANDS));

/** Flags allowed for a command/action pair, including global flags. */
export function allowedFlags(command, action = '') {
  const entry = COMMANDS[command];
  if (!entry) return null;
  const key = action || '';
  const flags = entry.flags[key] ?? (entry.actions ? null : entry.flags['']);
  if (!flags) return null;
  return new Set([...GLOBAL_FLAGS, ...flags]);
}

/** True when the command exists and the action is one it implements. */
export function hasCommandAction(command, action = '') {
  const entry = COMMANDS[command];
  if (!entry) return false;
  if (!entry.actions) return !action;
  return action === '' || entry.actions.includes(action);
}
