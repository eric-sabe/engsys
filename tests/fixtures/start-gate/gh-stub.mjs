#!/usr/bin/env node
// gh-stub.mjs — a `gh` stand-in for start-gate tests (no network). A `gh` wrapper on PATH execs this.
//
// It answers `gh pr list` from the fixture's `prs` (or fails like gh when `prError` is set) and hands every
// other call (the issue-contract reads: graphql, `api -i <path>`) to the issue-contract stub, which reads the
// same fixture. Both log argv, one JSON line per call, to $IC_LOG.
//
//   IC_STUB  path of a JSON fixture: the issue-contract fixture (see ../issue-contract/gh-stub.mjs) plus
//            { "prs": [{ "number", "headRefName", "isCrossRepository" }], "prError": "<stderr text>",
//              "markdown": { "<body>": "<html>" }, "markdownError": "<stderr text>",
//              "bare": "<path of the bare origin, whose branches GitHub's /branches/<b> answers>" }
//            A `prs` entry may also carry `user` ({ login, id, type }), `files` ([{ filename, status, previous_filename }]),
//            `state`, `baseRefName` (default trunk) and `baseRepo`, which GET /repos/<repo>/pulls/<n> and its /files
//            answer (#371).
//   IC_LOG   every invocation's argv is appended as one JSON line.
import { execFileSync } from 'node:child_process';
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

// `api -i /repos/<repo>/branches/<branch>` (#371): GitHub's commit for a branch is the fixture's bare origin's own
// refs/heads/<branch> (fixture key `bare`), so it follows every push a test makes. A `rest` entry for the exact path
// overrides it (the issue-contract stub then answers).
if (argv[0] === 'api' && argv[1] === '-i' && /^\/repos\/[^/]+\/[^/]+\/branches\//.test(argv[argv.length - 1] ?? '')) {
  const fx = JSON.parse(fs.readFileSync(process.env.IC_STUB, 'utf8'));
  const p = argv[argv.length - 1];
  if (fx.bare && !fx.rest?.[p]) {
    if (process.env.IC_LOG) fs.appendFileSync(process.env.IC_LOG, `${JSON.stringify(argv)}\n`);
    const branch = decodeURIComponent(p.replace(/^\/repos\/[^/]+\/[^/]+\/branches\//, ''));
    let sha = '';
    try { sha = execFileSync('git', ['--git-dir', fx.bare, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { encoding: 'utf8' }).trim(); } catch { sha = ''; }
    const r = sha ? { status: 200, json: { name: branch, commit: { sha } } } : { status: 404, json: { message: 'Branch not found' } };
    fs.writeSync(1, `HTTP/2.0 ${r.status} X\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(r.json)}`);
    process.exit(r.status >= 400 ? 1 : 0);
  }
}

// `api -i /repos/<repo>/pulls/<n>` and `.../pulls/<n>/files?per_page=100` (#371): answered from the fixture's `prs`
// entry with that number, so a G1 test states each PR's author and files in one place. Defaults are the shape
// land-spec.mjs makes: the operator `solo` (id 42) adding docs/specs/demo.md. A `rest` entry for the exact path
// overrides it (the issue-contract stub then answers).
{
  const p = argv[0] === 'api' && argv[1] === '-i' ? argv[argv.length - 1] ?? '' : '';
  const m = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)(\/files\?per_page=100)?$/.exec(p);
  if (m) {
    const fx = JSON.parse(fs.readFileSync(process.env.IC_STUB, 'utf8'));
    const pr = (fx.prs ?? []).find((x) => x.number === Number(m[2]));
    if (pr && !fx.rest?.[p]) {
      if (process.env.IC_LOG) fs.appendFileSync(process.env.IC_LOG, `${JSON.stringify(argv)}\n`);
      const files = pr.files ?? [{ filename: 'docs/specs/demo.md', status: 'added' }];
      const json = m[3]
        ? files
        : { number: pr.number, state: pr.state ?? 'open', user: pr.user ?? { login: 'solo', id: 42, type: 'User' }, changed_files: files.length,
          head: { ref: pr.headRefName, repo: { full_name: pr.isCrossRepository ? 'fork/widget' : m[1] } },
          base: { ref: pr.baseRefName ?? 'trunk', repo: { full_name: pr.baseRepo ?? m[1] } } };
      fs.writeSync(1, `HTTP/2.0 200 X\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(json)}`);
      process.exit(0);
    }
  }
}

// The issue-contract stub logs and answers (or refuses) everything else.
await import('../issue-contract/gh-stub.mjs');
