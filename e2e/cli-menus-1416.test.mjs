/**
 * e2e/cli-menus-1416.test.mjs
 *
 * Smoke test for every interactive CLI menu entry (1.4.16): opens each main
 * menu entry through dispatch(), opens every Processes / Deployments /
 * Notifications menu action that asks for a name, and fails on ANY thrown
 * error. inquirer.prompt is replaced with scripted answers; EZ_TEST=1 and a
 * throwaway data dir are already set by e2e/run.mjs, and nginx/ssl paths point
 * at temp folders so no real service, task, nginx, certificate or PM2 is used.
 *
 * This is the regression guard for the 1.4.11–1.4.15 crash:
 *   ReferenceError: Cannot access 'name' before initialization
 *   at askName (src/cli/commands/interactive.js:22)
 *
 * Run with: node e2e/run.mjs cli-menus-1416
 */

// MUST be the first static import.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(name) { group = name; process.stdout.write(`\n── ${name}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

let n = 0;
function scratch(name) {
  n += 1;
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'cli-menus-1416', `${n}-${name}`);
  assertInsideTestDataDir(dir, `create ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolvedChoice(choice) {
  if (typeof choice === 'string') return choice;
  if (choice && typeof choice === 'object' && choice.type !== 'separator') {
    return choice.value !== undefined ? choice.value : choice.name;
  }
  return undefined;
}

function exitChoice(choices = []) {
  const values = choices.map(resolvedChoice).filter((v) => v !== undefined);
  return values.find((v) => v === 'back' || v === '← Back' || v === '✖ Exit' || /^(?:←\s*back|✖\s*exit|back|exit)$/i.test(String(v)))
    ?? values.find((v) => /back|exit/i.test(String(v)))
    ?? values[values.length - 1];
}

function pickChoice(choices = [], wanted) {
  const values = choices.map(resolvedChoice).filter((v) => v !== undefined);
  return values.find((v) => v === wanted)
    ?? values.find((v) => typeof v === 'string' && v.includes(wanted))
    ?? values.find((v) => typeof wanted === 'string' && typeof v === 'string' && wanted.includes(v))
    ?? exitChoice(choices);
}

function makeAnswerer({ firstChoice = null, input = 'demo', confirm = false } = {}) {
  let lists = 0;
  const log = [];
  const prompt = async (questions) => {
    const list = Array.isArray(questions) ? questions : [questions];
    const out = {};
    for (const q of list) {
      log.push({ type: q.type, name: q.name, message: q.message });
      if (q.type === 'list' || q.type === 'rawlist' || q.type === 'expand') {
        const choices = Array.isArray(q.choices) ? q.choices : [];
        const wanted = lists === 0 && firstChoice !== null ? firstChoice : null;
        out[q.name] = wanted !== null ? pickChoice(choices, wanted) : exitChoice(choices);
        lists += 1;
      } else if (q.type === 'confirm') {
        out[q.name] = confirm;
      } else if (q.type === 'password') {
        out[q.name] = 'not-a-real-secret';
      } else {
        out[q.name] = typeof input === 'function' ? input(q) : input;
      }
    }
    return out;
  };
  return { prompt, log, get lists() { return lists; } };
}

async function silent(fn) {
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  try {
    return await fn();
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
}

async function main() {
  process.stdout.write('\nCLI interactive menus smoke\n');
  if (process.env.EZ_TEST !== '1' || !process.env.EASY_DEVOPS_DATA_DIR) {
    throw new Error('run through e2e/run.mjs (EZ_TEST and EASY_DEVOPS_DATA_DIR must be set)');
  }
  const inquirer = (await import('inquirer')).default;
  const originalPrompt = inquirer.prompt;
  const configMod = await import(srcUrl('core/config.js'));
  const menu = await import(srcUrl('cli/menu.js'));
  const interactive = await import(srcUrl('cli/commands/interactive.js'));

  const tempNginx = scratch('nginx-dir');
  const tempSsl = scratch('ssl-dir');
  const cfg = configMod.loadConfig();
  configMod.saveConfig({ ...cfg, nginxDir: tempNginx, sslDir: tempSsl });

  // ── 1. every main-menu entry opens without throwing ───────────────────────
  setGroup('1. every main-menu entry opens and exits cleanly');
  const mainChoices = menu.MAIN_MENU_CHOICES;
  check('the main menu exposes all eleven entries plus Exit',
    mainChoices.length === 12 && mainChoices.includes('🚀 Deployments') && mainChoices.includes('✖ Exit'),
    mainChoices.join(' | '));

  for (const choice of mainChoices) {
    if (choice === '✖ Exit') continue;
    const answerer = makeAnswerer();
    inquirer.prompt = answerer.prompt;
    let error = null;
    try {
      await silent(async () => {
        if (choice === '🔄 Check for Updates') {
          // A fake npm runner answers `npm view easy-devops version` with an
          // older release: no npm spawn, no network, and the menu returns.
          await menu.dispatch(choice, {
            deps: {
              checkDeps: {
                runFile: async () => ({ success: true, stdout: '1.0.0\n', stderr: '', exitCode: 0, truncated: { stdout: 0, stderr: 0 } }),
              },
            },
          });
        } else {
          await menu.dispatch(choice);
        }
      });
    } catch (err) {
      error = err;
    } finally {
      inquirer.prompt = originalPrompt;
    }
    const promptsSeen = answerer.log.length;
    const ok = !error && (choice === '🔄 Check for Updates' || promptsSeen > 0);
    check(`${choice} opens with scripted answers and returns without throwing`, ok,
      error ? `${error.name}: ${error.message}` : `${promptsSeen} prompt(s)`);
  }

  {
    const exits = [];
    const realExit = process.exit;
    process.exit = (code) => { exits.push(code); throw new Error('__dispatch_exit__'); };
    let threw = null;
    try { await silent(() => menu.dispatch('✖ Exit')); } catch (err) { threw = err; }
    finally { process.exit = realExit; }
    check('the Exit entry exits with code 0', threw?.message === '__dispatch_exit__' && exits[0] === 0, JSON.stringify(exits));
  }

  // ── 2. Processes / Deployments / Notifications: every action asks a name ──
  setGroup('2. every action of Processes, Deployments and Notifications');
  const noPm2 = {
    pm2Access: () => ({
      ok: false, reason: 'service_account', user: 'NT AUTHORITY\\SYSTEM',
      message: 'PM2 is not available to this test.', fix: 'No PM2 is touched by this test.',
    }),
  };

  for (const action of ['List processes', 'Start a process', 'Stop a process', 'Restart a process', 'View logs']) {
    const answerer = makeAnswerer({ firstChoice: action, input: 'demo' });
    inquirer.prompt = answerer.prompt;
    let error = null;
    try {
      await silent(() => interactive.processesMenu({ deps: noPm2 }));
    } catch (err) {
      error = err;
    } finally {
      inquirer.prompt = originalPrompt;
    }
    const needsName = action !== 'List processes';
    const askedName = answerer.log.some((p) => p.type === 'input' && /name/i.test(String(p.message ?? '')));
    check(`Processes → ${action} ${needsName ? 'asks the name and ' : ''}returns without throwing`,
      !error && (!needsName || askedName) && answerer.lists >= 2,
      error ? `${error.name}: ${error.message}` : JSON.stringify({ lists: answerer.lists, inputs: answerer.log.filter((p) => p.type === 'input').map((p) => p.message) }));
  }

  let createCounter = 0;
  const deployActions = ['List deployments', 'Create a deployment', 'Run a deployment', 'Roll back a deployment', 'View logs', 'Status'];
  for (const action of deployActions) {
    const answerer = makeAnswerer({ firstChoice: action, input: 'missing-app' });
    inquirer.prompt = answerer.prompt;
    let error = null;
    try {
      await silent(() => interactive.deploymentsMenu({
        deps: {
          prompt: async (questions) => {
            const list = Array.isArray(questions) ? questions : [questions];
            const out = {};
            for (const q of list) {
              if (q.name === 'id') {
                createCounter += 1;
                out.id = `smoke-app-${createCounter}`;
              } else if (q.name === 'repoUrl') out.repoUrl = 'https://github.com/example/smoke-app.git';
              else if (q.name === 'branch') out.branch = 'main';
              else if (q.name === 'authType') out.authType = 'none';
              else if (q.type === 'confirm') out[q.name] = false;
              else if (q.type === 'password') out[q.name] = 'not-a-real-token';
              else out[q.name] = 'missing-app';
            }
            return out;
          },
        },
      }));
    } catch (err) {
      error = err;
    } finally {
      inquirer.prompt = originalPrompt;
    }
    const needsName = action !== 'List deployments' && action !== 'Create a deployment';
    const askedName = answerer.log.some((p) => p.type === 'input' && /name/i.test(String(p.message ?? '')));
    check(`Deployments → ${action} ${needsName ? 'asks the app name and ' : ''}returns without throwing`,
      !error && (!needsName || askedName) && answerer.lists >= 2,
      error ? `${error.name}: ${error.message}` : JSON.stringify({ lists: answerer.lists, inputs: answerer.log.filter((p) => p.type === 'input').map((p) => p.message) }));
  }

  for (const action of ['List channels', 'Send a test notification']) {
    const answerer = makeAnswerer({ firstChoice: action, input: 'missing-channel' });
    inquirer.prompt = answerer.prompt;
    let error = null;
    try {
      await silent(() => interactive.notificationsMenu({}));
    } catch (err) {
      error = err;
    } finally {
      inquirer.prompt = originalPrompt;
    }
    const needsName = action !== 'List channels';
    const askedName = answerer.log.some((p) => p.type === 'input' && /name|channel/i.test(String(p.message ?? '')));
    check(`Notifications → ${action} ${needsName ? 'asks a channel and ' : ''}returns without throwing`,
      !error && (!needsName || askedName) && answerer.lists >= 2,
      error ? `${error.name}: ${error.message}` : JSON.stringify({ lists: answerer.lists }));
  }

  // ── 3. the exact 1.4.11–1.4.15 crash path ─────────────────────────────────
  setGroup('3. askName reaches inquirer (regression for the TDZ ReferenceError)');
  {
    const answerer = makeAnswerer({ firstChoice: 'Run a deployment', input: 'demo' });
    inquirer.prompt = answerer.prompt;
    let error = null;
    try {
      await silent(() => interactive.deploymentsMenu({}));
    } catch (err) {
      error = err;
    } finally {
      inquirer.prompt = originalPrompt;
    }
    const asked = answerer.log.find((p) => p.type === 'input' && p.message === 'App name:');
    check('Run a deployment opens the App name prompt instead of throwing "Cannot access \'name\' before initialization"',
      !error && Boolean(asked) && !/before initialization/.test(String(error?.message ?? '')),
      error ? `${error.name}: ${error.message}` : JSON.stringify(asked));
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` — ${f.detail}` : ''}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(1);
});
