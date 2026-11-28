// Driver for the diff-speed entry: the harness runs `node /bot/main.ts`
// (Node 22). It reads every case from /input/cases.json (a JSON array of
// {id, input}), answers each one alone with run() from solve.js, and writes
// /output/answers.json: a JSON array of the answers, one per case and in the
// cases' order. The run is deterministic: the same input file always
// produces the same output file, byte for byte. Outside a container
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in for /input and
// /output; --input-dir and --output-dir flags are optional overrides, the
// bare run needs no flags.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// V8's incremental marking off, set before solve.js is imported so all of
// its work runs under it (the same tuning the house baseline uses).
setFlagsFromString('--no-incremental-marking');

/** solve.js, imported by its URL (a .js module carries no types) and typed by its contract. */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };

function flagValue(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

const INPUT_DIR = flagValue('--input-dir') ?? process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = flagValue('--output-dir') ?? process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as { id: string; input: unknown }[];
const count = cases.length;
// The answers array is sized once and filled by index: the case count is
// known up front, so nothing grows the array while the cases are answered.
const answers: unknown[] = new Array(count);
for (let i = 0; i < count; i++) answers[i] = run(cases[i].input);
mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
