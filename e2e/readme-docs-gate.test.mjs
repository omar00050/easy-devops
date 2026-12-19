/**
 * e2e/readme-docs-gate.test.mjs
 *
 * Release documentation gate:
 *   1. every ez.json example in README.md and the docs site pages/extracts
 *      from the same docs CodeBlocks is parsed with JSON.parse and validated
 *      through the real core/deploy/ezfile.js parseEzFile validator;
 *   2. the README main ez.json example is the same example the docs use;
 *   3. every `ezz ...` command in README.md (fenced blocks and inline code)
 *      exists in the CLI command registry with the actions and flags it uses.
 *
 * Read-only: only reads README.md, docs/ and src/. No real data, services or
 * child processes are touched. Run with: node e2e/run.mjs readme-docs-gate
 */

// MUST be the first static import (see e2e/run.mjs preflight).
import './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(name) { group = name; process.stdout.write(`\n-- ${name}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function fencedBlocks(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let fence = null;
  let lang = '';
  let body = [];
  for (const line of lines) {
    const m = /^[ \t]*(`{3,})([^`]*)$/.exec(line);
    if (!fence) {
      if (m) {
        fence = m[1];
        lang = m[2].trim().split(/\s+/)[0] ?? '';
        body = [];
      }
      continue;
    }
    if (m && m[1].length >= fence.length && !m[2].trim()) {
      blocks.push({ lang, text: body.join('\n') });
      fence = null;
      body = [];
      continue;
    }
    body.push(line);
  }
  return blocks;
}

function inlineCodeSpans(markdown) {
  const spans = [];
  let inFence = false;
  let fenceLen = 0;
  for (const line of String(markdown).replace(/\r\n?/g, '\n').split('\n')) {
    const f = /^[ \t]*(`{3,})([^`]*)$/.exec(line);
    if (f) {
      if (!inFence) { inFence = true; fenceLen = f[1].length; }
      else if (f[1].length >= fenceLen && !f[2].trim()) { inFence = false; fenceLen = 0; }
      continue;
    }
    if (inFence) continue;
    const re = /`([^`\n]+)`/g;
    let m;
    while ((m = re.exec(line)) !== null) spans.push(m[1]);
  }
  return spans;
}

function shellTokens(segment) {
  const tokens = [];
  let cur = '';
  let started = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      started = true;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === '#' && !started && (i === 0 || /\s/.test(segment[i - 1]))) break;
    if (c === '&' && segment[i + 1] === '&') {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      tokens.push('&&');
      i++;
      continue;
    }
    if (c === ';') {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      tokens.push(';');
      continue;
    }
    if (/\s/.test(c)) {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) tokens.push(cur);
  return tokens;
}

function commandSegments(text) {
  const all = shellTokens(text);
  const segments = [];
  let current = [];
  for (const token of all) {
    if (token === '&&' || token === ';') {
      if (current.length) segments.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) segments.push(current);
  return segments;
}

function extractReadmeEzzCommands(markdown) {
  const found = [];
  const candidates = [];
  for (const block of fencedBlocks(markdown)) {
    for (const line of block.text.split('\n')) candidates.push({ text: line, where: 'fenced' });
  }
  for (const span of inlineCodeSpans(markdown)) candidates.push({ text: span, where: 'inline' });
  for (const candidate of candidates) {
    for (const tokens of commandSegments(candidate.text)) {
      if (tokens.length === 0 || tokens[0] !== 'ezz') continue;
      if (tokens.length === 1) continue; // bare `ezz` mentions are not command examples
      found.push({ raw: tokens.join(' '), tokens, where: candidate.where });
    }
  }
  return found;
}

function parseEzzCommand(tokens, registry) {
  const { BOOLEAN_FLAGS, VALUE_FLAGS, GLOBAL_FLAGS, SHORT_FLAGS, COMMANDS, allowedFlags } = registry;
  const booleanSet = new Set(BOOLEAN_FLAGS);
  const valueSet = new Set(VALUE_FLAGS);
  const flags = [];
  const positionals = [];
  const problems = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (SHORT_FLAGS[token]) {
      flags.push({ name: SHORT_FLAGS[token], raw: token });
      continue;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      const name = eq === -1 ? body : body.slice(0, eq);
      if (valueSet.has(name)) {
        if (eq === -1) {
          const value = tokens[i + 1];
          if (value === undefined || value.startsWith('--')) {
            problems.push(`${token} is missing its value`);
          } else {
            i++;
          }
        }
        flags.push({ name, raw: token, valued: true });
      } else if (booleanSet.has(name)) {
        if (eq !== -1) problems.push(`${token} does not take a value`);
        flags.push({ name, raw: token });
      } else {
        problems.push(`unknown flag ${token}`);
        flags.push({ name, raw: token, unknown: true });
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      problems.push(`unknown option ${token}`);
      continue;
    }
    positionals.push(token);
  }
  if (problems.length > 0) return { ok: false, problems };

  if (positionals.length === 0) {
    const bad = flags.filter((f) => !GLOBAL_FLAGS.includes(f.name));
    if (bad.length > 0) {
      return { ok: false, problems: bad.map((f) => `${f.raw} is not a global flag for the interactive command`) };
    }
    return { ok: true, command: null, action: null, flags };
  }

  const command = positionals[0];
  const entry = COMMANDS[command];
  if (!entry) return { ok: false, problems: [`unknown command "${command}"`] };
  const action = entry.actions ? (positionals[1] ?? '') : '';
  if (entry.actions && action && !entry.actions.includes(action)) {
    return { ok: false, problems: [`unknown ${command} action "${action}"`] };
  }
  const allowed = allowedFlags(command, action);
  if (!allowed) {
    return { ok: false, problems: [`no flag set in the registry for "ezz ${command}${action ? ` ${action}` : ''}"`] };
  }
  const disallowed = flags.filter((f) => !allowed.has(f.name));
  if (disallowed.length > 0) {
    return {
      ok: false,
      problems: disallowed.map((f) => `${f.raw} is not allowed for "ezz ${command}${action ? ` ${action}` : ''}"`),
    };
  }
  return { ok: true, command, action: action || null, flags };
}

function walkTsx(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsx(full, out);
    else if (entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

function extractDocsEzJsonExamples() {
  const examples = [];
  const files = [
    ...walkTsx(path.join(ROOT, 'docs', 'app', 'docs')),
    ...walkTsx(path.join(ROOT, 'docs', 'components')),
  ];
  const re = /<CodeBlock\b([^>]*)>\{`([\s\S]*?)`\}<\/CodeBlock>/g;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = re.exec(text)) !== null) {
      const attrs = m[1];
      if (!/lang="json"/.test(attrs) || !/filename="ez\.json\b/.test(attrs)) continue;
      if (m[2].includes('${') || m[2].includes('\\`')) continue;
      examples.push({
        file: path.relative(ROOT, file).replace(/\\/g, '/'),
        text: m[2],
      });
    }
  }
  return examples;
}

