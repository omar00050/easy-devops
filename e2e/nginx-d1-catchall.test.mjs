/**
 * Part D.1 — catch-all keeps the ACME challenge location and preflight
 * explains Cloudflare origin error codes (520/521/522/525).
 *
 * No real nginx, DNS, HTTP or TLS is used: nginx -t/reload are injected fakes
 * and the public/loopback probes are modelled in memory.
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';
import { TEST_DATA_DIR, assertInsideTestDataDir } from './lib/guard.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;

const results = [];
let group = '';
function setGroup(name) {
  group = name;
  process.stdout.write(`\n── ${name}\n`);
}
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', name);
  assertInsideTestDataDir(dir, `create the scratch dir ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function serverBlocks(conf) {
  return String(conf ?? '')
    .split(/\r?\n(?=server \{)/)
    .filter((block) => block.trim().startsWith('server {'));
}

function hasServerLevelReturn(block) {
  let depth = 0;
  const stripped = block.replace(/#[^\n]*/g, '');
  for (const raw of stripped.split(/\r?\n/)) {
    const line = raw.trim();
    if (depth === 1 && /^return\b/.test(line)) return true;
    for (const ch of line) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
    }
  }
  return false;
}

function parseLocations(block) {
  const locations = [];
  const source = block.replace(/#[^\n]*/g, '');
  const re = /location\s+(\^~\s+)?(\S+)\s*\{/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const open = source.indexOf('{', match.index);
    let depth = 0;
    let end = source.length;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    const body = source.slice(open + 1, end);
    const proxy = /proxy_pass\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(body);
    const ret = /\breturn\s+(\d+)\b/.exec(body);
    locations.push({
      prefix: match[2],
      isPrefixCaret: Boolean(match[1]),
      proxyPort: proxy ? Number(proxy[1]) : null,
      returnCode: ret ? Number(ret[1]) : null,
      body,
    });
  }
  return locations;
}

function modelBlocks(conf) {
  return serverBlocks(conf).map((block) => {
    const serverNames = [];
    for (const match of block.matchAll(/^\s*server_name\s+([^;]+);/gm)) {
      serverNames.push(...match[1].trim().split(/\s+/).filter(Boolean));
    }
    const ports = new Set();
    let isDefault = false;
    for (const match of block.matchAll(/^\s*listen\s+([^;]+);/gm)) {
      const tokens = match[1].trim().split(/\s+/).filter(Boolean);
      const spec = tokens[0] ?? '';
      let port = null;
      const v6 = spec.match(/^\[[^\]]+\](?::(\d+))?$/);
      if (v6) port = v6[1] ? Number(v6[1]) : 80;
      else if (/^\d+$/.test(spec)) port = Number(spec);
      else if (/:\d+$/.test(spec)) port = Number(spec.split(':').pop());
      else if (spec && !/^unix:/i.test(spec)) port = 80;
      if (port !== null) ports.add(port);
      if (tokens.slice(1).some((token) => token === 'default_server' || token === 'default')) isDefault = true;
    }
    return { block, serverNames, ports, isDefault, locations: parseLocations(block) };
  });
}

function selectServer(blocks, host, port) {
  const candidates = blocks.filter((block) => block.ports.has(port));
  const lowerHost = String(host).toLowerCase();
  const exact = candidates.find((block) => block.serverNames.some((n) => n.toLowerCase() === lowerHost));
  if (exact) return exact;
  const wildcard = candidates.find((block) => block.serverNames.some((n) => {
    const name = n.toLowerCase();
    return name.startsWith('*.') && lowerHost.endsWith(name.slice(1));
  }));
  if (wildcard) return wildcard;
  return candidates.find((block) => block.isDefault) ?? candidates[0] ?? null;
}

