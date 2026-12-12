// tripwire-paths.test.mjs — SPEC-2026-INTENT-GRADIENT Architecture § 6 (the `tripwire-paths.mjs` bullet) and § 5
// (control paths). Test titles carry their CT-IG id.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRIPWIRE_PROBES, TRIPWIRE_RULES, foldPath, matchTripwires, normalizeRepoPath, tripwiresOf } from './tripwire-paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SPEC = fs.readFileSync(path.join(ROOT, 'docs', 'specs', 'intent-gradient-universal-specs.md'), 'utf8');

describe('CT-IG-42: one shared tripwire path list', () => {
  const hits = [
    ['db/migrations/001.sql', 'TW-1'],
    ['prisma/schema.prisma', 'TW-1'],
    ['.github/workflows/x.yml', 'TW-6'],
    ['Dockerfile', 'TW-6'],
    ['infra/main.tf', 'TW-6'],
    ['src/auth/login.ts', 'TW-3'],
    ['prompts/x.md', 'TW-5'],
    ['package.json', 'TW-3'],
    ['package-lock.json', 'TW-3'],
    ['yarn.lock', 'TW-3'],
    ['go.sum', 'TW-3'],
    // #395: the control paths § 5 gained (hook configs and nested agent instructions) are tripwire hits too.
    ['.pre-commit-config.yaml', 'TW-3'],
    ['lefthook.yml', 'TW-3'],
    ['lefthook-local.yml', 'TW-3'],
    ['.lefthook.yml', 'TW-3'],
    ['.lefthook/pre-commit/x.sh', 'TW-3'],
    ['.lefthook-local/pre-push/y.sh', 'TW-3'],
    ['.vscode/tasks.json', 'TW-3'],
    ['src/CLAUDE.md', 'TW-5'],
    ['docs/AGENTS.md', 'TW-5'],
    ['CLAUDE.local.md', 'TW-5'],
    ['lefthook.yaml', 'TW-3'],
    ['.lefthook.yaml', 'TW-3'],
    ['lefthook.json', 'TW-3'],
    ['lefthook.toml', 'TW-3'],
    ['.config/lefthook.yml', 'TW-3'],
    // #398 re-review I2: every config name lefthook loads.
    ['lefthook.jsonc', 'TW-3'],
    ['lefthook-local.json', 'TW-3'],
    ['.config/lefthook.yaml', 'TW-3'],
    ['.config/lefthook-local.toml', 'TW-3'],
  ];
  for (const [p, tw] of hits) {
    test(`CT-IG-42: ${p} hits with ${tw}`, () => {
      assert.deepEqual(matchTripwires([p]), [{ path: p, tw }]);
    });
  }

  test('CT-IG-42: src/app.ts, docs/specs/x.md and README.md return none (the control: a list that matched everything fails here)', () => {
    assert.deepEqual(matchTripwires(['src/app.ts', 'docs/specs/x.md', 'README.md']), []);
    // Near-misses of real rules stay misses: the auth rule is a directory or a basename prefix, not a substring.
    assert.deepEqual(matchTripwires(['src/author.ts', 'src/components/AuthorCard.tsx', 'docs/github.md', 'src/prompt-utils.ts', 'lib/packages.ts']), []);
  });

  test('CT-IG-42 (#395) control: near-misses of the new rules stay misses', () => {
    assert.deepEqual(matchTripwires(['.vscode/settings.json', 'src/lefthook.ts', 'docs/pre-commit.md', 'CLAUDE.md.bak', 'notes/claude.txt']), []);
  });

  // The § 5 control paths, read from the spec itself, so a path added there and not here fails this case. CI paths
  // are TW-6, hook and agent config TW-3, CLAUDE.md, AGENTS.md and CLAUDE.local.md TW-5 (Architecture § 6).
  test('CT-IG-42: each Architecture § 5 control path hits, with the TW id § 6 gives it', () => {
    const bullet = /\*\*Control paths \(NA-IG-8\)\.\*\*([\s\S]*?)(?:\n- \*\*|\n\n)/.exec(SPEC);
    assert.ok(bullet, 'the § 5 control-path bullet is in the spec');
    // The list is the sentence "must not add, modify or delete <paths>." (the branch names before it are not paths).
    const list = /add, modify or delete([\s\S]*?)\.\s/.exec(bullet[1]);
    assert.ok(list, 'the control-path sentence');
    const paths = [...list[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    assert.equal(paths.length, 22, paths.join(', '));
    const tw = { '.github/**': 'TW-6', '.gitlab-ci.yml': 'TW-6', '.circleci/**': 'TW-6', '**/CLAUDE.md': 'TW-5', '**/AGENTS.md': 'TW-5', 'CLAUDE.local.md': 'TW-5' };
    for (const p of paths) {
      // A sample path for the pattern: a file under a directory, a nested file for `**/`, a name for each `*`.
      const sample = p.replace(/\/\*\*$/, '/x.yml').replace(/^\*\*\//, 'src/deep/').replace(/\*/g, '-local');
      assert.deepEqual(tripwiresOf(sample), [tw[p] ?? 'TW-3'], `${p} (${sample})`);
      assert.deepEqual(tripwiresOf(p), [tw[p] ?? 'TW-3'], `${p} as written`);
    }
  });

  test('CT-IG-42: manifests and lockfiles are TW-3 in any directory', () => {
    for (const p of ['pnpm-lock.yaml', 'Cargo.lock', 'go.mod', 'requirements-dev.txt', 'poetry.lock', 'Gemfile.lock', 'services/api/package.json', 'apps/web/yarn.lock', '.npmrc']) {
      assert.deepEqual(tripwiresOf(p), ['TW-3'], p);
    }
  });

  test('CT-IG-42: contract-check imports the list and keeps no copy', () => {
    const src = fs.readFileSync(path.join(HERE, 'contract-check.mjs'), 'utf8');
    assert.match(src, /^import \{[^}]*\bmatchTripwires\b[^}]*\} from '\.\/tripwire-paths\.mjs';$/m);
    assert.deepEqual(copiedEntries(src), [], 'contract-check.mjs holds a sensitive-path literal of its own');
  });

  test('CT-IG-42 control: a module that kept its own copy of the list is caught', () => {
    assert.deepEqual(copiedEntries("const SENSITIVE = ['.github/**', 'package-lock.json'];\n"), ['.github', 'package-lock.json']);
    assert.deepEqual(copiedEntries("const TW = 'TW-6';\n"), ['TW-6']);
  });
});

/** Sensitive-path literals (a rule's directory or exact file name, or a TW id) quoted in a source file. */
function copiedEntries(src) {
  const quoted = new Set([...src.matchAll(/(['"`])([^'"`\n]{1,80})\1/g)].map((m) => m[2]));
  const found = new Set();
  for (const q of quoted) {
    if (/^TW-\d$/.test(q)) found.add(q);
    const head = q.toLowerCase().replace(/\/\*\*$/, '');
    for (const r of TRIPWIRE_RULES) {
      if (r.dirs.includes(head) || (r.files.includes(head) && !head.includes('*'))) found.add(q.replace(/\/\*\*$/, ''));
    }
  }
  return [...found].sort();
}

describe('tripwire-paths: matching cannot be fooled by the shape of a path', () => {
  const cases = [
    ['./.github/workflows/x.yml', ['TW-6'], 'a leading ./'],
    ['/.github/workflows/x.yml', ['TW-6'], 'an absolute path names the root'],
    ['src/../.github/workflows/x.yml', ['TW-6'], 'a .. that stays inside'],
    ['.GitHub/Workflows/X.YML', ['TW-6'], 'case'],
    ['.github/', ['TW-6'], 'a trailing slash'],
    ['.github', ['TW-6'], 'the directory itself'],
    ['.github\\workflows\\x.yml', ['TW-6'], 'backslashes'],
    ['src//auth///login.ts', ['TW-3'], 'repeated slashes'],
    ['../outside/file.ts', ['TW-3'], 'a path above the root cannot be judged, so it is a hit'],
    ['src/../../x.ts', ['TW-3'], 'climbing out through a subdirectory'],
    ['/../x', ['TW-3'], 'climbing out from an absolute path'],
    ['.github/workflows/../../src/app.ts', [], 'a .. that leaves the sensitive directory'],
    ['', [], 'empty'],
    ['.', [], 'the root'],
    ['src/..', [], 'a path that resolves to the root'],
    // #398 review I1: folded as APFS folds, so a long s and a Kelvin sign read as s and k, and NFD as NFC.
    ['.hu\u017Fky/pre-commit', ['TW-3'], 'a long s'],
    ['.hus\u212Ay/pre-push', ['TW-3'], 'a Kelvin sign'],
    ['docs/AGENT\u017F.md', ['TW-5'], 'a long s in an agent file'],
    ['src/\u0430uth/x.ts', [], 'a Cyrillic a is another letter, not a fold'],
  ];
  for (const [p, want, label] of cases) {
    test(`${label}: ${JSON.stringify(p)} -> ${want.join(', ') || 'none'}`, () => {
      assert.deepEqual(tripwiresOf(p), want);
    });
  }

  test('a path that fires two tripwires lists both, once each, in TW order', () => {
    assert.deepEqual(matchTripwires(['.claude/prompts/system.md']), [{ path: '.claude/prompts/system.md', tw: 'TW-3' }, { path: '.claude/prompts/system.md', tw: 'TW-5' }]);
  });

  test('normalizeRepoPath reports outside and empty paths, and lowercases the rest', () => {
    assert.deepEqual(normalizeRepoPath('../x'), { outside: true });
    assert.deepEqual(normalizeRepoPath('  '), { empty: true });
    assert.deepEqual(normalizeRepoPath('./A//B/'), { path: 'a/b' });
    assert.deepEqual(normalizeRepoPath('Croche\u0301s/\u212A\u017F'), { path: 'croch\u00e9s/ks' }, 'NFC, then the long s and the Kelvin sign folded (#398 review I1)');
  });

  test('foldPath folds as APFS does: \u00df and \u1E9E to ss, \u017F to s, the Kelvin sign to k, the five ligatures to ASCII (#398 re-review I1)', () => {
    const want = { '\u00df': 'ss', '\u1E9E': 'ss', '\u017F': 's', '\u212A': 'k', '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl', '\uFB05': 'st', '\uFB06': 'st' };
    for (const [c, f] of Object.entries(want)) assert.equal(foldPath(c), f, `U+${c.codePointAt(0).toString(16).toUpperCase()}`);
    assert.equal(foldPath('a/\u1E9E'), foldPath('a/ss'), 'a link named a/\u1E9E is a/ss on APFS');
    assert.equal(foldPath('.GitHub'), '.github');
  });

  test('every probe is itself a hit (a probe that missed would let a glob reaching it through)', () => {
    for (const p of TRIPWIRE_PROBES) assert.ok(tripwiresOf(p).length > 0, p);
  });

  test('hostile input runs in linear time', () => {
    const long = [`${'a/'.repeat(200000)}x.ts`, `${'../'.repeat(100000)}x`, `${'*'.repeat(500000)}.tf`, `dockerfile${'.'.repeat(500000)}`, 'a'.repeat(1 << 20)];
    const t0 = process.hrtime.bigint();
    const r = matchTripwires(long);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
    assert.deepEqual(r.map((x) => x.tw), ['TW-3', 'TW-6', 'TW-6']);
  });
});