async function main() {
  const ezfile = await import(srcUrl('core/deploy/ezfile.js'));
  const registry = await import(srcUrl('cli/commandRegistry.js'));
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

  setGroup('1. registry consistency');
  {
    const flagNames = new Set([...registry.BOOLEAN_FLAGS, ...registry.VALUE_FLAGS]);
    const missingFlags = [];
    for (const [command, entry] of Object.entries(registry.COMMANDS)) {
      for (const [action, flags] of Object.entries(entry.flags)) {
        for (const flag of flags) {
          if (!flagNames.has(flag)) missingFlags.push(`${command}/${action || '(default)'}: ${flag}`);
        }
      }
      if (entry.actions) {
        for (const action of entry.actions) {
          if (!entry.flags[action]) missingFlags.push(`${command}/${action}: missing flags entry`);
        }
      }
    }
    check('every registered command action and flag resolves in the CLI flag registry',
      missingFlags.length === 0, missingFlags.join(', '));
    const parser = fs.readFileSync(path.join(ROOT, 'src/cli/index.js'), 'utf8');
    check('the real CLI argument parser reads BOOLEAN_FLAGS/VALUE_FLAGS from the command registry',
      parser.includes("from './commandRegistry.js'")
      && parser.includes('new Set(BOOLEAN_FLAGS)')
      && parser.includes('new Set(VALUE_FLAGS)'));
    const wired = [
      'src/cli/commands/domains.js',
      'src/cli/commands/ssl.js',
      'src/cli/commands/nginx.js',
      'src/cli/commands/deploy.js',
      'src/cli/commands/processes.js',
      'src/cli/commands/notifications.js',
      'src/cli/commands/operator.js',
      'src/cli/commands/server.js',
      'src/cli/menus/service.js',
      'src/cli/menus/runtime.js',
      'src/cli/menus/hub.js',
      'src/cli/menus/dashboard.js',
    ];
    const unwired = wired.filter((rel) => !fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('COMMAND_ACTIONS'));
    check('every CLI command module uses COMMAND_ACTIONS from the registry', unwired.length === 0, unwired.join(', '));
  }

  setGroup('2. README and docs ez.json examples pass the real validator');
  {
    const readmeBlocks = fencedBlocks(readme).filter((b) => b.lang === 'json');
    check('README.md contains at least one JSON example', readmeBlocks.length >= 1, String(readmeBlocks.length));
    for (let i = 0; i < readmeBlocks.length; i++) {
      const text = readmeBlocks[i].text;
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      const validated = ezfile.parseEzFile(text);
      check(`README JSON block ${i + 1} parses and passes parseEzFile`,
        parsed !== null && validated.ok === true && validated.errors.length === 0,
        JSON.stringify({ parseJson: parsed !== null, errors: validated.errors }));
    }

    const docsExamples = extractDocsEzJsonExamples();
    check('docs contain ez.json CodeBlock examples to validate', docsExamples.length >= 3, String(docsExamples.length));
    for (let i = 0; i < docsExamples.length; i++) {
      const example = docsExamples[i];
      let parsed = null;
      try { parsed = JSON.parse(example.text); } catch { parsed = null; }
      const validated = ezfile.parseEzFile(example.text);
      check(`docs ez.json example ${i + 1} (${example.file}) parses and passes parseEzFile`,
        parsed !== null && validated.ok === true && validated.errors.length === 0,
        JSON.stringify({ parseJson: parsed !== null, errors: validated.errors }));
    }

    const readmeMain = readmeBlocks
      .map((b) => ({ text: b.text, parsed: ezfile.parseEzFile(b.text) }))
      .find((b) => b.parsed.ok === true && Array.isArray(b.parsed.value?.steps));
    check('README main ez.json example uses the current steps format (no legacy top-level commands)',
      Boolean(readmeMain)
      && !('install' in readmeMain.parsed.value)
      && !('build' in readmeMain.parsed.value)
      && !('migrate' in readmeMain.parsed.value),
      JSON.stringify(readmeMain?.parsed.value ?? null));

    const docsMain = docsExamples
      .map((e) => ({ ...e, parsed: ezfile.parseEzFile(e.text) }))
      .find((e) => e.parsed.ok === true && Array.isArray(e.parsed.value?.steps));
    check('README main ez.json example is copied from the docs main ez.json example',
      Boolean(readmeMain) && Boolean(docsMain)
      && readmeMain.text.trim() === docsMain.text.trim(),
      docsMain ? `docs ${docsMain.file}` : 'no docs steps example');
  }

  setGroup('3. every ezz command in README is in the command registry with its flags');
  {
    const commands = extractReadmeEzzCommands(readme);
    check('README.md contains ezz command examples', commands.length > 0, String(commands.length));
    const bad = [];
    const seen = new Set();
    for (const entry of commands) {
      const parsed = parseEzzCommand(entry.tokens, registry);
      seen.add(entry.raw);
      if (!parsed.ok) bad.push(`${entry.raw} (${parsed.problems.join('; ')})`);
    }
    check('every ezz command in README exists with its action and flags in the command registry',
      bad.length === 0, bad.join(' | '));
    check('README ezz command examples cover the essentials',
      commands.length >= 15 && seen.size >= 15,
      JSON.stringify({ occurrences: commands.length, unique: seen.size }));
  }

  setGroup('4. README links and docs code-block wrapping');
  {
    const links = [...readme.matchAll(/https:\/\/easy-devops\.devxor\.team\/docs\/([a-z0-9-]+)(?:#([a-z0-9-]+))?/gi)];
    const badLinks = [];
    for (const link of links) {
      const pageFile = path.join(ROOT, 'docs', 'app', 'docs', link[1], 'page.tsx');
      if (!fs.existsSync(pageFile)) {
        badLinks.push(link[0]);
        continue;
      }
      if (link[2]) {
        const pageText = fs.readFileSync(pageFile, 'utf8');
        if (!pageText.includes(`id="${link[2]}"`)) badLinks.push(link[0]);
      }
    }
    check('every docs-site link in README points to an existing docs page and heading',
      links.length >= 8 && badLinks.length === 0,
      JSON.stringify({ links: links.length, badLinks }));

    const codeBlock = fs.readFileSync(path.join(ROOT, 'docs', 'components', 'CodeBlock.tsx'), 'utf8');
    const globals = fs.readFileSync(path.join(ROOT, 'docs', 'app', 'globals.css'), 'utf8');
    check('docs CodeBlock wraps long lines anywhere and keeps a horizontal scroll container (never clips)',
      codeBlock.includes('docs-scroll')
      && codeBlock.includes('overflow-x-auto')
      && codeBlock.includes('wrapLongLines')
      && codeBlock.includes('whiteSpace: "pre-wrap"')
      && codeBlock.includes('overflowWrap: "anywhere"')
      && codeBlock.includes('wordBreak: "break-word"')
      && globals.includes('.doc-content .terminal-surface .docs-scroll')
      && globals.includes('overflow-wrap: anywhere'));
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'-'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label}${f.detail ? ` - ${f.detail}` : ''}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  process.stderr.write(String(e?.stack || e) + '\n');
  process.exit(1);
});
