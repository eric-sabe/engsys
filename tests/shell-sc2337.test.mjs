// shell-sc2337.test.mjs — no tracked shell script pipes into `grep -q`, `-m` or `-L` under pipefail (engsys#385).
//
// grep -q exits at its first match. The writer can then die of SIGPIPE, and under pipefail the pipeline reports failure
// although grep matched (ShellCheck SC2337). engsys#362 and #385 removed every such site; this check stops new ones.
//
// It runs `shellcheck -i SC2337` over every tracked shell script: a file named *.sh or *.bash, or any other tracked file
// (Markdown aside) whose first line is a sh or bash shebang. A file ShellCheck cannot parse was not checked, so that
// fails too, except a *.tmpl file: its {{PLACEHOLDERS}} are not shell until the installer renders them.
//
// ShellCheck 0.12 added SC2337. Without ShellCheck, or with an older one, the check skips and says so. In GitHub Actions,
// where test.yml installs ShellCheck, a missing or older one fails instead, so CI never skips the check silently.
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
// a git hook's GIT_DIR must not steer these calls to another repo (core/skills/hermetic-git-tests)
const GIT_ENV = scrubbedGitEnv(process.env, { isolateConfig: true });

// The ShellCheck version as [major, minor], or null when there is none.
function shellcheckVersion() {
  try {
    const out = execFileSync('shellcheck', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /^version:\s*(\d+)\.(\d+)/m.exec(out);
    return m ? [Number(m[1]), Number(m[2])] : null;
  } catch {
    return null;
  }
}

function firstLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8').split('\n')[0];
  } finally {
    fs.closeSync(fd);
  }
}

// Every tracked shell script under `root`, as paths relative to it.
function trackedShellScripts(root) {
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', env: GIT_ENV, maxBuffer: 64 << 20 })
    .split('\0').filter(Boolean);
  return files.filter((rel) => {
    if (/\.(sh|bash)$/.test(rel)) return true;
    if (/\.md$/.test(rel)) return false;
    const abs = path.join(root, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch { return false; }
    return st.isFile() && SHEBANG.test(firstLine(abs));
  });
}

function shellcheck(root, files) {
  return new Promise((resolve) => {
    execFile('shellcheck', ['-f', 'gcc', '-i', 'SC2337,SC1072', '--', ...files], { cwd: root, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

// The SC2337 hits, the files ShellCheck could not parse, and the templates it could not parse, under `root`.
async function scan(root) {
  const files = trackedShellScripts(root);
  const jobs = Math.max(1, Math.min(4, os.availableParallelism() - 1));
  const chunks = Array.from({ length: jobs }, (_, i) => files.filter((_, j) => j % jobs === i)).filter((c) => c.length);
  const runs = await Promise.all(chunks.map((c) => shellcheck(root, c)));
  const hits = [], unparsed = [], templates = [], errors = [];
  for (const r of runs) {
    // exit 1 means findings; anything higher is ShellCheck failing to run
    if (r.code > 1) errors.push(`shellcheck exited ${r.code}: ${r.stderr.trim()}`);
    for (const line of r.stdout.split('\n').filter(Boolean)) {
      if (/\[SC2337\]$/.test(line)) hits.push(line);
      else if (/\[SC1072\]$/.test(line)) {
        const file = line.split(':')[0];
        (file.endsWith('.tmpl') ? templates : unparsed).push(file);
      }
    }
  }
  return { files, hits, unparsed: [...new Set(unparsed)], templates: [...new Set(templates)], errors };
}

const version = shellcheckVersion();
const tooOld = !version || version[0] === 0 && version[1] < 12;
const why = !version ? 'ShellCheck is not installed' : `ShellCheck ${version.join('.')} is older than 0.12, which added SC2337`;
const inCI = process.env.GITHUB_ACTIONS === 'true';
if (tooOld && !inCI) console.log(`# skip: ${why}`);

test('CI has a ShellCheck that knows SC2337', { skip: !inCI }, () => {
  assert.ok(!tooOld, `${why}: test.yml installs it, so the SC2337 check must not skip in CI`);
});

test('the scan finds a pipe into grep -q under pipefail, in a .sh file and in an extensionless script', { skip: tooOld && why }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2337-'));
  try {
    execFileSync('git', ['init', '-q', dir], { env: GIT_ENV });
    fs.writeFileSync(path.join(dir, 'planted.sh'), '#!/usr/bin/env bash\nset -euo pipefail\nif printf "%s\\n" "$1" | grep -q x; then echo y; fi\n');
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'tool'), '#!/bin/bash\nset -o pipefail\nls | grep -qx foo && echo y\n');
    fs.writeFileSync(path.join(dir, 'clean.sh'), '#!/usr/bin/env bash\nset -euo pipefail\nif grep -q x <<<"$1"; then echo y; fi\n');
    fs.writeFileSync(path.join(dir, 'notes.md'), '#!/bin/bash\nset -o pipefail\nls | grep -q foo\n');
    fs.writeFileSync(path.join(dir, 'tool.mjs'), '#!/usr/bin/env node\nconsole.log(1);\n');
    fs.writeFileSync(path.join(dir, 'broken'), '#!/bin/sh\nif [ x; then\n');
    fs.writeFileSync(path.join(dir, 'hook.sh.tmpl'), '#!/bin/bash\ncase "$1" in\n{{CASES}}\nesac\n');
    fs.writeFileSync(path.join(dir, 'untracked.sh'), '#!/bin/bash\nset -o pipefail\nls | grep -q foo\n');
    execFileSync('git', ['-C', dir, 'add', 'planted.sh', 'bin/tool', 'clean.sh', 'notes.md', 'tool.mjs', 'broken', 'hook.sh.tmpl'], { env: GIT_ENV });
    const r = await scan(dir);
    assert.deepEqual(r.files.sort(), ['bin/tool', 'broken', 'clean.sh', 'hook.sh.tmpl', 'planted.sh']);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.hits.map((h) => h.split(':')[0]).sort(), ['bin/tool', 'planted.sh']);
    assert.deepEqual(r.unparsed, ['broken'], 'a script ShellCheck cannot parse was not checked');
    assert.deepEqual(r.templates, ['hook.sh.tmpl']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no tracked shell script has an SC2337 site, and every one parses', { skip: tooOld && why }, async () => {
  const r = await scan(ROOT);
  assert.ok(r.files.length > 100, `expected the repo's shell scripts, found ${r.files.length}`);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.hits, [], 'grep -q, -m or -L at the end of a pipe under pipefail: capture the input and use <<<, or use < <(cmd)');
  assert.deepEqual(r.unparsed, [], 'ShellCheck could not parse these, so they were not checked');
  if (r.templates.length) console.log(`# not parsed (templates with placeholders): ${r.templates.join(', ')}`);
});
