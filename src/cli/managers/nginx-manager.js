/**
 * cli/managers/nginx-manager.js
 *
 * Nginx Manager — full control over nginx from the CLI.
 *
 * Exported functions:
 *   - showNginxManager() — interactive menu for managing nginx
 *
 * All shell calls go through core/shell.js (run / runLive).
 * Platform differences (Windows/Linux) are handled via isWindows guards.
 */

import chalk from 'chalk';
import inquirer from 'inquirer';
import ora from 'ora';
import { run, runInteractive, runInteractiveFile } from '../../core/shell.js';
import { loadConfig } from '../../core/config.js';
import * as nginxService from '../../core/nginx-service.js';
import { isWindows, nginxLogPath, powerShellLiteral } from '../../core/platform.js';
import { completeLogLines, readBoundedTailSync } from '../../core/service/logTail.js';
import { page, pause, BACK } from '../ui/page.js';
import path from 'path';

// ─── Helpers ────────────────────────────────────────────────────────────────

function readLogTail(file, lines) {
  try {
    return completeLogLines(readBoundedTailSync(file), lines).join('\n');
  } catch {
    return '';
  }
}

function normalizeActionResult(result, fallback) {
  const success = result?.success === true || result?.ok === true;
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const output = result?.output ?? '';
  let error = typeof result?.error === 'string' && result.error ? result.error : '';
  if (!error && !success) error = result?.message ?? output ?? fallback;
  if (result?.fix && typeof result.fix === 'string' && !String(error).includes(result.fix)) {
    error = error ? `${error}\n${result.fix}` : result.fix;
  }
  return {
    success,
    message: result?.message ?? (success ? fallback : (error || fallback)),
    output,
    error: error || (success ? '' : fallback),
    warnings,
  };
}

function printWarnings(warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) return;
  console.log(chalk.yellow(`\n nginx accepted the configuration with ${warnings.length} warning${warnings.length === 1 ? '' : 's'}:`));
  for (const warning of warnings) console.log(chalk.yellow(`   ${warning}`));
}

// ─── getNginxStatus ───────────────────────────────────────────────────────────

