// Faster drop-in replacement for makefun-diff 1.0.0 (v4).
//
// Reproduces the reference patch byte for byte:
// - lines are cut after every "\n" (a "\r" is part of its line); a last line
//   without "\n" is a line too, and line equality includes the "\n" (or its
//   absence).
// - the edit script keeps the common prefix of lines, then the common suffix
//   of what is left, then runs Myers's greedy search between them: on each
//   diagonal keep the path reaching furthest into the old text, and when a
//   deletion and an insertion reach the same point take the deletion.
// - the patch is the "makefun-diff/1" header, then hunks with up to 3 kept
//   lines of context, change runs at most 6 kept lines apart sharing a hunk,
//   deletions listed before insertions in each run, and a line that ends its
//   text without a newline written with one and followed by a "%" line.
//
// Speed, against the previous entry (v3): the algorithm is unchanged - the
// same anchor bound, the same shrinking band, the same walk-back - but the
// banded search stores each row with one padding cell on either side, kept
// at -1, so a cell's two parents sit at fixed offsets in the previous row
// and the inner loop needs no per-cell index checks at all; the snake also
// tracks its y coordinate instead of recomputing it per step, and the two
// parents are combined without branches. Tokenizing keeps each line's
// text next to its id, so the printer reads the lines a
// hunk shows straight from the token table instead of slicing them out of
// the source texts a second time. If the end is somehow not reached by
// level C, the search restarts unbanded (the plain search below).

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A growable Int32Array with a length: the backing store doubles as needed. */
function grower(cap) {
  return {
    buf: new Int32Array(cap),
    len: 0,
    push(v) {
      if (this.len === this.buf.length) {
        const nb = new Int32Array(this.buf.length * 2);
        nb.set(this.buf);
        this.buf = nb;
      }
      this.buf[this.len++] = v;
    },
  };
}

/** Split a text into lines and intern them to integer ids. The intern
 *  table is shared by both texts of one case so equal lines get equal
 *  ids; `memo` remembers the last line interned, which the runs of
 *  repeated lines hit again and again. Each line's text goes to
 *  lineOut alongside its id, so the printer never has to slice a line
 *  out of the source text again. */
function tokenizeIds(text, intern, memo, idOut, lineOut) {
  let pos = 0;
  const len = text.length;
  const ids = intern.table;
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    let line, end;
    if (nl === -1) { line = text.slice(pos); end = len; }
    else { line = text.slice(pos, nl + 1); end = nl + 1; }
    let id;
    if (line === memo.line) id = memo.id;
    else {
      id = ids.get(line);
      if (id === undefined) { id = intern.next++; ids.set(line, id); }
      memo.line = line;
      memo.id = id;
    }
    idOut.push(id);
    lineOut.push(line);
    pos = end;
  }
}

/** An upper bound on the edit distance of the middles a and b:
 *  N + M - 2L for a real common subsequence of length L, counted from
 *  unique-line anchors in their longest increasing run plus a merge scan
 *  of each gap between anchors. Always a true bound: the subsequence it
 *  counts is a genuine shared subsequence, so deleting and inserting the
 *  rest is a genuine edit script of that length. */
function boundDistance(a, b, idCount) {
  const N = a.length, M = b.length;
  if (N === 0 || M === 0) return N + M;
  const cntA = new Int32Array(idCount);
  const cntB = new Int32Array(idCount);
  for (let i = 0; i < N; i++) cntA[a[i]]++;
  for (let j = 0; j < M; j++) cntB[b[j]]++;
  const bPosOfId = new Int32Array(idCount).fill(-1);
  for (let j = 0; j < M; j++) if (cntB[b[j]] === 1) bPosOfId[b[j]] = j;
  const seqA = [];
  const seqB = [];
  for (let i = 0; i < N; i++) {
    if (cntA[a[i]] === 1) {
      const j = bPosOfId[a[i]];
      if (j >= 0) { seqA.push(i); seqB.push(j); }
    }
  }
  // Longest strictly increasing run of seqB (patience), with parents.
  const u = seqB.length;
  const parent = new Int32Array(u).fill(-1);
  const tails = [];
  const tailsIdx = [];
  for (let i = 0; i < u; i++) {
    const v = seqB[i];
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < v) lo = mid + 1; else hi = mid; }
    if (lo > 0) parent[i] = tailsIdx[lo - 1];
    if (lo === tails.length) { tails.push(v); tailsIdx.push(i); }
    else { tails[lo] = v; tailsIdx[lo] = i; }
  }
  const chain = [];
  if (tailsIdx.length > 0) {
    for (let i = tailsIdx[tailsIdx.length - 1]; i !== -1; i = parent[i]) chain.push(i);
  }
  const gapScan = (a0, a1, b0, b1) => {
    let i = a0, j = b0, add = 0;
    while (i < a1 && j < b1) {
      if (a[i] === b[j]) { add++; i++; j++; }
      else if (a1 - i > b1 - j) i++;
      else j++;
    }
    return add;
  };
  let matched = 0;
  let prevA = -1, prevB = -1;
  for (let c = chain.length - 1; c >= 0; c--) {
    const ai = chain[c];
    matched += gapScan(prevA + 1, seqA[ai], prevB + 1, seqB[ai]) + 1;
    prevA = seqA[ai]; prevB = seqB[ai];
  }
  matched += gapScan(prevA + 1, N, prevB + 1, M);
  return N + M - 2 * matched;
}

