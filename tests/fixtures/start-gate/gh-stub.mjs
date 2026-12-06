#!/usr/bin/env node
// gh-stub.mjs — a `gh` stand-in for start-gate tests (no network). A `gh` wrapper on PATH execs this.
//
// It answers `gh pr list` from the fixture's `prs` (or fails like gh when `prError` is set) and hands every
// other call (the issue-contract reads: graphql, `api -i <path>`) to the issue-contract stub, which reads the
// same fixture. Both log argv, one JSON line per call, to $IC_LOG.
//
//   IC_STUB  path of a JSON fixture: the issue-contract fixture (see ../issue-contract/gh-stub.mjs) plus
//            { "prs": [{ "number", "headRefName", "isCrossRepository" }], "prError": "<stderr text>" }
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

// The issue-contract stub logs and answers (or refuses) everything else.
await import('../issue-contract/gh-stub.mjs');
