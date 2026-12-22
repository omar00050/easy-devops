/**
 * 1.4.20 — what the real Linux test found on a fresh Debian 13 server, as a
 * non-root user following the docs (docs-rev/fix-report-1.4.20.md, "Real Linux
 * test"). Each group is one finding; all run on any OS through pure functions,
 * injected parameters and source rules, so no real nginx, sudo or folder is
 * touched.
 *
 * Run with:  node e2e/run.mjs linux-real-1420
 */

// MUST be the first import: see e2e/run.mjs and e2e/lib/guard.mjs.
import './lib/guard.mjs';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcUrl = (rel) => pathToFileURL(path.join(ROOT, 'src', rel)).href;
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
let group = '';
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${String(detail).slice(0, 300)})` : ''}\n`);
}

/** `nginx -t` as a non-root user on Debian 13 (nginx 1.26.3), verbatim. */
const DEBIAN13_NONROOT_TEST = {
  success: false,
  stdout: '',
  stderr: [
    '2026/12/22 10:26:41 [warn] 6965#6965: the "user" directive makes sense only if the master process runs with super-user privileges, ignored in /etc/nginx/nginx.conf:1',
    'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok',
    '2026/12/22 10:26:41 [emerg] 6965#6965: open() "/run/nginx.pid" failed (13: Permission denied)',
    'nginx: configuration file /etc/nginx/nginx.conf test failed',
  ].join('\n'),
};