/** Walk the winning path back from (N, M) and return the edit runs.
 *  get(d, k) reads the furthest x the search stored at level d on diagonal
 *  k (or -1). At each level the predecessor is chosen by the reference's
 *  own rule, and the snake segment is the coordinate gap, never an
 *  equality walk. Segments are collected in reverse and merged. The
 *  banded search calls walkBackBanded below, which is this same walk
 *  with its reads inlined into the packed buffer; the plain search
 *  passes its row reader as get. */
function walkBackBanded(buf, rowOff, rowKLo, D, N, M) {
  const segKind = [];
  const segCount = [];
  let px = N, py = M;
  for (let d = D; d >= 1; d--) {
    const k = px - py;
    const prevOff = rowOff[d - 1] + 1, prevKLo = rowKLo[d - 1];
    let canDel = false, xDel = -1, delXp = -1;
    if (k - 1 >= -(d - 1) && k - 1 <= d - 1) {
      delXp = buf[prevOff + ((k - 1 - prevKLo) >> 1)];
      if (delXp >= 0 && delXp < N) { canDel = true; xDel = delXp + 1; }
    }
    let canIns = false, xIns = -1, insXp = -1;
    if (k + 1 >= -(d - 1) && k + 1 <= d - 1) {
      insXp = buf[prevOff + ((k + 1 - prevKLo) >> 1)];
      if (insXp >= 0 && insXp - k <= M) { canIns = true; xIns = insXp; }
    }
    const byDeletion = canDel && (!canIns || xDel >= xIns);
    const prevX = byDeletion ? delXp : insXp;
    const prevY = prevX - (byDeletion ? k - 1 : k + 1);
    const keep = px - prevX - (byDeletion ? 1 : 0);
    if (keep > 0) { segKind.push(KEEP); segCount.push(keep); }
    segKind.push(byDeletion ? DELETE : INSERT); segCount.push(1);
    px = prevX; py = prevY;
  }
  if (px > 0) { segKind.push(KEEP); segCount.push(px); }
  const runs = [];
  for (let i = segKind.length - 1; i >= 0; i--) {
    const kind = segKind[i], count = segCount[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

function walkBack(get, D, N, M) {
  const segKind = [];
  const segCount = [];
  let px = N, py = M;
  for (let d = D; d >= 1; d--) {
    const k = px - py;
    let canDel = false, xDel = -1, delXp = -1;
    if (k - 1 >= -(d - 1) && k - 1 <= d - 1) {
      delXp = get(d - 1, k - 1);
      if (delXp >= 0 && delXp < N) { canDel = true; xDel = delXp + 1; }
    }
    let canIns = false, xIns = -1, insXp = -1;
    if (k + 1 >= -(d - 1) && k + 1 <= d - 1) {
      insXp = get(d - 1, k + 1);
      if (insXp >= 0 && insXp - k <= M) { canIns = true; xIns = insXp; }
    }
    const byDeletion = canDel && (!canIns || xDel >= xIns);
    const prevX = byDeletion ? delXp : insXp;
    const prevY = prevX - (byDeletion ? k - 1 : k + 1);
    const keep = px - prevX - (byDeletion ? 1 : 0);
    if (keep > 0) { segKind.push(KEEP); segCount.push(keep); }
    segKind.push(byDeletion ? DELETE : INSERT); segCount.push(1);
    px = prevX; py = prevY;
  }
  if (px > 0) { segKind.push(KEEP); segCount.push(px); }
  const runs = [];
  for (let i = segKind.length - 1; i >= 0; i--) {
    const kind = segKind[i], count = segCount[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** The plain (unbanded) search over the middles a and b: Myers's greedy
 *  search with the frontier in packed Int32Array rows, one per edit count. */
function editRunsPlain(a, b) {
  const N = a.length, M = b.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ kind: INSERT, count: M }];
  if (M === 0) return [{ kind: DELETE, count: N }];
  let x = 0;
  const lim0 = N < M ? N : M;
  while (x < lim0 && a[x] === b[x]) x++;
  if (x >= N && x >= M) return [{ kind: KEEP, count: x }];
  const rows = [new Int32Array([x])];
  let D = -1;
  for (let d = 1; d <= N + M; d++) {
    const prev = rows[d - 1];
    const row = new Int32Array(d + 1);
    let found = false;
    // Left edge (k = -d): the insertion candidate alone.
    {
      const insXp = prev[0];
      if (insXp >= 0 && insXp + d <= M) {
        let cx = insXp, cy = insXp + d;
        while (cx < N && cy < M && a[cx] === b[cy]) { cx++; cy++; }
        row[0] = cx;
        if (cx >= N && cy >= M) found = true;
      } else row[0] = -1;
    }
    // Interior diagonals: both candidates structurally exist.
    for (let i = 1; !found && i < d; i++) {
      const k = 2 * i - d;
      const delXp = prev[i - 1];
      const insXp = prev[i];
      const canDel = delXp >= 0 && delXp < N;
      const canIns = insXp >= 0 && insXp - k <= M;
      if (!canDel && !canIns) { row[i] = -1; continue; }
      let cx = canDel && (!canIns || delXp + 1 >= insXp) ? delXp + 1 : insXp;
      let cy = cx - k;
      while (cx < N && cy < M && a[cx] === b[cy]) { cx++; cy++; }
      row[i] = cx;
      if (cx >= N && cy >= M) found = true;
    }
    // Right edge (k = d): the deletion candidate alone.
    if (!found) {
      const delXp = prev[d - 1];
      if (delXp >= 0 && delXp < N) {
        let cx = delXp + 1, cy = cx - d;
        while (cx < N && cy < M && a[cx] === b[cy]) { cx++; cy++; }
        row[d] = cx;
        if (cx >= N && cy >= M) found = true;
      } else row[d] = -1;
    }
    rows.push(row);
    if (found) { D = d; break; }
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');
  return walkBack((d, k) => rows[d][(k + d) / 2], D, N, M);
}

/** The banded search over the middles a and b, given C, an upper bound on
 *  the edit distance. At level d only diagonals with |k - (N - M)| <= C - d
 *  are stored: an ancestor of a shortest path at level d finishes in
 *  D - d <= C - d edits and each edit moves its diagonal by one, so every
 *  ancestor lies in the band; the parents of a band cell at level d - 1 lie
 *  in that level's band too, so every stored value is exactly the unbanded
 *  search's value, and the first path to reach both ends is the same one.
 *  Rows live packed in one flat buffer, each with a padding cell of -1 on
 *  either side: for cell i of a row the deletion parent is the previous
 *  row's slot i + shDel and the insertion parent the slot right after it,
 *  both always inside the padded row, so the inner loop reads them with no
 *  index checks. (Consecutive rows' first diagonals differ by -1 or +1,
 *  so shDel is -1 or 0 and one pad cell each side always suffices; the
 *  walk-back's parent reads stay inside the pads by the same parity.)
 *  If the end is not reached by level C (the bound was wrong), the plain
 *  search runs instead. */
function editRunsBanded(a, b, C) {
  const N = a.length, M = b.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ kind: INSERT, count: M }];
  if (M === 0) return [{ kind: DELETE, count: N }];
  const K = N - M;
  const absK = K < 0 ? -K : K;
  if (C < absK) C = absK;
  let x = 0;
  const lim0 = N < M ? N : M;
  while (x < lim0 && a[x] === b[x]) x++;
  if (x >= N && x >= M) return [{ kind: KEEP, count: x }];
  // Row layout: row d holds diagonals kLo[d]..kHi[d] in steps of 2, with
  // one padding cell before and after them inside the flat buffer.
  const rowOff = new Int32Array(C + 2);
  const rowKLo = new Int32Array(C + 2);
  const rowLen = new Int32Array(C + 2);
  let total = 0;
  for (let d = 0; d <= C; d++) {
    let lo = -d, hi = d;
    const blo = K - (C - d), bhi = K + (C - d);
    if (blo > lo) lo = blo;
    if (bhi < hi) hi = bhi;
    if (((lo - d) & 1) !== 0) lo++;
    if (((hi - d) & 1) !== 0) hi--;
    rowOff[d] = total;
    rowKLo[d] = lo;
    rowLen[d] = lo > hi ? 0 : ((hi - lo) >> 1) + 1;
    total += rowLen[d] + 2;
  }
  const buf = new Int32Array(total);
  for (let d = 0; d <= C; d++) {
    buf[rowOff[d]] = -1;
    buf[rowOff[d] + rowLen[d] + 1] = -1;
  }
  buf[rowOff[0] + 1] = x;
  let D = -1;
  for (let d = 1; d <= C; d++) {
    const len = rowLen[d];
    if (len === 0) continue;
    const off = rowOff[d] + 1;
    const kLo = rowKLo[d];
    const prevBase = rowOff[d - 1] + 1;
    const prevKLo = rowKLo[d - 1];
    // For cell i (diagonal k = kLo + 2i) the deletion parent sits at slot
    // i + shDel of the previous row, the insertion parent at the next
    // slot; the shift is constant across the level.
    const shDel = (kLo - 1 - prevKLo) >> 1;
    let found = false;
    let k = kLo - 2;
    for (let i = 0; i < len; i++) {
      k += 2;
      const di = i + shDel;
      const delXp = buf[prevBase + di];
      const insXp = buf[prevBase + di + 1];
      // Each parent that cannot move (no such diagonal, or already at
      // its text's end) counts as -1; the further candidate wins, the
      // deletion on a tie. Inside the band at least one parent can
      // always move, so the winner is a real reach, never -1.
      const delCand = delXp >= 0 && delXp < N ? delXp + 1 : -1;
      const insCand = insXp >= 0 && insXp - k <= M ? insXp : -1;
      let cx = delCand >= insCand ? delCand : insCand;
      // The snake from (cx, cx - k), with y tracked alongside x.
      let cy = cx - k;
      while (cx < N && cy < M && a[cx] === b[cy]) { cx++; cy++; }
      buf[off + i] = cx;
      if (cx >= N && cy >= M) { found = true; break; }
    }
    if (found) { D = d; break; }
  }
  if (D < 0) return editRunsPlain(a, b);
  return walkBackBanded(buf, rowOff, rowKLo, D, N, M);
}

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    // Identical texts are the first line alone; the line count is the
    // number of "\n" plus one for a trailing partial line.
    let n = 0;
    let pos = 0;
    while (true) {
      const nl = oldText.indexOf('\n', pos);
      if (nl === -1) break;
      n++;
      pos = nl + 1;
    }
    if (pos < oldText.length) n++;
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const intern = { table: new Map(), next: 0 };
  const memo = { line: null, id: -1 };
  // The growers start near the line count the texts suggest (a line is at
  // least one code unit, and these texts average far more), clamped so a
  // tiny input does not over-allocate and a huge one still doubles rarely.
  const cap = Math.min(1 << 16, Math.max(64, (oldText.length + newText.length) >> 3));
  const aIds = grower(cap);
  const bIds = grower(cap);
  const aLines = [];
  const bLines = [];
  tokenizeIds(oldText, intern, memo, aIds, aLines);
  tokenizeIds(newText, intern, memo, bIds, bLines);
  const aAll = aIds.buf.subarray(0, aIds.len);
  const bAll = bIds.buf.subarray(0, bIds.len);
  const n = aAll.length;
  const m = bAll.length;

  // Common prefix, then common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aAll[prefix] === bAll[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aAll[n - 1 - suffix] === bAll[m - 1 - suffix]) suffix++;

  const a = aAll.subarray(prefix, n - suffix);
  const b = bAll.subarray(prefix, m - suffix);
  let midRuns;
  if (a.length === 0 && b.length === 0) midRuns = [];
  else {
    const C = boundDistance(a, b, intern.next);
    midRuns = C <= 8000 ? editRunsBanded(a, b, C) : editRunsPlain(a, b);
  }

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of midRuns) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // Change runs between kept lines.
  const changes = [];
  let o = 0, p = 0, deleted = 0, inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
  }

  // Hunks: change runs at most 6 kept lines apart share one.
  const CONTEXT = 3;
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // A stored line ends with "\n" unless it is its text's bare last line.
  const pushOld = (op, idx) => {
    const s = aLines[idx];
    if (s.charCodeAt(s.length - 1) === 10) out.push(op + s);
    else out.push(op + s + '\n%\n');
  };
  const pushNew = (op, idx) => {
    const s = bLines[idx];
    if (s.charCodeAt(s.length - 1) === 10) out.push(op + s);
    else out.push(op + s + '\n%\n');
  };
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
      for (; at < c.o; at++) pushOld('=', at);
      for (let i = 0; i < c.dels; i++) pushOld('-', c.o + i);
      for (let i = 0; i < c.ins; i++) pushNew('+', c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushOld('=', at);
  }
  return out.join('');
}
