// token-radar-01 entry — Node 22, standard library only, no build step.
//
// Pipeline, in order:
//   1. read the sealed snapshot (grader: /input/snapshot.json; locally: --input <path|dir>)
//   2. score it with lib/model.ts — ranked board of pre-token protocols plus the live set
//   3. self-check the board against the gate (lib/model.ts boardIssue) before anything is written
//   4. write board.json + data.js, copy dashboard/ and screenshots/ into the output directory
//   5. write dossier.json with vendor/makefun-board.ts — the scorer rebuilds and byte-compares it
//
// Outside the grader MAKEFUN_OUTPUT_DIR stands in for /output.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

/* ------------------------------------------------------------------ *
 * Gate constants — the scorer's own caps (reference/gate.json).       *
 * text_max_bytes shapes the dossier's bytes; the others only refuse.  *
 * ------------------------------------------------------------------ */

const GATE = {
  textMaxBytes: 65_536,
  screenshots: { max: 4, max_bytes: 524_288 },
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
} as const;

const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const REQUIRED_SHOTS = 3;

const here = fileURLToPath(new URL('.', import.meta.url));

/* ------------------------------------------------------------------ *
 * CLI                                                                 *
 * ------------------------------------------------------------------ */

/** The value after `--name`, or after `--name=`, or the fallback. */
function readArg(names: string[], fallback: string): string {
  for (const name of names) {
    const flag = `--${name}`;
    const spaced = process.argv.indexOf(flag);
    if (spaced >= 0 && spaced + 1 < process.argv.length) return process.argv[spaced + 1]!;
    const glued = process.argv.find((a) => a.startsWith(`${flag}=`));
    if (glued !== undefined) return glued.slice(flag.length + 1);
  }
  return fallback;
}

function fail(message: string, code = 1): never {
  process.stderr.write(`token radar: ${message}\n`);
  process.exit(code);
}

interface Options {
  input: string;
  output: string;
}

function options(): Options {
  const inputArg = readArg(['input', 'i'], '/input');
  const input = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
  if (!existsSync(input)) {
    fail(`no snapshot at ${input} — pass --input <snapshot.json|dir> or mount the sealed /input`, 2);
  }
  return { input, output: readArg(['output', 'o'], process.env.MAKEFUN_OUTPUT_DIR ?? '/output') };
}

/* ------------------------------------------------------------------ *
 * File helpers                                                        *
 * ------------------------------------------------------------------ */

/** Copy a directory's regular, non-dotted files into `to`; returns the names copied. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

/** Screenshots must be present and nameable, or the gate refuses the whole hand-in. */
function checkShots(names: string[]): void {
  if (names.length < REQUIRED_SHOTS) {
    fail(`screenshots/ holds ${names.length} image${names.length === 1 ? '' : 's'}: hand in 3 — board, detail, filtered`);
  }
  const bad = names.find((n) => !IMAGE_NAME.test(n));
  if (bad !== undefined) {
    fail(`screenshots/${bad}: a name is letters, digits and . _ -, 1 to 128 characters`);
  }
}

/** The board summary: who leads, and how the field is shaped. */
function summarize(snapshotCount: number, watchlistCount: number, board: { rank: number; name: string; implied_value_usd: number }[]): string {
  const top = board.slice(0, 3).map((r) => `#${r.rank} ${r.name} (${usd(r.implied_value_usd)})`).join(', ');
  const mid = board[Math.floor(board.length / 2)] ?? board[0];
  const lines = [
    `${snapshotCount} protocols in, ${watchlistCount} on the watchlist, ${board.length} rows ranked`,
    `top of the board: ${top}`,
    `median row: #${mid.rank} ${mid.name} (${usd(mid.implied_value_usd)})`,
  ];
  return lines.map((l) => `token radar: ${l}`).join('\n') + '\n';
}

function usd(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  return `$${Math.round(n)}`;
}

/* ------------------------------------------------------------------ *
 * Main                                                                *
 * ------------------------------------------------------------------ */

const { input, output } = options();

// 1+2: parse and score. parseSnapshot refuses a document the model cannot score.
const snapshot = parseSnapshot(readFileSync(input, 'utf8'));
const { board, radar } = buildRadar(snapshot);

// 3: self-check — never hand the scorer a board the gate would refuse.
const issue = boardIssue(board, snapshot);
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`);

// 4: write the artifacts.
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(output, 'data.js'), dataScript(radar));
const page = copyFiles(join(here, 'dashboard'), join(output, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(output, 'screenshots'));
checkShots(shots);

// 5: the dossier is written last — the scorer rebuilds it from this output and compares bytes.
writeFileSync(
  join(output, 'dossier.json'),
  buildDossier(output, {
    text_max_bytes: GATE.textMaxBytes,
    screenshots: { ...GATE.screenshots },
    dashboard: { ...GATE.dashboard },
  }),
);

process.stdout.write(
  summarize(snapshot.protocols.length, snapshot.watchlist.length, board) +
    `token radar: wrote board.json, data.js, dashboard/ (${page.length} files), screenshots/ (${shots.length}) and dossier.json in ${output}\n`,
);