async function main() {
  const platform = await import(srcUrl('core/platform.js'));

  setGroup('F2: the distribution nginx in /usr/sbin is found for a non-root user');
  {
    const debianUser = '/usr/local/bin:/usr/bin:/bin:/usr/games';
    const out = platform.withSbinPath(debianUser);
    check('a Debian user PATH gets /usr/local/sbin, /usr/sbin, /sbin appended, own order first',
      out === `${debianUser}:/usr/local/sbin:/usr/sbin:/sbin`, out);
    check('nothing is duplicated when they are already there',
      platform.withSbinPath('/usr/sbin:/usr/bin') === '/usr/sbin:/usr/bin:/usr/local/sbin:/sbin');
    check('an empty PATH still gets the system directories', platform.withSbinPath('') === '/usr/local/sbin:/usr/sbin:/sbin');
    const src = read('src/core/platform.js');
    check('platform.js applies it to process.env.PATH on Linux only',
      /if \(!isWindows\) process\.env\.PATH = withSbinPath\(process\.env\.PATH\);/.test(src));
  }

  setGroup('F3: a valid config tested without root counts as valid (nginx 1.26 prints the pid error as [emerg])');
  {
    check('Debian 13 non-root `nginx -t` of a valid config → ok', platform.isNginxTestOk(DEBIAN13_NONROOT_TEST) === true);
    const realError = {
      ...DEBIAN13_NONROOT_TEST,
      stderr: `${DEBIAN13_NONROOT_TEST.stderr}\n2026/12/22 10:30:00 [emerg] 7000#7000: unknown directive "proxy_passs" in /etc/nginx/conf.d/x.conf:9`,
    };
    check('…plus any other [emerg] → not ok', platform.isNginxTestOk(realError) === false);
    const syntaxError = {
      success: false, stdout: '',
      stderr: 'nginx: [emerg] unexpected "}" in /etc/nginx/conf.d/x.conf:12\nnginx: configuration file /etc/nginx/nginx.conf test failed',
    };
    check('a syntax error (no "syntax is ok") → not ok', platform.isNginxTestOk(syntaxError) === false);
    const otherPid = {
      ...DEBIAN13_NONROOT_TEST,
      stderr: DEBIAN13_NONROOT_TEST.stderr.replace('(13: Permission denied)', '(2: No such file or directory)'),
    };
    check('a pid error that is not a permission denial → not ok', platform.isNginxTestOk(otherPid) === false);
    const older = {
      success: false, stdout: '',
      stderr: 'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: [alert] could not open error log file\nnginx: configuration file /etc/nginx/nginx.conf test failed\nopen() "/run/nginx.pid" failed (13: Permission denied)',
    };
    check('the older wording (no [emerg]) is still ok', platform.isNginxTestOk(older) === true);
    const svc = read('src/core/nginx-service.js');
    check('nginx-service.js keeps no inline copy of the rule; runNginxTest uses isNginxTestOk',
      !svc.includes("'[emerg]'") && /const ok = result\?\.success === true \|\| \(!isWindows && isNginxTestOk\(result\)\);/.test(svc));
  }

  setGroup('F4: after Settings → Linux Permissions, nginx/SSL writes are allowed (the guard probes conf.d, not /etc/nginx)');
  {
    const { checkConfigDirAccess } = await import(srcUrl('core/configDirAccess.js'));
    const probed = [];
    const fakeFs = {
      readdirSync: (dir) => { probed.push(dir); return []; },
      writeFileSync: () => {},
      unlinkSync: () => {},
    };
    const linux = checkConfigDirAccess({ nginxDir: '/etc/nginx', sslDir: '/etc/easy-devops/ssl', windows: false, fsApi: fakeFs });
    check('Linux probes /etc/nginx/conf.d and the SSL folder, never /etc/nginx itself',
      linux.ok && JSON.stringify(probed) === JSON.stringify(['/etc/nginx/conf.d', '/etc/easy-devops/ssl']), JSON.stringify(probed));
    probed.length = 0;
    const deniedFs = {
      readdirSync: (dir) => { probed.push(dir); if (dir === '/etc/nginx/conf.d') { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return []; },
      writeFileSync: () => {}, unlinkSync: () => {},
    };
    const denied = checkConfigDirAccess({ nginxDir: '/etc/nginx', sslDir: '/etc/easy-devops/ssl', windows: false, fsApi: deniedFs });
    check('a conf.d the user cannot write is still refused, with the Linux fix',
      denied.ok === false && denied.failures[0].dir === '/etc/nginx/conf.d' && /Linux Permissions/.test(denied.fix), JSON.stringify(denied.failures));
    probed.length = 0;
    checkConfigDirAccess({ nginxDir: 'C:\\nginx', sslDir: 'C:\\ssl', windows: true, fsApi: fakeFs });
    check('Windows still probes the whole nginx folder', JSON.stringify(probed) === JSON.stringify(['C:\\nginx', 'C:\\ssl']), JSON.stringify(probed));
    const perms = read('src/core/permissions.js');
    check('…which matches what the Linux setup hands over (conf.d and the SSL folder)',
      /MANAGED_LINUX_DIRS = Object\.freeze\(\[\s*LINUX_SSL_DIR,\s*LINUX_NGINX_CONF_DIR,\s*\]\)/.test(perms));
  }

  setGroup('F4b: --json gets JSON for the access refusal');
  {
    const { ensureConfigDirAccess } = await import(srcUrl('cli/commands/access.js'));
    const lines = [];
    const r = await ensureConfigDirAccess({
      args: ['nginx', 'reload', '--json'],
      json: true,
      deps: {
        isWindows: false,
        config: { nginxDir: '/etc/nginx', sslDir: '/etc/easy-devops/ssl' },
        checkConfigDirAccess: () => ({ ok: false, failures: [{ dir: '/etc/nginx/conf.d', status: 'denied', code: 'EACCES' }], fix: 'the fix' }),
        log: (t) => lines.push(t),
      },
    });
    let parsed = null;
    try { parsed = JSON.parse(lines[0]); } catch { /* reported below */ }
    check('one JSON document with ok:false, a code, the fix and the folder',
      r.proceed === false && lines.length === 1 && parsed?.ok === false && parsed.code === 'config_dir_access_denied'
      && parsed.error === 'the fix' && parsed.dirs[0] === '/etc/nginx/conf.d', lines[0]);
    const plain = [];
    await ensureConfigDirAccess({
      json: false,
      deps: {
        isWindows: false, config: {},
        checkConfigDirAccess: () => ({ ok: false, failures: [], fix: 'the fix' }),
        log: (t) => plain.push(t),
      },
    });
    check('without --json it stays a plain line', plain[0] === '  the fix', plain[0]);
  }

  setGroup('F5: the dashboard\'s Linux fix text says "sudo" once');
  {
    const src = read('src/dashboard/lib/accessErrors.js');
    check('the bare command is handed to accessFix on Linux',
      /accessFix\(\{ windows, command: windows \? resolvedCommand : resolvedCommand\.replace\(\/\^sudo\\s\+\/, ''\) \}\)/.test(src));
    const { accessFix } = await import(srcUrl('core/configDirAccess.js'));
    const fix = accessFix({ windows: false, command: 'ezz --dash' });
    check('accessFix adds exactly one sudo', /\(sudo ezz --dash\)/.test(fix) && !/sudo sudo/.test(fix), fix);
  }

  setGroup('F1: "Install nginx" refreshes the package lists first');
  {
    const src = read('src/cli/managers/nginx-manager.js');
    check('the menu runs apt-get update before apt-get install',
      src.includes("runInteractive('sudo apt-get update && sudo apt-get install -y nginx')"));
    check('and prints the same commands by hand when it fails',
      src.includes('sudo apt-get update && sudo apt-get install -y nginx'));
  }

  setGroup('F6: PM2 apps come back after a reboot when pm2 is in the user\'s npm prefix');
  {
    const sd = await import(srcUrl('core/service/systemd.js'));
    const userPath = '/usr/local/bin:/usr/bin:/bin:/usr/games:/opt/npm/bin:/data/home/.nvm/versions/node/v22.0.0/bin:relative/bin:/tmp/x y';
    const sp = sd.serviceSearchPath({ envPath: userPath });
    const dirs = sp.split(':');
    check('the service PATH keeps the user\'s npm prefix and nvm bin, in their order',
      dirs.indexOf('/opt/npm/bin') > -1 && dirs.indexOf('/data/home/.nvm/versions/node/v22.0.0/bin') > dirs.indexOf('/opt/npm/bin'), sp);
    check('relative or unsafe entries are dropped', !dirs.includes('relative/bin') && !dirs.some((d) => d.includes(' ')), sp);
    check('systemd\'s own directories are always there (sbin included)',
      sd.SYSTEMD_DEFAULT_PATH.every((d) => dirs.includes(d)), sp);
    const unit = sd.buildUnit({
      nodeExe: '/home/u/.config/easy-devops/runtime/node', entry: '/opt/npm/lib/node_modules/easy-devops/src/cli/index.js',
      user: 'u', dataDir: '/home/u/.config/easy-devops', searchPath: sp,
    });
    check('the unit carries it as one Environment=PATH= line in [Service]',
      (unit.match(/^Environment="?PATH=/gm) ?? []).length === 1
      && JSON.stringify(sd.unitSearchPathDirs(unit)) === JSON.stringify(dirs), unit.split('\n').find((l) => l.includes('PATH=')));
    const rootRepair = sd.serviceSearchPath({ envPath: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', previousUnit: unit });
    check('a repair run with root\'s PATH keeps the directories the unit already had',
      rootRepair.split(':').includes('/opt/npm/bin'), rootRepair);
    check('install and repair both pass it', /buildUnit\(\{ nodeExe, entry, user, dataDir, nodeVersion, searchPath: serviceSearchPath\(\) \}\)/.test(read('src/core/service/systemd.js'))
      && /searchPath: serviceSearchPath\(\{ previousUnit: previous \}\)/.test(read('src/core/service/systemd.js')));

    check('F8: the unit stops only the daemon (KillMode=process), so PM2 apps survive a service restart',
      (unit.match(/^KillMode=process$/gm) ?? []).length === 1 && !/^KillMode=(?!process$)/m.test(unit));

    const rr = await import(srcUrl('core/rebootReadiness.js'));
    const hidden = rr.evaluateRebootWarnings({ isWindows: false, servicePm2Visible: false, dumpNames: ['ez-ezapp'] });
    check('the reboot check warns when saved apps exist and the service cannot see pm2',
      hidden.some((w) => w.code === 'pm2_not_visible_to_service' && w.severity === 'danger' && /ezz service repair/.test(w.fix)), JSON.stringify(hidden));
    check('…and not when it can, or when nothing is saved',
      !rr.evaluateRebootWarnings({ isWindows: false, servicePm2Visible: true, dumpNames: ['a'] }).some((w) => w.code === 'pm2_not_visible_to_service')
      && !rr.evaluateRebootWarnings({ isWindows: false, servicePm2Visible: false, dumpNames: [] }).some((w) => w.code === 'pm2_not_visible_to_service'));
    const collected = await rr.collectRebootInputs({ deps: { isWindows: false, servicePm2Visible: false, dumpNames: ['x'] } });
    check('collectRebootInputs passes the injected fact through', collected.servicePm2Visible === false);
  }

  const failed = results.filter((r) => !r.passed);
  process.stdout.write(`\n${'='.repeat(62)}\n`);
  process.stdout.write(`TOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('\nFailures:\n');
    for (const f of failed) process.stdout.write(`  [${f.group}] ${f.label} ${f.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  process.stdout.write(`FATAL ${error?.stack ?? error}\n`);
  process.exit(1);
});
