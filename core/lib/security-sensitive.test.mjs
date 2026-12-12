import { describe, it } from 'node:test';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileGlob, loadPolicy, decide, GITHUB_FILE_LIMIT, MAX_SENSITIVE_GLOBS, MAX_GLOB_LENGTH, DECIDE_BUDGET } from './security-sensitive.mjs';
// The RegExp compileGlob built before engsys#389: no gate runs it, it is the reference for the differential below.
import { sensitiveGlobRegExp as oldCompileGlob } from './contract-check.mjs';

const m = (glob, p) => compileGlob(glob).test(p);

describe('compileGlob: the fleet dialect', () => {
  it('* and ? stay inside one segment', () => {
    assert.ok(m('a/*.ts', 'a/x.ts'));
    assert.ok(!m('a/*.ts', 'a/b/x.ts'));
    assert.ok(m('a/?.ts', 'a/x.ts'));
    assert.ok(!m('a/?.ts', 'a/xy.ts'));
    assert.ok(!m('a/?.ts', 'a//.ts'));
  });
  it('** crosses segments; **/x also matches a root-level x; x/** matches under x', () => {
    assert.ok(m('**/*.bicep', 'main.bicep'));
    assert.ok(m('**/*.bicep', 'infra/deep/main.bicep'));
    assert.ok(!m('**/*.bicep', 'main.bicep.bak'));
    assert.ok(m('a/**', 'a/b/c.ts'));
    assert.ok(!m('a/**', 'a'));
    assert.ok(!m('a/**', 'ab/c.ts'));
    assert.ok(m('a/**/z.ts', 'a/z.ts'));
    assert.ok(m('a/**/z.ts', 'a/b/c/z.ts'));
  });
  it('parentheses, brackets, dots and the rest are literal (Next.js route groups and dynamic segments)', () => {
    assert.ok(m('services/dashboard/app/(auth)/**', 'services/dashboard/app/(auth)/login/page.tsx'));
    assert.ok(!m('services/dashboard/app/(auth)/**', 'services/dashboard/app/auth/login/page.tsx'), '(auth) is not a regex group');
    assert.ok(m('app/api/auth/[...nextauth]/**', 'app/api/auth/[...nextauth]/route.ts'));
    assert.ok(!m('app/api/auth/[...nextauth]/**', 'app/api/auth/n/route.ts'), '[...] is not a character class');
    assert.ok(!m('app/api/auth/[...nextauth]/**', 'app/api/auth/.../route.ts'));
    assert.ok(m('app/[id]/page.tsx', 'app/[id]/page.tsx'));
    assert.ok(!m('app/[id]/page.tsx', 'app/i/page.tsx'));
    assert.ok(m('a.b/c+d/e$f/(x|y)^z', 'a.b/c+d/e$f/(x|y)^z'));
    assert.ok(!m('a.b', 'aXb'));
    assert.ok(m('{a,b}/x', '{a,b}/x'), 'no brace expansion');
    assert.ok(!m('{a,b}/x', 'a/x'));
  });
  it('is anchored and case-sensitive', () => {
    assert.ok(!m('a/b', 'x/a/b'));
    assert.ok(!m('a/b', 'a/b/c'));
    assert.ok(!m('A/b', 'a/b'));
  });
});

