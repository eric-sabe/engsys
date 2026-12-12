// shell-sc2337.test.mjs — no tracked shell script pipes into `grep -q`, `-m` or `-L` under pipefail (engsys#385).
//
// grep -q exits at its first match. The writer can then die of SIGPIPE, and under pipefail the pipeline reports failure
// although grep matched (ShellCheck SC2337). engsys#362 and #385 removed every such site; this check stops new ones.
//
// The files: every tracked file named *.sh or *.bash, and every other tracked file (Markdown aside) whose first line is a
// sh or bash shebang. ShellCheck runs with --norc (no .shellcheckrc can turn a check off) and without SHELLCHECK_OPTS in its
// environment (--norc does not cover that variable; engsys#420), in two passes:
//   1. each file as it is: any SC2337 fails, and so does a file ShellCheck cannot parse (SC1072, SC1073 or SC1089), since
//      it was not checked; a *.tmpl file is exempt from the parse rule, because its {{PLACEHOLDERS}} are not shell until
//      the installer renders them. A unicode space ShellCheck reads as a space (SC1018) fails too: ShellCheck honours a
//      directive spelled with one, such as a zero-width space after the `#` (review of #421);
//   2. every file, as a copy with `set -o pipefail` added after its first line (the shebang or a `# shellcheck shell=`
//      directive; before it otherwise), checked as bash: a library sourced into a script that sets pipefail
//      (lib/harness/antigravity.sh, review of #405) is flagged too, and so is a file whose only pipefail is text in a heredoc
//      (engsys#420). In the copy every `# shellcheck` directive is made inert (`# SHELLCHECK`, which ShellCheck ignores), so
//      no disable of any form (disable=all, a rule range, a trailing directive) can hide a site. The rewrite stays within a
//      line, but it can still change a heredoc whose terminator looks like a directive, so a copy ShellCheck cannot parse
//      counts as unparsed too. Line numbers are those of the real file.
// A `# shellcheck disable=` naming SC2337 in a tracked file fails as well.
//
// ShellCheck 0.12 added SC2337. Without ShellCheck, or with an older one, the check skips and says so. In GitHub Actions,
// where test.yml installs ShellCheck 0.12 or newer, a missing or older one fails instead, so CI never skips the check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubbedGitEnv } from '../core/lib/git-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHEBANG = /^#!\s*(?:\S*\/)?(?:env\s+(?:-\S+\s+)*)?(?:ba)?sh(?:\s|$)/;
const PARSE_FAILURES = new Set([1072, 1073, 1089]);
const UNICODE_SPACE = 1018;
// Between `#` and `shellcheck`, ShellCheck 0.12 accepts any space but a newline (JS \s covers the unicode ones) and a
// zero-width space (U+200B, which \s does not), so both expressions use `(?:[^\S\n]|\u200B)`. It never takes a newline,
// so a rewrite stays within its line. DIRECTIVE finds a directive (`# shellcheck disable=…`, also `#shellcheck` and
// trailing ones); pass 2 upper-cases the keyword, which keeps every column and makes ShellCheck read a plain comment.
const DIRECTIVE = /#((?:[^\S\n]|\u200B)*)shellcheck\b/gi;
const DISABLE_2337 = /#(?:[^\S\n]|\u200B)*shellcheck(?:[^\S\n]|\u200B)+disable=[^\n]*\b(?:SC)?2337\b/;
// a git hook's GIT_DIR must not steer these calls to another repo (core/skills/hermetic-git-tests)
const GIT_ENV = scrubbedGitEnv(process.env, { isolateConfig: true });

// The environment for a ShellCheck run: this one without SHELLCHECK_OPTS, which can disable checks and which --norc does
// not cover (engsys#420). Read at each run, so a test that sets the variable is honoured.
function shellcheckEnv() {
  const env = { ...process.env };
  delete env.SHELLCHECK_OPTS;
  return env;
}

