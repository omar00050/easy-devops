/**
 * 1.4.10 G.4: the daemon regenerates managed domain configs once per package
 * version (core/daemon/run.js runConfigUpgrade). A failure is not recorded,
 * so the next start tries again; a success is recorded and never repeated.
 * regenerateManagedConfs itself is proven in e2e/nginx-safety.test.mjs; here
 * it is injected.
 */
import './lib/guard.mjs';

const results = [];
function check(label, passed, detail = '') {
  results.push({ label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${!passed && detail ? `  (${detail})` : ''}\n`);
}

const srcUrl = (p) => new URL(`../src/${p}`, import.meta.url).href;

const run = await import(srcUrl('core/daemon/run.js'));
const db = await import(srcUrl('core/db.js'));

db.dbSet(run.CONFIG_UPGRADE_KEY, null);
let calls = 0;
const failing = async () => { calls += 1; return { ok: false, restored: true, error: 'nginx: [emerg] boom\nsecond line' }; };
const first = await run.runConfigUpgrade({ regenerateManagedConfs: failing });
check('a failed regeneration reports the first line and that the files were restored',
  /^failed - nginx: \[emerg\] boom; previous files restored: yes$/.test(first), first);
check('a failure is not recorded', !db.dbGet(run.CONFIG_UPGRADE_KEY)?.version);

const succeeding = async () => { calls += 1; return { ok: true, regenerated: ['a.conf'], skippedHandEdited: [{}] }; };
const second = await run.runConfigUpgrade({ regenerateManagedConfs: succeeding });
check('the next start tries again and records success', /^done - regenerated 1, hand-edited left alone 1$/.test(second)
  && typeof db.dbGet(run.CONFIG_UPGRADE_KEY)?.version === 'string', second);

const before = calls;
const third = await run.runConfigUpgrade({ regenerateManagedConfs: succeeding });
check('once done for this version it never runs again', /^skipped - already done/.test(third) && calls === before, third);

const throwing = async () => { throw new Error('kaput \u2014 non-ascii'); };
db.dbSet(run.CONFIG_UPGRADE_KEY, null);
const fourth = await run.runConfigUpgrade({ regenerateManagedConfs: throwing });
check('a throw never escapes and the log line stays ASCII', /^failed - kaput \? non-ascii$/.test(fourth), fourth);

check('without an injected regenerator under the test guard it never touches nginx',
  (await run.runConfigUpgrade({})) === 'skipped - test mode');

const failed = results.filter((r) => !r.passed);
process.stdout.write(`\nTOTAL ${results.length}   PASS ${results.length - failed.length}   FAIL ${failed.length}\n`);
process.exit(failed.length ? 1 : 0);
