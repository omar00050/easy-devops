/**
 * Upgrade-proof fixtures for Easy DevOps 1.4.0 ... 1.4.9 -> the CLI under test.
 *
 * Three machine shapes, every published version:
 *   - windows-server  : ProgramData\easy-devops, nginxDir, sslDir and the
 *                       Administrator's PM2 home (%USERPROFILE%\.pm2 stand-in)
 *   - linux-root      : the same, with a /root-like PM2 home and a systemd unit
 *   - windows-personal: the same under a redirected %APPDATA% profile
 *
 * Only disposable files below the caller's test root are written. This module
 * never imports src/, never runs a process and never touches a real ACL.
 * The Windows DACL state is a model consumed by the stateful fake icacls in
 * e2e/upgrade-1410.test.mjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { PUBLISHED_VERSIONS } from './upgrade-history.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const NGINX_149_DIR = path.join(HERE, 'nginx-1.4.9');

/** 1.4.0 ... 1.4.7 from the matrix, plus the 1.4.8 and 1.4.9 healthy states. */
export const UPGRADE_1410_VERSIONS = Object.freeze([...PUBLISHED_VERSIONS, '1.4.8', '1.4.9']);

export const SHAPES = Object.freeze(['windows-server', 'linux-root', 'windows-personal']);

/** The operator account recorded for the Windows Server install. */
export const OPERATOR = Object.freeze({
  sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001',
  name: 'EXAMPLE\\operator',
});

/** The elevated account running the update/repair, distinct from the operator. */
export const CURRENT_USER = Object.freeze({
  sid: 'S-1-5-21-1111111111-2222222222-3333333333-500',
  name: 'EXAMPLE\\Administrator',
});

export const SERVICE_ACCOUNT = Object.freeze({
  sid: 'S-1-5-80-1111111111-2222222222-3333333333-4444444444-5555555555',
  name: 'NT SERVICE\\EasyDevOps',
});

export const TRUSTEES = Object.freeze({
  SYSTEM: 'NT AUTHORITY\\SYSTEM',
  ADMINISTRATORS: 'BUILTIN\\Administrators',
  USERS: 'BUILTIN\\Users',
  SERVICE: SERVICE_ACCOUNT.name,
});

