/**
 * scripts/lint-cli.mjs
 *
 * Runs ESLint's no-use-before-define rule (variables) over src/cli with the
 * root eslint.config.js. ESLint is not a runtime dependency of easy-devops:
 * reuse the copy installed for the dashboard UI (src/dashboard/ui), or a root
 * devDependency if one is installed. Never downloads anything.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js'),
  path.join(ROOT, 'src', 'dashboard', 'ui', 'node_modules', 'eslint', 'bin', 'eslint.js'),
];
const bin = candidates.find((file) => fs.existsSync(file));
if (!bin) {
  console.error('ESLint is not installed. Run `npm --prefix src/dashboard/ui install` (the CLI lint reuses that ESLint) and try again.');
  process.exit(1);
}
const result = spawnSync(process.execPath, [bin, '--config', path.join(ROOT, 'eslint.config.js'), 'src/cli'], {
  cwd: ROOT,
  stdio: 'inherit',
});
process.exit(typeof result.status === 'number' ? result.status : 1);
