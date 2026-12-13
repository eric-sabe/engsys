import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MOD = fileURLToPath(new URL('./exit-after-flush.mjs', import.meta.url));

test('a 4 MB write to a pipe followed by exitAfterFlush arrives whole, with the exit code (engsys#198)', () => {
  const script = `import { exitAfterFlush } from ${JSON.stringify(MOD)};
    process.stdout.write('x'.repeat(4 * 1024 * 1024) + '\\nEND\\n');
    exitAfterFlush(3);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { maxBuffer: 16 * 1024 * 1024 });
  assert.equal(r.status, 3);
  assert.equal(r.stdout.length, 4 * 1024 * 1024 + 5);
  assert.ok(r.stdout.toString().endsWith('END\n'));
});

// engsys#418: CLIs that ended with process.exit(main()) dropped piped output past the pipe buffer (64 KB on macOS):
// Merge Monster's preflight read exactly 65,536 bytes of contract-check's 156 KB JSON. Each case runs the real CLI
// with one stream going into a real pipe whose reader waits a second before reading, as a busy caller does: the pipe
// fills, Node queues the rest, and a process.exit() at that point drops it. Every byte must arrive.
const CORE = fileURLToPath(new URL('..', import.meta.url));
/** Run `node args` with `stream` (stdout or stderr) piped to a slow reader, the other discarded. → { status, out } */
const run = (stream, args) => {
  const redirect = stream === 'stdout' ? '2>/dev/null' : '2>&1 >/dev/null';
  const r = spawnSync('/bin/bash', ['-c', `"$0" --no-warnings "$@" ${redirect} | { sleep 1; cat; }; exit "\${PIPESTATUS[0]}"`, process.execPath, ...args],
    { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 60000 });
  return { status: r.status, out: r.stdout };
};

test('contract-check: a JSON result over 64 KB arrives whole through a pipe, with exit 1 (engsys#418)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eaf418-cc-'));
  try {
    fs.mkdirSync(path.join(dir, 'repo', 'docs', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'repo', 'docs', 'specs', 'feat.md'), '# Feat\n\n## Architecture\nDetails.\n');
    fs.writeFileSync(path.join(dir, 'issue.md'), ['x', '', '<!-- engsys:issue-meta', 'touches: ["core/**"]', 'spec_refs: ["docs/specs/feat.md#Architecture"]', '-->', ''].join('\n'));
    const files = Array.from({ length: 3000 }, (_, i) => `outside/some/rather/long/directory/name/file-${i}.mjs`);
    fs.writeFileSync(path.join(dir, 'changed.txt'), `${files.join('\n')}\n`);
    const r = run('stdout', [path.join(CORE, 'lib', 'contract-check.mjs'), '--repo-root', path.join(dir, 'repo'), '--phase', 'pr', '--issue-file', path.join(dir, 'issue.md'),
      '--changed-files-file', path.join(dir, 'changed.txt'), '--no-test-id-check']);
    assert.equal(r.status, 1);
    assert.ok(r.out.length > 64 * 1024, `stdout ${r.out.length} bytes`);
    const res = JSON.parse(r.out); // throws on a truncated result
    assert.equal(res.status, 'undeclared_touches');
    assert.equal(res.undeclaredTouches.length, 3000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory-brief: an error over 64 KB arrives whole through a pipe, with exit 1 (engsys#418)', () => {
  const key = 'k'.repeat(100000);
  const r = run('stderr', [path.join(CORE, 'scripts', 'memory-brief.mjs'), '--evidence', key]);
  assert.equal(r.status, 1);
  assert.equal(r.out, `memory-brief: no evidence for key ${JSON.stringify(key)}\n`);
});

test('validate-lessons: a report over 64 KB arrives whole through a pipe, with exit 1 (engsys#418)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eaf418-vl-'));
  try {
    const n = 400;
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `a-rather-long-lesson-slug-to-fill-the-pipe-${i}.md`), '---\nnot_a_key: 1\n---\nbody\n');
    const r = run('stderr', [path.join(CORE, 'scripts', 'validate-lessons.mjs'), dir]);
    assert.equal(r.status, 1);
    assert.ok(r.out.length > 64 * 1024, `stderr ${r.out.length} bytes`);
    assert.ok(r.out.endsWith(`validate-lessons: ${n}/${n} lesson(s) invalid in ${dir}\n`), 'the summary line, written last, arrives');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the converted CLIs exit through exitAfterFlush, never process.exit right after main (engsys#418)', () => {
  for (const rel of ['lib/contract-check.mjs', 'scripts/memory-brief.mjs', 'scripts/validate-lessons.mjs', 'scripts/harvest-findings.mjs', 'fleet/health/cli.mjs']) {
    const text = fs.readFileSync(path.join(CORE, rel), 'utf8');
    const entry = text.slice(text.lastIndexOf('if (isMainEntry(import.meta.url))')).replace(/\/\/.*$/gm, '');
    assert.match(entry, /exitAfterFlush\(/, rel);
    assert.doesNotMatch(entry, /process\.exit\(/, rel);
  }
});