function selectLocation(block, requestPath) {
  if (!block) return null;
  const caret = block.locations.find((loc) => loc.isPrefixCaret && requestPath.startsWith(loc.prefix));
  if (caret) return caret;
  const plain = block.locations
    .filter((loc) => !loc.isPrefixCaret && requestPath.startsWith(loc.prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length);
  return plain[0] ?? null;
}

function makeDomain(gen, name, overrides = {}) {
  return {
    ...gen.DOMAIN_DEFAULTS,
    name,
    port: 3000,
    ...overrides,
    ssl: { ...gen.DOMAIN_DEFAULTS.ssl, ...(overrides.ssl ?? {}) },
    performance: { ...gen.DOMAIN_DEFAULTS.performance, ...(overrides.performance ?? {}) },
    security: { ...gen.DOMAIN_DEFAULTS.security, ...(overrides.security ?? {}) },
    advanced: { ...gen.DOMAIN_DEFAULTS.advanced, ...(overrides.advanced ?? {}) },
  };
}

function dnsMock({ a = ['10.0.0.5'], aaaa = [] } = {}) {
  const make = (values) => async () => values;
  return {
    resolve4: make(a),
    resolve6: make(aaaa),
    resolveAny: make(a.map((address) => ({ type: 'A', address }))),
  };
}

const CLOUDFLARE = {
  520: {
    message: (candidate) => `Cloudflare could not get a response from this server for ${candidate} (HTTP 520): the origin closed the connection before answering`,
    fix: "The catch-all returns 444 for an unknown name; this version's catch-all answers /.well-known/acme-challenge/. Check nginx is running and its catch-all config is current (ezz nginx reject-unknown on), then retry.",
  },
  521: {
    message: (candidate) => `Cloudflare reports this server refused the connection for ${candidate} (HTTP 521)`,
    fix: 'Make sure nginx is running and listening on port 80, then retry.',
  },
  522: {
    message: (candidate) => `Cloudflare reports a connection timeout to this server for ${candidate} (HTTP 522)`,
    fix: 'Check this server is reachable on port 80 from the internet and not blocked by a firewall, then retry.',
  },
  525: {
    message: (candidate) => `Cloudflare could not complete a TLS handshake with this server for ${candidate} (HTTP 525)`,
    fix: "The catch-all rejects TLS for unknown names (ssl_reject_handshake). Use the HTTP-01 challenge on port 80 — turn off Cloudflare 'Always Use HTTPS' while issuing — or add the domain's config first.",
  },
};

async function main() {
  const gen = await import(srcUrl('core/nginx-conf-generator.js'));
  const catchAll = await import(srcUrl('core/nginx-catchall.js'));
  const preflight = await import(srcUrl('core/ssl/preflight.js'));

  // ── 1. Catch-all config: challenge + location / return 444 ───────────────
  setGroup('1. Catch-all emits the challenge location and moves return 444 into location /');
  {
    const reject = gen.buildCatchAllConf({ rejectHandshake: true, logPath: '/var/log/nginx/unknown.log' });
    const blocks = serverBlocks(reject.conf);
    const b80 = blocks.find((block) => / listen 80 default_server;/.test(block));
    const b443 = blocks.find((block) => / listen 443 ssl default_server;/.test(block));

    for (const [label, block] of [['80', b80], ['443', b443]]) {
      check(`port ${label}: catch-all has the challenge location`,
        Boolean(block) && gen.hasChallengeLocation(block)
        && block.includes('proxy_pass http://127.0.0.1:8089;')
        && block.includes('proxy_set_header Host $host;'));
      check(`port ${label}: return 444 lives in location /, after the challenge`,
        Boolean(block)
        && /location \/ \{[\s\S]*?return 444;[\s\S]*?\}/.test(block)
        && block.indexOf('location ^~ /.well-known/acme-challenge/') < block.indexOf('location / {'));
      check(`port ${label}: no server-level return runs before locations`,
        Boolean(block) && !hasServerLevelReturn(block));
    }
    check('rejectHandshake keeps ssl_reject_handshake on and no certificate',
      Boolean(b443) && b443.includes('ssl_reject_handshake on;')
      && !b443.includes('ssl_certificate'));

    const selfSigned = gen.buildCatchAllConf({
      rejectHandshake: false,
      certPath: '/ssl/_easy-devops-catchall/cert.pem',
      keyPath: '/ssl/_easy-devops-catchall/key.pem',
      challengePort: 8090,
      ipv6: false,
    });
    const fallback443 = serverBlocks(selfSigned.conf)
      .find((block) => / listen 443 ssl default_server;/.test(block));
    check('self-signed 443 fallback also has the challenge location and location / 444',
      Boolean(fallback443)
      && fallback443.includes(gen.buildChallengeLocation(8090))
      && fallback443.includes('ssl_certificate /ssl/_easy-devops-catchall/cert.pem;')
      && !fallback443.includes('ssl_reject_handshake')
      && /location \/ \{[\s\S]*?return 444;[\s\S]*?\}/.test(fallback443)
      && !hasServerLevelReturn(fallback443));

    const domain = makeDomain(gen, 'managed.example.com', { ssl: { enabled: true, redirect: true } });
    const domainConf = gen.buildConf(domain, '/etc/nginx', '/etc/easy-devops/ssl', { acmeChallengePort: 8090 });
    const challenge = gen.buildChallengeLocation(8090);
    check('buildConf emits the byte-for-byte same challenge location body',
      domainConf.includes(challenge)
      && selfSigned.conf.split(challenge).length - 1 === 2,
      `domain=${domainConf.includes(challenge)}, catchall=${selfSigned.conf.split(challenge).length - 1}`);
  }

  // ── 2. enableCatchAll passes the configured challengePort ────────────────
  setGroup('2. enableCatchAll uses acmeChallengePort from config');
  {
    const root = scratch('d1-enable');
    const nginxDir = path.join(root, 'nginx');
    const sslDir = path.join(root, 'ssl');
    const dataDir = path.join(root, 'data');
    assertInsideTestDataDir(nginxDir, 'create nginx dir');
    fs.mkdirSync(gen.getConfDDir(nginxDir), { recursive: true });
    fs.mkdirSync(sslDir, { recursive: true });
    const config = { nginxDir, sslDir, rejectUnknownDomains: false, acmeChallengePort: 9191 };
    const result = await catchAll.enableCatchAll({
      deps: {
        config,
        dataDir,
        ipv6: false,
        version: 'nginx/1.20.0',
        test: async () => ({ success: true, output: 'syntax is ok' }),
        reload: async () => ({ success: true, output: '' }),
      },
    });
    const catchAllPath = path.join(gen.getConfDDir(nginxDir), gen.CATCHALL_FILENAME);
    const text = fs.existsSync(catchAllPath) ? fs.readFileSync(catchAllPath, 'utf8') : '';
    check('the written catch-all proxies the configured challenge port on 80 and 443',
      result.ok === true
      && text.split(gen.buildChallengeLocation(9191)).length - 1 === 2
      && text.includes('proxy_pass http://127.0.0.1:9191;'),
      JSON.stringify({ ok: result.ok, code: result.code }));
  }

  // ── 3. Server-selection model ─────────────────────────────────────────────
  setGroup('3. Server-selection model: configured domain, unknown host and challenge path');
  {
    const domain = makeDomain(gen, 'managed.example.com', { ssl: { enabled: true, redirect: true } });
    const domainConf = gen.buildConf(domain, '/etc/nginx', '/etc/easy-devops/ssl', { acmeChallengePort: 8089 });
    const catchAllConf = gen.buildCatchAllConf({ rejectHandshake: true, challengePort: 8089 }).conf;
    const blocks = modelBlocks(`${catchAllConf}\n${domainConf}`);

    for (const port of [80, 443]) {
      const domainBlock = selectServer(blocks, 'managed.example.com', port);
      check(`port ${port}: Host managed.example.com selects its own block`,
        Boolean(domainBlock) && domainBlock.serverNames.includes('managed.example.com')
        && !domainBlock.serverNames.includes('_'));
      const unknownBlock = selectServer(blocks, 'unknown.invalid', port);
      check(`port ${port}: Host unknown.invalid falls to the catch-all`,
        Boolean(unknownBlock) && unknownBlock.isDefault && unknownBlock.serverNames.includes('_'));
      check(`port ${port}: unknown Host / returns 444 via location /`,
        selectLocation(unknownBlock, '/')?.returnCode === 444);
      const challengeLoc = selectLocation(unknownBlock, '/.well-known/acme-challenge/token123');
      check(`port ${port}: unknown Host challenge path is proxied to the listener`,
        challengeLoc?.prefix === '/.well-known/acme-challenge/'
        && challengeLoc?.proxyPort === 8089,
        JSON.stringify(challengeLoc && { prefix: challengeLoc.prefix, port: challengeLoc.proxyPort }));
    }
  }

  // ── 4. Cloudflare 520/521/522/525 preflight results ───────────────────────
  setGroup('4. Preflight Cloudflare origin error codes');
  {
    for (const code of [520, 521, 522, 525]) {
      for (const okFlag of [false, true]) {
        for (const loopbackMode of ['refused', 'token']) {
          const candidate = `cf${code}-${okFlag ? 'ok' : 'err'}-${loopbackMode}.example.com`;
          const served = new Map();
          const outcome = await preflight.runPreflight(candidate, {
            deps: {
              ...dnsMock({ a: ['10.0.0.5'] }),
              localAddresses: ['10.0.0.5'],
              serveChallenge: async (_port, token, expected, fn) => {
                served.set(token, expected);
                return fn();
              },
              httpGet: async (url, opts = {}) => {
                const parsed = new URL(url);
                const token = parsed.pathname.split('/').pop();
                const expected = served.get(token) ?? '';
                const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === '::1'
                  || /127\.0\.0\.1|\[::1\]/.test(url);
                if (isLoopback) {
                  if (loopbackMode === 'token') {
                    return { ok: true, status: 200, body: expected, headers: {} };
                  }
                  return { ok: false, status: null, body: '', headers: {}, error: 'ECONNREFUSED' };
                }
                return {
                  ok: okFlag,
                  status: code,
                  body: '',
                  headers: {},
                  error: okFlag ? null : 'origin error',
                };
              },
            },
          });
          const httpResult = outcome.results.find((entry) => entry.id === `http:${candidate}`);
          const expected = CLOUDFLARE[code];
          const noGeneric = !/another server answers/.test(httpResult?.message ?? '');
          check(`${code} ok=${okFlag} loopback=${loopbackMode}: exact Cloudflare message and fix`,
            outcome.ok === false
            && httpResult?.status === 'fail'
            && httpResult?.message === expected.message(candidate)
            && httpResult?.fix === expected.fix
            && noGeneric,
            httpResult?.message ?? 'no http result');
        }
      }
    }

    {
      const candidate = 'token.example.com';
      const served = new Map();
      const outcome = await preflight.runPreflight(candidate, {
        deps: {
          ...dnsMock({ a: ['10.0.0.5'] }),
          localAddresses: ['10.0.0.5'],
          serveChallenge: async (_port, token, expected, fn) => {
            served.set(token, expected);
            return fn();
          },
          httpGet: async (url) => {
            const parsed = new URL(url);
            const token = parsed.pathname.split('/').pop();
            const expected = served.get(token) ?? '';
            return { ok: true, status: 200, body: expected, headers: {} };
          },
        },
      });
      const httpResult = outcome.results.find((entry) => entry.id === `http:${candidate}`);
      check('a token response still passes preflight',
        outcome.ok === true && httpResult?.status === 'ok'
        && /answers this server on port 80/.test(httpResult?.message ?? ''),
        httpResult?.message);
    }
  }

  // ── 5. Brand-new domain with the catch-all on reaches the token ───────────
  setGroup('5. First issuance for a new domain works with the catch-all on');
  {
    const root = scratch('d1-new-domain');
    const nginxDir = path.join(root, 'nginx');
    const confDir = gen.getConfDDir(nginxDir);
    assertInsideTestDataDir(confDir, 'create conf.d');
    fs.mkdirSync(confDir, { recursive: true });
    const catchAllPath = path.join(confDir, gen.CATCHALL_FILENAME);
    const built = gen.buildCatchAllConf({ rejectHandshake: true, challengePort: 8090 });
    fs.writeFileSync(catchAllPath, built.httpLevel ? `${built.httpLevel}\n${built.conf}` : built.conf, 'utf8');
    const blocks = modelBlocks(fs.readFileSync(catchAllPath, 'utf8'));

    const served = new Map();
    const candidate = 'brand-new.example.com';
    const outcome = await preflight.runPreflight(candidate, {
      challengePort: 8090,
      httpPort: 80,
      deps: {
        ...dnsMock({ a: ['10.0.0.5'] }),
        localAddresses: ['10.0.0.5'],
        serveChallenge: async (_port, token, expected, fn) => {
          served.set(token, expected);
          return fn();
        },
        httpGet: async (url, opts = {}) => {
          const parsed = new URL(url);
          const host = (opts.hostHeader || parsed.hostname).toLowerCase();
          const port = Number(parsed.port) || 80;
          const block = selectServer(blocks, host, port);
          const location = selectLocation(block, parsed.pathname);
          if (!location) return { ok: true, status: 404, body: '', headers: {} };
          if (location.proxyPort !== null) {
            const token = parsed.pathname.split('/').pop();
            const expected = served.get(token);
            if (location.proxyPort === 8090 && expected !== undefined) {
              return { ok: true, status: 200, body: expected, headers: {} };
            }
            return { ok: false, status: 502, body: '', headers: {}, error: 'listener refused' };
          }
          return { ok: true, status: location.returnCode ?? 404, body: '', headers: {} };
        },
      },
    });
    const httpResult = outcome.results.find((entry) => entry.id === `http:${candidate}`);
    check('the public probe for a brand-new domain reaches the challenge token through the catch-all',
      outcome.ok === true && httpResult?.status === 'ok'
      && /answers this server on port 80/.test(httpResult?.message ?? ''),
      JSON.stringify({ ok: outcome.ok, message: httpResult?.message }));
    check('the model routes a plain request for the new unknown host to 444',
      (() => {
        const block = selectServer(blocks, candidate, 80);
        return selectLocation(block, '/')?.returnCode === 444;
      })());
  }

  // ─── Summary ────────────────────────────────────────────────────────────────
  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