const HAND_EDITED_DOMAIN = 'hand-edited.example.com';

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function write(file, contents) {
  mkdir(path.dirname(file));
  fs.writeFileSync(file, contents);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function parseServerName(text) {
  const match = /^\s*server_name\s+([^;]+);/m.exec(text);
  if (!match) return null;
  const first = match[1].trim().split(/\s+/)[0];
  if (!first) return null;
  return first.startsWith('*.') ? first.slice(2) : first;
}

/** The 1.4.9 nginx fixtures: every *.conf becomes conf.d/<domain>.conf. */
function nginxCases() {
  const casesPath = path.join(NGINX_149_DIR, 'cases.json');
  let cases = [];
  try {
    cases = JSON.parse(fs.readFileSync(casesPath, 'utf8')).cases ?? [];
  } catch {
    cases = [];
  }
  const files = fs.readdirSync(NGINX_149_DIR)
    .filter((entry) => entry.endsWith('.conf'))
    .sort();
  return files.map((file) => {
    const id = file.replace(/\.conf$/, '');
    const bytes = fs.readFileSync(path.join(NGINX_149_DIR, file));
    const fromCases = cases.find((entry) => entry.id === id)?.domain ?? null;
    const domain = fromCases?.name ?? parseServerName(bytes.toString('utf8')) ?? `${id}.example.com`;
    return { id, file, bytes, domain, sourceDomain: fromCases };
  });
}

function buildDomains(sourceCases, sslDir) {
  const domains = [];
  for (const entry of sourceCases) {
    const base = entry.sourceDomain
      ? clone(entry.sourceDomain)
      : {
        name: entry.domain,
        port: 3000,
        backendHost: '127.0.0.1',
        upstreamType: 'http',
        www: false,
        wildcard: false,
        enabled: true,
        behindCloudflare: false,
        ssl: { enabled: false, certPath: '', keyPath: '', redirect: true, hsts: false, hstsMaxAge: 31536000 },
      };
    base.name = entry.domain;
    if (base.ssl) {
      base.ssl.certPath = base.ssl.enabled ? path.join(sslDir, entry.domain, 'fullchain.pem') : '';
      base.ssl.keyPath = base.ssl.enabled ? path.join(sslDir, entry.domain, 'privkey.pem') : '';
    }
    domains.push(base);
  }
  domains.push({
    name: HAND_EDITED_DOMAIN,
    port: 3001,
    backendHost: '127.0.0.1',
    upstreamType: 'http',
    www: false,
    wildcard: false,
    enabled: true,
    behindCloudflare: false,
    ssl: { enabled: false, certPath: '', keyPath: '', redirect: true, hsts: false, hstsMaxAge: 31536000 },
    performance: {
      maxBodySize: '10m', readTimeout: 60, connectTimeout: 10,
      proxyBuffers: false, gzip: true, gzipTypes: 'text/plain',
    },
    security: { rateLimit: false, rateLimitRate: 10, rateLimitBurst: 20, securityHeaders: false, custom404: false, custom50x: false },
    advanced: { accessLog: true, customLocations: '' },
  });
  return domains;
}

function writeNginx(nginxDir, sourceCases, version) {
  const confDir = path.join(nginxDir, 'conf.d');
  mkdir(confDir);
  for (const entry of sourceCases) {
    fs.writeFileSync(path.join(confDir, `${entry.domain}.conf`), entry.bytes);
  }
  const handEdited = [
    '# hand-edited by the operator after the install; not managed by Easy DevOps',
    `# fixture ${version}`,
    'server {',
    '  listen 80;',
    `  server_name ${HAND_EDITED_DOMAIN};`,
    '  location / { return 200 "hand edited\\n"; }',
    '}',
    '',
  ].join('\n');
  const handPath = path.join(confDir, `${HAND_EDITED_DOMAIN}.conf`);
  write(handPath, handEdited);
  write(path.join(nginxDir, 'nginx.conf'), 'worker_processes 1;\n# fixture nginx.conf\n');
  mkdir(path.join(nginxDir, 'logs'));
  return { confDir, handEditedPath: handPath };
}

function writeSsl(sslDir, domains, version, shape) {
  const keyPaths = [];
  const label = shape === 'windows-server' ? 'server' : shape === 'linux-root' ? 'linux' : 'personal';
  for (const domain of domains) {
    const dir = path.join(sslDir, domain.name);
    write(path.join(dir, 'fullchain.pem'),
      `-----BEGIN CERTIFICATE-----\nfixture ${version} ${label} ${domain.name}\n-----END CERTIFICATE-----\n`);
    write(path.join(dir, 'privkey.pem'),
      `-----BEGIN PRIVATE KEY-----\nfixture ${version} ${label} ${domain.name}\n-----END PRIVATE KEY-----\n`);
    keyPaths.push({ domain: domain.name, dir, keyFile: path.join(dir, 'privkey.pem') });
  }
  const accountDir = path.join(sslDir, '.account');
  const accountKey = path.join(accountDir, 'account.key');
  write(accountKey, `-----BEGIN PRIVATE KEY-----\nfixture ${version} ${label} account\n-----END PRIVATE KEY-----\n`);
  keyPaths.push({ domain: '.account', dir: accountDir, keyFile: accountKey });
  return keyPaths;
}

function writePm2Home(pm2Home, version, shape) {
  mkdir(pm2Home);
  const story = `fixture ${version} ${shape}`;
  const apps = [
    {
      name: 'api',
      pm_id: 0,
      pid: 4301,
      monit: { cpu: 1, memory: 2048 },
      pm2_env: {
        status: 'online', restart_time: 0, unstable_restarts: 0,
        exec_mode: 'fork_mode', pm_uptime: 1764000000000 + Number(version.split('.').pop()),
        pm_exec_path: `/srv/apps/api/index.js`, pm_cwd: '/srv/apps/api',
        username: 'admin', env: {}, note: story,
      },
    },
    {
      name: 'web',
      pm_id: 1,
      pid: 4302,
      monit: { cpu: 1, memory: 4096 },
      pm2_env: {
        status: 'online', restart_time: 0, unstable_restarts: 0,
        exec_mode: 'fork_mode', pm_uptime: 1764000000000 + Number(version.split('.').pop()),
        pm_exec_path: `/srv/apps/web/index.js`, pm_cwd: '/srv/apps/web',
        username: 'admin', env: {}, note: story,
      },
    },
  ];
  const dump = `${JSON.stringify(apps, null, 2)}\n`;
  const pid = '4300\n';
  write(path.join(pm2Home, 'dump.pm2'), dump);
  write(path.join(pm2Home, 'pm2.pid'), pid);
  return { dumpPm2Path: path.join(pm2Home, 'dump.pm2'), pm2PidPath: path.join(pm2Home, 'pm2.pid'), dump, pid };
}

function writeUserDataFiles(dataDir, version, shape, nginxDir, sslDir) {
  write(path.join(dataDir, 'settings.json'), `${JSON.stringify({
    fixture: true,
    version,
    shape,
    dashboardPort: 6443,
    dashboardBindAddress: '127.0.0.1',
    nginxDir,
    sslDir,
    acmeEmail: 'ops@example.com',
  }, null, 2)}\n`);
}

function writeRuntimeCopy(runtimeRoot, version) {
  write(path.join(runtimeRoot, 'node.exe'), `historical-node-for-easy-devops-${version}`);
  write(path.join(runtimeRoot, 'app', 'package.json'),
    `${JSON.stringify({ name: 'easy-devops', version }, null, 2)}\n`);
  write(path.join(runtimeRoot, 'app', 'src', 'cli', 'index.js'),
    `// Easy DevOps ${version} runtime entrypoint\n`);
  write(path.join(runtimeRoot, 'app', 'src', 'core', 'service', 'runtime-loader.mjs'),
    `// Easy DevOps ${version} runtime loader\n`);
  write(path.join(runtimeRoot, 'app', 'src', 'core', 'service', 'runtime-register.mjs'),
    `// Easy DevOps ${version} runtime register\n`);
}

function writeServiceXml(file, version, dataDir) {
  const node = path.join(dataDir, 'runtime', 'node.exe');
  const entry = path.join(dataDir, 'runtime', 'app', 'src', 'cli', 'index.js');
  write(file, `<service>
  <id>EasyDevOps</id>
  <name>Easy DevOps</name>
  <description>Easy DevOps background service from ${version}</description>
  <executable>${node}</executable>
  <arguments>${entry} daemon</arguments>
  <env name="EASY_DEVOPS_DATA_DIR" value="${dataDir}"/>
  <onfailure action="restart" delay="5 sec"/>
  <logmode>roll</logmode>
</service>
`);
}

function writeDatabase(file, entries) {
  mkdir(path.dirname(file));
  let Database;
  try {
    Database = require('better-sqlite3');
  } catch (error) {
    throw new Error(`the upgrade fixture needs better-sqlite3 to write a real database: ${error.message}`);
  }
  fs.rmSync(file, { force: true });
  const handle = new Database(file);
  try {
    handle.exec('CREATE TABLE IF NOT EXISTS gooddb (key TEXT PRIMARY KEY, value TEXT)');
    const insert = handle.prepare('INSERT OR REPLACE INTO gooddb (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(entries)) {
      insert.run(key, JSON.stringify(value));
    }
  } finally {
    handle.close();
  }
}

function databaseEntries({ version, shape, nginxDir, sslDir, dataDir, startupDir, supervisorPath }) {
  const config = {
    dashboardPort: 6443,
    dashboardBindAddress: '127.0.0.1',
    dashboardAuth: 'password',
    dashboardPassword: '',
    dashboardPasswordHash: 'fixture-scrypt-hash',
    dashboardUi: 'new',
    dashboardUiMigrated: true,
    acmeEmail: 'ops@example.com',
    acmeChallengePort: 8089,
    sslChallengeMode: 'auto',
    acmeStaging: false,
    sslAutoRenew: true,
    sslAutoRenewDays: 7,
    deployHook: { enabled: false, port: 6445, bind: '127.0.0.1', domain: null },
    deployDir: null,
    rejectUnknownDomains: false,
    rejectUnknownNotice: false,
    rejectUnknownMigrated: true,
    nginxDir,
    sslDir,
    os: shape === 'linux-root' ? 'linux' : 'win32',
  };

  let serviceState;
  if (shape === 'windows-server') {
    serviceState = {
      mode: 'server',
      mechanism: 'winsw',
      installedAt: '2026-11-24T15:30:00.000Z',
      operator: { sid: OPERATOR.sid, name: OPERATOR.name },
    };
  } else if (shape === 'windows-personal') {
    serviceState = {
      mode: 'personal',
      mechanism: 'startup-supervisor',
      installedAt: '2026-11-24T15:30:00.000Z',
      nodeExe: path.join(dataDir, 'old-node.exe'),
      entry: path.join(dataDir, 'old-package', 'src', 'cli', 'index.js'),
      launcher: path.join(startupDir, 'easy-devops-daemon.cmd'),
      supervisor: supervisorPath,
      dataDir,
      stoppedAt: null,
    };
  } else {
    serviceState = {
      mode: null,
      mechanism: 'systemd',
      installedAt: '2026-11-24T15:30:00.000Z',
      operator: null,
    };
  }

  return {
    config,
    domains: null, // filled by the caller after domains are built
    'hub-link': { paired: false, version },
    'hub-permissions': {},
    'hub-revision': 7,
    'service-state': serviceState,
    sslAutoRenewState: {},
    deployApps: [],
    'dashboard-pid': null,
    'dashboard-port': null,
    'setup-code': null,
    session_secret: 'fixture-session-secret',
    'system-detection': { os: shape === 'linux-root' ? 'linux' : 'win32', version },
    notification_channels: [{
      id: 'ops', type: 'discord', name: 'Ops', enabled: false, url: 'https://example.invalid/webhook',
    }],
    domain_notification_config: {
      'plain.example.com': { channels: ['ops'] },
    },
    notification_state: {
      'cert_expiry:secure.example.com': { lastSentAt: 1764000000000 },
    },
  };
}

function writeHealthyPersonalFiles(dataDir, startupDir, version) {
  mkdir(startupDir);
  const supervisorPath = path.join(dataDir, 'daemon-supervisor.cmd');
  const launcherPath = path.join(startupDir, 'easy-devops-daemon.cmd');
  write(supervisorPath, `@echo off\r\nrem fixture Personal supervisor ${version}\r\nexit /b 0\r\n`);
  write(launcherPath, `@echo off\r\nrem fixture Personal launcher ${version}\r\nexit /b 0\r\n`);
  return { supervisorPath, launcherPath };
}

/**
 * Writes one fixture for `version` in `shape` below `root`.
 */
function materializeOne(root, version, shape) {
  const shapeRoot = path.join(root, `${version}-${shape}`);
  mkdir(shapeRoot);

  const nginxDir = path.join(shapeRoot, 'nginx');
  const sslDir = path.join(shapeRoot, 'ssl');
  const sourceCases = nginxCases();
  const nginx = writeNginx(nginxDir, sourceCases, version);
  const domains = buildDomains(sourceCases, sslDir);
  const keyPaths = writeSsl(sslDir, domains, version, shape);

  const fixture = {
    name: `${version}-${shape}`,
    version,
    shape,
    root: shapeRoot,
    nginxDir,
    sslDir,
    domains,
    keyPaths,
    handEditedConf: nginx.handEditedPath,
  };

  if (shape === 'windows-server') {
    const programData = path.join(shapeRoot, 'ProgramData');
    const dataDir = path.join(programData, 'easy-devops');
    const appDataDir = path.join(shapeRoot, 'AppData');
    const userHome = path.join(shapeRoot, 'Users', 'admin');
    const pm2Home = path.join(userHome, '.pm2');
    mkdir(appDataDir);
    mkdir(dataDir);
    write(path.join(dataDir, '.server-mode'),
      `${JSON.stringify({ version, enabledAt: '2026-11-24T15:30:00.000Z' }, null, 2)}\n`);
    const binDir = path.join(dataDir, 'bin');
    write(path.join(binDir, 'EasyDevOps.exe'), `fixture-winsw-${version}`);
    write(path.join(binDir, 'EasyDevOps.exe.prev'), `fixture-winsw-prev-${version}`);
    writeServiceXml(path.join(binDir, 'EasyDevOps.xml'), version, dataDir);
    const runtimeRoot = path.join(dataDir, 'runtime');
    writeRuntimeCopy(runtimeRoot, version);
    writeUserDataFiles(dataDir, version, shape, nginxDir, sslDir);
    const pm2 = writePm2Home(pm2Home, version, shape);
    const entries = databaseEntries({
      version, shape, nginxDir, sslDir, dataDir,
      startupDir: null, supervisorPath: null,
    });
    entries.domains = domains;
    const dbPath = path.join(dataDir, 'easy-devops.sqlite');
    writeDatabase(dbPath, entries);
    Object.assign(fixture, {
      programData,
      dataDir,
      dbPath,
      appDataDir,
      userHome,
      pm2Home,
      binDir,
      runtimeRoot,
      xmlPath: path.join(binDir, 'EasyDevOps.xml'),
      markerPath: path.join(dataDir, '.server-mode'),
      operator: OPERATOR,
      currentUser: CURRENT_USER,
      serviceAccount: SERVICE_ACCOUNT,
      pm2,
    });
    return fixture;
  }

  if (shape === 'linux-root') {
    const homeDir = path.join(shapeRoot, 'root-home');
    const dataDir = path.join(shapeRoot, 'data');
    const pm2Home = path.join(homeDir, '.pm2');
    mkdir(dataDir);
    mkdir(homeDir);
    const startupDir = path.join(shapeRoot, 'etc', 'systemd', 'system');
    mkdir(startupDir);
    const unitPath = path.join(startupDir, 'easy-devops.service');
    const runtimeRoot = path.join(dataDir, 'runtime');
    const runtimeNodePath = path.join(runtimeRoot, 'node');
    mkdir(runtimeRoot);
    // A symlink to this Node makes the fixture's pinned runtime a known version
    // without spawning it; a non-POSIX host cannot create it and never runs the
    // Linux-root group.
    try {
      fs.symlinkSync(process.execPath, runtimeNodePath);
    } catch {
      write(runtimeNodePath, 'fixture pinned node (not a symlink on this host)\n');
    }
    write(path.join(runtimeRoot, 'node.version'), `${process.version}\n`);
    writeUserDataFiles(dataDir, version, shape, nginxDir, sslDir);
    write(unitPath, `[Unit]
Description=Easy DevOps background service (${version})
After=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/usr/lib/node_modules/easy-devops
ExecStart=${runtimeNodePath} /usr/lib/node_modules/easy-devops/src/cli/index.js daemon
Restart=always
RestartSec=5
Environment=NODE_OPTIONS=
Environment=NODE_PATH=
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
`);
    const pm2 = writePm2Home(pm2Home, version, shape);
    const entries = databaseEntries({
      version, shape, nginxDir, sslDir, dataDir,
      startupDir: null, supervisorPath: null,
    });
    entries.domains = domains;
    const dbPath = path.join(dataDir, 'easy-devops.sqlite');
    writeDatabase(dbPath, entries);
    Object.assign(fixture, {
      homeDir,
      dataDir,
      dbPath,
      pm2Home,
      unitPath,
      runtimeRoot,
      runtimeNodePath,
      pm2,
    });
    return fixture;
  }

  // windows-personal
  const programData = path.join(shapeRoot, 'ProgramData');
  const appDataDir = path.join(shapeRoot, 'AppData');
  const dataDir = path.join(appDataDir, 'easy-devops');
  const userHome = path.join(shapeRoot, 'Users', 'admin');
  const pm2Home = path.join(userHome, '.pm2');
  const startupDir = path.join(appDataDir, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  mkdir(programData);
  mkdir(dataDir);
  writeUserDataFiles(dataDir, version, shape, nginxDir, sslDir);
  const personalFiles = writeHealthyPersonalFiles(dataDir, startupDir, version);
  const pm2 = writePm2Home(pm2Home, version, shape);
  const entries = databaseEntries({
    version, shape, nginxDir, sslDir, dataDir,
    startupDir, supervisorPath: personalFiles.supervisorPath,
  });
  entries.domains = domains;
  const dbPath = path.join(dataDir, 'easy-devops.sqlite');
  writeDatabase(dbPath, entries);
  Object.assign(fixture, {
    programData,
    appDataDir,
    dataDir,
    dbPath,
    userHome,
    pm2Home,
    startupDir,
    launcherPath: personalFiles.launcherPath,
    supervisorPath: personalFiles.supervisorPath,
    operator: null,
    currentUser: CURRENT_USER,
    serviceAccount: null,
    pm2,
  });
  return fixture;
}

/**
 * Materializes every requested version/shape below `root`.
 *
 * @param {string} root absolute directory inside the test data root
 * @param {{ versions?: string[], shapes?: string[] }} [options]
 * @returns {Array<Object>}
 */
export function materializeUpgrade1410Fixtures(root, {
  versions = UPGRADE_1410_VERSIONS,
  shapes = SHAPES,
} = {}) {
  if (!root || !path.isAbsolute(root)) throw new Error('fixture root must be absolute');
  mkdir(root);
  const fixtures = [];
  for (const version of versions) {
    for (const shape of shapes) {
      fixtures.push(materializeOne(root, version, shape));
    }
  }
  return fixtures;
}
