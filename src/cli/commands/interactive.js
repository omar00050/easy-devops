/**
 * cli/commands/interactive.js
 *
 * The interactive menu entries for Processes, Deployments and Notifications.
 * They call the same command functions the direct subcommands use, so there is
 * one implementation of every action.
 */

import inquirer from 'inquirer';
import chalk from 'chalk';
import { page, pause, BACK } from '../ui/page.js';
import { processesCommand } from './processes.js';
import { deployCommand } from './deploy.js';
import { notificationsCommand } from './notifications.js';

async function choose(message, choices) {
  const { choice } = await inquirer.prompt([{ type: 'list', name: 'choice', message, choices }]);
  return choice;
}

async function askName(message) {
  const { name } = await inquirer.prompt([{ type: 'input', name: 'name', message, validate: (v) => (String(v ?? '').trim() ? true : 'Required') }]);
  return String(name).trim();
}

async function invoke(fn, action, args = [], opts = {}) {
  const code = await fn(action, args, { flags: new Set(), options: opts.options ?? {}, deps: opts.deps ?? {} });
  return code;
}

export async function processesMenu(opts = {}) {
  while (true) {
    page(['Processes']);
    const choice = await choose('Select an option:', [
      'List processes',
      'Start a process',
      'Stop a process',
      'Restart a process',
      'View logs',
      new inquirer.Separator(),
      BACK,
    ]);
    if (choice === BACK) return;
    let action;
    let args = [];
    try {
      if (choice === 'List processes') action = 'list';
      else if (choice === 'Start a process') { action = 'start'; args = [await askName('Process name:')]; }
      else if (choice === 'Stop a process') { action = 'stop'; args = [await askName('Process name:')]; }
      else if (choice === 'Restart a process') { action = 'restart'; args = [await askName('Process name:')]; }
      else if (choice === 'View logs') { action = 'logs'; args = [await askName('Process name:')]; }
      if (action) await invoke(processesCommand, action, args, opts);
    } catch (error) {
      if (error?.name === 'ExitPromptError') return;
      throw error;
    }
    await pause();
  }
}

export async function deploymentsMenu(opts = {}) {
  while (true) {
    page(['Deployments']);
    const choice = await choose('Select an option:', [
      'List deployments',
      'Create a deployment',
      'Run a deployment',
      'Roll back a deployment',
      'View logs',
      'Status',
      new inquirer.Separator(),
      BACK,
    ]);
    if (choice === BACK) return;
    let action;
    let args = [];
    try {
      if (choice === 'List deployments') action = 'list';
      else if (choice === 'Create a deployment') action = 'create';
      else if (choice === 'Run a deployment') { action = 'run'; args = [await askName('App name:')]; }
      else if (choice === 'Roll back a deployment') { action = 'rollback'; args = [await askName('App name:')]; }
      else if (choice === 'View logs') { action = 'logs'; args = [await askName('App name:')]; }
      else if (choice === 'Status') { action = 'status'; args = [await askName('App name:')]; }
      if (action) await invoke(deployCommand, action, args, opts);
    } catch (error) {
      if (error?.name === 'ExitPromptError') return;
      throw error;
    }
    await pause();
  }
}

export async function notificationsMenu(opts = {}) {
  while (true) {
    page(['Notifications']);
    const choice = await choose('Select an option:', [
      'List channels',
      'Send a test notification',
      new inquirer.Separator(),
      BACK,
    ]);
    if (choice === BACK) return;
    let action;
    let args = [];
    try {
      if (choice === 'List channels') action = 'list';
      else if (choice === 'Send a test notification') { action = 'test'; args = [await askName('Channel id or name:')]; }
      if (action) await invoke(notificationsCommand, action, args, opts);
    } catch (error) {
      if (error?.name === 'ExitPromptError') return;
      throw error;
    }
    await pause();
  }
}
