#!/usr/bin/env node
// gh-stub.mjs — a stateful `gh` stand-in for land-spec tests (no network). A `gh` wrapper on PATH execs this.
//
// It models the little of GitHub that land-spec reads and writes: the repository's default branch, a branch's head (read
// from the bare "origin" the test made), the open and merged PRs, and `gh pr create`. Every call's argv is logged, one
// JSON line, to $LS_LOG, and anything it does not model fails (so a `pr merge`, `pr review` or `--add-label` cannot
// succeed unnoticed).
//
//   LS_STATE  path of a JSON state file:
//     { repo, default, bare, nextPr, prs: [{ number, url, headRefName, baseRefName, isCrossRepository, headRefOid, fixedOid, body, state,
//       closingIssuesReferences (default []) }],
//       createFails: "<stderr>" (every `pr create` fails), createFailsOnce: "<stderr>" (the next one fails, then the flag clears),
//       moveAfter: { on: "list"|"branch"|"create", branch, sha } (once the next `pr list --state open` ("list"), branch read
//         ("branch") or `pr create` ("create") has been answered, the bare's branch is moved to sha: a push from elsewhere),
//       apiDefault: "<name>" (the default branch GET /repos/<repo> reports; else `default`),
//       viewLag: { times, sha } (the next `times` `pr view` calls answer headRefOid `sha`: GitHub still processing a push) }
//   LS_LOG    every invocation's argv, appended as one JSON line.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const log = process.env.LS_LOG;
if (log) fs.appendFileSync(log, `${JSON.stringify(argv)}\n`);
const statePath = process.env.LS_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const out = (s) => fs.writeSync(1, s);
const bail = (msg, code = 1) => { fs.writeSync(2, `${msg}\n`); process.exit(code); };
const git = (args) => execFileSync('git', ['--git-dir', state.bare, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME ?? '/', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
const branchHead = (b) => { try { return git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]); } catch { return null; } };
const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
/** The test hook: move the bare's branch once, right after the read named by `on` was answered. */
const maybeMove = (on) => {
  const mv = state.moveAfter;
  if (!mv || mv.on !== on) return;
  git(['update-ref', `refs/heads/${mv.branch}`, mv.sha]);
  delete state.moveAfter;
  save();
};
const reply = (status, json) => { out(`HTTP/2.0 ${status} X\r\ncontent-type: application/json\r\n\r\n${JSON.stringify(json)}\n`); process.exit(status < 400 ? 0 : 1); };

if (argv[0] === 'api') {
  const route = argv.at(-1);
  let m;
  if (route === `/repos/${state.repo}`) reply(200, { default_branch: state.apiDefault ?? state.default });
  if ((m = new RegExp(`^/repos/${state.repo}/branches/(.+)$`).exec(route))) {
    const sha = branchHead(m[1]);
    const answer = sha ? [200, { name: m[1], commit: { sha } }] : [404, { message: 'Branch not found' }];
    if (m[1] !== state.default) maybeMove('branch');
    reply(...answer);
  }
  bail(`gh-stub: unmodelled api route ${route}`);
}

if (argv[0] === 'pr' && argv[1] === 'list') {
  const stateArg = flag('--state');
  if (stateArg === 'open') {
    // The head the API reports is the branch's current head, unless the fixture pins it (`fixedOid`, a fork's head).
    // closingIssuesReferences is [] unless the fixture sets it (GitHub always answers the field).
    const open = state.prs.filter((p) => p.state === 'OPEN').map(({ state: _s, fixedOid, ...p }) => ({ closingIssuesReferences: [], ...p, headRefOid: fixedOid ?? (p.isCrossRepository ? p.headRefOid : branchHead(p.headRefName)) ?? p.headRefOid }));
    out(`${JSON.stringify(open)}\n`);
    maybeMove('list');
    process.exit(0);
  }
  if (stateArg === 'merged') {
    const head = flag('--head');
    const merged = state.prs.filter((p) => p.state === 'MERGED' && p.headRefName === head).map((p) => ({ number: p.number, url: p.url }));
    out(`${JSON.stringify(merged.slice(0, 1))}\n`);
    process.exit(0);
  }
  bail(`gh-stub: unmodelled pr list --state ${stateArg}`);
}

if (argv[0] === 'pr' && argv[1] === 'create') {
  if (state.createFailsOnce) { const msg = state.createFailsOnce; delete state.createFailsOnce; save(); bail(msg); }
  if (state.createFails) bail(state.createFails);
  const head = flag('--head');
  const number = state.nextPr ?? 7;
  state.nextPr = number + 1;
  const url = `https://github.com/${state.repo}/pull/${number}`;
  state.prs.push({
    number, url, headRefName: head, baseRefName: flag('--base'), isCrossRepository: false, headRefOid: branchHead(head),
    body: fs.readFileSync(flag('--body-file'), 'utf8'), title: flag('--title'), state: 'OPEN',
  });
  save();
  out(`${url}\n`);
  maybeMove('create');
  process.exit(0);
}

if (argv[0] === 'pr' && argv[1] === 'view') {
  // `gh pr view <n> -R <repo> --json headRefOid`: the PR's head as GitHub reports it now (the branch's head, or a pinned one).
  const p = state.prs.find((x) => String(x.number) === argv[2]);
  if (!p) bail(`no pull request found for ${argv[2]}`);
  // viewLag: { times, sha }: GitHub has not processed the push yet; the next `times` views answer `sha` (the old head)
  if (state.viewLag && state.viewLag.times > 0) {
    state.viewLag.times -= 1;
    save();
    out(`${JSON.stringify({ headRefOid: state.viewLag.sha })}\n`);
    process.exit(0);
  }
  out(`${JSON.stringify({ headRefOid: p.fixedOid ?? branchHead(p.headRefName) ?? p.headRefOid })}\n`);
  process.exit(0);
}

bail(`gh-stub: unmodelled call: gh ${argv.join(' ')}`);
