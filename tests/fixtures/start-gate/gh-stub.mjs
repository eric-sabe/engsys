#!/usr/bin/env node
// gh-stub.mjs — a `gh` stand-in for start-gate tests (no network). A `gh` wrapper on PATH execs this.
//
// It answers `gh pr list` from the fixture's `prs` (or fails like gh when `prError` is set) and hands every
// other call (the issue-contract reads: graphql, `api -i <path>`) to the issue-contract stub, which reads the
// same fixture. Both log argv, one JSON line per call, to $IC_LOG.
//
//   IC_STUB  path of a JSON fixture: the issue-contract fixture (see ../issue-contract/gh-stub.mjs) plus
//            { "prs": [{ "number", "headRefName", "isCrossRepository" }], "prError": "<stderr text>",
//              "markdown": { "<body>": "<html>" }, "markdownError": "<stderr text>" }
//   IC_LOG   every invocation's argv is appended as one JSON line.
import fs from 'node:fs';

const argv = process.argv.slice(2);

if (argv[0] === 'pr' && argv[1] === 'list') {
  if (process.env.IC_LOG) fs.appendFileSync(process.env.IC_LOG, `${JSON.stringify(argv)}\n`);
  const fx = JSON.parse(fs.readFileSync(process.env.IC_STUB, 'utf8'));
  if (fx.prError) { fs.writeSync(2, `${fx.prError}\n`); process.exit(1); }
  fs.writeSync(1, `${JSON.stringify(fx.prs ?? [])}\n`);
  process.exit(0);
}

// `api -X POST markdown --input -` (#422): GitHub's rendering of a PR body, from the fixture's `markdown` map (the body's
// text to its recorded HTML). `markdownError` fails the call as gh does; a body with no recorded rendering fails too.
if (argv[0] === 'api' && argv.includes('markdown')) {
  if (process.env.IC_LOG) fs.appendFileSync(process.env.IC_LOG, `${JSON.stringify(argv)}\n`);
  const fx = JSON.parse(fs.readFileSync(process.env.IC_STUB, 'utf8'));
  if (fx.markdownError) { fs.writeSync(2, `${fx.markdownError}\n`); process.exit(1); }
  const { text, mode, context } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const html = fx.markdown?.[text];
  if (mode !== 'gfm' || typeof context !== 'string' || html === undefined) { fs.writeSync(2, `gh-stub: no recorded gfm rendering for this body (mode ${mode}, context ${context})\n`); process.exit(1); }
  fs.writeSync(1, html);
  process.exit(0);
}

// The issue-contract stub logs and answers (or refuses) everything else.
await import('../issue-contract/gh-stub.mjs');
