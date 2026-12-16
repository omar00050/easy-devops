/**
 * Part D.4 — settings vs nginx file mismatch detection.
 *
 * confStatusForDomain() adds matches / matchesSettings / diff: a managed file
 * that differs from the config built from the stored settings is out-of-step
 * with a unified diff; a matching file is ok; hand-edited and missing files
 * keep their own classification and are never reported as matching settings.
 *
 * No real nginx or real data directory is touched.
 *
 * Run with:  node e2e/run.mjs nginx-d4-mismatch
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
function check(label, passed, detail = '') {
  results.push({ label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const cfgMod = await import(srcUrl('core/config.js'));
  const apply = await import(srcUrl('core/nginx-apply.js'));

  const base = path.join(TEST_DATA_DIR, 'scratch', 'nginx-d4-mismatch');
  assertInsideTestDataDir(base, 'create the nginx-d4-mismatch scratch area');
  fs.mkdirSync(base, { recursive: true });

  const nginxDir = path.join(base, 'nginx');
  const sslDir = path.join(base, 'ssl');
  const confDir = gen.getConfDDir(nginxDir);
  fs.mkdirSync(confDir, { recursive: true });
  fs.mkdirSync(sslDir, { recursive: true });
  cfgMod.saveConfig({
    ...cfgMod.loadConfig(),
    nginxDir,
    sslDir,
    acmeChallengePort: 8089,
    deployHook: { enabled: false, port: 6445, bind: '127.0.0.1', domain: null },
  });

  const makeDomain = (name, overrides = {}) => ({
    ...gen.DOMAIN_DEFAULTS,
    name,
    port: 3000,
    ...overrides,
    ssl: { ...gen.DOMAIN_DEFAULTS.ssl, ...(overrides.ssl ?? {}) },
    performance: { ...gen.DOMAIN_DEFAULTS.performance, ...(overrides.performance ?? {}) },
    security: { ...gen.DOMAIN_DEFAULTS.security, ...(overrides.security ?? {}) },
    advanced: { ...gen.DOMAIN_DEFAULTS.advanced, ...(overrides.advanced ?? {}) },
  });
  const fileOf = (name) => path.join(confDir, `${name}.conf`);
  const managedText = (domain, options = {}) => gen.withManagedHeader(
    gen.buildConf(domain, nginxDir, sslDir, { acmeChallengePort: 8089, ...options }),
  );

  // ── 1. managed port-80-only file vs HTTPS settings -> out-of-step ───────────
  process.stdout.write('\n── 1. managed port-80-only file vs settings with SSL on\n');
  {
    const name = 'mismatch.example';
    const settings = makeDomain(name, {
      ssl: {
        enabled: true,
        redirect: true,
        certPath: 'C:/ssl/mismatch/fullchain.pem',
        keyPath: 'C:/ssl/mismatch/privkey.pem',
      },
    });
    const port80Only = makeDomain(name, { ssl: { enabled: false, redirect: false } });
    fs.writeFileSync(fileOf(name), managedText(port80Only), 'utf8');

    const verdict = apply.confStatusForDomain(settings);
    check('managed file differs from settings -> matches out-of-step, matchesSettings false',
      verdict.status === 'managed' && verdict.matches === 'out-of-step'
        && verdict.matchesSettings === false,
      JSON.stringify({ status: verdict.status, matches: verdict.matches, matchesSettings: verdict.matchesSettings }));
    check('the diff is non-empty and mentions ssl directives, the 443 listener and the redirect',
      typeof verdict.diff === 'string' && verdict.diff.length > 0
        && /ssl/i.test(verdict.diff)
        && /listen 443 ssl/i.test(verdict.diff)
        && /return 301 https:\/\//i.test(verdict.diff),
      verdict.diff?.split('\n').slice(0, 6).join(' | '));
  }

  // ── 2. matching managed file -> ok ──────────────────────────────────────────
  process.stdout.write('\n── 2. managed file matching settings\n');
  {
    const name = 'match.example';
    const settings = makeDomain(name, {
      ssl: {
        enabled: true,
        redirect: true,
        certPath: 'C:/ssl/match/fullchain.pem',
        keyPath: 'C:/ssl/match/privkey.pem',
      },
    });
    fs.writeFileSync(fileOf(name), managedText(settings), 'utf8');

    const verdict = apply.confStatusForDomain(settings);
    check('matching managed file reports status managed, matches ok, matchesSettings true, diff null',
      verdict.status === 'managed' && verdict.matches === 'ok'
        && verdict.matchesSettings === true && verdict.diff === null,
      JSON.stringify({ status: verdict.status, matches: verdict.matches, diff: verdict.diff }));
  }

  // ── 3. hand-edited file ─────────────────────────────────────────────────────
  process.stdout.write('\n── 3. hand-edited file\n');
  {
    const name = 'manual.example';
    const settings = makeDomain(name);
    const manual = '# my own server\nserver {\n listen 80;\n server_name manual.example;\n location / { return 200; }\n}\n';
    fs.writeFileSync(fileOf(name), manual, 'utf8');

    const verdict = apply.confStatusForDomain(settings);
    check('hand-edited file reports matches hand-edited, matchesSettings false, diff null',
      verdict.status === 'hand-edited' && verdict.matches === 'hand-edited'
        && verdict.matchesSettings === false && verdict.diff === null,
      JSON.stringify({ status: verdict.status, matches: verdict.matches }));
  }

  // ── 4. missing file ─────────────────────────────────────────────────────────
  process.stdout.write('\n── 4. missing file\n');
  {
    const settings = makeDomain('missing.example');
    const verdict = apply.confStatusForDomain(settings);
    check('missing file reports exists false, status missing, matches missing, matchesSettings false',
      verdict.exists === false && verdict.status === 'missing' && verdict.matches === 'missing'
        && verdict.matchesSettings === false && verdict.diff === null,
      JSON.stringify({ exists: verdict.exists, matches: verdict.matches }));
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(String(err.stack || err) + '\n');
  process.exit(1);
});
