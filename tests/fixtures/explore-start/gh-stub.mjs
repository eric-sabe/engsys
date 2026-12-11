#!/usr/bin/env node
// gh-stub.mjs — a `gh` stand-in for explore-start tests (no network). A `gh` wrapper on PATH execs this.
//
// It models the little of GitHub that explore-start reads: the repository record (default branch and visibility) and a
// branch's head (read from the bare "origin" the test made). Every call's argv is logged, one JSON line, to $ES_LOG, and
// anything it does not model fails, so an unexpected write cannot succeed unnoticed.
//
//   ES_STATE  path of a JSON state file: { repo, default, bare, private (default true) }
//   ES_LOG    every invocation's argv, appended as one JSON line.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
if (process.env.ES_LOG) fs.appendFileSync(process.env.ES_LOG, `${JSON.stringify(argv)}\n`);
const state = JSON.parse(fs.readFileSync(process.env.ES_STATE, 'utf8'));
const out = (s) => fs.writeSync(1, s);
const bail = (msg, code = 1) => { fs.writeSync(2, `${msg}\n`); process.exit(code); };
const git = (args) => execFileSync('git', ['--git-dir', state.bare, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME ?? '/', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
const branchHead = (b) => { try { return git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]); } catch { return null; } };
const reply = (status, json, headers = {}) => {
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  out(`HTTP/2.0 ${status} X\r\ncontent-type: application/json\r\n${extra}\r\n${JSON.stringify(json)}\n`);
  process.exit(status < 400 ? 0 : 1);
};

if (argv[0] === 'api' && argv[1] === '-i') {
  if (argv[3] !== 'GET') bail(`gh-stub: only GET is modelled, got ${argv[3]}`);
  const route = argv.at(-1);
  const repo = `/repos/${state.repo}`;
  let m;
  if (route === repo) {
    const priv = state.private !== false;
    reply(200, { full_name: state.repo, default_branch: state.default, private: priv, visibility: priv ? 'private' : 'public' });
  }
  if ((m = new RegExp(`^${repo}/branches/([^?]+)$`).exec(route))) {
    const sha = branchHead(decodeURI(m[1]));
    reply(...(sha ? [200, { name: m[1], commit: { sha } }] : [404, { message: 'Branch not found' }]));
  }
  bail(`gh-stub: unmodelled api route ${route}`);
}

bail(`gh-stub: unmodelled call: gh ${argv.join(' ')}`);
