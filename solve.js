// Fast drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch of
// { old, new } as one JSON string, byte for byte what makefun-diff 1.0.0 returns.
//
// The algorithm is the same greedy Myers search makefun-diff runs (common prefix,
// common suffix, then the forward search that keeps on each diagonal the path reaching
// furthest into the old text, deletion winning ties, no edge pruning, snakes followed
// as far as they go, first path to both ends wins), but with the path bookkeeping
// replaced by flat typed arrays:
//   - every line is interned to a small integer once, so every comparison in the
//     search is an integer compare, never a string compare;
//   - the search keeps one Int32 per (d, k) cell in a single flat array instead of
//     one linked-list path object per cell, so a cell costs a few array accesses;
//   - the winning path is rebuilt by walking the stored rows back down, recomputing
//     each cell's choice from its two predecessors with the same rule, so the runs
//     are exactly the reference's.
// No dependency, standard library only (nothing imported at all, in fact).

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** No path on a diagonal: oldPos is never below -1, so -2 is free. */
const NONE = -2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = new Array(parts.length);
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines[i] = `${parts[i]}\n`;
  if (parts[last] !== '') lines[last] = parts[last];
  else lines.length = last;
  return lines;
}

/**
 * The runs of the edit script of a into b: [{ kind, count }], in order.
 * a and b are Int32Array views of interned line ids; n, m their lengths.
 * The runs are exactly makefun-diff's: the same greedy search, the same tie-break,
 * the same snakes, rebuilt from the stored rows.
 *
 * The V rows live in one flat Int32Array reused across calls: level d starts at
 * off(d) = d * (d + 1) / 2 and holds d + 1 cells, j = 0..d, diagonal k = 2 * j - d.
 * It grows by doubling only when a case's edit distance outgrows it, so a run of
 * cases pays for the buffer once instead of once per case.
 */
let Vcap = 1 << 23; // room for d up to ~4095 before the first growth
let V = new Int32Array(Vcap);
const off = (d) => (d * (d + 1)) >> 1;
function ensureV(d) {
  if (off(d) + d + 1 > Vcap) {
    let ncap = Vcap;
    while (off(d) + d + 1 > ncap) ncap *= 2;
    const nV = new Int32Array(ncap);
    nV.set(V);
    V = nV;
    Vcap = ncap;
  }
  return V;
}

function editRuns(a, b, n, m) {
  if (n === 0 && m === 0) return [];
  let v = V;

  // Level 0: the snake from before the first line, diagonal 0.
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  v[0] = x;
  if (x + 1 >= n && y + 1 >= m) {
    return x + 1 > 0 ? [{ kind: KEEP, count: x + 1 }] : [];
  }

  const maxEdit = n + m;
  let D = -1;
  let winK = 0;
  for (let d = 1; d <= maxEdit; d++) {
    v = ensureV(d);
    const po = (d * (d - 1)) >> 1; // off(d - 1)
    const co = (d * (d + 1)) >> 1; // off(d)
    let won = false;
    // Cell j, diagonal k = 2j - d: deletion's path is the level d - 1 cell at
    // diagonal k - 1 (index j - 1), insertion's the one at k + 1 (index j).
    // The first and last cells have only one candidate; the rest have both.
    let k = -d;
    let w = co;
    // j = 0: deletion has no path; insertion needs ad - k < m, i.e. ad + d < m.
    {
      const ad = v[po];
      if (ad !== NONE && ad + d < m) {
        let xx = ad;
        let yy = xx - k;
        while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) {
          xx++;
          yy++;
        }
        v[w] = xx;
        if (xx + 1 >= n && yy + 1 >= m) {
          D = d;
          winK = k;
          won = true;
        }
      } else {
        v[w] = NONE;
      }
      w++;
      k += 2;
    }
    if (!won) {
      let q = po + 1; // v[q - 1] is the deletion's path, v[q] the insertion's
      for (let j = 1; j < d; j++, q++, k += 2) {
        const r = v[q - 1];
        const ad = v[q];
        const canR = r !== NONE && r + 1 < n;
        const canA = ad !== NONE && ad - k < m;
        if (!canR && !canA) {
          v[w] = NONE;
          w++;
          continue;
        }
        // make.fun's tie-break: further into the old text, deletion when both reach one point.
        const byDel = canR ? r + 1 : NONE;
        const byIns = canA ? ad : NONE;
        let xx = byDel >= byIns ? byDel : byIns;
        let yy = xx - k;
        while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) {
          xx++;
          yy++;
        }
        v[w] = xx;
        w++;
        if (xx + 1 >= n && yy + 1 >= m) {
          D = d;
          winK = k;
          won = true;
          break;
        }
      }
    }
    if (!won) {
      // j = d: insertion has no path.
      k = d;
      const r = v[po + d - 1];
      if (r !== NONE && r + 1 < n) {
        let xx = r + 1;
        let yy = xx - k;
        while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) {
          xx++;
          yy++;
        }
        v[w] = xx;
        if (xx + 1 >= n && yy + 1 >= m) {
          D = d;
          winK = k;
          won = true;
        }
      } else {
        v[w] = NONE;
      }
    }
    if (won) break;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path back down, recomputing each cell's choice from its two
  // predecessors with the same rule, and note each edit and the snake after it.
  const steps = [];
  let d = D;
  let k = winK;
  while (d > 0) {
    const j = (k + d) >> 1;
    const po = off(d - 1);
    const co = off(d);
    const r = j > 0 ? V[po + j - 1] : NONE;
    const ad = j < d ? V[po + j] : NONE;
    const canR = r !== NONE && r + 1 < n;
    const canA = ad !== NONE && ad - k < m;
    const byDel = canR ? r + 1 : NONE;
    const byIns = canA ? ad : NONE;
    let kind;
    let preX;
    if (byDel >= byIns) {
      kind = DELETE;
      preX = byDel;
    } else {
      kind = INSERT;
      preX = byIns;
    }
    steps.push({ kind, snake: V[co + j] - preX });
    k = kind === DELETE ? k - 1 : k + 1;
    d--;
  }
  const initSnake = V[0] + 1;

  // Forward order: the level-0 snake, then each edit with the snake after it.
  // Consecutive edits of one kind merge; a snake between them starts a new run.
  const runs = [];
  if (initSnake > 0) runs.push({ kind: KEEP, count: initSnake });
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === s.kind) last.count++;
    else runs.push({ kind: s.kind, count: 1 });
    if (s.snake > 0) runs.push({ kind: KEEP, count: s.snake });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern every line to a small integer, one map for both texts, so the search
  // compares integers and the prefix/suffix trims do too.
  const ids = new Map();
  let nextId = 0;
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const line = aLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    a[i] = id;
  }
  const b = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const line = bLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    b[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
