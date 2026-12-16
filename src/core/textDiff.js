/**
 * core/textDiff.js
 *
 * Small in-repo line diff (Myers) that produces a unified diff. No dependency:
 * the config editor previews changes and the contract forbids adding one.
 *
 * Line endings: CRLF and bare CR are treated as line breaks when comparing, and
 * the diff output itself uses LF. Empty files, files without a final newline
 * and identical files are handled.
 */

const MAX_DIFF_BYTES = 1024 * 1024;
// Myers keeps one snapshot of its frontier per edit distance. Above this many
// differing lines a fully replaced file would use too much memory, so fall back
// to one delete-all/insert-all hunk — still a valid unified diff.
const MAX_MYERS_LINES = 4000;

function assertDiffInput(label, value) {
  if (typeof value !== 'string') {
    throw new TypeError(`unifiedDiff needs ${label} as a string. Pass the file contents as text.`);
  }
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_DIFF_BYTES) {
    throw new Error(
      `${label} is ${bytes} bytes, above the 1 MB diff limit (${MAX_DIFF_BYTES} bytes). `
      + 'Edit the file directly or split the change into smaller edits.'
    );
  }
}

function splitLines(text) {
  if (text === '') return [];
  const normalised = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalised.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function fallbackDiff(a, b) {
  return [
    ...a.map((line) => ({ type: 'delete', line })),
    ...b.map((line) => ({ type: 'insert', line })),
  ];
}

function backtrack(trace, a, b, distance) {
  const ops = [];
  let x = a.length;
  let y = b.length;

  for (let d = distance; d >= 0; d -= 1) {
    const frontier = trace[d];
    const k = x - y;
    const kMinus = frontier.get(k - 1);
    const kPlus = frontier.get(k + 1);
    let prevK;
    if (k === -d || (k !== d && (kMinus === undefined || (kPlus !== undefined && kMinus < kPlus)))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = frontier.get(prevK) ?? 0;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push({ type: 'equal', line: a[x - 1] });
      x -= 1;
      y -= 1;
    }

    if (d > 0) {
      if (x === prevX) {
        ops.push({ type: 'insert', line: b[y - 1] });
        y -= 1;
      } else {
        ops.push({ type: 'delete', line: a[x - 1] });
        x -= 1;
      }
    }
  }

  return ops.reverse();
}

function myersMiddleDiff(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ type: 'insert', line }));
  if (m === 0) return a.map((line) => ({ type: 'delete', line }));
  if (n + m > MAX_MYERS_LINES) return fallbackDiff(a, b);

  const max = n + m;
  const frontier = new Map([[1, 0]]);
  const trace = [];

  for (let d = 0; d <= max; d += 1) {
    trace.push(new Map(frontier));
    for (let k = -d; k <= d; k += 2) {
      const kMinus = frontier.get(k - 1);
      const kPlus = frontier.get(k + 1);
      let x;
      if (k === -d || (k !== d && (kMinus === undefined || (kPlus !== undefined && kMinus < kPlus)))) {
        x = kPlus ?? 0;
      } else {
        x = (kMinus ?? 0) + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      frontier.set(k, x);
      if (x >= n && y >= m) {
        return backtrack(trace, a, b, d);
      }
    }
  }
  return fallbackDiff(a, b);
}

function diffLines(a, b) {
  const prefix = [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    prefix.push({ type: 'equal', line: a[start] });
    start += 1;
  }

  let endA = a.length;
  let endB = b.length;
  const suffix = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    suffix.push({ type: 'equal', line: a[endA - 1] });
    endA -= 1;
    endB -= 1;
  }
  suffix.reverse();

  return [
    ...prefix,
    ...myersMiddleDiff(a.slice(start, endA), b.slice(start, endB)),
    ...suffix,
  ];
}

function formatRange(start, count) {
  return count === 1 ? String(start) : `${start},${count}`;
}

function buildHunks(ops, context) {
  const oldBefore = new Array(ops.length + 1).fill(0);
  const newBefore = new Array(ops.length + 1).fill(0);
  for (let i = 0; i < ops.length; i += 1) {
    oldBefore[i + 1] = oldBefore[i] + (ops[i].type === 'insert' ? 0 : 1);
    newBefore[i + 1] = newBefore[i] + (ops[i].type === 'delete' ? 0 : 1);
  }

  const hunks = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      i += 1;
      continue;
    }

    let lastChange = i;
    let scan = i + 1;
    while (scan < ops.length) {
      while (scan < ops.length && ops[scan].type === 'equal') scan += 1;
      if (scan >= ops.length) break;
      const equalGap = scan - lastChange - 1;
      if (equalGap > context * 2) break;
      lastChange = scan;
      scan += 1;
    }

    const from = Math.max(0, i - context);
    const to = Math.min(ops.length, lastChange + context + 1);
    const oldCount = oldBefore[to] - oldBefore[from];
    const newCount = newBefore[to] - newBefore[from];
    const oldStart = oldCount === 0 ? oldBefore[from] : oldBefore[from] + 1;
    const newStart = newCount === 0 ? newBefore[from] : newBefore[from] + 1;

    const lines = [`@@ -${formatRange(oldStart, oldCount)} +${formatRange(newStart, newCount)} @@`];
    for (let j = from; j < to; j += 1) {
      const op = ops[j];
      if (op.type === 'equal') lines.push(` ${op.line}`);
      else if (op.type === 'delete') lines.push(`-${op.line}`);
      else lines.push(`+${op.line}`);
    }
    hunks.push(lines.join('\n'));
    i = lastChange + 1;
  }
  return hunks;
}

/**
 * Produces a unified diff between two texts.
 *
 * @param {string} oldText
 * @param {string} newText
 * @param {{ oldName?: string, newName?: string, context?: number }} [options]
 * @returns {string} Unified diff, or '' when the texts contain the same lines
 */
export function unifiedDiff(oldText, newText, options = {}) {
  assertDiffInput('oldText', oldText);
  assertDiffInput('newText', newText);

  const { oldName = 'old', newName = 'new', context = 3 } = options ?? {};
  const contextSize = Number.isFinite(context) ? Math.max(0, Math.floor(context)) : 3;

  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const ops = diffLines(oldLines, newLines);
  if (!ops.some((op) => op.type !== 'equal')) return '';

  const hunks = buildHunks(ops, contextSize);
  const header = [`--- ${oldName}`, `+++ ${newName}`];
  return [...header, ...hunks].join('\n') + '\n';
}
