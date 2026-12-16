/**
 * cli/managers/domain-manager.js
 *
 * Domain Manager — full control over nginx reverse proxy domains from CLI.
 *
 * Exported functions:
 * - showDomainManager() — interactive menu for managing domains
 *
 * Uses shared nginx-conf-generator.js (core/) for identical conf output
 * to the dashboard.
 */

import chalk from 'chalk';
import inquirer from 'inquirer';
import ora from 'ora';
import fs from 'fs/promises';
import Table from 'cli-table3';
import { loadConfig } from '../../core/config.js';
import { getDomains, saveDomains, findDomain, createDomain, DOMAIN_DEFAULTS, handleHubDomainCommand } from '../../core/domains-db.js';
import { getDefaultCertPaths } from '../../core/nginx-conf-generator.js';
import { writeConfWithTest } from '../../core/nginx-apply.js';
import { normalizeDomainCertPaths } from '../../core/cert-paths.js';
import { prepareDomainForHttpChallenge, describeIssuance } from '../../core/ssl-issuer.js';
import { issueCert } from './ssl-manager.js';
import { isWindows } from '../../core/platform.js';
import { page, pause, BACK } from '../ui/page.js';

async function silenceConsole(fn) {
  const original = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = original;
  }
}

// ─── D.9 apply result messages ──────────────────────────────────────────────

function pendingReasonOf(pending) {
  if (!pending) return null;
  if (typeof pending === 'string') return pending;
  return typeof pending === 'object' ? (pending.reason ?? null) : null;
}

function pendingLines(pending) {
  const reason = pendingReasonOf(pending) ?? 'reload_failed';
  const lines = [
    `Saved changes not applied yet — nginx has not reloaded them (${reason}). Run: ezz nginx reload`,
  ];
  const detail = typeof pending === 'object' ? pending?.detail : null;
  if (detail) {
    const first = String(detail).split(/\r?\n/)[0].trim();
    if (first) lines.push(`  ${first.length > 160 ? `${first.slice(0, 160)}…` : first}`);
  }
  return lines;
}

function classifyApply(result) {
  if (!result) return 'failed';
  if (result.code === 'reload_failed') return 'reload_failed';
  if (pendingReasonOf(result.pendingApply) === 'reload_failed') return 'reload_failed';
  if (result.ok === false) return 'failed';
  if (result.applied === false) {
    if (pendingReasonOf(result.pendingApply) === 'nginx_stopped' || result.nginxRunning === false) {
      return 'nginx_stopped';
    }
    if (result.code === 'service_unreachable'
      || pendingReasonOf(result.pendingApply) === 'service_unreachable'
      || result.pendingApply) {
      return 'reload_failed';
    }
    return 'nginx_stopped';
  }
  return 'applied';
}

function reloadFailureText(result) {
  const raw = typeof result?.error === 'string' ? result.error
    : (typeof result?.applyError === 'string' ? result.applyError : '');
  if (/^Saved, but nginx did not take it/.test(raw)) return raw;
  if (raw) return `Saved, but nginx did not take it — reload failed: ${raw}`;
  const detail = String(result?.output ?? '').trim() || 'nginx reload failed';
  return `Saved, but nginx did not take it — reload failed: ${detail}`;
}

function applyFailureText(result) {
  const raw = typeof result?.error === 'string' && result.error
    ? result.error
    : 'nginx config test failed';
  if (/^nginx -t failed:/.test(raw)) return raw;
  if (result?.testFailed || /nginx rejected/i.test(raw)) return `nginx -t failed: ${raw}`;
  return raw;
}

async function printApplyResult(result, spinner, { okLabel, failedLabel }) {
  const kind = classifyApply(result);
  if (kind === 'applied') {
    spinner.succeed(okLabel);
    console.log(chalk.green(' Applied — nginx reloaded'));
    return true;
  }
  if (kind === 'nginx_stopped') {
    spinner.succeed(okLabel);
    console.log(chalk.yellow(' Saved; nginx is not running, it will use this when it starts.'));
    return true;
  }
  if (kind === 'reload_failed') {
    spinner.fail('Reload failed');
    console.log(chalk.red('\n ' + reloadFailureText(result)));
    for (const line of pendingLines(result?.pendingApply)) console.log(chalk.yellow(' ' + line));
    return false;
  }
  spinner.fail(failedLabel);
  console.log(chalk.red('\n ' + applyFailureText(result)));
  if (result?.restored === true) console.log(chalk.yellow(' (previous config restored)'));
  return false;
}

