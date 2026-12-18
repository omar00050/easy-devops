/**
 * Operator task XML suite (1.4.12, Part A): validates the generated Windows
 * Task Scheduler XML for the operator helper against the vendored official
 * Task Scheduler XSD fixture, proves the validator rejects schema violations,
 * checks the UTF-16 LE + BOM bytes, and exercises `dryRunOperatorInstall`.
 *
 * No real scheduled task, icacls, PowerShell, ACL or data directory is
 * touched; the dry-run only reads two temporary fixture files.
 *
 * Run with:  node e2e/run.mjs operator-task-xml
 */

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
function setGroup(g) { group = g; process.stdout.write(`\n-- ${g}\n`); }
function check(label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  process.stdout.write(`   ${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}\n`);
}

function scratch(name) {
  const dir = path.join(TEST_DATA_DIR, 'scratch', 'operator-task-xml', name);
  assertInsideTestDataDir(dir, `create scratch ${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

async function main() {
  const helper = await import(srcUrl('core/service/operatorHelper.js'));
  const { validateXmlAgainstXsd } = await import('./lib/xsd-validate.mjs');
  const xsd = fs.readFileSync(path.join(ROOT, 'e2e', 'fixtures', 'task-scheduler-schema.xsd'), 'utf8');

  // ── 1. generated XML validates against the official XSD ──────────────────
  setGroup('1. generated task XML validates against the official Task Scheduler XSD');
  const base = {
    nodeExe: 'C:\\ProgramData\\easy-devops\\runtime\\node.exe',
    entryScript: 'C:\\ProgramData\\easy-devops\\runtime\\app\\src\\cli\\index.js',
    operatorUserId: 'CONTOSO\\ops',
    workingDir: 'C:\\Users\\ops',
  };
  const variants = [
    ['local account', { operatorUserId: 'WIN-SERVER\\Administrator' }],
    ['domain account', { operatorUserId: 'CONTOSO\\ops' }],
    ['account name with spaces', { operatorUserId: 'CONTOSO\\Ops Team' }],
    ['account name with an ampersand', { operatorUserId: 'CONTOSO\\R&D' }],
    ['paths with spaces', {
      nodeExe: 'C:\\Program Files\\Easy DevOps\\runtime\\node.exe',
      entryScript: 'C:\\Program Files\\Easy DevOps\\runtime\\app\\src\\cli\\index.js',
      workingDir: 'C:\\Program Files\\Easy DevOps\\work',
    }],
    ['working directory with XML-special characters', {
      workingDir: 'C:\\Users\\Ops & <Admin> \\ "work" \\ \'dir\'',
    }],
  ];
  for (const [label, overrides] of variants) {
    const opts = { ...base, ...overrides };
    const xml = helper.buildHelperTaskXml(opts);
    const xsdResult = validateXmlAgainstXsd(xml, xsd);
    const local = helper.validateHelperTaskXml(xml);
    check(`${label}: valid against the official XSD and the runtime validator`,
      xsdResult.ok === true && local.ok === true,
      JSON.stringify({ xsd: xsdResult.errors.slice(0, 2), local: local.problems.slice(0, 2) }));
  }
  {
    const xml = helper.buildHelperTaskXml({
      ...base,
      nodeExe: 'C:\\Program Files\\Easy DevOps\\runtime\\node.exe',
      entryScript: 'C:\\Program Files\\Easy DevOps\\runtime\\app\\src\\cli\\index.js',
      operatorUserId: 'CONTOSO\\R&D <ops> "team" \'one\'',
      workingDir: 'C:\\Users\\Ops & <Admin>',
    });
    check('every inserted value is XML-escaped (including the quoted entry script)',
      xml.includes('<UserId>CONTOSO\\R&amp;D &lt;ops&gt; &quot;team&quot; &apos;one&apos;</UserId>')
      && xml.includes('<WorkingDirectory>C:\\Users\\Ops &amp; &lt;Admin&gt;</WorkingDirectory>')
      && xml.includes('<Arguments>&quot;C:\\Program Files\\Easy DevOps\\runtime\\app\\src\\cli\\index.js&quot; _operator-helper</Arguments>')
      && !xml.includes('<Arguments>"'));
    check('the declaration says UTF-16 and Task version 1.3 with the official namespace',
      xml.startsWith('<?xml version="1.0" encoding="UTF-16"?>\n')
      && xml.includes('<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">'));
    check('S4U, LeastPrivilege, BootTrigger, IgnoreNew, PT0S and RestartOnFailure PT1M x3 are present',
      xml.includes('<LogonType>S4U</LogonType>')
      && xml.includes('<RunLevel>LeastPrivilege</RunLevel>')
      && !xml.includes('HighestAvailable')
      && /<BootTrigger>\s*<Enabled>true<\/Enabled>\s*<\/BootTrigger>/.test(xml)
      && xml.includes('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>')
      && xml.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
      && xml.includes('<Interval>PT1M</Interval>') && xml.includes('<Count>3</Count>'));
    check('booleans are lowercase and no required element is empty',
      !/<Enabled>\s*<\/Enabled>/.test(xml)
      && /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/.test(xml)
      && /<Enabled>true<\/Enabled>/.test(xml)
      && !/<Command>\s*<\/Command>/.test(xml)
      && !/<Arguments>\s*<\/Arguments>/.test(xml)
      && !/<UserId>\s*<\/UserId>/.test(xml));
    check('the runtime validator accepts the fully escaped document',
      helper.validateHelperTaskXml(xml).ok === true, helper.validateHelperTaskXml(xml).problems.join('; '));
  }

  // ── 2. validation rejects schema/semantic violations ─────────────────────
  setGroup('2. XSD and runtime validation reject invalid task XML');
  {
    const xml = helper.buildHelperTaskXml(base);
    const bad = (name, mutated, expectXsdFail = true) => {
      const r = validateXmlAgainstXsd(mutated, xsd);
      const local = helper.validateHelperTaskXml(mutated);
      check(`${name}: XSD ${expectXsdFail ? 'rejects' : 'allows'} and runtime rejects`,
        (expectXsdFail ? r.ok === false : r.ok === true) && local.ok === false,
        JSON.stringify({ xsd: r.ok, local: local.problems.slice(0, 2) }));
    };
    bad('Task version 1.2', xml.replace('version="1.3"', 'version="1.2"'));
    bad('LogonType BadType', xml.replace('<LogonType>S4U</LogonType>', '<LogonType>BadType</LogonType>'));
    bad('Priority 99', xml.replace('<Priority>7</Priority>', '<Priority>99</Priority>'));
    bad('empty Command', xml.replace(/<Command>[^<]*<\/Command>/, '<Command></Command>'));
    bad('missing Actions', xml.replace(/  <Actions[\s\S]*<\/Actions>\n/, ''));
    bad('unknown Settings element', xml.replace('  </Settings>', '    <Bogus>true</Bogus>\n  </Settings>'));
    bad('LogonType Password (schema allows, the helper requires S4U)',
      xml.replace('<LogonType>S4U</LogonType>', '<LogonType>Password</LogonType>'), false);
    bad('RunLevel HighestAvailable (schema allows, the helper requires LeastPrivilege)',
      xml.replace('<RunLevel>LeastPrivilege</RunLevel>', '<RunLevel>HighestAvailable</RunLevel>'), false);
    bad('missing LogonType (schema allows the element to be omitted)',
      xml.replace('      <LogonType>S4U</LogonType>\n', ''), false);
    bad('unquoted entry script in Arguments',
      xml.replace(/&quot;[^&]*&quot; _operator-helper/, 'C:\\ProgramData\\easy-devops\\runtime\\app\\src\\cli\\index.js _operator-helper'), false);
    bad('decoded UTF-8 declaration',
      xml.replace('encoding="UTF-16"', 'encoding="UTF-8"'), false);
    const unescaped = xml.replace('CONTOSO\\ops', 'CONTOSO\\R&D');
    const unescapedResult = validateXmlAgainstXsd(unescaped, xsd);
    check('an unescaped ampersand is rejected as not well-formed',
      unescapedResult.ok === false && helper.validateHelperTaskXml(unescaped).ok === false,
      unescapedResult.errors[0]);
    check('the unmutated XML remains valid at the end of the group',
      validateXmlAgainstXsd(xml, xsd).ok === true && helper.validateHelperTaskXml(xml).ok === true);
  }

  // ── 3. bytes: UTF-16 LE with BOM ─────────────────────────────────────────
  setGroup('3. encodeHelperTaskXml writes UTF-16 LE with a BOM; required fields cannot be empty');
  {
    const xml = helper.buildHelperTaskXml(base);
    const bytes = helper.encodeHelperTaskXml(xml);
    const decoded = bytes.toString('utf16le');
    check('the buffer starts with FF FE and decodes to the UTF-16 declaration',
      bytes[0] === 0xFF && bytes[1] === 0xFE
      && decoded.charCodeAt(0) === 0xFEFF
      && decoded.slice(1).startsWith('<?xml version="1.0" encoding="UTF-16"?>')
      && decoded.slice(1).endsWith('</Task>\n'),
      `${bytes.length} bytes`);
    check('encoding the same XML twice gives identical bytes with exactly one BOM',
      bytes.equals(helper.encodeHelperTaskXml(xml))
      && bytes[2] === 0x3C && bytes[3] === 0x00
      && bytes.toString('utf16le').split('\uFEFF').length === 2,
      bytes.subarray(0, 8).toString('hex'));
    const throws = (overrides) => {
      try { helper.buildHelperTaskXml({ ...base, ...overrides }); return false; } catch { return true; }
    };
    check('empty required values are refused (nodeExe, entryScript, operatorUserId, workingDir)',
      throws({ nodeExe: '' }) && throws({ nodeExe: '  ' })
      && throws({ entryScript: '' }) && throws({ operatorUserId: '' })
      && throws({ workingDir: '' }));
  }

  // ── 4. dry run ───────────────────────────────────────────────────────────
  setGroup('4. dryRunOperatorInstall validates and prints nothing else, writing nothing');
  {
    const dataDir = scratch('dry-run-data');
    const runtimeDir = scratch('dry-run-runtime');
    const nodeExe = path.join(runtimeDir, 'node.exe');
    const entryScript = path.join(runtimeDir, 'index.js');
    fs.writeFileSync(nodeExe, 'node fixture');
    fs.writeFileSync(entryScript, '// entry fixture');
    const dry = await helper.dryRunOperatorInstall({
      dataDir,
      deps: {
        isWindows: true,
        isServerMode: true,
        operator: { sid: SID, name: 'CONTOSO\\ops' },
        nodeExe,
        entryScript,
        workingDir: runtimeDir,
        version: '1.4.12',
      },
    });
    check('dry run returns the task definition, account and launch target',
      dry.ok === true && dry.dryRun === true && dry.valid === true
      && dry.taskName === 'EasyDevOps-OperatorHelper'
      && dry.account?.user === 'CONTOSO\\ops' && dry.account?.sid === SID
      && dry.account?.userId === 'CONTOSO\\ops'
      && dry.launch?.nodeExe === nodeExe && dry.launch?.entryScript === entryScript
      && dry.launch?.workingDir === runtimeDir
      && dry.launch?.arguments === `"${entryScript}" _operator-helper`
      && dry.registration?.method === 'schtasks.exe /Create /XML'
      && dry.registration?.encoding === 'UTF-16 LE with BOM'
      && dry.registration?.byteLength === helper.encodeHelperTaskXml(dry.xml).length,
      JSON.stringify({ ok: dry.ok, code: dry.code, reason: dry.reason }));
    check('the printed XML is valid against the XSD and the runtime validator',
      validateXmlAgainstXsd(dry.xml, xsd).ok === true
      && helper.validateHelperTaskXml(dry.xml).ok === true
      && dry.xml.includes(`<UserId>CONTOSO\\ops</UserId>`));
    check('dry run writes nothing under the data directory (no key, script, logs or record)',
      !fs.existsSync(path.join(dataDir, 'operator-helper'))
      && !fs.existsSync(path.join(dataDir, 'logs'))
      && fs.readdirSync(dataDir).length === 0,
      fs.readdirSync(dataDir).join(', '));

    const notWindows = await helper.dryRunOperatorInstall({
      dataDir, deps: { isWindows: false, isServerMode: true },
    });
    const personal = await helper.dryRunOperatorInstall({
      dataDir, deps: { isWindows: true, isServerMode: false },
    });
    check('Linux and Windows Personal dry runs return unsupported',
      notWindows.ok === false && notWindows.code === 'unsupported'
      && personal.ok === false && personal.code === 'unsupported');

    const missing = await helper.dryRunOperatorInstall({
      dataDir,
      deps: {
        isWindows: true, isServerMode: true,
        operator: { sid: SID, name: 'CONTOSO\\ops' },
        nodeExe: path.join(runtimeDir, 'missing-node.exe'),
        entryScript,
        workingDir: runtimeDir,
      },
    });
    check('a missing runtime copy returns runtime_missing with the repair fix',
      missing.ok === false && missing.code === 'runtime_missing'
      && /service repair/.test(missing.reason ?? '') && /service repair/.test(missing.fix ?? ''),
      missing.reason);

    const noOperator = await helper.dryRunOperatorInstall({
      dataDir,
      deps: {
        isWindows: true, isServerMode: true,
        resolveOperator: async () => null,
        nodeExe, entryScript, workingDir: runtimeDir,
      },
    });
    check('no recorded operator returns operator_not_recorded without writing',
      noOperator.ok === false && noOperator.code === 'operator_not_recorded'
      && fs.readdirSync(dataDir).length === 0,
      noOperator.reason);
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
  process.stderr.write(String(e.stack || e) + '\n');
  process.exit(1);
});
