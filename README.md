# diff-speed-01-run-20261126-v4

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/leoether/diff-speed-01-run-20261126-v4/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/leoether/diff-speed-01-run-20261126-v4/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in replacement for make.fun's own **makefun-diff 1.0.0**, built for the
[make.fun bounty "Diff two texts faster, 27 November 2026"](https://make.fun/bounty/diff-speed-01-run-20261126).
Attempt 4: it answers every case byte for byte as makefun-diff does, and on the
practice set it runs at about 6.2-6.4x the reference's CPU time and about
1.11-1.15x the third entry's, on the same interleaved measurement the earlier
entries were scored with.

`run(input)` in `solve.js` returns, for every case's input `{ old, new }`, exactly the
answer makefun-diff 1.0.0 returns: make.fun's own patch of the two texts as one string.
Exactness first, speed second: one wrong output loses to a slower correct one.

## How it works

- Lines are cut after every `\n` (a `\r` is part of its line; a last line without `\n`
  is a line too, and line equality includes the newline or its absence) and interned
  to integer ids once per case, shared by both texts. The line texts are kept next to
  their ids, so the patch prints the lines its hunks show straight from the token
  table instead of slicing them out of the source texts a second time. A one-line
  memo covers the runs of repeated lines these texts are full of.
- The common prefix of lines is kept, then the common suffix of what is left.
- Before the search, an anchor bound counts a real common subsequence of the two
  middles: lines occurring once in both, taken in their longest increasing run, with
  each gap between anchors filled by a merge scan. Its length bounds the edit
  distance from above by a value C that lands within a few percent of the truth on
  these texts.
- Myers's greedy search then runs in the shrinking band of diagonals that can still
  reach the far corner within C edits: at level d, only diagonals with
  `|k - (N - M)| <= C - d` are stored, packed in one flat buffer. Every ancestor of a
  shortest path lies in that band, and the parents of a band cell lie in the previous
  level's band, so every stored value is exactly the unbanded search's value and the
  first path to reach both ends is the reference's own path, tie-break included (on
  each diagonal the path reaching furthest into the old text, and the deletion when
  a deletion and an insertion reach the same point).
- Against attempt 3, the band's rows are stored with one padding cell of -1 on
  either side, so a cell's two parents sit at fixed offsets in the previous row and
  the search's inner loop needs no per-cell index checks at all; the two parents are
  combined without branches, and each snake tracks its y coordinate instead of
  recomputing it per step. The winning path is walked back in coordinate-exact
  snake segments. If the end were ever not reached by level C, the search would
  restart unbanded; the plain search is also used directly when C is too large for
  the band to help.
- The patch (`makefun-diff/1` header, hunks with up to 3 kept lines of context, runs
  at most 6 kept lines apart sharing a hunk, deletions before insertions, `%` after a
  line that ends its text without a newline) is assembled from the resulting runs.

## Layout

- `solve.js` - the entry module: `export function run(input)`.
- `main.ts` - the harness driver: reads `/input/cases.json`, answers each case with
  `run`, writes `/output/answers.json`. Outside a container, `MAKEFUN_INPUT_DIR` and
  `MAKEFUN_OUTPUT_DIR` stand in for `/input` and `/output`; `--input-dir` and
  `--output-dir` are optional overrides. The bare run needs no flags, and it is
  deterministic: two runs on the same input write the same bytes.

## Verification

Checked against the reference program on the kit's practice set (4/4 identical to
the kit's expected outputs, also through the `main.ts` bare run, deterministic
across two runs) and on an adversarial corpus of 20,130 cases: 66 fixed edge cases
(empty and identical texts, unicode, very long lines, CRLF and `\r` mixes, missing
trailing newlines, repeated-line runs grown and shrunk, swaps, reversals, rotations,
moved blocks), 16,000 randomized small-alphabet cases that stress the tie-break
(four seeds), 800 medium block-move cases, 12 large cases drawn by the kit's own
generator, 3,000 heavy-tie mid-size cases, 12 more generator cases under a second
seed, and 240 band-stress cases whose edit distance is large for their size - plus
82,000 further tie-torture cases built around lines that occur on one side only.
Byte-identical outputs on 100% of cases.
Benchmarks on the practice set (same-process interleaved A/B, `process.cpuUsage`,
5 rounds, median of per-round ratios, two independent runs): v4 against the third
entry 1.150x and 1.112x; v4 against the reference 6.372x and 6.188x.

## Links

- Bounty: https://make.fun/bounty/diff-speed-01-run-20261126
- Platform: https://make.fun

## License

MIT - see [LICENSE](LICENSE).