// ─── List Domains ───────────────────────────────────────────────────────

async function listDomainsAction() {
  const domains = getDomains();

  if (domains.length === 0) {
    console.log(chalk.yellow('\n No domains configured yet.\n'));
    return;
  }

  const table = new Table({
    head: [
      chalk.cyan('Domain'),
      chalk.cyan('Backend'),
      chalk.cyan('Type'),
      chalk.cyan('SSL'),
      chalk.cyan('Status'),
      chalk.cyan('Cert'),
    ],
    style: { head: [], border: ['gray'] },
    colWidths: [28, 20, 8, 8, 10, 8],
  });

  for (const d of domains) {
    const sslStatus = d.ssl?.enabled ? chalk.green('HTTPS') : chalk.gray('HTTP');
    const type = (d.upstreamType || 'http').toUpperCase();
    const certDays = d.daysLeft !== null && d.daysLeft !== undefined
      ? (d.daysLeft > 30 ? chalk.green(`${d.daysLeft}d`) : chalk.yellow(`${d.daysLeft}d`))
      : chalk.gray('—');

    const backend = /^https?:\/\//i.test(d.backendHost || '')
      ? d.backendHost.replace(/^https?:\/\//, '')
      : `${d.backendHost || '127.0.0.1'}:${d.port}`;
    const status = d.enabled === false
      ? chalk.gray('DISABLED')
      : (d.wildcard ? chalk.blue('WILDCARD') : chalk.green('active'));
    table.push([
      d.name,
      backend,
      type,
      sslStatus,
      status,
      certDays,
    ]);
  }

  console.log('\n' + table.toString() + '\n');
}

// ─── Add Domain ───────────────────────────────────────────────────────

async function addDomainAction() {
  console.log(chalk.bold('\n Add New Domain\n'));

  // Section 1: Basic
  const basic = await inquirer.prompt([
    { type: 'confirm', name: 'wildcard', message: 'Wildcard domain (*.example.com)?', default: false },
    {
      type: 'input', name: 'name',
      message: (ans) => ans.wildcard
        ? 'Domain name (without *. prefix — it will be added automatically):'
        : 'Domain name:',
      validate: (v) => {
        const bare = v.trim().startsWith('*.') ? v.trim().slice(2) : v.trim();
        if (!bare) return 'Required';
        const labelPattern = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
        const labels = bare.split('.');
        if (labels.length < 2) return 'Must have at least two labels (e.g. example.com)';
        for (const label of labels) {
          if (!label || !labelPattern.test(label)) return 'Invalid domain name format';
        }
        return true;
      },
      filter: (v) => v.trim().startsWith('*.') ? v.trim().slice(2) : v.trim(),
    },
    { type: 'input', name: 'backendHost', message: 'Backend host or full URL:', default: '127.0.0.1' },
    {
      type: 'number', name: 'port', message: 'Backend port (ignored for full URLs):', default: 3000,
      validate: (v) => (v >= 1 && v <= 65535) ? true : 'Port must be 1-65535',
      when: (ans) => !/^https?:\/\//i.test(ans.backendHost),
    },
    {
      type: 'list', name: 'upstreamType', message: 'Upstream type:', default: 'http',
      choices: ['http', 'https', 'ws'],
    },
    {
      type: 'confirm', name: 'www', message: 'Include www subdomain?', default: false,
      when: (ans) => !ans.wildcard,
    },
    {
      type: 'confirm', name: 'behindCloudflare',
      message: 'Is this domain behind Cloudflare (trust CF-Connecting-IP)?',
      default: false,
    },
  ]);

  // Check for duplicate
  if (findDomain(basic.name)) {
    console.log(chalk.red(`\n Domain "${basic.name}" already exists.\n`));
    return;
  }

  // Section 2: SSL
  const sslAnswers = await inquirer.prompt([
    { type: 'confirm', name: 'enabled', message: 'Enable SSL?', default: false },
  ]);

  let ssl = { ...DOMAIN_DEFAULTS.ssl, enabled: sslAnswers.enabled };

  if (ssl.enabled) {
    const { sslDir } = loadConfig();
    const platform = isWindows ? 'win32' : 'linux';
    // Shared helper: honours sslDir and always suggests forward slashes, which
    // is the form nginx needs on Windows.
    const { certPath: defaultCertPath, keyPath: defaultKeyPath } =
      getDefaultCertPaths(basic.name, platform, sslDir);

    const sslDetails = await inquirer.prompt([
      { type: 'input', name: 'certPath', message: 'SSL cert path:', default: defaultCertPath },
      { type: 'input', name: 'keyPath', message: 'SSL key path:', default: defaultKeyPath },
      { type: 'confirm', name: 'redirect', message: 'HTTP → HTTPS redirect?', default: true },
      { type: 'confirm', name: 'hsts', message: 'Enable HSTS?', default: false },
    ]);

    if (sslDetails.hsts) {
      const { hstsMaxAge } = await inquirer.prompt([
        { type: 'number', name: 'hstsMaxAge', message: 'HSTS max-age (seconds):', default: 31536000 },
      ]);
      ssl.hstsMaxAge = hstsMaxAge;
    }

    ssl = { ...ssl, ...sslDetails };
  }

  // Cert existence check (FR-001, FR-002)
  if (ssl.enabled) {
    let certExists = false;
    try {
      await fs.access(ssl.certPath, fs.constants.F_OK);
      certExists = true;
    } catch {
      certExists = false;
    }

    if (!certExists) {
      console.log(chalk.yellow(`\n ⚠ Certificate not found at: ${ssl.certPath}`));

      let certAction;
      try {
        ({ certAction } = await inquirer.prompt([{
          type: 'list',
          name: 'certAction',
          message: 'What would you like to do?',
          choices: ['Create certificate now', 'Disable SSL', 'Cancel'],
        }]));
      } catch (err) {
        if (err.name === 'ExitPromptError') return;
        throw err;
      }

      if (certAction === 'Cancel') {
        console.log(chalk.gray('\n Cancelled.\n'));
        return;
      }

      if (certAction === 'Disable SSL') {
        ssl.enabled = false;
        console.log(chalk.gray(' SSL disabled. Domain will be saved as HTTP-only.\n'));
      }

      if (certAction === 'Create certificate now') {
        const spinner = ora(`Creating certificate for ${basic.name}…`).start();
        // Flow 2: nginx must be able to answer the challenge before we ask
        // Let's Encrypt for anything. For a brand-new domain that means
        // writing an HTTP-only config first (there is no certificate yet, so a
        // 443 block would fail nginx -t), testing it and reloading.
        if (!basic.wildcard) {
          const prep = await prepareDomainForHttpChallenge({
            name: basic.name,
            port: basic.port,
            backendHost: basic.backendHost,
            upstreamType: basic.upstreamType,
            www: basic.www,
            wildcard: basic.wildcard,
            ssl: { ...ssl, enabled: false },
          });
          if (prep.regenerated) {
            spinner.stop();
            console.log(chalk.gray(` ${prep.reason}`));
            spinner.start(`Creating certificate for ${basic.name}...`);
          }
          if (!prep.ok) {
            spinner.fail('Could not prepare nginx for the challenge');
            console.log(chalk.yellow(`   ${prep.error}`));
            return;
          }
        }

        const result = await issueCert(basic.name, {
          www: basic.www,
          wildcard: basic.wildcard,
          validationMethod: basic.wildcard ? 'dns' : 'http',
          onEvent: (event) => {
            try {
              if (event.status !== 'running') return;
              spinner.text = event.stage === 'waiting for validation'
                ? `Waiting for Let's Encrypt validation (${Math.max(0, Math.round((event.elapsedMs ?? 0) / 1000))}s)…`
                : `${event.stage}…`;
            } catch { /* progress must never break the command */ }
          },
        });
        spinner.stop();

        if (result.success) {
          console.log(chalk.green('\n ✓ Certificate created successfully'));
          console.log(chalk.gray(`   Cert: ${result.certPath}`));
          console.log(chalk.gray(`   Key:  ${result.keyPath}\n`));
          ssl.certPath = result.certPath;
          ssl.keyPath = result.keyPath;
        } else {
          const e = result.error;
          console.log(chalk.red('\n ✗ Certificate creation failed — domain was not saved'));
          console.log(chalk.yellow(`   Step:        ${e.step}`));
          console.log(chalk.yellow(`   Cause:       ${e.cause}`));
          console.log(chalk.yellow(`   Consequence: ${e.consequence}`));
          console.log(chalk.gray(`   nginx running: ${e.nginxRunning ? 'yes' : 'no'}\n`));
          return;
        }
      }
    }
  }

  // Section 3: Proxy Behavior
  const proxy = await inquirer.prompt([
    { type: 'input', name: 'maxBodySize', message: 'Max body size:', default: '10m' },
    { type: 'number', name: 'readTimeout', message: 'Read timeout (s):', default: 60 },
    { type: 'number', name: 'connectTimeout', message: 'Connect timeout (s):', default: 10 },
    { type: 'confirm', name: 'proxyBuffers', message: 'Enable proxy buffering?', default: false },
  ]);

  // Section 4: Performance
  const perf = await inquirer.prompt([
    { type: 'confirm', name: 'gzip', message: 'Enable gzip?', default: true },
  ]);

  let performance = {
    ...DOMAIN_DEFAULTS.performance,
    maxBodySize: proxy.maxBodySize,
    readTimeout: proxy.readTimeout,
    connectTimeout: proxy.connectTimeout,
    proxyBuffers: proxy.proxyBuffers,
    gzip: perf.gzip,
  };

  // Section 5: Security
  const secAnswers = await inquirer.prompt([
    { type: 'confirm', name: 'rateLimit', message: 'Enable rate limiting?', default: false },
  ]);

  let security = { ...DOMAIN_DEFAULTS.security, rateLimit: secAnswers.rateLimit };

  if (secAnswers.rateLimit) {
    const rateDetails = await inquirer.prompt([
      { type: 'number', name: 'rateLimitRate', message: 'Requests/second:', default: 10 },
      { type: 'number', name: 'rateLimitBurst', message: 'Burst queue:', default: 20 },
    ]);
    security.rateLimitRate = rateDetails.rateLimitRate;
    security.rateLimitBurst = rateDetails.rateLimitBurst;
  }

  const secHeaders = await inquirer.prompt([
    { type: 'confirm', name: 'securityHeaders', message: 'Add security headers?', default: false },
    { type: 'confirm', name: 'custom404', message: 'Custom 404 page?', default: false },
    { type: 'confirm', name: 'custom50x', message: 'Custom 50x page?', default: false },
  ]);
  security = { ...security, ...secHeaders };

  // Section 6: Advanced (optional)
  const { configureAdvanced } = await inquirer.prompt([
    { type: 'confirm', name: 'configureAdvanced', message: 'Configure advanced options?', default: false },
  ]);

  let advanced = { ...DOMAIN_DEFAULTS.advanced };

  if (configureAdvanced) {
    const advDetails = await inquirer.prompt([
      { type: 'confirm', name: 'accessLog', message: 'Enable domain access log?', default: true },
      { type: 'editor', name: 'customLocations', message: 'Custom location blocks (nginx):', default: '' },
    ]);
    advanced = advDetails;
  }

  // Build domain object (D.10: stored cert paths are normalised to forward
  // slashes before saving; nginx itself still gets the generated config).
  const domain = normalizeDomainCertPaths(createDomain({
    name: basic.name,
    port: basic.port,
    backendHost: basic.backendHost,
    upstreamType: basic.upstreamType,
    www: basic.www,
    wildcard: basic.wildcard,
    behindCloudflare: basic.behindCloudflare ?? false,
    ssl,
    performance,
    security,
    advanced,
  }));

  // Generate conf and test through the shared core apply (same code path the
  // dashboard and the Hub use, including the Windows cert-path retry).
  const spinner = ora('Generating nginx config...').start();

  spinner.text = 'Writing and testing config...';
  let applied;
  try {
    applied = await writeConfWithTest(domain);
  } catch (error) {
    spinner.fail('Config test failed');
    console.log(chalk.red('\n' + (error?.message ?? String(error))));
    return;
  }

  const saved = await printApplyResult(applied, spinner, {
    okLabel: 'Domain added successfully',
    failedLabel: 'Config test failed',
  });
  if (!saved) return;

  // Save domain
  const domains = getDomains();
  domains.push(domain);
  saveDomains(domains);

  console.log(chalk.gray(` Config: ${domain.configFile}\n`));
}

// ─── Edit Domain ───────────────────────────────────────────────────────

async function editDomainAction() {
  const domains = getDomains();

  if (domains.length === 0) {
    console.log(chalk.yellow('\n No domains to edit.\n'));
    return;
  }

  const { selectedName } = await inquirer.prompt([
    {
      type: 'list',
      name: 'selectedName',
      message: 'Select domain to edit:',
      choices: domains.map(d => d.name),
    },
  ]);

  const existing = findDomain(selectedName);
  if (!existing) return;

  console.log(chalk.bold(`\n Editing: ${selectedName}\n`));

  // Prompt for each field with current value as default
  const updates = await inquirer.prompt([
    { type: 'input', name: 'backendHost', message: 'Backend host:', default: existing.backendHost || '127.0.0.1' },
    { type: 'number', name: 'port', message: 'Backend port:', default: existing.port },
    {
      type: 'list', name: 'upstreamType', message: 'Upstream type:', default: existing.upstreamType || 'http',
      choices: ['http', 'https', 'ws'],
    },
    { type: 'confirm', name: 'www', message: 'Include www?', default: existing.www || false },
    {
      type: 'confirm', name: 'behindCloudflare',
      message: 'Is this domain behind Cloudflare (trust CF-Connecting-IP)?',
      default: existing.behindCloudflare === true,
    },
    { type: 'confirm', name: 'sslEnabled', message: 'SSL enabled?', default: existing.ssl?.enabled || false },
  ]);

  const domain = normalizeDomainCertPaths({
    ...existing,
    backendHost: updates.backendHost,
    port: updates.port,
    upstreamType: updates.upstreamType,
    www: updates.www,
    behindCloudflare: updates.behindCloudflare === true,
    ssl: { ...(existing.ssl ?? {}), enabled: updates.sslEnabled },
    updatedAt: new Date().toISOString(),
  });

  // Regenerate config through the shared core apply. On failure the previous
  // config content is restored exactly, so a bad edit cannot leave a broken file.
  const spinner = ora('Regenerating config...').start();

  spinner.text = 'Writing and testing config...';
  let applied;
  try {
    applied = await writeConfWithTest(domain);
  } catch (error) {
    spinner.fail('Config test failed');
    console.log(chalk.red('\n' + (error?.message ?? String(error))));
    return;
  }

  const saved = await printApplyResult(applied, spinner, {
    okLabel: 'Domain updated successfully',
    failedLabel: 'Config test failed',
  });
  if (!saved) return;

  // Save
  const allDomains = getDomains();
  const idx = allDomains.findIndex(d => d.name === selectedName);
  allDomains[idx] = domain;
  saveDomains(allDomains);
}

// ─── Delete Domain ─────────────────────────────────────────────────────

async function deleteDomainAction() {
  const domains = getDomains();

  if (domains.length === 0) {
    console.log(chalk.yellow('\n No domains to delete.\n'));
    return;
  }

  const { selectedName, confirm } = await inquirer.prompt([
    {
      type: 'list',
      name: 'selectedName',
      message: 'Select domain to delete:',
      choices: domains.map(d => d.name),
    },
    {
      type: 'confirm',
      name: 'confirm',
      message: 'Are you sure?',
      default: false,
    },
  ]);

  if (!confirm) {
    console.log(chalk.gray('\n Cancelled.\n'));
    return;
  }

  const domain = findDomain(selectedName);
  if (!domain) return;

  // Delete through the shared apply pipeline: backup, remove, nginx -t,
  // reload (pending marker if nginx is stopped or the reload fails). No raw
  // unlink and no separate reload.
  let result;
  try {
    result = await silenceConsole(() => handleHubDomainCommand({ action: 'delete', name: selectedName }));
  } catch (error) {
    console.log(chalk.red(`\n Failed to delete the domain: ${error?.message ?? String(error)}\n`));
    return;
  }
  if (!result?.ok) {
    console.log(chalk.red(`\n ${result?.error ?? 'Failed to delete the domain.'}\n`));
    return;
  }
  const kind = classifyApply(result);
  if (kind === 'reload_failed') {
    console.log(chalk.red('\n ' + reloadFailureText(result)));
    for (const line of pendingLines(result?.pendingApply)) console.log(chalk.yellow(' ' + line));
    return;
  }
  if (kind === 'nginx_stopped') {
    console.log(chalk.green(`\n Domain "${selectedName}" deleted.`));
    console.log(chalk.yellow(' Saved; nginx is not running, it will use this when it starts.\n'));
    return;
  }
  console.log(chalk.green(`\n Domain "${selectedName}" deleted. Applied — nginx reloaded\n`));
}

// ─── Toggle Domain (Enable/Disable) ───────────────────────────────────────────

async function toggleDomainAction() {
  const domains = getDomains();

  if (domains.length === 0) {
    console.log(chalk.yellow('\n No domains configured.\n'));
    return;
  }

  const { selectedName } = await inquirer.prompt([{
    type: 'list',
    name: 'selectedName',
    message: 'Select domain to enable/disable:',
    choices: domains.map(d => {
      const status = d.enabled === false ? chalk.gray('[DISABLED]') : chalk.green('[active]');
      return { name: `${d.name} ${status}`, value: d.name };
    }),
  }]);

  const domain = findDomain(selectedName);
  if (!domain) return;

  const isEnabled = domain.enabled !== false;
  const action = isEnabled ? 'disable' : 'enable';

  const { confirmed } = await inquirer.prompt([{
    type: 'confirm',
    name: 'confirmed',
    message: `${action.charAt(0).toUpperCase() + action.slice(1)} "${selectedName}"?`,
    default: false,
  }]);

  if (!confirmed) {
    console.log(chalk.gray('\n Cancelled.\n'));
    return;
  }

  if (!domain.configFile) {
    console.log(chalk.red('\n No config file path stored for this domain.\n'));
    return;
  }

  const spinner = ora(`${action.charAt(0).toUpperCase() + action.slice(1)}ing domain...`).start();
  let result;
  try {
    result = await silenceConsole(() => handleHubDomainCommand({ action: 'toggle', name: selectedName }));
  } catch (error) {
    spinner.fail(`Failed to ${action} domain`);
    console.log(chalk.red(error.message ?? String(error)));
    return;
  }

  if (!result?.ok) {
    spinner.fail(`Failed to ${action} domain`);
    console.log(chalk.red('\n ' + (result?.error ?? `Could not ${action} the domain.`)));
    return;
  }

  const kind = classifyApply(result);
  if (kind === 'reload_failed') {
    spinner.fail('Reload failed');
    console.log(chalk.red('\n ' + reloadFailureText(result)));
    for (const line of pendingLines(result?.pendingApply)) console.log(chalk.yellow(' ' + line));
    return;
  }
  spinner.succeed(`Domain "${selectedName}" ${action}d`);
  if (kind === 'nginx_stopped') {
    console.log(chalk.yellow(' Saved; nginx is not running, it will use this when it starts.'));
    return;
  }
  console.log(chalk.green(' Applied — nginx reloaded'));
}

// ─── Main Menu (T026, T029-T033) ──────────────────────────────────────────────

export async function showDomainManager() {
  while (true) {
    page(['Domains']);

    const domains = getDomains();

    console.log(chalk.gray(' ' + '─'.repeat(40)));
    console.log(` ${chalk.blue(domains.length)} domain${domains.length !== 1 ? 's' : ''} configured`);
    console.log();

    const choices = [
      'List Domains',
      'Add Domain',
      'Edit Domain',
      'Enable / Disable Domain',
      'Delete Domain',
      new inquirer.Separator(),
      BACK,
    ];

    let choice;
    try {
      ({ choice } = await inquirer.prompt([{
        type: 'list',
        name: 'choice',
        message: 'Select an option:',
        choices,
      }]));
    } catch (err) {
      if (err.name === 'ExitPromptError') return;
      throw err;
    }

    switch (choice) {
      case 'List Domains':
        page(['Domains', 'List']);
        await listDomainsAction();
        break;
      case 'Add Domain':
        page(['Domains', 'Add']);
        await addDomainAction();
        break;
      case 'Edit Domain':
        page(['Domains', 'Edit']);
        await editDomainAction();
        break;
      case 'Enable / Disable Domain':
        page(['Domains', 'Enable / Disable']);
        await toggleDomainAction();
        break;
      case 'Delete Domain':
        page(['Domains', 'Delete']);
        await deleteDomainAction();
        break;
      case BACK:
        return;
    }

    if (choice !== BACK) {
      await pause();
    }
  }
}