async function getNginxStatus(nginxDir) {
  const logPath = nginxLogPath(nginxDir, 'error');
  let status = { running: false, version: null, pid: null };
  try {
    status = await nginxService.getStatus();
  } catch {
    status = { running: false, version: null, pid: null };
  }
  let version = status?.version ?? null;
  if (typeof version === 'string') version = version.replace(/^nginx\//i, '');
  return { running: Boolean(status?.running), version, pid: status?.pid ?? null, nginxDir, logPath };
}

// ─── testConfig ───────────────────────────────────────────────────────────────

async function testConfig() {
  let result;
  try {
    result = await nginxService.test();
  } catch (error) {
    result = { ok: false, success: false, error: error?.message ?? String(error) };
  }
  const success = result?.success === true || result?.ok === true;
  const normalized = normalizeActionResult(result, 'Config test failed');
  return {
    success,
    output: normalized.output || (success ? '' : normalized.error),
    warnings: normalized.warnings,
  };
}

// ─── reloadNginx ──────────────────────────────────────────────────────────────

async function reloadNginx() {
  const spinner = ora('Reloading nginx…').start();
  let result;
  try {
    result = await nginxService.reload();
  } catch (error) {
    result = { ok: false, success: false, error: error?.message ?? String(error) };
  }
  const normalized = normalizeActionResult(result, 'Reload failed');

  if (normalized.success) {
    spinner.succeed('nginx reloaded successfully');
    printWarnings(normalized.warnings);
  } else {
    spinner.fail('Reload failed');
    console.log(chalk.red('\n' + (normalized.error || normalized.output || 'Reload failed')));
  }
  return normalized;
}

// ─── restartNginx ─────────────────────────────────────────────────────────────

async function restartNginx() {
  const spinner = ora('Restarting nginx…').start();
  let result;
  try {
    result = await nginxService.restart();
  } catch (error) {
    result = { ok: false, success: false, error: error?.message ?? String(error) };
  }
  const normalized = normalizeActionResult(result, 'Restart failed');

  if (normalized.success) {
    spinner.succeed('nginx restarted successfully');
    printWarnings(normalized.warnings);
  } else {
    spinner.fail('Restart failed');
    console.log(chalk.red('\n' + (normalized.error || normalized.output || 'Restart failed')));
  }
  return normalized;
}

// ─── viewErrorLog ─────────────────────────────────────────────────────────────

async function viewErrorLog(logPath) {
  const output = readLogTail(logPath, 50);
  if (output) {
    console.log('\n' + output);
  } else {
    console.log(chalk.yellow('\n  No errors logged yet (log file not found or empty)\n'));
  }
}

// ─── startNginx ───────────────────────────────────────────────────────────────

async function startNginx() {
  const spinner = ora('Starting nginx…').start();
  let result;
  try {
    result = await nginxService.start();
  } catch (error) {
    result = { ok: false, success: false, error: error?.message ?? String(error) };
  }
  const normalized = normalizeActionResult(result, 'nginx did not start');
  if (normalized.success) {
    spinner.succeed('nginx started successfully');
    printWarnings(normalized.warnings);
  } else {
    spinner.fail('Start failed');
    console.log(chalk.red('\n' + (normalized.error || normalized.output || 'nginx did not start')));
  }
  return normalized;
}

// ─── stopNginx ────────────────────────────────────────────────────────────────

async function stopNginx() {
  const spinner = ora('Stopping nginx…').start();
  let result;
  try {
    result = await nginxService.stop();
  } catch (error) {
    result = { ok: false, success: false, error: error?.message ?? String(error) };
  }
  const normalized = normalizeActionResult(result, 'Stop failed');
  if (normalized.success) {
    spinner.succeed('nginx stopped');
    printWarnings(normalized.warnings);
  } else {
    spinner.fail('Stop failed');
    console.log(chalk.red('\n' + (normalized.error || normalized.output || 'Stop failed')));
  }
  return normalized;
}

// ─── installNginx ─────────────────────────────────────────────────────────────

async function installNginx() {
  if (!isWindows) {
    const spinner = ora('Installing nginx…').start();
    // `apt-get update` first: a fresh server (or a container image) has empty
    // package lists, and `install` alone fails with "Unable to locate package
    // nginx" (measured on a fresh Debian 13, 1.4.20).
    const result = await runInteractive('sudo apt-get update && sudo apt-get install -y nginx');
    if (!result.success) {
      spinner.fail('Installation failed');
      console.log(chalk.gray('\n  Install it by hand, then come back here: sudo apt-get update && sudo apt-get install -y nginx'));
      console.log(chalk.gray('  Other distributions: https://nginx.org/en/docs/install.html\n'));
      return { success: false, message: 'Installation failed', output: '' };
    }
    spinner.succeed('nginx installed successfully');

    const { nginxDir } = loadConfig();
    const confDPath = path.join(nginxDir, 'conf.d');
    const acmePath = path.join(nginxDir, 'html', '.well-known', 'acme-challenge');

    // Create conf.d directory for domain config files
    const confSpinner = ora(`Creating ${confDPath}…`).start();
    const confResult = await runInteractiveFile('sudo', ['mkdir', '-p', '--', confDPath]);
    if (confResult.success) {
      confSpinner.succeed(`Created ${confDPath}`);
    } else {
      confSpinner.warn(`Could not create ${confDPath} — run manually: sudo mkdir -p ${confDPath}`);
    }

    // Create html/.well-known/acme-challenge directory for SSL certificate verification
    const acmeSpinner = ora(`Creating ${acmePath}…`).start();
    const acmeResult = await runInteractiveFile('sudo', ['mkdir', '-p', '--', acmePath]);
    if (acmeResult.success) {
      await runInteractiveFile('sudo', ['touch', '--', path.join(acmePath, '.keep')]);
      acmeSpinner.succeed(`Created ${acmePath}`);
    } else {
      acmeSpinner.warn(`Could not create ${acmePath} — run manually: sudo mkdir -p ${acmePath}`);
    }

    return { success: true, message: 'nginx installed successfully', output: '' };
  }

  // ── Windows ──────────────────────────────────────────────────────────────────
  const spinner = ora('Checking for winget…').start();
  //! Winget is not reliably available on all Windows versions (missing from Windows Server, and some users report it missing on Windows 10 desktop), so we'll skip it for now and go straight to the direct download method. We can revisit this in the future if winget becomes more ubiquitous.

  // Try winget first (available on Windows 10/11 desktop; not on Windows Server by default)
  // const wingetCheck = await run('where.exe winget 2>$null');
  // const hasWinget = wingetCheck.success && wingetCheck.stdout.trim().length > 0;

  // if (hasWinget) {
  //   spinner.text = 'Installing nginx via winget…';
  //   const result = await run(
  //     'winget install -e --id Nginx.Nginx --accept-package-agreements --accept-source-agreements',
  //     { timeout: 120000 },
  //   );
  //   if (result.success) {
  //     spinner.succeed('nginx installed successfully');
  //     return { success: true, message: 'nginx installed successfully', output: result.stdout };
  //   }
  //   spinner.fail('winget install failed');
  //   console.log(chalk.red(result.stderr || result.stdout));
  //   console.log(chalk.gray('\n  Manual instructions: https://nginx.org/en/docs/install.html\n'));
  //   return { success: false, message: 'Installation failed', output: result.stderr || result.stdout };
  // }

  // ── Fallback: direct download from nginx.org ─────────────────────────────────
  spinner.text = 'Fetching latest nginx version…';

  // Try to resolve the current stable version; fall back to a known-good release
  const FALLBACK_VERSION = '1.29.6';
  let nginxVersion = FALLBACK_VERSION;

  const fetchVersionResult = await run(
    `try { $p=(Invoke-WebRequest -Uri 'https://nginx.org/en/download.html' -UseBasicParsing -TimeoutSec 15).Content; if($p -match 'nginx-(\\d+\\.\\d+\\.\\d+)\\.zip'){$Matches[1]}else{''} } catch { '' }`,
    { timeout: 20000 },
  );
  const fetched = (fetchVersionResult.stdout || '').trim();
  if (/^\d+\.\d+\.\d+$/.test(fetched)) nginxVersion = fetched;

  const { nginxDir } = loadConfig();
  const zipUrl = `https://nginx.org/download/nginx-${nginxVersion}.zip`;
  const nginxDirLiteral = powerShellLiteral(nginxDir);

  spinner.text = `Downloading nginx ${nginxVersion}…`;

  const downloadResult = await run(
    `$t = $env:TEMP; if (-not $t) { $t = [IO.Path]::GetTempPath() }; $ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri ${powerShellLiteral(zipUrl)} -OutFile (Join-Path $t 'nginx-${nginxVersion}.zip') -UseBasicParsing -TimeoutSec 120`,
    { timeout: 130000 },
  );

  if (!downloadResult.success) {
    spinner.fail('Download failed');
    console.log(chalk.red(downloadResult.stderr || downloadResult.stdout));
    console.log(chalk.gray(`\n  Download nginx manually from: https://nginx.org/en/download.html\n`));
    return { success: false, message: 'Download failed', output: downloadResult.stderr || downloadResult.stdout };
  }

  spinner.text = 'Extracting nginx…';

  const extractResult = await run(
    `$t = $env:TEMP; if (-not $t) { $t = [IO.Path]::GetTempPath() }; $ProgressPreference='SilentlyContinue'; $tmp = Join-Path $t 'nginx-extract-${nginxVersion}'; if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }; Expand-Archive -Path (Join-Path $t 'nginx-${nginxVersion}.zip') -DestinationPath $tmp -Force; $src = Join-Path $tmp 'nginx-${nginxVersion}'; if (-not (Test-Path ${nginxDirLiteral})) { New-Item -ItemType Directory -Force ${nginxDirLiteral} | Out-Null }; Copy-Item -Path (Join-Path $src '*') -Destination ${nginxDirLiteral} -Recurse -Force; Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue; Remove-Item -Force (Join-Path $t 'nginx-${nginxVersion}.zip') -ErrorAction SilentlyContinue`,
    { timeout: 60000 },
  );

  if (!extractResult.success) {
    spinner.fail('Extraction failed');
    console.log(chalk.red(extractResult.stderr || extractResult.stdout));
    return { success: false, message: 'Extraction failed', output: extractResult.stderr || extractResult.stdout };
  }

  // Verify nginx.exe is present
  const verifyResult = await run(`Test-Path ${powerShellLiteral(`${nginxDir}\\nginx.exe`)}`);
  if (!verifyResult.success || !verifyResult.stdout.trim().toLowerCase().includes('true')) {
    spinner.fail(`nginx.exe not found in ${nginxDir} after extraction`);
    return { success: false, message: 'nginx.exe not found after extraction' };
  }

  // Create conf/conf.d directory for domain config files
  await import('fs/promises').then(fs => fs.mkdir(path.join(nginxDir, 'conf', 'conf.d'), { recursive: true }));

  // Create html/.well-known/acme-challenge directory for SSL certificate verification
  await import('fs/promises').then(fs => fs.mkdir(path.join(nginxDir, 'html', '.well-known', 'acme-challenge'), { recursive: true }));
  await import('fs/promises').then(fs => fs.writeFile(path.join(nginxDir, 'html', '.well-known', 'acme-challenge', '.keep'), ''));

  spinner.succeed(`nginx ${nginxVersion} installed to ${nginxDir}`);
  return { success: true, message: `nginx ${nginxVersion} installed successfully`, output: '' };
}

// ─── showNginxManager ─────────────────────────────────────────────────────────

export async function showNginxManager() {
  while (true) {
    page(['Nginx']);

    const { nginxDir } = loadConfig();
    const status = await getNginxStatus(nginxDir);

    console.log(chalk.gray('  ' + '─'.repeat(40)));

    if (status.version) {
      const statusIcon = status.running ? chalk.green('✅ Running') : chalk.red('❌ Stopped');
      console.log(`  ${statusIcon}  |  v${status.version}  |  ${status.nginxDir}`);
    } else {
      console.log(`  ${chalk.yellow('⚠ Not installed')}`);
    }
    console.log();

    const choices = [];

    if (status.running) {
      // nginx is running — offer reload, restart, stop
      choices.push('Reload nginx', 'Restart nginx', 'Stop nginx', new inquirer.Separator());
      choices.push('Test config', 'View error log', new inquirer.Separator());
    } else if (status.version) {
      // nginx is installed but stopped — offer start
      choices.push('Start nginx', new inquirer.Separator());
      choices.push('Test config', 'View error log', new inquirer.Separator());
    } else {
      // nginx not found — offer install
      choices.push('Install nginx', new inquirer.Separator());
    }

    choices.push(BACK);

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
      case 'Reload nginx':
        page(['Nginx', 'Reload']);
        await reloadNginx(status.nginxExe, status.nginxDir);
        break;
      case 'Restart nginx':
        page(['Nginx', 'Restart']);
        await restartNginx(status.nginxExe, status.nginxDir);
        break;
      case 'Start nginx':
        page(['Nginx', 'Start']);
        await startNginx(status.nginxExe, status.nginxDir);
        break;
      case 'Stop nginx':
        page(['Nginx', 'Stop']);
        await stopNginx(status.nginxDir);
        break;
      case 'Test config': {
        page(['Nginx', 'Test config']);
        const result = await testConfig(status.nginxExe, status.nginxDir);
        console.log(
          '\n  Config test: ' +
          (result.success ? chalk.green('✓ OK') : chalk.red('✗ Failed')) +
          '\n',
        );
        if (result.output) console.log(chalk.gray(result.output) + '\n');
        printWarnings(result.warnings);
        break;
      }
      case 'View error log':
        page(['Nginx', 'Error log']);
        await viewErrorLog(status.logPath);
        break;
      case 'Install nginx':
        page(['Nginx', 'Install']);
        await installNginx();
        break;
      case BACK:
        return;
    }

    if (choice !== BACK) {
      await pause();
    }
  }
}
