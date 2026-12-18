/**
 * End-to-end tests for choosing which dashboard UI the server serves.
 *
 * Run with:  npm run test:e2e -- dashboard-ui
 *
 * What this exists to prevent coming back:
 *
 *   The default was inverted: the built React UI in dist/ui is now served by
 *   default, with the classic EJS page kept only as a temporary fallback
 *   behind `--classic-ui` or the `dashboardUi: "classic"` setting. Nothing
 *   here proves on its own that the default actually flipped, that the flag
 *   or the setting can still reach the classic page, that a deep link still
 *   resolves to the React index.html, that a missing build falls back to
 *   classic instead of leaving the dashboard unreachable, that the old
 *   `--new-ui` flag is a harmless no-op, or that neither UI quietly relaxed
 *   any API protection. Serving static files from the same Express app is
 *   exactly the kind of change that can widen an attack surface by accident,
 *   so every registered /api route is checked again here.
 *
 *   Two later regressions are pinned too: a UI installed under a path with a
 *   dot segment (a global Bun install lives in ~/.bun) used to 404 because
 *   send() treats every dot-prefixed path segment as a dotfile, and a build
 *   that vanished after startup used to surface Express's stack trace in the
 *   browser instead of falling back to the classic page.
 *
 *   Caching is pinned as well: only content-hashed build assets may be
 *   `immutable`; index.html and any other file in the build must be
 *   revalidated, or a rebuilt bundle keeps being served from cache.
 *
 * Safety: free ports and temporary EASY_DEVOPS_DATA_DIRs, one per scenario.
 * The React build is a fixture in the temp directory, pointed at with
 * EASY_DEVOPS_UI_DIST, so the suite does not depend on (or touch) dist/ui.
 */

// MUST be the first import: ESM evaluates the static import graph before any
// line of this file runs. See e2e/lib/guard.mjs and e2e/run.mjs.
import './lib/guard.mjs';

import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { issueSetupCode } from './lib/firstRun.mjs';
import { once } from 'events';
import { fileURLToPath, pathToFileURL } from 'url';
// Allowed static import: e2e/lib/ reaches src/ only through dynamic imports,
// which is what readRegisteredRoutes() does when it is called.
import { readRegisteredRoutes } from './lib/api-contract-check.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.js');

/** Throwaway, for a throwaway install in a temp directory. */
const PASSWORD = 'ui-flag-test-password';

/** A string that can only come from the fixture build, never from EJS. */
const NEW_UI_MARKER = 'EZ_NEW_UI_FIXTURE';
/** Stable markers of the classic EJS page. */
const CLASSIC_MARKERS = ['v-cloak', '/js/app.js'];
/**
 * A build asset name shaped like Vite's output: a content hash in the name is
 * what makes a one-year cache safe, so the fixture has to carry one.
 */
const HASHED_ASSET = '/assets/fixture-D3adB33f.js';

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n── ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed, detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ez-ui-'));
const procs = [];
let DASH = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * Starts a process and keeps its output, so a warning printed at startup can
 * be asserted rather than assumed.
 */
function start(label, args, env) {
  const entry = { label, p: null, out: '' };
  const p = spawn(process.execPath, args, {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  entry.p = p;
  procs.push(entry);
  const collect = (d) => { entry.out += String(d); };
  p.stdout.on('data', collect);
  p.stderr.on('data', collect);
  return entry;
}

function outputOf(label) {
  return procs.filter((e) => e.label === label).map((e) => e.out).join('\n');
}

async function stopAll() {
  for (const { p } of procs) {
    if (p.exitCode !== null) continue;
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        p.kill('SIGTERM');
      }
    } catch { /* already gone */ }
    await Promise.race([once(p, 'exit'), new Promise((r) => setTimeout(r, 4000))]);
  }
  procs.length = 0;
}

async function waitFor(url, label, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${label} did not come up at ${url}\n${outputOf(label).slice(-800)}`);
}

/**
 * One HTTP call. The cookie is explicit so a test can stay anonymous even
 * after another check has signed in.
 */
async function req(method, pathname, { body, cookie, noHeader, headers } = {}) {
  const res = await fetch(`${DASH}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(noHeader ? {} : { 'X-EZ-Request': '1' }),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html or empty */ }
  const setCookie = res.headers.get('set-cookie');
  return {
    status: res.status,
    text,
    body: json,
    contentType: res.headers.get('content-type') ?? '',
    cacheControl: res.headers.get('cache-control') ?? '',
    cookie: setCookie ? setCookie.split(';')[0] : null,
  };
}

/**
 * A request with full control over headers, including Host. fetch() silently
 * drops a Host override, so node:http does it. Copied in spirit from the
 * dashboard-auth suite: the Host rule cannot be tested through fetch().
 */
function rawReq(method, pathname, { targetPort, host, origin, cookie, header = true } = {}) {
  return new Promise((resolve) => {
    const headers = { 'Content-Type': 'application/json' };
    if (host !== undefined) headers.Host = host;
    if (origin !== undefined) headers.Origin = origin;
    if (cookie) headers.Cookie = cookie;
    if (header) headers['X-EZ-Request'] = '1';

    const request = http.request(
      { host: '127.0.0.1', port: targetPort, path: pathname, method, headers, timeout: 10_000 },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    request.on('timeout', () => { request.destroy(); resolve({ status: null, body: null }); });
    request.on('error', (err) => resolve({ status: null, body: null, error: err.message }));
    request.end();
  });
}

/** A fresh data directory for one scenario, plus an empty legacy DB file. */
function freshDataDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  // A pre-created 0-byte file so db.js's legacy migration — which RENAMES
  // data/easy-devops.sqlite — can never run against the real installation.
  fs.writeFileSync(path.join(dir, 'easy-devops.sqlite'), '');
  return dir;
}

/** The env a dashboard child needs: isolated data, chosen port, chosen build. */
function serverEnv(dataDir, port, { uiDist, classicUi } = {}) {
  return {
    ...process.env,
    EASY_DEVOPS_DATA_DIR: dataDir,
    DASHBOARD_PORT: String(port),
    ...(uiDist ? { EASY_DEVOPS_UI_DIST: uiDist } : {}),
    ...(classicUi ? { EASY_DEVOPS_CLASSIC_UI: '1' } : {}),
  };
}

function looksClassic(r) {
  return r.status === 200 && CLASSIC_MARKERS.every((m) => r.text.includes(m)) &&
    !r.text.includes(NEW_UI_MARKER);
}

function looksNew(r) {
  return r.status === 200 && r.text.includes(NEW_UI_MARKER) && r.text.includes(HASHED_ASSET);
}