// The ShellCheck version as [major, minor], or null when there is none.
function shellcheckVersion() {
  try {
    const out = execFileSync('shellcheck', ['--version'], { encoding: 'utf8', env: shellcheckEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /^version:\s*(\d+)\.(\d+)/m.exec(out);
    return m ? [Number(m[1]), Number(m[2])] : null;
  } catch {
    return null;
  }
}

// Every tracked shell script under `root`: [{ rel, text }].
function trackedShellScripts(root) {
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', env: GIT_ENV, maxBuffer: 64 << 20 })
    .split('\0').filter(Boolean);
  const out = [];
  for (const rel of files) {
    if (/\.md$/.test(rel)) continue;
    const abs = path.join(root, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    const text = fs.readFileSync(abs, 'utf8');
    if (/\.(sh|bash)$/.test(rel) || SHEBANG.test(text.split('\n')[0])) out.push({ rel, text });
  }
  return out;
}

// shellcheck --norc -f json1 over `files` (relative to `cwd`), in up to four parallel chunks: [{file, line, column, code, ...}].
async function shellcheck(cwd, files, extra = []) {
  const jobs = Math.max(1, Math.min(4, os.availableParallelism() - 1));
  const chunks = Array.from({ length: jobs }, (_, i) => files.filter((_, j) => j % jobs === i)).filter((c) => c.length);
  const runs = await Promise.all(chunks.map((c) => new Promise((resolve) => {
    execFile('shellcheck', ['--norc', '-f', 'json1', ...extra, '--', ...c], { cwd, env: shellcheckEnv(), maxBuffer: 256 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 2) : 0;
      // exit 1 means findings; anything higher is ShellCheck failing to run
      if (code > 1) return resolve({ error: `shellcheck exited ${code}: ${String(stderr).trim().slice(0, 300)}` });
      try { resolve({ comments: JSON.parse(stdout).comments ?? [] }); } catch (e) { resolve({ error: `shellcheck output is not JSON: ${e.message}` }); }
    });
  })));
  return { comments: runs.flatMap((r) => r.comments ?? []), errors: runs.filter((r) => r.error).map((r) => r.error) };
}

const fmt = (file, line, column) => `${file}:${line}:${column}: SC2337 grep -q/-m/-L at the end of a pipe under pipefail`;

// The SC2337 hits, the files ShellCheck could not parse, the templates it could not parse, and the disables, under `root`.
async function scan(root) {
  const files = trackedShellScripts(root);
  const errors = [];
  const hits = new Set(), unparsed = new Set(), templates = new Set(), unicodeSpaces = new Set();
  // pass 1: every file as it is
  const p1 = await shellcheck(root, files.map((f) => f.rel));
  errors.push(...p1.errors);
  for (const c of p1.comments) {
    if (c.code === 2337) hits.add(fmt(c.file, c.line, c.column));
    else if (c.code === UNICODE_SPACE) unicodeSpaces.add(c.file);
    else if (PARSE_FAILURES.has(c.code)) (c.file.endsWith('.tmpl') ? templates : unparsed).add(c.file);
  }
  // pass 2: every file, with pipefail set after the first line and its ShellCheck directives made inert
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2337-pf-'));
  try {
    const shift = new Map();
    for (const f of files) {
      const at = /^#!|^#\s*shellcheck\s+shell=/.test(f.text.split('\n')[0]) ? 1 : 0;
      const lines = f.text.replace(DIRECTIVE, '#$1SHELLCHECK').split('\n');
      lines.splice(at, 0, 'set -o pipefail');
      fs.mkdirSync(path.join(tmp, path.dirname(f.rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, f.rel), lines.join('\n'));
      shift.set(f.rel, at);
    }
    if (shift.size) {
      const p2 = await shellcheck(tmp, [...shift.keys()], ['--shell=bash']);
      errors.push(...p2.errors);
      for (const c of p2.comments) {
        // a copy that does not parse has drifted from the file pass 1 checked: report the file (once, if pass 1 did too)
        if (PARSE_FAILURES.has(c.code) && !c.file.endsWith('.tmpl')) unparsed.add(c.file);
        if (c.code !== 2337) continue;
        const at = shift.get(c.file);
        hits.add(fmt(c.file, c.line > at ? c.line - 1 : c.line, c.column));
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const disables = files.filter((f) => DISABLE_2337.test(f.text)).map((f) => f.rel);
  return {
    files: files.map((f) => f.rel), hits: [...hits].sort(), unparsed: [...unparsed].sort(), templates: [...templates].sort(),
    unicodeSpaces: [...unicodeSpaces].sort(), disables, errors,
  };
}

const version = shellcheckVersion();
const tooOld = !version || version[0] === 0 && version[1] < 12;
const why = !version ? 'ShellCheck is not installed' : `ShellCheck ${version.join('.')} is older than 0.12, which added SC2337`;
const inCI = process.env.GITHUB_ACTIONS === 'true';
if (tooOld && !inCI) console.log(`# skip: ${why}`);

test('CI has a ShellCheck that knows SC2337', { skip: !inCI }, () => {
  assert.ok(!tooOld, `${why}: test.yml installs it, so the SC2337 check must not skip in CI`);
});

test('the scan finds pipes into grep -q under pipefail, files it cannot parse, and disables of SC2337', { skip: tooOld && why }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2337-'));
  const put = (rel, text) => { fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  try {
    execFileSync('git', ['init', '-q', dir], { env: GIT_ENV });
    put('planted.sh', '#!/usr/bin/env bash\nset -euo pipefail\nif printf "%s\\n" "$1" | grep -q x; then echo y; fi\n');
    put('bin/tool', '#!/bin/bash\nset -o pipefail\nls | grep -qx foo && echo y\n');
    // a library with no pipefail of its own, sourced into a script that sets it: found on its own line 4
    put('lib/adapter.sh', '#!/usr/bin/env bash\n# sourced by a script that sets pipefail\nf() {\n  if ! agy status | grep -Eqi running; then echo start; fi\n}\n');
    put('lib/nobang.sh', '# shellcheck shell=bash\nls | grep -q foo\n');
    put('clean.sh', '#!/usr/bin/env bash\nset -euo pipefail\nif grep -q x <<<"$1"; then echo y; fi\n');
    put('quiet.sh', '#!/usr/bin/env bash\nset -o pipefail\n# shellcheck disable=SC2337\nls | grep -q foo\n');
    put('.shellcheckrc', 'disable=SC2337\n');
    put('notes.md', '#!/bin/bash\nset -o pipefail\nls | grep -q foo\n');
    put('tool.mjs', '#!/usr/bin/env node\nconsole.log(1);\n');
    put('broken', '#!/bin/sh\nif [ x; then\n');
    put('unmatched.sh', '#!/bin/bash\nset -o pipefail\nfi\nls | grep -q x\n');
    put('hook.sh.tmpl', '#!/bin/bash\ncase "$1" in\n{{CASES}}\nesac\n');
    put('untracked.sh', '#!/bin/bash\nset -o pipefail\nls | grep -q foo\n');
    execFileSync('git', ['-C', dir, 'add', 'planted.sh', 'bin/tool', 'lib/adapter.sh', 'lib/nobang.sh', 'clean.sh', 'quiet.sh', '.shellcheckrc',
      'notes.md', 'tool.mjs', 'broken', 'unmatched.sh', 'hook.sh.tmpl'], { env: GIT_ENV });
    const r = await scan(dir);
    assert.deepEqual([...r.files].sort(), ['bin/tool', 'broken', 'clean.sh', 'hook.sh.tmpl', 'lib/adapter.sh', 'lib/nobang.sh', 'planted.sh', 'quiet.sh', 'unmatched.sh']);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.hits.map((h) => h.split(':').slice(0, 2).join(':')),
      ['bin/tool:3', 'lib/adapter.sh:4', 'lib/nobang.sh:2', 'planted.sh:3', 'quiet.sh:4'],
      'every pipe into grep -q: with pipefail set, and without it (lib/); neither a .shellcheckrc (--norc) nor a disable hides one');
    assert.deepEqual(r.unparsed, ['broken', 'unmatched.sh'], 'a script ShellCheck cannot parse (SC1072/SC1073, or SC1089 alone) was not checked');
    assert.deepEqual(r.templates, ['hook.sh.tmpl']);
    assert.deepEqual(r.disables, ['quiet.sh']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A temp git repo holding `files` ({ rel: text }), all tracked; scan(dir) is run on it and the repo removed afterwards.
async function scanPlanted(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2337-gap-'));
  try {
    execFileSync('git', ['init', '-q', dir], { env: GIT_ENV });
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    execFileSync('git', ['-C', dir, 'add', '--', ...Object.keys(files)], { env: GIT_ENV });
    return await scan(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const lines = (r) => r.hits.map((h) => h.split(':').slice(0, 2).join(':'));

// engsys#420: three ways around the check, found by the review of #405
test('a shellcheck disable cannot hide a site: disable=all, a rule range, a trailing directive', { skip: tooOld && why }, async () => {
  const r = await scanPlanted({
    'all.sh': '#!/usr/bin/env bash\nset -euo pipefail\n# shellcheck disable=all\nls | grep -q foo\n',
    'range.sh': '#!/usr/bin/env bash\nset -euo pipefail\n# shellcheck disable=SC2300-SC2399\nls | grep -q foo\n',
    'trailing.sh': '#!/usr/bin/env bash\nset -euo pipefail\nls | grep -q foo # shellcheck disable=all\n',
    'nospace.sh': '#!/usr/bin/env bash\nset -euo pipefail\n#shellcheck disable=SC2000-SC2999\nls | grep -q foo\n',
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(lines(r), ['all.sh:4', 'nospace.sh:4', 'range.sh:4', 'trailing.sh:3']);
});

test('a heredoc that sets pipefail does not exempt its file from the pipefail pass', { skip: tooOld && why }, async () => {
  const r = await scanPlanted({
    // a sourced library that writes a stub script: the text names `set -euo pipefail`, the library itself sets nothing
    'lib/stub.sh': '#!/usr/bin/env bash\nmake_stub() {\n  cat >"$1" <<\'SH\'\n#!/usr/bin/env bash\nset -euo pipefail\necho stub\nSH\n}\nls | grep -q foo\n',
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(lines(r), ['lib/stub.sh:9']);
});

test('SHELLCHECK_OPTS in the environment cannot turn SC2337 off', { skip: tooOld && why }, async () => {
  const saved = process.env.SHELLCHECK_OPTS;
  process.env.SHELLCHECK_OPTS = '-e SC2337';
  try {
    const r = await scanPlanted({
      'planted.sh': '#!/usr/bin/env bash\nset -euo pipefail\nls | grep -q foo\n',
      'lib/nopf.sh': '#!/usr/bin/env bash\nls | grep -q foo\n',
    });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(lines(r), ['lib/nopf.sh:2', 'planted.sh:3']);
  } finally {
    if (saved === undefined) delete process.env.SHELLCHECK_OPTS; else process.env.SHELLCHECK_OPTS = saved;
  }
});

// engsys#420 review of #421: a zero-width space, a rewrite that crossed a line, and SHELLCHECK_OPTS on the version probe
test('a zero-width space between # and shellcheck neither hides a site nor slips past the disable ban', { skip: tooOld && why }, async () => {
  const r = await scanPlanted({
    // ShellCheck 0.12 honours this directive (it only notes SC1018, a unicode space)
    'zw.sh': '#!/usr/bin/env bash\nset -euo pipefail\n#\u200Bshellcheck disable=SC2337\nls | grep -q foo\n',
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(lines(r), ['zw.sh:4']);
  assert.deepEqual(r.disables, ['zw.sh']);
  assert.deepEqual(r.unicodeSpaces, ['zw.sh'], 'SC1018, a unicode space ShellCheck reads as a space, fails on its own');
});

test('the pass-2 rewrite never crosses a line, and a copy that no longer parses counts as unparsed', { skip: tooOld && why }, async () => {
  const r = await scanPlanted({
    // `#` ends one heredoc line and the next is its terminator `shellcheck`: a rewrite across the newline would turn the
    // terminator into SHELLCHECK, and the heredoc would swallow the rest of the file
    'lib/x.sh': '#!/usr/bin/env bash\nmk() {\n  cat <<shellcheck\nbody #\nshellcheck\n}\nls | grep -q foo\n',
    // a terminator that is itself a directive-looking line, under a delimiter spelled \#\shellcheck: the copy rewrites the
    // terminator but not the delimiter, so it no longer parses, and the file is reported, not skipped
    'lib/q.sh': '#!/usr/bin/env bash\nmk() {\n  cat <<\\#\\shellcheck\nbody\n#shellcheck\n}\nls | grep -q foo\n',
  });
  assert.deepEqual(r.errors, []);
  assert.ok(r.hits.some((h) => h.startsWith('lib/x.sh:7:6:')), `lib/x.sh:7:6 is a site; got ${JSON.stringify(r.hits)}`);
  assert.deepEqual(r.unparsed, ['lib/q.sh'], 'pass 2 could not parse its copy, so the file was not fully checked');
});

test('SHELLCHECK_OPTS in the environment cannot make the version probe fail, and so the check skip', { skip: tooOld && why }, () => {
  const saved = process.env.SHELLCHECK_OPTS;
  process.env.SHELLCHECK_OPTS = '--bogus';
  try {
    assert.deepEqual(shellcheckVersion(), version);
  } finally {
    if (saved === undefined) delete process.env.SHELLCHECK_OPTS; else process.env.SHELLCHECK_OPTS = saved;
  }
});

test('no tracked shell script has an SC2337 site, with or without pipefail, every one parses, and none disables SC2337', { skip: tooOld && why }, async () => {
  const r = await scan(ROOT);
  assert.ok(r.files.length > 100, `expected the repo's shell scripts, found ${r.files.length}`);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.hits, [], 'grep -q, -m or -L at the end of a pipe under pipefail: capture the input and use <<<, or use < <(cmd)');
  assert.deepEqual(r.unparsed, [], 'ShellCheck could not parse these, so they were not checked');
  assert.deepEqual(r.unicodeSpaces, [], 'a unicode space (SC1018): retype it as a plain space');
  assert.deepEqual(r.disables, [], 'fix the pipe instead of disabling SC2337');
  if (r.templates.length) console.log(`# not parsed (templates with placeholders): ${r.templates.join(', ')}`);
});