describe('loadPolicy', () => {
  it('reads the keys, with the default label', () => {
    const p = loadPolicy('ready_requirements:\n  signed_security_verdict: true\nsecurity_sensitive_globs:\n  - a/**\n  - services/(x)/**\n');
    assert.deepEqual(p, {
      signedVerdict: true, globs: ['a/**', 'services/(x)/**'], label: 'security', reviewLabel: 'security-review-requested', reviewLabelSet: false,
    });
    assert.equal(loadPolicy('security_sensitive_label: sec-review\n').label, 'sec-review');
    assert.equal(loadPolicy('repo: a/b\n').signedVerdict, false);
  });
  it('engsys#231: security_review_label names the review request, and says whether the config set it', () => {
    const p = loadPolicy('security_review_label: needs-nyx\n');
    assert.equal(p.reviewLabel, 'needs-nyx');
    assert.equal(p.reviewLabelSet, true);
    assert.equal(loadPolicy('security_review_label: security-review-requested\n').reviewLabelSet, true, 'set explicitly, even to the default');
  });
  it('refuses malformed values', () => {
    assert.throws(() => loadPolicy('security_sensitive_globs: oops\n'), /list of non-empty strings/);
    assert.throws(() => loadPolicy('security_sensitive_globs:\n  - ""\n'), /non-empty/);
    assert.throws(() => loadPolicy('security_sensitive_label: ""\n'), /non-empty/);
    assert.throws(() => loadPolicy('security_review_label: ""\n'), /non-empty/);
    // removing the request label must never remove the requirement
    assert.throws(() => loadPolicy('security_review_label: Security\n'), /must differ from security_sensitive_label/);
  });
});

describe('decide', () => {
  const policy = { signedVerdict: true, globs: ['sec/**'], label: 'security' };
  const f = (filename, previous_filename) => ({ filename, previous_filename });
  it('new and old paths both count; the label counts', () => {
    assert.equal(decide(policy, { files: [f('docs/a.md')], changedFiles: 1, labels: [] }).required, false);
    assert.equal(decide(policy, { files: [f('sec/a.ts')], changedFiles: 1, labels: [] }).required, true);
    const r = decide(policy, { files: [f('docs/a.md', 'sec/old.ts')], changedFiles: 1, labels: [] });
    assert.equal(r.required, true); assert.deepEqual(r.matched, ['sec/old.ts']);
    assert.equal(decide(policy, { files: [f('docs/a.md')], changedFiles: 1, labels: [{ name: 'Security' }] }).required, true);
  });
  it('fails closed on a short or unusable list; over 3000 files requires the verdict', () => {
    assert.throws(() => decide(policy, { files: [f('a')], changedFiles: 2, labels: [] }), /security_file_list_unreadable: 1 of 2/);
    assert.throws(() => decide(policy, { files: [], changedFiles: null, labels: [] }), /security_file_list_unreadable/);
    assert.throws(() => decide(policy, { changedFiles: 0, labels: [] }), /security_file_list_unreadable/);
    const r = decide(policy, { files: [f('a')], changedFiles: GITHUB_FILE_LIMIT + 1, labels: [] });
    assert.equal(r.required, true); assert.ok(r.reasons.includes(`changed_files_over_${GITHUB_FILE_LIMIT}`));
  });
  it('without globs only the label matters and no file list is needed', () => {
    const none = { signedVerdict: true, globs: [], label: 'security' };
    assert.equal(decide(none, { labels: [] }).required, false);
    assert.equal(decide(none, { labels: [{ name: 'security' }] }).required, true);
  });
});