async function main() {
  // ── Fixtures ──────────────────────────────────────────────────────────────
  const fixtureDist = path.join(tmpRoot, 'dist-fixture');
  fs.mkdirSync(path.join(fixtureDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(fixtureDist, 'assets', 'fixture-D3adB33f.js'),
    'window.__ezFixture = true;\n');
  // Deliberately unhashed: a file copied into assets/ keeps its name across
  // releases, so it must not inherit the hashed-asset cache policy.
  fs.writeFileSync(path.join(fixtureDist, 'assets', 'theme.css'), 'body{margin:0}\n');
  fs.writeFileSync(path.join(fixtureDist, 'index.html'), [
    '<!doctype html>',
    '<html><head><title>Easy DevOps</title>',
    `<script type="module" src="${HASHED_ASSET}"></script></head>`,
    `<body><div id="root">${NEW_UI_MARKER}</div></body></html>`,
  ].join('\n'));
  const missingDist = path.join(tmpRoot, 'dist-missing');

  process.stdout.write(`\ntemp ${tmpRoot}\nfixture ${fixtureDist}\n`);

  // ── (1) The built React UI is the default ────────────────────────────────
  setGroup('(1) the new UI is the default');

  const dir2 = freshDataDir('default');
  const port2 = await freePort();
  DASH = `http://localhost:${port2}`;

  // --dev is included so the default is proven to combine with it. The
  // runner's EASY_DEVOPS_DATA_DIR is already set, so --dev cannot redirect it.
  start('default', [CLI, '--dev', '--dash'],
    serverEnv(dir2, port2, { uiDist: fixtureDist }));
  await waitFor(DASH, 'default');

  const newRoot = await req('GET', '/');
  check('GET / serves the built UI, with no flag and no setting', looksNew(newRoot),
    `status ${newRoot.status}`);
  check('the new page is not the classic one', !newRoot.text.includes('/js/app.js'));
  check('index.html is served with no-cache', /no-cache/.test(newRoot.cacheControl),
    newRoot.cacheControl);

  const asset = await req('GET', HASHED_ASSET);
  check('static assets from the build are public (no session)',
    asset.status === 200 && asset.text.includes('__ezFixture'), `status ${asset.status}`);
  check('hashed assets are cached as immutable',
    /public, max-age=31536000, immutable/.test(asset.cacheControl),
    asset.cacheControl);

  // ── (1b) Caching follows the content hash, not the directory ─────────────
  setGroup('(1b) only content-hashed build assets are immutable');

  const plainAsset = await req('GET', '/assets/theme.css');
  check('an unhashed asset in assets/ is served', plainAsset.status === 200,
    `status ${plainAsset.status}`);
  check('but it is not cached for a year',
    !/immutable/.test(plainAsset.cacheControl) && !/max-age=31536000/.test(plainAsset.cacheControl),
    plainAsset.cacheControl);
  check('an unhashed asset is revalidated instead',
    /no-cache/.test(plainAsset.cacheControl), plainAsset.cacheControl);

  const directIndex = await req('GET', '/index.html');
  check('index.html requested by name is not cached',
    /no-cache/.test(directIndex.cacheControl) && !/immutable/.test(directIndex.cacheControl),
    directIndex.cacheControl);

  check('startup says which UI is served, with no reason suffix',
    outputOf('default').includes(`Dashboard UI: new (${fixtureDist})`),
    outputOf('default').trim().slice(-160));

  // ── (2) --classic-ui serves the fallback even when the build exists ──────
  setGroup('(2) --classic-ui serves the classic page even with dashboardUi: new');

  const dir1 = freshDataDir('classic-flag');
  const port1 = await freePort();
  DASH = `http://localhost:${port1}`;

  start('classic-flag', [CLI, '--dash', '--classic-ui'],
    serverEnv(dir1, port1, { uiDist: fixtureDist, classicUi: true }));
  await waitFor(DASH, 'classic-flag');

  const classicRoot = await req('GET', '/');
  check('GET / serves the classic EJS page', looksClassic(classicRoot),
    `status ${classicRoot.status}`);
  check('the classic page is not the fixture build', !classicRoot.text.includes(NEW_UI_MARKER));

  const classicDeep = await req('GET', '/domains/example.com');
  check('an unknown path still renders the classic page', looksClassic(classicDeep),
    `status ${classicDeep.status}`);

  check('startup says which UI is served',
    /Dashboard UI: classic \(EJS\)/.test(outputOf('classic-flag')),
    outputOf('classic-flag').trim().slice(-120));
  check('startup explains the flag asked for it',
    outputOf('classic-flag').includes('Serving the classic dashboard (requested by --classic-ui).'),
    outputOf('classic-flag').trim().slice(-280));
  check('startup calls it a temporary fallback',
    outputOf('classic-flag').includes(
      'It is a temporary fallback and will be removed in a future release.'
    ));

  await stopAll();

  // Restore the default server for the deep-link and API sections below.
  DASH = `http://localhost:${port2}`;
  start('default', [CLI, '--dash'], serverEnv(dir2, port2, { uiDist: fixtureDist }));
  await waitFor(DASH, 'default');

  // ── (3) SPA fallback ─────────────────────────────────────────────────────
  setGroup('(3) a deep link falls back to index.html');

  const deepLink = await req('GET', '/domains/example.com?tab=ssl');
  check('a deep link returns index.html, not a 404', deepLink.status === 200,
    `status ${deepLink.status}`);
  check('the deep link body is the app shell', deepLink.text.includes(NEW_UI_MARKER));
  check('it is served as HTML', deepLink.contentType.includes('text/html'),
    deepLink.contentType);
  check('the fallback is not cached', /no-cache/.test(deepLink.cacheControl),
    deepLink.cacheControl);

  // ── (4) API and security are unchanged under the new UI ──────────────────
  setGroup('(4) the API is protected exactly as before with the new UI on');

  const authCheck = await req('GET', '/api/auth');
  check('the public session check still answers JSON, not the app shell',
    authCheck.status === 200 && authCheck.body?.authenticated === false &&
    authCheck.contentType.includes('application/json'),
    `status ${authCheck.status}, ${authCheck.contentType}`);

  const anonApi = await req('GET', '/api/domains');
  check('an API route without a session is still 401', anonApi.status === 401,
    `status ${anonApi.status}`);
  check('the 401 is JSON, not index.html',
    anonApi.contentType.includes('application/json'), anonApi.contentType);

  const noHeader = await req('POST', '/api/settings', { noHeader: true, body: {} });
  check('a write without X-EZ-Request is still 403',
    noHeader.status === 403 && noHeader.body?.reason === 'missing_request_header',
    `status ${noHeader.status}, ${noHeader.body?.reason}`);

  // Sign in and set the bind to loopback so the Host rule is the strict one
  // regardless of the platform default.
  // First-run setup needs the one-time code the server printed (see
  // core/setupCode.js). Issued here against this scenario's own data
  // directory, which is what `ezz dashboard setup-code` does.
  const setupCode = await issueSetupCode({ dataDir: dir2 });
  const setup = await req('POST', '/api/setup', { body: { password: PASSWORD, setupCode } });
  check('setup works through the new UI', setup.status === 200 &&
    Boolean(setup.cookie), `status ${setup.status}`);
  const session = setup.cookie;

  const toLoopback = await req('POST', '/api/settings', {
    cookie: session, body: { dashboardBindAddress: '127.0.0.1' },
  });
  check('the bind can be set to loopback', toLoopback.status === 200,
    `status ${toLoopback.status}`);

  const badHost = await rawReq('GET', '/api/domains', {
    targetPort: port2, cookie: session, host: 'evil.example.com:' + port2,
  });
  check('a rebinding Host is still refused under the new UI',
    badHost.status === 403 && badHost.body?.reason === 'host_not_local',
    `status ${badHost.status}, ${badHost.body?.reason}`);

  // Every route the server actually registers, not a hand-kept list. The four
  // public auth endpoints are skipped; everything else must refuse an
  // anonymous caller.
  const PUBLIC_ROUTES = new Set([
    'GET /api/auth',
    'POST /api/login',
    'POST /api/setup',
    'POST /api/logout',
  ]);

  const registered = await readRegisteredRoutes();
  const protectedRoutes = registered.filter((r) => !PUBLIC_ROUTES.has(r));

  check('the route list was read from the real routers', registered.length > 20,
    `${registered.length} route(s)`);
  check('all four documented public routes exist',
    [...PUBLIC_ROUTES].every((r) => registered.includes(r)),
    [...PUBLIC_ROUTES].filter((r) => !registered.includes(r)).join(', ') || 'all present');

  let leaked = 0;
  for (const route of protectedRoutes) {
    const [method, template] = route.split(' ');
    const pathname = template.replace(/:[^/]+/g, 'example');
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const r = await req(method, pathname, hasBody ? { body: {} } : {});
    const ok = r.status === 401;
    if (!ok) leaked++;
    check(`${route} refuses an anonymous caller`, ok, ok ? '' : `got ${r.status}`);
  }
  check('no registered API route leaked without a session', leaked === 0,
    `${leaked} of ${protectedRoutes.length} leaked`);

  await stopAll();

  // ── (5) The setting, for a background service each boot ──────────────────
  setGroup('(5) dashboardUi: classic is honoured without a flag, until restart');

  const dir3 = freshDataDir('setting');
  const port3 = await freePort();
  DASH = `http://localhost:${port3}`;

  start('setting-new', [CLI, '--dash'], serverEnv(dir3, port3, { uiDist: fixtureDist }));
  await waitFor(DASH, 'setting-new');

  const beforeSetting = await req('GET', '/');
  check('the setting starts at new (no flag, no stored setting yet)', looksNew(beforeSetting),
    `status ${beforeSetting.status}`);

  const setupCode3 = await issueSetupCode({ dataDir: dir3 });
  const setup3 = await req('POST', '/api/setup', { body: { password: PASSWORD, setupCode: setupCode3 } });
  check('signed in for the settings change', setup3.status === 200, `status ${setup3.status}`);

  const currentSettings = await req('GET', '/api/settings', { cookie: setup3.cookie });
  check('settings expose the UI choice',
    currentSettings.body?.dashboardUi === 'new', String(currentSettings.body?.dashboardUi));

  const invalidUi = await req('POST', '/api/settings', {
    cookie: setup3.cookie, body: { dashboardUi: 'fancy' },
  });
  check('an unknown UI name is refused', invalidUi.status === 400, `status ${invalidUi.status}`);

  const toClassic = await req('POST', '/api/settings', {
    cookie: setup3.cookie, body: { dashboardUi: 'classic' },
  });
  check('dashboardUi can be set to classic', toClassic.status === 200, `status ${toClassic.status}`);
  check('the response reports the stored choice', toClassic.body?.dashboardUi === 'classic',
    String(toClassic.body?.dashboardUi));
  check('it asks for a restart, because the UI is chosen at startup',
    toClassic.body?.needsRestart === true, String(toClassic.body?.needsRestart));

  const afterSetting = await req('GET', '/api/settings', { cookie: setup3.cookie });
  check('the setting persists', afterSetting.body?.dashboardUi === 'classic',
    String(afterSetting.body?.dashboardUi));

  const stillNew = await req('GET', '/');
  check('the running server keeps serving new until restarted', looksNew(stillNew),
    `status ${stillNew.status}`);

  await stopAll();

  const port4 = await freePort();
  DASH = `http://localhost:${port4}`;
  // Setting the DB value through the settings API (above) kept the
  // `dashboardUiMigrated` marker, so this restart reads the deliberate
  // `classic` choice rather than having loadConfig() migrate it back to
  // `new`. See core/config.js.
  start('setting-classic', [CLI, '--dash'], serverEnv(dir3, port4, { uiDist: fixtureDist }));
  await waitFor(DASH, 'setting-classic');

  const afterRestart = await req('GET', '/');
  check('after a restart the setting selects the classic UI', looksClassic(afterRestart),
    `status ${afterRestart.status}`);
  check('startup names the fallback, with the setting as the reason',
    outputOf('setting-classic').includes(
      'Serving the classic dashboard (requested by the dashboardUi setting).'
    ),
    outputOf('setting-classic').trim().slice(-280));
  check('startup says which UI is served',
    /Dashboard UI: classic \(EJS\)/.test(outputOf('setting-classic')));

  await stopAll();

  // ── (6) A missing build falls back, loudly and safely ────────────────────
  setGroup('(6) a missing build prints how to build it and falls back');

  const dir4 = freshDataDir('missing');
  const port5 = await freePort();
  DASH = `http://localhost:${port5}`;

  // No flag and no setting: the default is `new`, so this proves the
  // fallback triggers on a missing build alone, not just on a request for it.
  start('missing', [CLI, '--dash'], serverEnv(dir4, port5, { uiDist: missingDist }));
  await waitFor(DASH, 'missing');

  const fallback = await req('GET', '/');
  check('the dashboard still serves the classic UI', looksClassic(fallback),
    `status ${fallback.status}`);

  const missingOut = outputOf('missing');
  check('the warning says the UI is not built',
    missingOut.includes('The dashboard UI is not built:'), missingOut.trim().slice(-280));
  check('the warning prints the path it expected',
    missingOut.includes(path.join(missingDist, 'index.html')),
    missingOut.trim().slice(-280));
  check('the warning says how to build the UI', missingOut.includes('Build it with: npm run build:ui'));
  check('the warning says it is falling back for this run',
    missingOut.includes('Serving the classic dashboard for this run.'));
  check('startup says which UI is served',
    /Dashboard UI: classic \(EJS\)/.test(missingOut));

  const fallbackAuth = await req('GET', '/api/auth');
  check('the API works after the fallback', fallbackAuth.status === 200,
    `status ${fallbackAuth.status}`);

  await stopAll();

  // ── (7) --new-ui is a harmless, accepted no-op ───────────────────────────
  setGroup('(7) --new-ui is still accepted and changes nothing');

  const dir5 = freshDataDir('new-ui-flag');
  const port6 = await freePort();
  DASH = `http://localhost:${port6}`;

  start('new-ui-flag', [CLI, '--dash', '--new-ui'],
    serverEnv(dir5, port6, { uiDist: fixtureDist }));
  await waitFor(DASH, 'new-ui-flag');

  const noopRoot = await req('GET', '/');
  check('the React UI is still served with --new-ui', looksNew(noopRoot),
    `status ${noopRoot.status}`);

  const noopOut = outputOf('new-ui-flag');
  check('the flag prints the "no longer needed" note',
    noopOut.includes('Note: --new-ui is the default now; the flag is no longer needed.'),
    noopOut.trim().slice(-280));
  check('--new-ui does not trigger the classic fallback message',
    !noopOut.includes('Serving the classic dashboard'));

  await stopAll();

  // ── (8) A dot segment in the install path ────────────────────────────────
  // Mirrors `bun add -g`: the package lands in ~/.bun/install/global/... and
  // send() used to classify `.bun` as a dotfile and answer 404 for every
  // request the SPA fallback handled.
  setGroup('(8) a dot segment in the install path still serves the UI');

  const dotDist = path.join(
    tmpRoot, '.bun', 'install', 'global', 'node_modules', 'easy-devops', 'dist', 'ui'
  );
  fs.mkdirSync(path.join(dotDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dotDist, 'assets', 'fixture-D3adB33f.js'), 'window.__ezFixture = true;\n');
  fs.writeFileSync(path.join(dotDist, 'index.html'), [
    '<!doctype html>',
    '<html><head><title>Easy DevOps</title>',
    `<script type="module" src="${HASHED_ASSET}"></script></head>`,
    `<body><div id="root">${NEW_UI_MARKER}</div></body></html>`,
  ].join('\n'));

  const dir6 = freshDataDir('dot-path');
  const port7 = await freePort();
  DASH = `http://localhost:${port7}`;

  start('dot-path', [CLI, '--dash'], serverEnv(dir6, port7, { uiDist: dotDist }));
  await waitFor(DASH, 'dot-path');

  const dotRoot = await req('GET', '/');
  check('GET / serves the build installed under a .bun-style path', looksNew(dotRoot),
    `status ${dotRoot.status}`);
  check('the dot path does not surface a NotFoundError', !dotRoot.text.includes('NotFoundError'));

  const dotDeep = await req('GET', '/domains/example.com');
  check('a deep link from the dot path still returns index.html',
    dotDeep.status === 200 && dotDeep.text.includes(NEW_UI_MARKER), `status ${dotDeep.status}`);

  const dotAsset = await req('GET', HASHED_ASSET);
  check('assets still load from the dot path',
    dotAsset.status === 200 && dotAsset.text.includes('__ezFixture'), `status ${dotAsset.status}`);

  await stopAll();

  // ── (9) The build disappears after startup ───────────────────────────────
  setGroup('(9) a vanished build falls back to classic, without a stack trace');

  const brokenDist = path.join(tmpRoot, 'dist-breaks');
  fs.cpSync(fixtureDist, brokenDist, { recursive: true });

  const dir7 = freshDataDir('runtime-missing');
  const port8 = await freePort();
  DASH = `http://localhost:${port8}`;

  start('runtime-missing', [CLI, '--dash'], serverEnv(dir7, port8, { uiDist: brokenDist }));
  await waitFor(DASH, 'runtime-missing');

  const beforeBreak = await req('GET', '/');
  check('the build serves before it disappears', looksNew(beforeBreak), `status ${beforeBreak.status}`);

  // A rebuilt or half-updated install can lose index.html while the server is
  // running; the next request is what used to print the stack.
  fs.rmSync(path.join(brokenDist, 'index.html'));

  const broken = await req('GET', '/');
  check('the request falls back to the classic page instead of a 404', looksClassic(broken),
    `status ${broken.status}`);
  check('the browser never sees the Express stack trace',
    !broken.text.includes('NotFoundError') && !broken.text.includes('at SendStream'));

  const brokenDeep = await req('GET', '/settings');
  check('a deep link falls back to the classic page too', looksClassic(brokenDeep),
    `status ${brokenDeep.status}`);

  // stderr is piped; give the child's write a moment to arrive.
  await new Promise((r) => setTimeout(r, 250));
  const brokenOut = outputOf('runtime-missing');
  check('one notice names the file that could not be served',
    brokenOut.includes('The dashboard UI could not be served:') &&
    brokenOut.includes(path.join(brokenDist, 'index.html')), brokenOut.trim().slice(-280));
  check('the notice is printed once, not per request',
    brokenOut.split('The dashboard UI could not be served:').length - 1 === 1);
  check('the notice says what is served instead',
    brokenOut.includes('Serving the classic dashboard until it can.'));

  await stopAll();

  // ── (10) Content transitions ─────────────────────────────────────────────
  // The shared state machine is plain ESM (`src/dashboard/ui/src/lib/
  // contentTransition.js`), so this section needs no server and no build. A
  // fake clock is just explicit `now` values.
  setGroup('(10) content transitions');

  const uiSrc = path.join(ROOT, 'src', 'dashboard', 'ui', 'src');
  const transitions = await import(
    pathToFileURL(path.join(uiSrc, 'lib', 'contentTransition.js')).href
  );
  const step = (state, event, options = {}) => transitions.reduce(state, event, options);
  const viewOf = (state) => transitions.view(state);

  // (a) A fast load never shows a skeleton.
  const mounted = transitions.initialState({ key: 'overview', ready: false, now: 0 });
  check('(a) a mount without data starts pending', mounted.phase === 'pending',
    mounted.phase);
  const fastReady = step(mounted, { type: 'ready', ready: true, now: 120 });
  check('(a) ready at 120ms enters without a skeleton', fastReady.phase === 'entering',
    fastReady.phase);
  const fastShown = step(fastReady, { type: 'tick', now: 270 });
  check('(a) entering becomes shown after 150ms', fastShown.phase === 'shown',
    fastShown.phase);
  const neverSkeleton = [mounted, fastReady, fastShown, step(fastShown, { type: 'tick', now: 300 })]
    .some((state) => state.phase === 'skeleton');
  check('(a) the fast load never reaches skeleton', !neverSkeleton);

  // (b) The skeleton waits 300ms.
  const slow = transitions.initialState({ key: 'overview', ready: false, now: 0 });
  check('(b) the pending deadline is 300ms', transitions.nextDeadline(slow, {}) === 300,
    String(transitions.nextDeadline(slow, {})));
  const at299 = step(slow, { type: 'tick', now: 299 });
  check('(b) 299ms is still pending', at299.phase === 'pending', at299.phase);
  const at300 = step(slow, { type: 'tick', now: 300 });
  check('(b) the skeleton appears at 300ms', at300.phase === 'skeleton', at300.phase);
  check('(b) the skeleton is visible and the wrapper is busy',
    viewOf(at300).skeletonVisible === true && viewOf(at300).busy === true);
  const slowReady = step(at300, { type: 'ready', ready: true, now: 800 });
  check('(b) a slow load enters when ready', slowReady.phase === 'entering',
    slowReady.phase);

  // (c) A key switch hides the old content at once.
  const shownState = step(
    transitions.initialState({ key: 'a', ready: true, now: 0 }),
    { type: 'tick', now: 150 }
  );
  check('(c) the setup reaches shown', shownState.phase === 'shown', shownState.phase);
  const leaving = step(shownState, { type: 'key', key: 'b', ready: false, now: 1000 });
  check('(c) a key switch leaves immediately', leaving.phase === 'leaving', leaving.phase);
  check('(c) the old content is inert', viewOf(leaving).oldInert === true);
  check('(c) the old content is not the current content',
    viewOf(leaving).showContent === false && viewOf(leaving).contentClass !== 'ez-content-enter');
  const cutShort = step(leaving, { type: 'ready', ready: true, now: 1060 });
  check('(c) ready cuts the fade short and enters', cutShort.phase === 'entering',
    cutShort.phase);
  const afterFade = step(leaving, { type: 'tick', now: 1150 });
  check('(c) the fade ends after 150ms', afterFade.phase === 'pending', afterFade.phase);
  const afterDelay = step(afterFade, { type: 'tick', now: 1300 });
  check('(c) a slow key switch reaches the skeleton at 300ms',
    afterDelay.phase === 'skeleton', afterDelay.phase);

  // (d) Live updates of the same key change nothing.
  const liveFalse = step(shownState, { type: 'ready', ready: false, now: 2000 });
  const liveTrue = step(liveFalse, { type: 'ready', ready: true, now: 4000 });
  check('(d) the same key stays shown when ready flips',
    liveFalse.phase === 'shown' && liveTrue.phase === 'shown',
    `${liveFalse.phase}/${liveTrue.phase}`);
  check('(d) a shown state has no deadline', transitions.nextDeadline(liveTrue, {}) === null);

  // (e) Reduced motion removes the fades but keeps the 300ms delay.
  const reducedLeaving = step(
    shownState,
    { type: 'key', key: 'b', ready: false, now: 5000 },
    { reducedMotion: true }
  );
  check('(e) reduced motion never leaves', reducedLeaving.phase === 'pending',
    reducedLeaving.phase);
  check('(e) the skeleton delay still applies under reduced motion',
    transitions.nextDeadline(reducedLeaving, { reducedMotion: true }) === 5300,
    String(transitions.nextDeadline(reducedLeaving, { reducedMotion: true })));
  const reducedShown = step(
    reducedLeaving,
    { type: 'ready', ready: true, now: 5200 },
    { reducedMotion: true }
  );
  check('(e) reduced motion shows the new content directly', reducedShown.phase === 'shown',
    reducedShown.phase);
  check('(e) reduced motion adds no animation class',
    !viewOf(reducedShown).contentClass, viewOf(reducedShown).contentClass);

  // (f) The constants are the CSS tokens.
  const tokensCss = fs.readFileSync(path.join(uiSrc, 'design', 'tokens.css'), 'utf8');
  const tokenMs = (name) => {
    const match = tokensCss.match(new RegExp(`--${name}:\\s*(\\d+)ms`));
    return match ? Number(match[1]) : NaN;
  };
  check('(f) SKELETON_DELAY_MS equals --ez-skeleton-delay',
    transitions.SKELETON_DELAY_MS === tokenMs('ez-skeleton-delay'),
    `${transitions.SKELETON_DELAY_MS} vs ${tokenMs('ez-skeleton-delay')}`);
  check('(f) FADE_MS equals --ez-motion-fast',
    transitions.FADE_MS === tokenMs('ez-motion-fast'),
    `${transitions.FADE_MS} vs ${tokenMs('ez-motion-fast')}`);

  const hubCssPath = path.join(ROOT, 'hub_frontend', 'src', 'app', 'globals.css');
  if (fs.existsSync(hubCssPath)) {
    const hubCss = fs.readFileSync(hubCssPath, 'utf8');
    const hubFast = hubCss.match(/--ez-motion-fast:\s*(\d+)ms/);
    const hubEase = hubCss.match(/--ez-ease:\s*([^;]+);/);
    const dashEase = tokensCss.match(/--ez-ease:\s*([^;]+);/);
    check('(f) the Hub motion tokens match the dashboard',
      Boolean(hubFast && hubEase && dashEase) &&
        Number(hubFast[1]) === transitions.FADE_MS &&
        hubEase[1].trim() === dashEase[1].trim(),
      hubFast && hubEase ? `${hubFast[1]}ms ${hubEase[1].trim()}` : 'not found');
  } else {
    process.stdout.write('   NOTE  hub_frontend/src/app/globals.css is absent; Hub mirror not checked\n');
  }

  // (g) The CSS classes, and reduced motion disabling each of them.
  const globalCss = fs.readFileSync(path.join(uiSrc, 'styles', 'global.css'), 'utf8');
  const transitionClasses = [
    'ez-content-leaving', 'ez-content-reserve', 'ez-content-enter', 'ez-skeleton-enter',
  ];
  check('(g) the four transition classes are defined',
    transitionClasses.every((cls) => globalCss.includes(`.${cls}`)),
    transitionClasses.filter((cls) => !globalCss.includes(`.${cls}`)).join(', ') || 'all present');

  const reducedStart = globalCss.indexOf('@media (prefers-reduced-motion: reduce)');
  const reducedCss = reducedStart === -1 ? '' : globalCss.slice(reducedStart);
  check('(g) the reduced-motion block exists', reducedStart !== -1);
  const reducedClasses = [
    ...transitionClasses,
    'page-enter', 'panel-enter', 'drawer-enter', 'toast-enter', 'fade-enter', 'ez-dialog',
  ];
  for (const cls of reducedClasses) {
    const rule = new RegExp(`\\.${cls}[^{]*\\{[^}]*animation:\\s*none\\s*!important[^}]*transition:\\s*none\\s*!important[^}]*\\}`);
    check(`(g) reduced motion disables ${cls}`, rule.test(reducedCss));
  }

  // (h) The page header changes at once; neither shell nor skeleton animates.
  const appShell = fs.readFileSync(
    path.join(uiSrc, 'components', 'layout', 'AppShell.tsx'), 'utf8'
  );
  const states = fs.readFileSync(path.join(uiSrc, 'components', 'ui', 'States.tsx'), 'utf8');
  const pageSkeleton = states.match(/export function PageSkeleton[\s\S]*?\n\}/)?.[0] ?? '';
  check('(h) the route wrapper is keyed and no longer animates',
    /key=\{pathname\}/.test(appShell) && !appShell.includes('page-enter'));
  check('(h) PageSkeleton does not animate on its own',
    pageSkeleton.length > 0 && !pageSkeleton.includes('page-enter'));

  // (i) Review fix 1: reduced motion switched on mid-fade. `nextDeadline`
  // answers 0 for a running fade, so the tick must end the phase at once or the
  // timer re-arms forever.
  const normalLeaving = step(shownState, { type: 'key', key: 'rm-leaving', ready: false, now: 10_000 });
  check('(i) the setup leaves normally', normalLeaving.phase === 'leaving', normalLeaving.phase);
  const leavingDeadline = transitions.nextDeadline(normalLeaving, { reducedMotion: true });
  check('(i) reduced motion during leaving answers 0 once', leavingDeadline === 0,
    String(leavingDeadline));
  const leavingEnded = step(normalLeaving, { type: 'tick', now: 10_000 }, { reducedMotion: true });
  check('(i) the tick ends leaving under reduced motion', leavingEnded.phase === 'pending',
    leavingEnded.phase);
  const leavingDeadlineAfter = transitions.nextDeadline(leavingEnded, { reducedMotion: true });
  check('(i) the timer is not re-armed on the fade',
    leavingDeadlineAfter === null || leavingDeadlineAfter > 10_000,
    String(leavingDeadlineAfter));

  const normalEntering = transitions.initialState({ key: 'rm-entering', ready: true, now: 20_000 });
  check('(i) the setup enters normally', normalEntering.phase === 'entering', normalEntering.phase);
  const enteringDeadline = transitions.nextDeadline(normalEntering, { reducedMotion: true });
  check('(i) reduced motion during entering answers 0 once', enteringDeadline === 0,
    String(enteringDeadline));
  const enteringEnded = step(normalEntering, { type: 'tick', now: 20_000 }, { reducedMotion: true });
  check('(i) the tick ends entering under reduced motion', enteringEnded.phase === 'shown',
    enteringEnded.phase);
  check('(i) a shown state has no deadline left',
    transitions.nextDeadline(enteringEnded, { reducedMotion: true }) === null,
    String(transitions.nextDeadline(enteringEnded, { reducedMotion: true })));

  // (j) Review fix 2: a key change whose data is already ready (a tab, a
  // synchronous view) goes straight to entering and never waits on a skeleton.
  const readyKeyChange = step(shownState, { type: 'key', key: 'tab-b', ready: true, now: 30_000 });
  check('(j) a ready key change enters, never leaves',
    readyKeyChange.phase === 'entering', readyKeyChange.phase);
  check('(j) a ready key change never shows a skeleton',
    readyKeyChange.phase !== 'skeleton' && viewOf(readyKeyChange).showSkeleton === false,
    readyKeyChange.phase);
  const readyKeyShown = step(readyKeyChange, { type: 'tick', now: 30_150 });
  check('(j) the ready key change is shown after 150ms', readyKeyShown.phase === 'shown',
    readyKeyShown.phase);
  const readyKeyReduced = step(
    shownState,
    { type: 'key', key: 'tab-b', ready: true, now: 31_000 },
    { reducedMotion: true }
  );
  check('(j) reduced motion shows a ready key change at once', readyKeyReduced.phase === 'shown',
    readyKeyReduced.phase);

  // A state that is pending while its data is already ready leaves on the tick.
  const pendingReady = {
    ...transitions.initialState({ key: 'quiet', ready: false, now: 32_000 }),
    ready: true,
  };
  const pendingReadyTick = step(pendingReady, { type: 'tick', now: 32_000 });
  check('(j) pending with ready data leaves on the next tick',
    pendingReady.phase === 'pending' && pendingReadyTick.phase === 'entering',
    `${pendingReady.phase} -> ${pendingReadyTick.phase}`);

  // Tabs A -> B -> C, all ready: a tab switch may fade, never show a skeleton.
  let tabState = transitions.initialState({ key: 'A', ready: true, now: 40_000 });
  const tabPhases = [tabState.phase];
  tabState = step(tabState, { type: 'tick', now: 40_150 });
  tabPhases.push(tabState.phase);
  ['B', 'C'].forEach((key, index) => {
    tabState = step(tabState, { type: 'key', key, ready: true, now: 41_000 + index * 1_000 });
    tabPhases.push(tabState.phase);
    tabState = step(tabState, { type: 'tick', now: 41_150 + index * 1_000 });
    tabPhases.push(tabState.phase);
  });
  check('(j) a tab switch never shows a skeleton',
    tabPhases.every((phase) => phase !== 'skeleton'), tabPhases.join(' -> '));

  // (k) Every page and every keyed view uses the one shared wrapper.
  const transitionFiles = [
    'pages/OverviewPage.tsx',
    'pages/DomainsPage.tsx',
    'pages/SslPage.tsx',
    'pages/NginxPage.tsx',
    'pages/DeploymentsPage.tsx',
    'pages/NotificationsPage.tsx',
    'pages/ProcessesPage.tsx',
    'pages/LogsPage.tsx',
    'pages/SettingsPage.tsx',
    'components/deployments/AppDetailModal.tsx',
    'components/domains/DomainFormModal.tsx',
    'components/settings/HubPanel.tsx',
    'components/settings/UpdatePanel.tsx',
    'components/ui/Tabs.tsx',
  ];
  const readUi = (rel) => {
    const full = path.join(uiSrc, ...rel.split('/'));
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
  };
  for (const rel of transitionFiles) {
    const text = readUi(rel);
    const imports = /import\s*\{[^}]*\bContentTransition\b[^}]*\}\s*from/.test(text);
    const renders = /<ContentTransition\b/.test(text);
    check(`(k) ${rel} imports and renders ContentTransition`,
      text.length > 0 && imports && renders,
      text.length === 0 ? 'file missing' : !imports ? 'no import' : renders ? 'ok' : 'no render');
  }

  // (l) The header changes at once: it is never inside a ContentTransition.
  // Depth is the count of open tags minus close tags before each PageHeader,
  // which is enough for the balanced JSX these pages write.
  const pageFiles = transitionFiles.filter((rel) => rel.startsWith('pages/'));
  for (const rel of pageFiles) {
    const text = readUi(rel);
    const tags = [];
    for (const match of text.matchAll(/<ContentTransition\b|<\/ContentTransition>/g)) {
      tags.push({ at: match.index, open: match[0][1] !== '/' });
    }
    const headers = [...text.matchAll(/<PageHeader\b/g)].map((match) => match.index);
    const depthAt = (index) => tags
      .filter((tag) => tag.at < index)
      .reduce((depth, tag) => depth + (tag.open ? 1 : -1), 0);
    const inside = headers.filter((at) => depthAt(at) !== 0);
    check(`(l) ${rel} keeps PageHeader outside ContentTransition`,
      headers.length > 0 && inside.length === 0 && tags.length % 2 === 0,
      headers.length === 0
        ? 'no PageHeader'
        : inside.length
          ? `${inside.length} inside`
          : tags.length % 2 === 0 ? 'ok' : 'unbalanced tags');
  }
  const earlySkeletons = pageFiles.filter((rel) => /return\s+<PageSkeleton/.test(readUi(rel)));
  check('(l) no page returns a PageSkeleton early',
    earlySkeletons.length === 0, earlySkeletons.join(', ') || 'none');

  // (m) One implementation: no page or component copies the classes or the
  // delay. `lib/contentTransition.d.ts` is the module's own declaration file.
  const transitionOwners = new Set([
    path.join('lib', 'contentTransition.js'),
    path.join('lib', 'contentTransition.d.ts'),
    path.join('hooks', 'useContentTransition.ts'),
    path.join('components', 'ui', 'ContentTransition.tsx'),
    path.join('styles', 'global.css'),
  ]);
  const uiFiles = [];
  const walkUi = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkUi(full);
      else uiFiles.push(full);
    }
  };
  walkUi(uiSrc);
  const copyTokens = ['ez-content-leaving', 'ez-content-enter', 'ez-skeleton-enter', 'SKELETON_DELAY_MS'];
  const copyOffenders = uiFiles.filter((full) => {
    if (transitionOwners.has(path.relative(uiSrc, full))) return false;
    const text = fs.readFileSync(full, 'utf8');
    return copyTokens.some((token) => text.includes(token));
  });
  check('(m) no page or component copies the transition classes or delay',
    copyOffenders.length === 0,
    copyOffenders.map((full) => path.relative(uiSrc, full)).join(', ') || 'none');

  // (n) Review fix 3: one shared slot, so the old subtree is never remounted,
  // and no layout effect adjusting the state.
  const wrapperSrc = fs.readFileSync(
    path.join(uiSrc, 'components', 'ui', 'ContentTransition.tsx'), 'utf8'
  );
  const hookSrc = fs.readFileSync(
    path.join(uiSrc, 'hooks', 'useContentTransition.ts'), 'utf8'
  );
  const renderStart = wrapperSrc.indexOf('return (');
  const render = renderStart === -1 ? '' : wrapperSrc.slice(renderStart);
  const slotUses = (render.match(/\{slot\}/g) ?? []).length;
  check('(n) ContentTransition renders the content in one slot',
    render.length > 0 && slotUses === 1 && !/\{children\}/.test(render),
    `${slotUses} slot expression(s)`);
  check('(n) the slot holds either the old or the current content',
    /const slot = .*children.*lastContent\.current/.test(wrapperSrc) &&
      /t\.key === transitionKey/.test(wrapperSrc),
    'slot ternary and key check');
  check('(n) the state is adjusted without a layout effect',
    !hookSrc.includes('useLayoutEffect') && !wrapperSrc.includes('useLayoutEffect'),
    [hookSrc.includes('useLayoutEffect') ? 'hook' : '', wrapperSrc.includes('useLayoutEffect') ? 'wrapper' : '']
      .filter(Boolean).join(', ') || 'no useLayoutEffect');

  // (o) Browser review: a timer that fired a fraction of a millisecond early
  // returned the same state, React bailed out and nothing re-armed it, so the
  // slow-load skeleton never appeared. The reducer must keep the state (it is
  // not yet due) and the hook must re-arm after every tick.
  {
    const early = transitions.reduce(transitions.initialState({ key: 'p', ready: false, now: 0 }), { type: 'tick', now: 299.9 });
    check('(o) an early tick keeps pending and still has a deadline',
      early.phase === 'pending' && transitions.nextDeadline(early) === 300,
      `${early.phase}, deadline ${transitions.nextDeadline(early)}`);
    check('(o) the hook re-arms its timer after every tick',
      /setRearm\(/.test(hookSrc) && /\[state, reducedMotion, rearm\]/.test(hookSrc),
      'rearm counter in the timer effect deps');
  }

  // ── (11) 1.4.10 operator safety controls ──────────────────────────────────
  // Static checks over the React sources for the new SSL, nginx and domain
  // flows. They need no server: each one would fail on the 1.4.9 UI because
  // the controls and source files did not exist yet.
  setGroup('(11) 1.4.10 operator safety controls (static)');

  const stopDialog = readUi('components/ssl/StopNginxDialog.tsx');
  check('the stop dialog asks "Stop nginx for a few seconds?"',
    stopDialog.length > 0 && stopDialog.includes('Stop nginx for a few seconds?'),
    stopDialog.length === 0 ? 'file missing' : 'title checked');
  check('Cancel is the focused default action in the stop dialog',
    /<Button[^>]*data-autofocus[^>]*>\s*Cancel\s*<\/Button>/.test(stopDialog) ||
      /<Button[^>]*variant="ghost"[^>]*data-autofocus/.test(stopDialog),
    'data-autofocus on Cancel');
  check('the stop dialog only calls onConfirm from the confirm button',
    /onClick=\{onConfirm\}/.test(stopDialog) &&
      !/useEffect\s*\(/.test(stopDialog) &&
      !/onConfirm\s*\(/.test(stopDialog.replace(/onClick=\{onConfirm\}/g, '')),
    'one click handler, no effect invocation');

  const apiSource = readUi('lib/api.ts');
  const allowStopSites = [...apiSource.matchAll(/allowStop:\s*true/g)].map((m) => m.index ?? 0);
  check('the API client only sends allowStop behind an explicit true check',
    allowStopSites.length >= 3 &&
      allowStopSites.every((at) =>
        apiSource.slice(Math.max(0, at - 160), at).includes('allowStop === true')),
    `${allowStopSites.length} site(s)`);

  const sslPage = readUi('pages/SslPage.tsx');
  const issueModal = readUi('components/ssl/IssueCertificateModal.tsx');
  const pageConfirmStop = sslPage.match(/const confirmStop = async \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? '';
  const issueConfirmStop = issueModal.match(/const confirmStop = \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? '';
  check('SslPage opens the stop confirmation on 409 needs_stop_confirmation',
    sslPage.includes('needs_stop_confirmation') && sslPage.includes('<StopNginxDialog') &&
      /onConfirm=\{\(\) => void confirmStop\(\)\}/.test(sslPage),
    'wired in SslPage');
  check('IssueCertificateModal opens the stop confirmation on 409 needs_stop_confirmation',
    issueModal.includes('needs_stop_confirmation') && issueModal.includes('<StopNginxDialog') &&
      /onConfirm=\{confirmStop\}/.test(issueModal),
    'wired in IssueCertificateModal');
  check('SslPage retries with allowStop: true only from the confirm handler',
    pageConfirmStop.length > 0 &&
      /renewOne\(request\.retry\.cert,\s*true\)/.test(pageConfirmStop) &&
      /renewAll\(true,\s*renewAllCarried\.current\)/.test(pageConfirmStop) &&
      (sslPage.match(/renewOne\([^)]*,\s*true\)/g) ?? []).length === 1 &&
      (sslPage.match(/renewAll\(\s*true\s*(?:,\s*renewAllCarried\.current)?\s*\)/g) ?? []).length === 1,
    'only confirmStop passes true');
  check('IssueCertificateModal retries with allowStop: true only from the confirm handler',
    issueConfirmStop.length > 0 &&
      /issue\(true\)/.test(issueConfirmStop) &&
      (issueModal.match(/issue\(\s*true\s*\)/g) ?? []).length === 1,
    'only confirmStop passes true');

  const inUse = readUi('components/ssl/CertInUseDialog.tsx');
  const choiceIds = [...inUse.matchAll(/\bid:\s*'(renew|replace|remove-https)'/g)].map((m) => m[1]);
  check('the in-use dialog offers exactly the three choices',
    choiceIds.length === 3 &&
      new Set(choiceIds).size === 3 &&
      ['renew', 'replace', 'remove-https'].every((id) => choiceIds.includes(id)),
    choiceIds.join(', ') || 'none');
  check('the three in-use labels are exact',
    inUse.includes("label: 'Renew it instead'") &&
      inUse.includes("label: 'Replace with another certificate'") &&
      inUse.includes("label: 'Delete and remove HTTPS from these domains'"));
  check('in-use replace posts inUse replace with a replacement certificate',
    /inUse:\s*'replace'/.test(inUse) && inUse.includes('replacement'));
  check('in-use remove-https needs an explicit confirm and posts inUse remove-https',
    /inUse:\s*'remove-https'/.test(inUse) && inUse.includes('confirmRemove'));
  check('hand_edited and replacement_mismatch keep their server message',
    inUse.includes('hand_edited') && inUse.includes('replacement_mismatch') &&
      /payload\.message/.test(inUse));
  check('SslPage handles 409 cert_in_use with the dialog',
    sslPage.includes("code === 'cert_in_use'") && sslPage.includes('<CertInUseDialog'));

  const nginxPage = readUi('pages/NginxPage.tsx');
  const configEditor = readUi('components/nginx/ConfigEditor.tsx');
  check('the nginx page has an Advanced tab',
    /label:\s*'Advanced'/.test(nginxPage) &&
      /<TabPanel id="advanced" value=\{tab\}>[\s\S]*?<ConfigEditor\b[\s\S]*?<\/TabPanel>/.test(nginxPage),
    'Advanced tab renders ConfigEditor');
  check('the raw editor lives under Advanced, not in the page itself',
    configEditor.includes('<textarea') && !nginxPage.includes('<textarea'),
    'textarea only in ConfigEditor');
  check('the Advanced editor carries the warning callout',
    configEditor.includes(
      'Edits here are written to nginx directly. Each save is backed up and tested with nginx -t; a failing test restores the previous file, while a failed reload keeps the tested file pending until nginx reloads it.'
    ) && /<InlineAlert\s+tone="warning"/.test(configEditor));
  check('nginx save previews a diff and shows backupId/reloaded',
    configEditor.includes('api.nginx.previewConfig') &&
      configEditor.includes('api.nginx.saveConfig') &&
      configEditor.includes('backupId') && configEditor.includes('reloaded'));

  const newViews = [
    'components/nginx/RejectUnknownPanel.tsx',
    'components/nginx/ConfigBackups.tsx',
    'components/nginx/ConfigEditor.tsx',
    'components/ssl/ChallengeFixDialog.tsx',
  ];
  for (const rel of newViews) {
    const text = readUi(rel);
    const imports = /import\s*\{[^}]*\bContentTransition\b[^}]*\}\s*from/.test(text);
    const renders = /<ContentTransition\b/.test(text);
    check(`new view ${rel} uses ContentTransition`,
      text.length > 0 && imports && renders,
      text.length === 0 ? 'file missing' : !imports ? 'no import' : renders ? 'ok' : 'no render');
  }

  check('the failing-renewal banner is on SSL and Overview',
    sslPage.includes('<FailingRenewalsBanner') &&
      readUi('pages/OverviewPage.tsx').includes('<FailingRenewalsBanner') &&
      sslPage.includes('Served certificate expires on'));
  check('the in-use dialog also lists the affected domains',
    inUse.includes('Domains using this certificate') && /state\.domains\.map/.test(inUse));
  check('the domain form asks before overwriting a hand-edited config',
    readUi('components/domains/DomainFormModal.tsx').includes('This config was edited by hand') &&
      readUi('components/domains/DomainFormModal.tsx').includes('Keep my file') &&
      readUi('components/domains/DomainFormModal.tsx').includes(
        'Replace it (your version is kept as a backup)'
      ));
  const serviceFacts = readUi('components/settings/ServiceOperatorStatus.tsx');
  check('the service card shows operator folder access, config-dir failures, failing renewals and pm2Boot',
    serviceFacts.includes("Your account's access to the nginx and SSL folders") &&
      serviceFacts.includes('This dashboard cannot write ') &&
      serviceFacts.includes('PM2 apps at boot') &&
      serviceFacts.includes('restored by Easy DevOps') &&
      serviceFacts.includes('pm2 startup') &&
      serviceFacts.includes('failing'));
  check('nginx and SSL actions render the shared elevation callout',
    readUi('components/ui/ElevationCallout.tsx').includes('elevation_required') &&
      sslPage.includes('<ElevationCallout') &&
      nginxPage.includes('<ElevationCallout'));

  // UI-fix1: unsaved raw edits cannot be silently discarded by a tab switch.
  const tabsSource = readUi('components/ui/Tabs.tsx');
  const configEditorFix = readUi('components/nginx/ConfigEditor.tsx');
  check('leaving the Advanced tab with unsaved raw edits asks first (Cancel default)',
    /Discard your unsaved changes to \$\{name\}\?/.test(nginxPage) &&
      /cancelLabel:\s*'Cancel'/.test(nginxPage) &&
      /tone:\s*'danger'/.test(nginxPage) &&
      /if \(!ok\) return;/.test(nginxPage) &&
      /onDraftChange\?\.\(dirty, selected\)/.test(configEditorFix) &&
      /onDraftChange=\{onEditorDraft\}/.test(nginxPage) &&
      !/Discard your unsaved changes/.test(tabsSource),
    'page-level guard, Tabs unchanged');

  // UI-fix1: ConfigBackups is gated on the loaded filename, and a restore
  // warns when the editor has unsaved draft text.
  const backupsSource = readUi('components/nginx/ConfigBackups.tsx');
  check('ConfigBackups never shows or restores another file\'s backups',
    /resource\.data\?\.filename === filename/.test(backupsSource) &&
      /const current = .*filename === filename/.test(backupsSource) &&
      /ready=\{current != null\}/.test(backupsSource) &&
      /current\.backups/.test(backupsSource) &&
      !/resource\.data\.map\(/.test(backupsSource),
    'loaded filename gate');
  check('restoring a backup warns that unsaved editor draft text is discarded',
    /draftDirty/.test(backupsSource) &&
      /unsaved edits in the editor will be discarded/.test(backupsSource) &&
      /draftDirty=\{dirty\}/.test(configEditorFix),
    'draft warning in restore confirmation');

  // UI-fix1: hand_edited 409 is handled on create too, preferring payload.message.
  const domainFormSource = readUi('components/domains/DomainFormModal.tsx');
  const handEditedBlock =
    domainFormSource.match(
      /if \(apiError\?\.status === 409 && apiError\.code === 'hand_edited'\) \{[\s\S]*?\n      \}/
    )?.[0] ?? '';
  check('hand_edited 409 is handled on create too and prefers payload.message',
    handEditedBlock.length > 0 &&
      /payload\.message/.test(handEditedBlock) &&
      /if \(editing\) \{/.test(handEditedBlock) &&
      /setHandEdited\(/.test(handEditedBlock) &&
      /else \{[\s\S]*setSaveError\(/.test(handEditedBlock) &&
      !/if \(editing && apiError\?\.status === 409/.test(domainFormSource),
    'create shows message+fix, no overwrite offer');

  // UI-fix1: the challenge-fix preview is keyed by domain; Apply stays disabled
  // until the current domain's preview has arrived.
  const challengeFixSource = readUi('components/ssl/ChallengeFixDialog.tsx');
  check('ChallengeFixDialog never shows another domain\'s preview or enables Apply early',
    /preview\.data\?\.domain === domain/.test(challengeFixSource) &&
      /const currentPreview = .*preview\.data\?\.domain === domain/.test(challengeFixSource) &&
      /ready=\{!open \|\| currentPreview != null\}/.test(challengeFixSource) &&
      /previewData && previewData\.changed !== false/.test(challengeFixSource) &&
      /if \(!domain \|\| !previewData/.test(challengeFixSource) &&
      /transitionKey=\{`fix:\$\{domain \?\? 'none'\}`\}/.test(challengeFixSource),
    'domain-keyed preview gate');

  // UI-fix1: renew-all keeps partial results, served mismatch has visible text,
  // urgent renewals say so in words, and only rejected-test errors say
  // "previous file was restored".
  check('renew-all 409 keeps partial results and retries on the same results',
    sslPage.includes('error.payload.results') &&
      sslPage.includes('renewAllCarried') &&
      /renewAll\(true, renewAllCarried\.current\)/.test(sslPage) &&
      sslPage.includes('The API cannot select only the remaining domains'));
  check('served-certificate mismatch has visible text, not only colour/title',
    sslPage.includes('Different from the certificate on disk'));
  check('failing renewals show visible urgency text per certificate',
    readUi('components/ssl/FailingRenewalsBanner.tsx').includes('Urgent: expires in') &&
      readUi('components/ssl/FailingRenewalsBanner.tsx').includes('Urgent: expired'));
  check('only the documented rejected-test response claims the previous file was restored',
    configEditorFix.includes('isRejectedConfigError') &&
      configEditorFix.includes('error.payload.success === false') &&
      configEditorFix.includes('Save outcome unknown — the file was reloaded') &&
      /setContent\(latest\.content\)/.test(configEditorFix));

  // 1.4.10: one switch for restoring PM2 apps on the first start after a
  // server reboot, in Settings → General, saved with the same draft flow.
  const settingsPage = readUi('pages/SettingsPage.tsx');
  check('Settings General has the PM2 boot-restore switch with plain help text',
    settingsPage.includes('label="Restore PM2 apps after a server reboot"') &&
      settingsPage.includes(
        'Brings your saved PM2 apps back on the first start of the Easy DevOps daemon after the server boots. Later restarts never restore, so apps you stopped stay stopped.'
      ),
    'label and help text');
  check('the PM2 boot-restore switch hides when unsupported, saves with the draft, and is disabled on Windows Server',
    /pm2RestoreSupported\s*=\s*settings\.data\?\.pm2RestoreAfterReboot\s*!==\s*undefined/.test(settingsPage) &&
      /pm2RestoreServerMode\s*=\s*service\?\.backgroundService\.mode\s*===\s*'server'/.test(settingsPage) &&
      settingsPage.includes('disabled={pm2RestoreServerMode}') &&
      settingsPage.includes('On Windows Server, restoring PM2 apps works when the operator helper is installed and connected') &&
      !settingsPage.includes('planned for 1.4.11') &&
      /pm2RestoreAfterReboot:\s*general\.pm2Restore/.test(settingsPage) &&
      /general\.pm2Restore\s*!==\s*\(settings\.data\.pm2RestoreAfterReboot\s*\?\?\s*true\)/.test(settingsPage),
    'unsupported hidden, disabled in server mode, dirty + payload');
  const settingsTypes = readUi('lib/types.ts');
  check('the Settings types and mock carry pm2RestoreAfterReboot',
    /pm2RestoreAfterReboot\?:\s*boolean/.test(settingsTypes) &&
      readUi('lib/mock/fixtures.ts').includes('pm2RestoreAfterReboot: true') &&
      /data\.pm2RestoreAfterReboot\s*!==\s*undefined/.test(readUi('lib/mock/index.ts')) &&
      /typeof data\.pm2RestoreAfterReboot\s*!==\s*'boolean'/.test(readUi('lib/mock/index.ts')),
    'types, fixture, and mock validation');

  // ── (12) 1.4.11 operator helper, owner, pending apply, conflicts, D.9/D.10 ──
  setGroup('(12) 1.4.11 operator helper, owner, pending apply and D surfaces (static)');

  const pendingBanner = readUi('components/nginx/PendingApplyBanner.tsx');
  check('PendingApplyBanner has the fixed title, Reload nginx and pending copy',
    pendingBanner.includes('Saved changes not applied yet') &&
      pendingBanner.includes('Reload nginx') &&
      pendingBanner.includes('nginx is not running; it will use the saved configuration when it starts.') &&
      pendingBanner.includes('api.nginx.reload'));
  check('PendingApplyBanner is mounted on Overview, Nginx, Domains and SSL',
    readUi('pages/OverviewPage.tsx').includes('<PendingApplyBanner') &&
      readUi('pages/NginxPage.tsx').includes('<PendingApplyBanner') &&
      readUi('pages/DomainsPage.tsx').includes('<PendingApplyBanner') &&
      readUi('pages/SslPage.tsx').includes('<PendingApplyBanner'));

  const operatorPanel = readUi('components/settings/OperatorHelperPanel.tsx');
  const serviceStatusUi = readUi('components/settings/ServiceOperatorStatus.tsx');
  check('the operator helper panel owns the status text, actions and logs endpoint',
    operatorPanel.includes('Operator helper: not installed (optional)') &&
      operatorPanel.includes('operatorHelperAction') &&
      operatorPanel.includes('operatorHelperLogs') &&
      operatorPanel.includes('ElevationCallout') &&
      operatorPanel.includes('Install') &&
      operatorPanel.includes('Uninstall') &&
      serviceStatusUi.includes('<OperatorHelperPanel') &&
      serviceStatusUi.includes('<NginxOwnerPanel') &&
      serviceStatusUi.includes("via === 'helper'"));
  check('Settings has the nginx service-owned switches and saves both booleans',
    (settingsPage.includes('nginx is managed by the service') &&
      settingsPage.includes('Start nginx with the service') &&
      settingsPage.includes('disabled={!windowsServerMode}') &&
      settingsPage.includes('nginxManagedByService: general.nginxManaged') &&
      settingsPage.includes('nginxStartWithService: general.nginxStartWithService')) &&
      settingsTypes.includes('nginxManagedByService?: boolean') &&
      settingsTypes.includes('nginxStartWithService?: boolean'));

  const ownerDialog = readUi('components/nginx/OwnerFixDialog.tsx');
  const ownerPanel = readUi('components/nginx/NginxOwnerPanel.tsx');
  check('nginx owner panel and confirmation carry the exact fixed copy',
    ownerPanel.includes('Nginx owner:') &&
      ownerPanel.includes('Fix owner') &&
      ownerPanel.includes('Clean up startup entries') &&
      ownerPanel.includes('api.nginx.ownerFix') &&
      ownerPanel.includes('api.nginx.startupCleanup') &&
      ownerDialog.includes(
        'Stop nginx for a few seconds and start it under the Easy DevOps service?'
      ) &&
      ownerDialog.includes('The file is moved to the backup folder, never deleted.') &&
      /data-autofocus/.test(ownerDialog));

  const conflictsPanel = readUi('components/nginx/ConflictsPanel.tsx');
  check('conflicts panel lists used/legacy/managed definitions and confirms the backup move',
    conflictsPanel.includes('api.nginx.conflicts') &&
      conflictsPanel.includes('api.nginx.resolveConflict') &&
      conflictsPanel.includes('Legacy duplicate') &&
      conflictsPanel.includes('Managed') &&
      conflictsPanel.includes('Move duplicate to backup') &&
      conflictsPanel.includes('The file is moved to the backup folder, never deleted.') &&
      conflictsPanel.includes('movedTo') &&
      readUi('pages/NginxPage.tsx').includes('<ConflictsPanel'));

  const rejectPanel = readUi('components/nginx/RejectUnknownPanel.tsx');
  const nginxPageNow = readUi('pages/NginxPage.tsx');
  check('reject unknown toggling shows Applied / stopped / reload error and challengePath note',
    rejectPanel.includes('Applied — nginx reloaded') &&
      rejectPanel.includes('Saved; nginx is not running, it will use this when it starts') &&
      rejectPanel.includes('Saved but not applied') &&
      rejectPanel.includes(
        'this catch-all closes the ACME challenge path; save/toggle it again or upgrade'
      ));
  check('nginx test warnings show separately from errors',
    nginxPageNow.includes('nginx accepted the configuration with') &&
      nginxPageNow.includes('warnings'));

  check('ConfigEditor shows Applied, reload_failed pending note and nginx -t failed + restored',
    configEditor.includes("message: 'Applied'") &&
      configEditor.includes("reloadFailed: true") &&
      configEditor.includes('Saved, but not applied yet') &&
      configEditor.includes("'nginx -t failed'") &&
      configEditor.includes('previous configuration restored') &&
      configEditor.includes('isNginxTestError'));

  const mismatchDialog = readUi('components/domains/ConfigMismatchDialog.tsx');
  const domainsPageUi = readUi('pages/DomainsPage.tsx');
  const sslPageUi = readUi('pages/SslPage.tsx');
  check('config mismatch text, Rewrite from settings and config-status endpoints exist',
    mismatchDialog.includes("The nginx file does not match this domain's settings") &&
      mismatchDialog.includes('Rewrite from settings') &&
      mismatchDialog.includes('api.domains.configStatus') &&
      mismatchDialog.includes('api.domains.rewriteConfig') &&
      mismatchDialog.includes('hand_edited') &&
      mismatchDialog.includes('overwrite: true') &&
      domainsPageUi.includes("The nginx file does not match this domain's settings") &&
      sslPageUi.includes("The nginx file does not match this domain's settings") &&
      sslPageUi.includes('Rewrite from settings'));

  const domainFormUi = readUi('components/domains/DomainFormModal.tsx');
  check('domain form warns about Cloudflare Flexible loops before saving and renders warnings',
    domainFormUi.includes(
      "This domain is behind Cloudflare with the HTTP → HTTPS redirect on. If Cloudflare's SSL/TLS mode is Flexible the redirect loops. Set Cloudflare SSL/TLS encryption mode to Full (strict)."
    ) &&
      domainFormUi.includes('behindCloudflare') &&
      domainFormUi.includes('saved?.warnings') &&
      domainFormUi.includes('cloudflare_redirect_loop'));
  check('domains sslPathWarning copy comes from the real-file flag only',
    domainsPageUi.includes(
      "This domain's nginx config file contains backslash certificate paths, which nginx on Windows can fail to load. Run the fix (ezz domains rewrite or save the domain) to convert them."
    ) &&
      domainsPageUi.includes('domain.sslPathWarning') &&
      !/sslPathWarning\s*=.*certPath/.test(domainsPageUi));
  check('domain writes never report Saved alone when nginx did not take them',
    domainFormUi.includes("toast.success(\n        'Applied'") ||
      (domainFormUi.includes("'Applied'") &&
        domainFormUi.includes('Saved; nginx is not running, it will use this when it starts') &&
        domainFormUi.includes('nginx -t failed') &&
        domainFormUi.includes('previous configuration restored')));

  const unmanagedUi = readUi('components/ssl/UnmanagedCertsSection.tsx');
  check('unmanaged certificates section lists warnings and take-over with confirmation',
    unmanagedUi.includes('api.ssl.unmanaged') &&
      unmanagedUi.includes('api.ssl.takeOverUnmanaged') &&
      unmanagedUi.includes('Take over with Easy DevOps') &&
      unmanagedUi.includes('Issue a managed certificate for') &&
      unmanagedUi.includes('Backup, nginx -t, reload, restore on failure.') &&
      unmanagedUi.includes('EmptyState') &&
      sslPageUi.includes('<UnmanagedCertsSection'));
  check('SSL served mismatch and unused renewal note copy exist',
    readUi('lib/sslProgress.ts').includes(
      "no HTTPS server block for this domain; another file's certificate is served"
    ) &&
      readUi('lib/sslProgress.ts').includes('another server block serves this name') &&
      readUi('lib/sslProgress.ts').includes(
        'the served certificate differs from the file on disk'
      ) &&
      sslPageUi.includes("not used: SSL is off for this domain (or no file uses it)") &&
      sslPageUi.includes('tone="info"'));
  check('D.7 applyStageEvent enforces stage order and ignores late earlier running frames',
    readUi('lib/sslProgress.ts').includes('laterFinished') &&
      readUi('lib/sslProgress.ts').includes('closed to `ok`') &&
      /status:\s*'ok'/.test(readUi('lib/sslProgress.ts')) &&
      readUi('lib/sslProgress.ts').includes('stageRank(stage) > rank') &&
      readUi('lib/sslProgress.ts').includes('stageRank(stage) < rank') &&
      readUi('components/ssl/StageList.tsx').includes('stages.map((stage, index)'));

  const apiNow = readUi('lib/api.ts');
  check('api.ts uses the new 1.4.11 endpoints',
    apiNow.includes('/domains/${enc(name)}/config-status') &&
      apiNow.includes('/domains/${enc(name)}/rewrite-config') &&
      apiNow.includes('/ssl/unmanaged') &&
      apiNow.includes('/ssl/unmanaged/take-over') &&
      apiNow.includes('/nginx/owner') &&
      apiNow.includes('/nginx/owner-fix') &&
      apiNow.includes('/nginx/startup-cleanup') &&
      apiNow.includes('/nginx/conflicts') &&
      apiNow.includes('/nginx/conflicts/resolve') &&
      apiNow.includes('/service/operator-helper/'));
  check('mock covers 1.4.11 states and fixtures',
    readUi('lib/mock/fixtures.ts').includes('seedUnmanagedCertificates') &&
      readUi('lib/mock/fixtures.ts').includes('seedConflicts') &&
      readUi('lib/mock/fixtures.ts').includes('seedForeignNginxOwner') &&
      readUi('lib/mock/index.ts').includes('nginx-pending') &&
      readUi('lib/mock/index.ts').includes('service-helper-failed') &&
      readUi('lib/mock/index.ts').includes('/nginx/owner-fix') &&
      readUi('lib/mock/index.ts').includes('/ssl/unmanaged/take-over'));
  const docsUpdated =
    readUi('../../../docs-ui/patterns.md').includes('Applied and pending states (1.4.11 D.9)') ||
    (() => {
      try {
        const base = path.resolve(uiSrc, '..', '..', '..', '..', 'docs-ui');
        return (
          fs.readFileSync(path.join(base, 'patterns.md'), 'utf8').includes('Applied and pending states (1.4.11 D.9)') &&
          fs.readFileSync(path.join(base, 'components.md'), 'utf8').includes('PendingApplyBanner') &&
          fs.readFileSync(path.join(base, 'map-dashboard.md'), 'utf8').includes('1.4.11 surfaces') &&
          fs.readFileSync(path.join(base, 'data-and-api.md'), 'utf8').includes('1.4.11 additions')
        );
      } catch {
        return false;
      }
    })();
  check('docs-ui documents the 1.4.11 components, pattern and API fields', docsUpdated);

  // ── (13) Correction round: confirmations, elevation isolation, warnings, D.7 ──
  setGroup('(13) 1.4.11 correction round (static + D.7 behaviour)');

  check('operator helper actions all confirm first and uninstall explains what is removed',
    operatorPanel.includes('useConfirm') &&
      operatorPanel.includes('requestAction') &&
      operatorPanel.includes("onClick={() => void requestAction('install')}") &&
      operatorPanel.includes("onClick={() => void requestAction('start')}") &&
      operatorPanel.includes("onClick={() => void requestAction('stop')}") &&
      operatorPanel.includes("onClick={() => void requestAction('restart')}") &&
      operatorPanel.includes("onClick={() => void requestAction('uninstall')}") &&
      /const requestAction = async[\s\S]*await confirm\(\{[\s\S]*if \(!ok\) return;[\s\S]*await run\(action\);/.test(operatorPanel) &&
      operatorPanel.includes('EasyDevOps-OperatorHelper scheduled task') &&
      operatorPanel.includes('PM2 apps, nginx and certificates are untouched'));
  const helperRunBlock = operatorPanel.match(/const run = async[\s\S]*?\n  \};/)?.[0] ?? '';
  check('operator helper POST happens only in run after the confirm handler',
    helperRunBlock.includes('api.service.operatorHelperAction(action)') &&
      !/onClick=\{\(\) => void run\(/.test(operatorPanel) &&
      operatorPanel.includes("onClick={() => void requestAction('uninstall')}"));

  check('ConfigMismatchDialog confirms before rewrite and renders ElevationCallout',
    mismatchDialog.includes('const requestRewrite = async') &&
      /const requestRewrite = async[\s\S]*await confirm\(\{[\s\S]*Rewrite from settings[\s\S]*if \(!ok\) return;[\s\S]*await rewrite\(false\)/.test(mismatchDialog) &&
      mismatchDialog.includes('onClick={() => void requestRewrite()}') &&
      !mismatchDialog.includes('onClick={() => void rewrite(false)}') &&
      mismatchDialog.includes('ElevationCallout') &&
      /const refused = elevationFrom\(error\);[\s\S]*setElevation\(refused\)/.test(mismatchDialog) &&
      mismatchDialog.includes('hand_edited') &&
      mismatchDialog.includes('overwrite: true'));
  check('ConflictsPanel uses elevationFrom and renders ElevationCallout',
    conflictsPanel.includes('elevationFrom(error)') &&
      conflictsPanel.includes('setElevation(refused)') &&
      conflictsPanel.includes('<ElevationCallout') &&
      /const refused = elevationFrom\(error\);[\s\S]*if \(refused\)/.test(conflictsPanel));
  {
    const nearSkip = (needle) => {
      const at = apiNow.indexOf(needle);
      if (at < 0) return false;
      return apiNow.slice(at, at + 800).includes('skipAuthEvents: true');
    };
    check('api.ts skips global auth/blocked events for elevation-capable new calls',
      nearSkip('/rewrite-config') &&
        nearSkip('/ssl/unmanaged/take-over') &&
        nearSkip('/nginx/owner-fix') &&
        nearSkip('/nginx/startup-cleanup') &&
        nearSkip('/nginx/conflicts/resolve') &&
        nearSkip('/service/operator-helper/'));
  }
  check('NginxOwnerPanel hides when owner.supported !== true and type/mock carry it',
    ownerPanel.includes("owner.supported !== true") &&
      settingsTypes.includes('supported?: boolean') &&
      readUi('lib/mock/fixtures.ts').includes('seedUnsupportedNginxOwner') &&
      readUi('lib/mock/fixtures.ts').includes('supported: false') &&
      readUi('lib/mock/index.ts').includes('seedUnsupportedNginxOwner()'));

  check('RejectUnknownPanel reads message/output, checks pending reason, and renders warnings',
    rejectPanel.includes('readableError') &&
      rejectPanel.includes("result.pendingApply?.reason === 'nginx_stopped'") &&
      !rejectPanel.includes('result.applied === false ||') &&
      rejectPanel.includes('normalizeWarnings') &&
      rejectPanel.includes('toggleWarnings') &&
      rejectPanel.includes('Nginx warnings') &&
      rejectPanel.includes('readableError(payload, error.message)'));
  const normalizeSource = readUi('lib/warnings.ts');
  check('warnings handle string and object shapes without blank toasts',
    settingsTypes.includes('export type ApplyWarning = string | ApplyWarningObject') &&
      normalizeSource.includes('Array.isArray(raw)') &&
      normalizeSource.includes("typeof entry === 'string'") &&
      normalizeSource.includes("message ?? (fix ? 'Saved with a warning'") &&
      domainFormUi.includes('normalizeWarnings(warnings)') &&
      domainsPageUi.includes('normalizeWarnings(result.warnings)') &&
      readUi('lib/mock/index.ts').includes('nginx: [warn] conflicting server name'));
  check('mock uses matches "ok", restores take-over state on failure, and reject error shape',
    readUi('lib/mock/index.ts').includes("matches: matches ? 'ok' : 'out-of-step'") &&
      !readUi('lib/mock/index.ts').includes("matches: 'managed'") &&
      !readUi('lib/mock/fixtures.ts').includes("matches: 'managed'") &&
      (() => {
        const mock = readUi('lib/mock/index.ts');
        const start = mock.indexOf("if (path === '/ssl/unmanaged/take-over'");
        const end = mock.indexOf("if (path === '/ssl/create'", start + 1);
        const block = start >= 0 && end > start ? mock.slice(start, end) : '';
        const outcomeAt = block.indexOf('mockApplyOutcome');
        const mutateAt = block.indexOf('domain.ssl =');
        return outcomeAt >= 0 && mutateAt > outcomeAt && block.includes('return {');
      })() &&
      (() => {
        const mock = readUi('lib/mock/index.ts');
        const start = mock.indexOf("if (path === '/nginx/reject-unknown'");
        const at = mock.indexOf("fail(500, 'nginx_reload_failed'", start);
        if (at < 0) return false;
        const block = mock.slice(at, at + 420);
        return (
          block.includes("code: 'nginx_reload_failed'") &&
          block.includes('message: detail') &&
          block.includes('output: detail')
        );
      })());
  check('pm2.via is typed, seeded and sent in the Windows Server mock',
    settingsTypes.includes("via?: 'helper' | null") &&
      readUi('lib/mock/fixtures.ts').includes('via: null') &&
      readUi('lib/mock/index.ts').includes("via: 'helper'") &&
      serviceStatusUi.includes("via === 'helper'"));
  check('DomainFormModal shows the Cloudflare warning whenever behindCloudflare && ssl.redirect',
    (() => {
      const enabledBranch = domainFormUi.match(/form\.ssl\.enabled \? \([\s\S]*?\) : \(/)?.[0] ?? '';
      const warnPos = domainFormUi.indexOf('{form.behindCloudflare === true && form.ssl.redirect && (');
      const branchEnd = domainFormUi.indexOf(') : (');
      return (
        !enabledBranch.includes('CLOUDFLARE_REDIRECT_WARNING') &&
        warnPos > branchEnd &&
        domainFormUi.includes('CLOUDFLARE_REDIRECT_WARNING')
      );
    })());
  check('Settings drops the stale planned-for-1.4.11 PM2 copy',
    !settingsPage.includes('planned for 1.4.11') &&
      settingsPage.includes('restoring PM2 apps works when the operator helper is installed and connected'));

  // D.7 behavioural test: mirror applyStageEvent's ordering rule in pure JS and
  // prove a later terminal stage closes earlier running stages to ok and a
  // late earlier running frame is ignored.
  {
    const order = [
      'domain',
      'preflight',
      'account and order',
      'challenge ready',
      'waiting for validation',
      'certificate received',
      'files written',
      'https',
      'nginx config test',
      'nginx reload',
      'https verified',
    ];
    const rank = Object.fromEntries(order.map((id, index) => [id, index]));
    const terminal = (status) => status === 'ok' || status === 'failed' || status === 'skipped';
    const mirrorApply = (current, event) => {
      const previous = current[event.stage];
      if (event.status === 'running') {
        if (terminal(previous?.status)) return current;
        const r = rank[event.stage] ?? Number.MAX_SAFE_INTEGER;
        const laterFinished = Object.entries(current).some(
          ([stage, state]) =>
            stage !== event.stage &&
            (rank[stage] ?? Number.MAX_SAFE_INTEGER) > r &&
            terminal(state.status)
        );
        if (laterFinished) return current;
      }
      const next = {
        ...current,
        [event.stage]: {
          status: event.status,
          detail: event.detail ?? previous?.detail,
          elapsedMs: event.elapsedMs,
          elapsedAt: 1,
        },
      };
      if (terminal(event.status)) {
        const r = rank[event.stage] ?? Number.MAX_SAFE_INTEGER;
        for (const [stage, state] of Object.entries(next)) {
          if (stage === event.stage) continue;
          if (
            state.status === 'running' &&
            (rank[stage] ?? Number.MAX_SAFE_INTEGER) < r
          ) {
            next[stage] = { ...state, status: 'ok' };
          }
        }
      }
      return next;
    };
    let state = {
      preflight: { status: 'running', detail: 'checking', elapsedMs: 10 },
      'account and order': { status: 'running', elapsedMs: 20 },
    };
    state = mirrorApply(state, {
      stage: 'waiting for validation',
      status: 'ok',
      elapsedMs: 30,
    });
    check('D.7 behavioural: a later terminal stage closes earlier running stages to ok',
      state.preflight.status === 'ok' &&
        state['account and order'].status === 'ok' &&
        state.preflight.detail === 'checking' &&
        state['waiting for validation'].status === 'ok',
      JSON.stringify(state));
    const afterLateRunning = mirrorApply(state, {
      stage: 'preflight',
      status: 'running',
      detail: 'late frame',
      elapsedMs: 90,
    });
    check('D.7 behavioural: a late earlier running frame is ignored',
      afterLateRunning === state &&
        afterLateRunning.preflight.status === 'ok' &&
        afterLateRunning.preflight.detail === 'checking',
      JSON.stringify(afterLateRunning));
    let failedState = mirrorApply(
      { 'challenge ready': { status: 'running' }, 'waiting for validation': { status: 'running' } },
      { stage: 'waiting for validation', status: 'failed', elapsedMs: 40 }
    );
    const afterLateAfterFail = mirrorApply(failedState, {
      stage: 'challenge ready',
      status: 'running',
      elapsedMs: 50,
    });
    check('D.7 behavioural: later failed closes earlier running and rejects late running',
      failedState['challenge ready'].status === 'ok' &&
        failedState['waiting for validation'].status === 'failed' &&
        afterLateAfterFail['challenge ready'].status === 'ok',
      JSON.stringify(afterLateAfterFail));
  }

  // ── (14) 1.4.12 Part D status card + Part C Windows Server features panel ──
  setGroup('(14) 1.4.12 nginx status card pill + Windows Server features panel (static)');
  {
    const dashboardNginx = readUi('pages/NginxPage.tsx');
    const hubNginxPath = path.join(ROOT, 'hub_frontend', 'src', 'components', 'servers', 'NginxControls.tsx');
    const hubNginx = fs.existsSync(hubNginxPath) ? fs.readFileSync(hubNginxPath, 'utf8') : '';
    const docsUi = (name) => {
      const dirs = [path.join(ROOT, 'docs-ui'), path.join(ROOT, '..', 'docs-ui')];
      for (const dir of dirs) {
        const file = path.join(dir, name);
        if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
      }
      return '';
    };

    check('Part D dashboard card: no dot over the server icon and a Badge state pill',
      dashboardNginx.length > 0
      && !dashboardNginx.includes('absolute -right-0.5 -top-0.5')
      && !/relative flex size-11/.test(dashboardNginx)
      && /const stateBadge = status\?\.error\s*\?\s*\{\s*tone: 'bad' as const, label: 'Error' \}/.test(dashboardNginx)
      && /running\s*\?\s*\{\s*tone: 'ok' as const, label: 'Running' \}\s*:\s*\{\s*tone: 'neutral' as const, label: 'Stopped' \}/.test(dashboardNginx)
      && dashboardNginx.includes('<Badge tone={stateBadge.tone} dot>')
      && dashboardNginx.includes('{stateBadge.label}')
      && dashboardNginx.includes('size-11 shrink-0 items-center justify-center rounded-lg border border-line bg-raised'),
      'state badge or icon tile markup changed');
    check('Part D hub card: same clean tile and Badge pill, error prop and offline badge kept',
      hubNginx.length > 0
      && !hubNginx.includes('absolute -right-0.5 -top-0.5')
      && !/relative flex size-11/.test(hubNginx)
      && !/\bToneDot\b/.test(hubNginx)
      && /const stateBadge = nginxStatus\?\.error\s*\?\s*\{\s*tone: 'bad' as const, label: 'Error' \}/.test(hubNginx)
      && /runningNow\s*\?\s*\{\s*tone: 'ok' as const, label: 'Running' \}\s*:\s*\{\s*tone: 'neutral' as const, label: 'Stopped' \}/.test(hubNginx)
      && hubNginx.includes('<Badge tone={stateBadge.tone} dot>')
      && hubNginx.includes('<Badge tone="warn">Server offline</Badge>')
      && /error\?: string/.test(hubNginx.slice(0, 1200)),
      'hub card markup changed');
    check('Part D docs-ui documents the 1.4.12 nginx status card change',
      /Nginx status card \(1\.4\.12\)/.test(docsUi('patterns.md'))
      && docsUi('patterns.md').includes('state pill with its')
      && docsUi('patterns.md').includes('no overlaid')
      && /2026-12-18 — Nginx status moves from icon-tile dot to Badge pill \(1\.4\.12 Part D\)/.test(docsUi('decisions.md'))
      && /clean `<Server \/>` tile/.test(docsUi('components.md')));

    const panel = readUi('components/settings/ServerFeaturesPanel.tsx');
    const serviceStatus = readUi('components/settings/ServiceOperatorStatus.tsx');
    const types = readUi('lib/types.ts');
    const apiSource = readUi('lib/api.ts');
    const mockSource = readUi('lib/mock/index.ts');
    check('Part C panel renders each feature, the summary confirm dialog and per-step results',
      panel.length > 0
      && panel.includes('Windows Server features')
      && panel.includes('Enable all Windows Server features')
      && panel.includes('Undo all')
      && panel.includes('useConfirm')
      && panel.includes("snapshot.plans?.undo")
      && panel.includes("snapshot.plans?.enableAll")
      && panel.includes('stateBadge') === false
      && panel.includes('stepTone')
      && panel.includes('{step.message}')
      && panel.includes('{step.fix}')
      && panel.includes('ElevationCallout')
      && panel.includes('elevationFrom')
      && panel.includes('api.server.features')
      && panel.includes('api.server.enableAll(true)')
      && panel.includes('api.server.undo(true)')
      && panel.includes('if (!snapshot.supported) return null;'),
      'panel missing a required surface');
    check('Part C panel is rendered in Settings → Background service (ServiceOperatorStatus)',
      /import \{ ServerFeaturesPanel \} from '\.\/ServerFeaturesPanel'/.test(serviceStatus)
      && serviceStatus.includes('<ServerFeaturesPanel />'));
    check('Part C API client, types and mock cover the three server endpoints',
      types.includes('ServerFeaturesSnapshot') && types.includes('ServerFeatureActionResult')
      && types.includes('ServerFeatureResultStep') && types.includes('ServerFeaturePlan')
      && apiSource.includes("features: (signal?: AbortSignal) => request<ServerFeaturesSnapshot>('/server/features'")
      && apiSource.includes("request<ServerFeatureActionResult>('/server/features/enable-all'")
      && apiSource.includes("request<ServerFeatureActionResult>('/server/features/undo'")
      && apiSource.includes('skipAuthEvents: true')
      && mockSource.includes("'/server/features'")
      && mockSource.includes('enable-all|undo')
      && mockSource.includes('createServerFeaturesSnapshot'),
      'api/types/mock missing a part');
    check('Part C docs-ui documents the panel, API methods and decision',
      docsUi('components.md').includes('ServerFeaturesPanel')
      && docsUi('data-and-api.md').includes('server/features/enable-all')
      && docsUi('map-dashboard.md').includes('ServerFeaturesPanel')
      && docsUi('patterns.md').includes('ServerFeaturesPanel')
      && /Enable all Windows\s+Server\s+features/.test(docsUi('patterns.md'))
      && docsUi('decisions.md').includes('2026-12-18 — Windows Server features panel in Settings (1.4.12 Part C)'),
      'docs-ui missing');
  }

  // ── Teardown ─────────────────────────────────────────────────────────────
  setGroup('teardown');

  // readRegisteredRoutes() imported the routers into this process, which opens
  // the runner's SQLite database. Close it before the runner removes the
  // directory, or Windows will refuse.
  try {
    const dbMod = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'db.js')).href);
    dbMod.closeDb();
  } catch { /* never loaded */ }

  check('temporary directory removed', rmWithRetry(tmpRoot), tmpRoot);

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'─'.repeat(64)}\nTOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

function rmWithRetry(dir, attempts = 12) {
  for (let i = 0; i < attempts; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* retry */ }
    if (!fs.existsSync(dir)) return true;
    const until = Date.now() + 400;
    while (Date.now() < until) { /* brief spin; teardown is synchronous */ }
  }
  return !fs.existsSync(dir);
}

main().catch(async (err) => {
  process.stderr.write(`\nHarness error: ${err.stack}\n`);
  await stopAll();
  process.exit(1);
});
