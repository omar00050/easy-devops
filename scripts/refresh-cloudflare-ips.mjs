#!/usr/bin/env node
/**
 * scripts/refresh-cloudflare-ips.mjs
 *
 * Fetches Cloudflare's published edge ranges, validates every entry as a CIDR,
 * and rewrites the arrays in src/core/cloudflare-ips.js. It is the only thing
 * that talks to the network; the app and the tests never do.
 *
 *   node scripts/refresh-cloudflare-ips.mjs
 *
 * Refuses to write when either list is empty or contains a non-CIDR entry, so a
 * bad fetch can only fail the refresh — it cannot corrupt the shipped list.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  fetchCloudflareRanges,
  validateCidrList,
  SOURCE_URLS,
} from '../src/core/cloudflare-ips.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.resolve(__dirname, '..', 'src', 'core', 'cloudflare-ips.js');

function block(name, entries) {
  return [
    `/* BEGIN ${name} */`,
    `export const ${name} = Object.freeze([`,
    ...entries.map((entry) => `  '${entry}',`),
    ']);',
    `/* END ${name} */`,
  ].join('\n');
}

function replaceBlock(source, name, entries) {
  const re = new RegExp(`/\\* BEGIN ${name} \\*/[\\s\\S]*?/\\* END ${name} \\*/`);
  if (!re.test(source)) throw new Error(`Marker block ${name} not found in ${TARGET}`);
  return source.replace(re, block(name, entries));
}

async function main() {
  const { ipv4, ipv6, refreshedAt } = await fetchCloudflareRanges();

  const v4 = validateCidrList(ipv4, 4);
  const v6 = validateCidrList(ipv6, 6);
  if (!v4.ok || !v6.ok || ipv4.length === 0 || ipv6.length === 0) {
    throw new Error(
      `Refusing to write invalid ranges. IPv4: ${v4.invalid.join(', ') || 'ok'}; ` +
        `IPv6: ${v6.invalid.join(', ') || 'ok'}`
    );
  }

  let source = await fs.readFile(TARGET, 'utf8');
  source = replaceBlock(source, 'CLOUDFLARE_IPV4', ipv4);
  source = replaceBlock(source, 'CLOUDFLARE_IPV6', ipv6);
  source = source.replace(
    /export const LAST_REFRESHED = '[^']*';/,
    `export const LAST_REFRESHED = '${refreshedAt}';`
  );

  // Write to a sibling first, so an interrupted run never leaves a half file.
  const temp = `${TARGET}.tmp`;
  await fs.writeFile(temp, source, 'utf8');
  await fs.rename(temp, TARGET);

  console.log(
    `Cloudflare ranges refreshed from ${SOURCE_URLS.ipv4} and ${SOURCE_URLS.ipv6}: ` +
      `${ipv4.length} IPv4, ${ipv6.length} IPv6 (${refreshedAt}).`
  );
}

main().catch((err) => {
  console.error(`refresh-cloudflare-ips: ${err.message}`);
  process.exit(1);
});