// engsys#389: glob matching in the merge gate is bounded. Each case runs in a child process with a hard timeout, so a
// super-linear path fails the test instead of hanging the suite. Only the issue's two cheap cases carry a wall-clock
// bound, a loose one, since the host may be busy. The cases that spend a whole budget are judged by their verdict and by
// the meter units spent, never by the clock: they pass a 5e7-unit meter (decide's `meter` option) to stay quick, and the
// spend must land within one charge of it. The child's start-up and the input it builds are not counted.
describe('engsys#389 decide() is bounded: the issue\'s cases finish quickly, and past its work budget it fails closed', () => {
  const SS_URL = new URL('./security-sensitive.mjs', import.meta.url).href;
  const CHEAP_BOUND_MS = 10000;
  const HARD_MS = 60000;
  const TEST_METER = 5e7;
  /** The most one charge can overshoot a meter: an entry's length + 1, or one unit per live position (2 x 500 + 2). */
  const MAX_CHARGE = 2 * MAX_GLOB_LENGTH + 2;
  /**
   * Runs `setup` (source that defines `input` and `policy`), then `decide(policy, input)` in a child node, with a fresh
   * `meter`-unit meter when `meter` is given (else decide's own DECIDE_BUDGET meter). → { value, spent, ms }
   */
  const inChild = (setup, { meter = null, bound = null } = {}) => {
    const src = `const ss = await import(${JSON.stringify(SS_URL)});
${setup}
const meter = ${meter === null ? 'undefined' : `{ left: ${meter} }`};
const t0 = performance.now();
const value = ss.decide(policy, input, meter ? { meter } : undefined);
process.stdout.write(JSON.stringify({ ms: performance.now() - t0, value, spent: meter ? ${meter} - meter.left : null }));`;
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', src], { encoding: 'utf8', timeout: HARD_MS, maxBuffer: 1 << 26 });
    assert.equal(r.error?.code, undefined, `the child did not finish within ${HARD_MS} ms: a super-linear glob path`);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    if (bound !== null) assert.ok(out.ms < bound, `took ${Math.round(out.ms)} ms (bound ${bound} ms)`);
    return out;
  };
  const cheap = (setup) => inChild(setup, { bound: CHEAP_BOUND_MS }).value;
  /** A full-spend case: the meter ran out, within one charge of its size. → the verdict */
  const spends = (setup) => {
    const out = inChild(setup, { meter: TEST_METER });
    assert.ok(out.spent >= TEST_METER && out.spent <= TEST_METER + MAX_CHARGE, `spent ${out.spent} units of a ${TEST_METER}-unit meter`);
    return out.value;
  };
  const one = (globs, paths) => `const policy = { signedVerdict: true, globs: ${JSON.stringify(globs)}, label: 'security' };
const paths = ${JSON.stringify(paths)};
const input = { files: paths.map((filename) => ({ filename })), changedFiles: paths.length, labels: [] };`;
  const DEEP = 'a/b/'.repeat(1536); // a 6 KB path of 3,073 segments
  const RUNS = `sec/${'?*'.repeat(20)}.pem`; // 20 ?* runs; the old RegExp did not finish on a 6 KB miss in 10 s
  const MAXIMA = (() => {
    const g = `xy/${'?*'.repeat(248)}z`;
    assert.equal(g.length, MAX_GLOB_LENGTH);
    // The exact answer is "no match" (fewer than 248 characters before the z), so a requirement here is the meter.
    return `const policy = { signedVerdict: true, globs: Array(${MAX_SENSITIVE_GLOBS}).fill(${JSON.stringify(g)}), label: 'security' };
const files = Array.from({ length: 3000 }, (_, i) => ({ filename: 'xy/' + 'a'.repeat(100) + 'z', previous_filename: 'xy/' + 'b'.repeat(100) + i + 'z' }));
const input = { files, changedFiles: 3000, labels: [] };`;
  })();

  it('a glob with 20 ?* runs against a 6 KB path gives the exact answer', () => {
    const miss = `sec/${'a'.repeat(6140)}`;
    assert.deepEqual(cheap(one([RUNS], [miss])), { required: false, reasons: [], matched: [] });
    assert.deepEqual(cheap(one([RUNS], [`${miss}.pem`])).reasons, [`glob:${RUNS}`]);
    assert.equal(cheap(one([RUNS], [`sec/${'a'.repeat(19)}.pem`])).required, false, '20 ?s still need 20 characters');
  });

  it('**/a/**/b/**/*.pem against a 6 KB path gives the exact answer', () => {
    const g = '**/a/**/b/**/*.pem';
    assert.equal(cheap(one([g], [`${DEEP}x`])).required, false);
    assert.deepEqual(cheap(one([g], [`${DEEP}k.pem`])).reasons, [`glob:${g}`]);
    assert.equal(cheap(one(['**/c/**/b/**/*.pem'], [`${DEEP}k.pem`])).required, false);
  });

  it('at the config maxima (1,000 entries of 500 characters, 3,000 files and both rename sides) the meter fails closed', () => {
    assert.deepEqual(spends(MAXIMA), { required: true, reasons: ['glob_budget_exceeded'], matched: [] });
  });

  it('with decide\'s own DECIDE_BUDGET meter the config maxima fail closed too', () => {
    assert.equal(DECIDE_BUDGET, 5e8);
    assert.deepEqual(inChild(MAXIMA).value, { required: true, reasons: ['glob_budget_exceeded'], matched: [] });
  });

  it('review I1: 100 entries like **/sec0/** over 3,000 files with renames decide exactly within DECIDE_BUDGET, and would not within 5e7', () => {
    const setup = `const policy = { signedVerdict: true, globs: Array.from({ length: 100 }, (_, i) => '**/sec' + i + '/**'), label: 'security' };
const files = Array.from({ length: 3000 }, (_, i) => ({ filename: 'vendor/github.com/some-org/some-package-name/sub/sub/internal/file_' + i + '.go',
  previous_filename: 'third_party/github.com/some-org/some-package-name/sub/sub/internal/file_' + i + '.go' }));
const input = { files, changedFiles: 3000, labels: [] };`;
    const full = inChild(setup, { meter: DECIDE_BUDGET });
    assert.deepEqual(full.value, { required: false, reasons: [], matched: [] }, 'no verdict forced');
    assert.ok(full.spent > TEST_METER && full.spent < DECIDE_BUDGET, `spent ${full.spent} units`);
    assert.deepEqual(inChild(setup).value, { required: false, reasons: [], matched: [] }, 'and with the default meter');
  });

  it('one entry of *a runs against 3,000 paths of about 4 KB: the meter inside the matcher fails closed', () => {
    // Each path passes the literal prefix and suffix checks and keeps up to 247 positions live over about 4,000
    // characters, and its exact answer is "no match" (247 a's, where the entry needs 248), so a requirement here is the
    // meter inside the matcher.
    assert.deepEqual(spends(`const policy = { signedVerdict: true, globs: ['xy/' + '*a'.repeat(248) + 'z'], label: 'security' };
const files = Array.from({ length: 3000 }, (_, i) => ({ filename: 'xy/' + i + ('b'.repeat(15) + 'a').repeat(246) + 'az' }));
const input = { files, changedFiles: 3000, labels: [] };`), { required: true, reasons: ['glob_budget_exceeded'], matched: [] });
  });

  it('the literal prefix and suffix compares are charged too: 1,000 entries sharing a 499-character prefix with 3,000 paths fail closed', () => {
    assert.deepEqual(spends(`const policy = { signedVerdict: true, globs: Array.from({ length: 1000 }, () => 'p'.repeat(499) + 'q'), label: 'security' };
const files = Array.from({ length: 3000 }, (_, i) => ({ filename: 'p'.repeat(499) + '/' + i }));
const input = { files, changedFiles: 3000, labels: [] };`).reasons, ['glob_budget_exceeded']);
  });

  it('a match found before the meter runs out is kept, and the requirement still stands', () => {
    assert.deepEqual(spends(`const policy = { signedVerdict: true, globs: ['hit/**', ...Array(999).fill('x/' + '?*'.repeat(248) + 'z')], label: 'security' };
const files = [{ filename: 'hit/a.ts' }, ...Array.from({ length: 2999 }, () => ({ filename: 'x/' + 'a'.repeat(100) + 'z' }))];
const input = { files, changedFiles: 3000, labels: [] };`), { required: true, reasons: ['glob:hit/**', 'glob_budget_exceeded'], matched: ['hit/a.ts'] });
  });

  it('past the bound on pattern size the PR requires the verdict, whatever its files', () => {
    const files = [{ filename: 'docs/a.md' }];
    const long = `sec/${'a'.repeat(MAX_GLOB_LENGTH)}`;
    const r = decide({ signedVerdict: true, globs: ['sec/**', long], label: 'security' }, { files, changedFiles: 1, labels: [] });
    assert.equal(r.required, true);
    assert.deepEqual(r.reasons, [`glob_unbounded:${long.slice(0, 80)}... is longer than ${MAX_GLOB_LENGTH} characters`]);
    const many = decide({ signedVerdict: true, globs: Array(MAX_SENSITIVE_GLOBS + 1).fill('sec/**'), label: 'security' }, { files, changedFiles: 1, labels: [] });
    assert.deepEqual([many.required, many.reasons], [true, [`glob_unbounded:more than ${MAX_SENSITIVE_GLOBS} security_sensitive_globs`]]);
    const atMax = decide({ signedVerdict: true, globs: Array(MAX_SENSITIVE_GLOBS).fill(`sec/${'a'.repeat(MAX_GLOB_LENGTH - 4)}`), label: 'security' }, { files, changedFiles: 1, labels: [] });
    assert.equal(atMax.required, false, 'at the bounds, matching runs and gives the exact answer');
  });

  it('the CLI fails closed the same way (mm-preflight runs `decide --config`)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss389-'));
    try {
      const cfg = path.join(dir, 'mm.yml');
      fs.writeFileSync(cfg, `security_sensitive_globs:\n  - "sec/${'a'.repeat(MAX_GLOB_LENGTH)}"\n`);
      const r = spawnSync(process.execPath, [new URL('./security-sensitive.mjs', import.meta.url).pathname, 'decide', '--config', cfg],
        { encoding: 'utf8', input: JSON.stringify({ files: [{ filename: 'docs/a.md' }], changedFiles: 1, labels: [] }), timeout: HARD_MS });
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.deepEqual([out.ok, out.required], [true, true]);
      assert.match(out.reasons[0], /^glob_unbounded:/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('engsys#389 the bounded matcher matches every path the old compileGlob RegExp matched', () => {
  const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const word = (rand, alphabet, max) => Array.from({ length: Math.floor(rand() * (max + 1)) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('');
  const GLOBS = ['services/(auth)/**', 'services/dashboard/app/(auth)/**', 'app/api/auth/[...nextauth]/**', 'app/[id]/page.tsx', 'a/[id]/*.ts',
    '**/secrets.yml', '**/*.bicep', '**/*.pem', '*.pem', 'infra/**', 'deploy/**/key.pem', '**/a/**/b/**/*.pem', 'src/**/config/*.json',
    '.github/workflows/**', '**/.env*', 'x?.md', '?*?*z', 'a**b', '**/**', '*/**/x', '**x', 'x**', 'svc/*', 'a?', '**/', '**', '{a,b}/x',
    'a.b/c+d/e$f/(x|y)^z', 'A/b', 'a/b'];
  const PATHS = ['services/(auth)/x.ts', 'services/auth/x.ts', 'services/dashboard/app/(auth)/login/page.tsx', 'app/api/auth/[...nextauth]/route.ts',
    'app/api/auth/n/route.ts', 'app/[id]/page.tsx', 'app/i/page.tsx', 'a/[id]/b.ts', 'a/i/b.ts', 'secrets.yml', 'z/secrets.yml', 'main.bicep',
    'infra/deep/main.bicep', 'main.bicep.bak', 'k.pem', 'a/b/k.pem', 'q/a/r/b/s/k.pem', 'deploy/key.pem', 'deploy/x/y/key.pem', 'infra/x',
    'src/x/config/a.json', 'src/config/a.json', '.github/workflows/ci.yml', '.env', 'web/.env.local', 'x1.md', 'x12.md', 'abz', 'z', 'ab', 'a/b',
    'axb', 'a/x/b', 'svc/x', 'svc/x/y', '{a,b}/x', 'a.b/c+d/e$f/(x|y)^z', 'aXb', 'x/a/b', 'a/b/c', '', 'a', 'a/', '/', 'x/', 'xx', '//', 'a//b'];

  it('an ordinary corpus of globs and paths gives the same answers', () => {
    const differences = [];
    for (const g of GLOBS) for (const p of PATHS) if (compileGlob(g).test(p) !== oldCompileGlob(g).test(p)) differences.push([g, p]);
    assert.deepEqual(differences, []);
  });

  it('40,000 random pairs: no path that matched before stops matching (and none without a line terminator changes at all)', () => {
    const rand = rng(389);
    const lost = [];
    const changed = [];
    for (let i = 0; i < 40000; i++) {
      const g = word(rand, ['a', 'b', '/', '.', '*', '?', '*', '(', '['], 10);
      const p = word(rand, ['a', 'b', '/', '.', '*', '?', '(', '[', '\n'], 10);
      const was = oldCompileGlob(g).test(p);
      const now = compileGlob(g).test(p);
      if (was && !now) lost.push([g, p]);
      if (was !== now && !p.includes('\n')) changed.push([g, p]);
    }
    assert.deepEqual(lost, []);
    assert.deepEqual(changed, []);
  });

  it('the same answers through decide(), the merge gate\'s entry point', () => {
    for (const g of GLOBS) {
      const files = PATHS.filter(Boolean).map((filename) => ({ filename }));
      const want = PATHS.filter((p) => p && oldCompileGlob(g).test(p));
      const r = decide({ signedVerdict: true, globs: [g], label: 'security' }, { files, changedFiles: files.length, labels: [] });
      assert.deepEqual(r.matched, want.slice(0, 20), g);
      assert.equal(r.required, want.length > 0, g);
    }
  });
});

describe('config.example.yml', () => {
  const { parseYaml } = createRequire(import.meta.url)('./yaml.cjs');
  const text = fs.readFileSync(new URL('../skills/merge-monster/config.example.yml', import.meta.url), 'utf8');
  it('keeps every ready_requirements key under it, and the security keys at the top level', () => {
    const cfg = parseYaml(text);
    assert.deepEqual(Object.keys(cfg.ready_requirements), ['review_marker', 'signed_security_verdict', 'security_verdict_key_file', 'sdd_contract']);
    assert.equal(cfg.ready_requirements.sdd_contract, false);
    assert.equal(cfg.ready_requirements.signed_security_verdict, false);
    assert.ok('security_sensitive_label' in cfg && !('security_sensitive_label' in cfg.ready_requirements));
    assert.equal(cfg.security_sensitive_label, 'security');
  });
  it('uncommenting the globs example gives the list', () => {
    const on = text.replace('  # - services/dashboard/app/(auth)/**', '  - services/dashboard/app/(auth)/**');
    assert.deepEqual(parseYaml(on).security_sensitive_globs, ['services/dashboard/app/(auth)/**']);
    assert.equal(parseYaml(on).ready_requirements.sdd_contract, false);
  });
});

describe('review-label CLI (engsys#231): one resolver for the tick, the buses and the maintenance monster', () => {
  const run = (args, env) => spawnSync(process.execPath, [new URL('./security-sensitive.mjs', import.meta.url).pathname, 'review-label', ...args], { encoding: 'utf8', env, cwd: env.HOME });
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-rl-'));
  const env = { PATH: process.env.PATH, HOME: T, CLAUDE_CONFIG_DIR: T };
  it('the default, ENGSYS_MM_CONFIG, then --config as one more source; conflicts exit 1', () => {
    assert.equal(run(['--repo', 'acme/app'], env).stdout, 'security-review-requested\n');
    fs.writeFileSync(path.join(T, 'a.yml'), 'security_review_label: needs-nyx\n');
    fs.writeFileSync(path.join(T, 'b.yml'), 'security_review_label: other\n');
    assert.equal(run(['--repo', 'acme/app'], { ...env, ENGSYS_MM_CONFIG: path.join(T, 'a.yml') }).stdout, 'needs-nyx\n');
    assert.equal(run(['--repo', 'acme/app', '--config', path.join(T, 'b.yml')], env).stdout, 'other\n');
    const r = run(['--repo', 'acme/app', '--config', path.join(T, 'b.yml')], { ...env, ENGSYS_MM_CONFIG: path.join(T, 'a.yml') });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /'needs-nyx' in .*a\.yml but 'other' in .*b\.yml/);
    assert.equal(run([], env).status, 1, 'usage');
    fs.rmSync(T, { recursive: true, force: true });
  });
});
