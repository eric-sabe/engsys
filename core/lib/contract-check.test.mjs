import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { appendGitConfig, hermeticGit, historyLockedEnv, scrubbedGitEnv } from './git-env.mjs';
import { forgeCommitGraph } from '../../tests/fixtures/start-gate/forge-commit-graph.mjs';
import { addedLinesOf, baseRefProblem, bidiControls, braceBound, coCommitNamedPaths, coCommitSectionsFromHtml, globBudget, globsOverlap, main, matchCostEstimate, matchesTouchesGlobs, hasCoCommitJustification, justifyUndeclaredTouches, parseIssueMeta, pathEscalations, requiredSpec, sensitiveGlobMatcher, sensitiveGlobRegExp, touchesEscalations, touchesGlobProblem, touchesGlobsMatch, verifyContract } from './contract-check.mjs';
import { contractRecord } from './issue-contract.mjs';
import { matchTripwires } from './tripwire-paths.mjs';
import { compileGlob } from './security-sensitive.mjs';
import { isOutcomeFilled } from './spec-slice.mjs';

// #422: a co-commit justification is read from GitHub's rendering of the PR body. Every body these tests pass was
// rendered once through GitHub (tests/fixtures/co-commit-render/README.md). renderOf looks the rendering up and fails on a
// body never recorded; with CO_COMMIT_RENDER_MISSES set it lists such bodies there instead, for record.mjs.
const RENDERS = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/co-commit-render/renders.json', import.meta.url), 'utf8')).renders;
function renderOf(md) {
  if (Object.prototype.hasOwnProperty.call(RENDERS, md)) return RENDERS[md];
  if (process.env.CO_COMMIT_RENDER_MISSES) { fs.appendFileSync(process.env.CO_COMMIT_RENDER_MISSES, `${JSON.stringify(md)}\n`); return ''; }
  throw new Error(`no recorded GitHub rendering for this body; record it (tests/fixtures/co-commit-render/README.md): ${JSON.stringify(md).slice(0, 200)}`);
}

const sink = () => ({ chunks: [], write(c) { this.chunks.push(String(c)); } });

describe('contract-check.mjs (#147)', () => {
  it('CT-SDD-03 & CT-SDD-04: flags undeclared file touches unless ### Co-commit justification is present', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-check-touches-'));
    try {
      const specsDir = path.join(tmpDir, 'docs', 'specs');
      fs.mkdirSync(specsDir, { recursive: true });
      fs.writeFileSync(
        path.join(specsDir, 'feat.md'),
        '# Feat\n\n## Architecture\nDetails.\n',
        'utf8',
      );

      const issueBody = [
        'Implement feature.',
        '',
        '<!-- engsys:issue-meta',
        'depends_on: []',
        'touches: ["core/lib/**"]',
        'risk: low',
        'needs_judgment: false',
        'spec_refs: ["docs/specs/feat.md#Architecture"]',
        'no_external: false',
        '-->',
      ].join('\n');

      // 1. Touching an undeclared path fails with undeclared_touches
      const failRes = verifyContract({
        repoRoot: tmpDir,
        issueBodies: [issueBody],
        changedFiles: ['core/lib/spec-slice.mjs', 'stacks/db/prisma/SKILL.md'],
        prBody: ' Summary\nCloses #147',
      });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.status, 'undeclared_touches');
      assert.deepEqual(failRes.undeclaredTouches, ['stacks/db/prisma/SKILL.md']);

      // 2. A ### Co-commit justification that names the undeclared path allows it with a warning (#387: it must name it)
      const passRes = verifyContract({
        repoRoot: tmpDir,
        issueBodies: [issueBody],
        changedFiles: ['core/lib/spec-slice.mjs', 'stacks/db/prisma/SKILL.md'],
        prBody: '## Summary\n\n### Co-commit justification\n- `stacks/db/prisma/SKILL.md`: shared type export needed by prisma skill.\n',
        prBodyHtml: renderOf('## Summary\n\n### Co-commit justification\n- `stacks/db/prisma/SKILL.md`: shared type export needed by prisma skill.\n'),
      });
      assert.equal(passRes.ok, true);
      // 3. #387: the same section without the path clears nothing
      const vague = verifyContract({
        repoRoot: tmpDir,
        issueBodies: [issueBody],
        changedFiles: ['core/lib/spec-slice.mjs', 'stacks/db/prisma/SKILL.md'],
        prBody: '## Summary\n\n### Co-commit justification\nShared type export needed by prisma skill.\n',
        prBodyHtml: renderOf('## Summary\n\n### Co-commit justification\nShared type export needed by prisma skill.\n'),
      });
      assert.deepEqual([vague.ok, vague.status, vague.unjustifiedTouches], [false, 'undeclared_touches', ['stacks/db/prisma/SKILL.md']]);
      assert.ok(
        passRes.warnings.some((w) => w.startsWith('Undeclared file touches permitted via ### Co-commit justification')),
        'the co-commit warning is among the warnings (legacy_meta may accompany it)',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('CT-SDD-05: verifies Testing Strategy CT-* Case IDs exist in repository test files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-check-ct-'));
    try {
      const specsDir = path.join(tmpDir, 'docs', 'specs');
      fs.mkdirSync(specsDir, { recursive: true });
      fs.writeFileSync(
        path.join(specsDir, 'feat.md'),
        [
          '# Feat',
          '',
          '## Testing Strategy',
          '| Case ID | Scenario |',
          '| --- | --- |',
          '| `CT-FEAT-01` | Happy path |',
          '| `CT-FEAT-02` | Negative path |',
        ].join('\n'),
        'utf8',
      );

      const issueBody = [
        '<!-- engsys:issue-meta',
        'depends_on: []',
        'touches: ["core/**"]',
        'spec_refs: ["docs/specs/feat.md#Testing Strategy"]',
        '-->',
      ].join('\n');

      fs.mkdirSync(path.join(tmpDir, 'core'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'core', 'feat.test.mjs'),
        '// covers CT-FEAT-01 only\n',
        'utf8',
      );

      const missingRes = verifyContract({
        repoRoot: tmpDir,
        issueBodies: [issueBody],
        changedFiles: ['core/feat.test.mjs'],
      });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.status, 'missing_test_case_ids');
      assert.deepEqual(missingRes.missingCaseIds, ['CT-FEAT-02']);

      fs.writeFileSync(
        path.join(tmpDir, 'core', 'feat.test.mjs'),
        '// covers CT-FEAT-01 and CT-FEAT-02\n',
        'utf8',
      );
      const completeRes = verifyContract({
        repoRoot: tmpDir,
        issueBodies: [issueBody],
        changedFiles: ['core/feat.test.mjs'],
      });
      assert.equal(completeRes.ok, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('CT-SDD-06 & CT-SDD-07: there is no --tier S bypass: missing meta is exit 9, and malformed meta fails closed', () => {
    const missingRes = verifyContract({
      issueBodies: ['Simple Tier S bugfix without meta comment.'],
      changedFiles: ['core/lib/foo.mjs'],
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.status, 'missing_issue_meta');
    assert.equal(missingRes.exitCode, 9);

    const bodyFile = path.join(os.tmpdir(), `cc-nometa-${process.pid}.md`);
    fs.writeFileSync(bodyFile, 'No meta here.');
    try {
      const code = main(['--issue-file', bodyFile, '--tier', 'S', '--changed-files', 'a.mjs'], { out: sink(), err: sink() });
      assert.equal(code, 9, '--tier S is ignored');
    } finally {
      fs.rmSync(bodyFile, { force: true });
    }

    const malformedBody = '<!-- engsys:issue-meta\ntouches: ["unclosed\n-->';
    const parsed = parseIssueMeta(malformedBody);
    assert.equal(parsed.valid, false);

    const malformedRes = verifyContract({
      issueBodies: [malformedBody],
      changedFiles: ['core/lib/foo.mjs'],
    });
    assert.equal(malformedRes.ok, false);
    assert.equal(malformedRes.status, 'malformed_issue_meta');
    assert.equal(malformedRes.exitCode, 1);
  });

  it('parses multi-line YAML block lists and spaced keys from jody.md / bert.md templates', () => {
    const blockBody = [
      '<!-- engsys:issue-meta',
      'schema: 1',
      'track: feature',
      'Recommended agent: isabelle',
      'depends_on: []',
      'touches:',
      '  - core/lib/**',
      '  - core/agents/isabelle.md',
      'spec_refs:',
      '  - docs/specs/feat.md#Architecture',
      'verify:',
      '  - npm test',
      '-->',
    ].join('\n');
    const parsed = parseIssueMeta(blockBody);
    assert.equal(parsed.present, true);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.meta['Recommended agent'], 'isabelle');
    assert.deepEqual(parsed.meta.touches, ['core/lib/**', 'core/agents/isabelle.md']);
    assert.deepEqual(parsed.meta.spec_refs, ['docs/specs/feat.md#Architecture']);
    assert.deepEqual(parsed.meta.verify, ['npm test']);
  });
});


// ---------------------------------------------------------------------------------------------
// #326: requiredSpec, the git spec source, --phase start and exit codes 5/7/9
// ---------------------------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', '..', 'tests', 'fixtures', 'contract-check');
const G = { isolateConfig: true };
const gitC = (cwd, args) => hermeticGit(cwd, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], G);

const SPEC = (cts) => ['# Feat', '', '## Testing Strategy', '| Case ID | Scenario |', '| --- | --- |', ...cts.map((c) => `| \`${c}\` | x |`), ''].join('\n');

/** A bare origin whose default branch is `trunk`, and a clone with `docs/specs/feat.md` on origin/trunk. */
function sandbox() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-326-')));
  const bare = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'clone');
  hermeticGit(dir, ['init', '-q', '--bare', '-b', 'trunk', bare], G);
  hermeticGit(dir, ['clone', '-q', bare, repo], G);
  gitC(repo, ['checkout', '-q', '-b', 'trunk']);
  fs.mkdirSync(path.join(repo, 'docs', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'specs', 'feat.md'), SPEC(['CT-BASE-01']));
  // A symlink and a gitlink at the base.
  fs.symlinkSync('feat.md', path.join(repo, 'docs', 'specs', 'link.md'));
  gitC(repo, ['add', '-A']);
  gitC(repo, ['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},docs/specs/sub.md`]);
  gitC(repo, ['commit', '-q', '-m', 'base']);
  gitC(repo, ['push', '-q', 'origin', 'trunk']);
  gitC(repo, ['fetch', '-q', 'origin']);
  return { dir, repo, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const contract = (meta, extra = {}) => ({ contract: { meta, metaSource: meta ? 'body' : null, bugSpec: null, ignored: [], restrict: { noExternal: false, because: [] }, ...extra } });
const m2 = (over = {}) => ({ schema: '2', track: 'feature', touches: ['core/**'], spec_refs: ['docs/specs/feat.md#Testing Strategy'], ...over });

function run(repo, flags, issues, { env = {} } = {}) {
  const files = issues.map((doc, i) => {
    const f = path.join(repo, `issue-${i}.json`);
    fs.writeFileSync(f, JSON.stringify(doc));
    return ['--issue-json', f];
  }).flat();
  const o = sink();
  const e = sink();
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    const code = main(['--repo-root', repo, '--spec-source', 'git', '--base', 'refs/remotes/origin/trunk', ...flags, ...files], { out: o, err: e });
    return { code, res: JSON.parse(o.chunks.join('')), stderr: e.chunks.join('') };
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

describe('#326 requiredSpec', () => {
  it('schema 1 (or no schema) is none_legacy; schema 2 needs spec_refs; a schema 2 bug without refs needs a bug spec (CT-IG-40); on Linear every track needs spec_refs', () => {
    assert.equal(requiredSpec({}), 'none_legacy');
    assert.equal(requiredSpec({ schema: 1 }), 'none_legacy');
    assert.equal(requiredSpec({ schema: '2', track: 'feature', spec_refs: [] }), 'spec_refs');
    assert.equal(requiredSpec({ schema: '2', track: 'bug', spec_refs: ['docs/specs/a.md#x'] }), 'spec_refs');
    assert.equal(requiredSpec({ schema: '2', track: 'bug' }), 'bug_spec');
    assert.equal(requiredSpec({ schema: '2', track: 'bug', spec_refs: [] }), 'bug_spec');
    assert.equal(requiredSpec({ schema: '2', track: 'bug', spec_refs: 'docs/specs/a.md' }), 'bug_spec', 'a string is not a list of refs');
    assert.equal(requiredSpec({ schema: '2', track: 'bug' }, { tracker: 'linear' }), 'spec_refs');
    assert.equal(requiredSpec({ schema: 1, track: 'bug' }, { tracker: 'linear' }), 'none_legacy');
  });
});

describe('CT-IG-23: --phase start exits 0, 5, 7, 9 with precedence', () => {
  const start = ['--phase', 'start'];
  it('each row of the table', () => {
    const sb = sandbox();
    try {
      let r = run(sb.repo, start, [contract({ schema: '1', touches: ['core/**'] })]);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(r.res.warnings.includes('legacy_meta'));

      r = run(sb.repo, start, [contract(m2())]);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(!r.res.warnings.includes('legacy_meta'));

      // The spec exists only in the working tree.
      fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'local.md'), SPEC(['CT-L-01']));
      r = run(sb.repo, start, [contract(m2({ spec_refs: ['docs/specs/local.md#Testing Strategy'] }))]);
      assert.equal(r.code, 5);
      assert.equal(r.res.status, 'spec_not_on_base');

      r = run(sb.repo, start, [contract(m2({ spec_refs: [] }))]);
      assert.deepEqual([r.code, r.res.status], [7, 'spec_missing']);

      r = run(sb.repo, start, [contract(null, { ignored: [{ where: 'body', reason: 'untrusted_author' }] })]);
      assert.equal(r.code, 9);
      assert.equal(r.res.status, 'missing_issue_meta');

      // The bug row, rewritten by CT-IG-40 (P6): a bug with no refs and no bug spec is 6, at both phases.
      r = run(sb.repo, start, [contract(m2({ track: 'bug', spec_refs: [] }))]);
      assert.deepEqual([r.code, r.res.status], [6, 'bug_spec_missing'], r.stderr);
      r = run(sb.repo, ['--phase', 'pr', '--changed-files', 'core/a.mjs', '--no-test-id-check'], [contract(m2({ track: 'bug', spec_refs: [] }))]);
      assert.deepEqual([r.code, r.res.status], [6, 'bug_spec_missing'], 'and at --phase pr');

      // --tier S is ignored: no meta is still 9.
      r = run(sb.repo, [...start, '--tier', 'S'], [contract(null)]);
      assert.equal(r.code, 9);
    } finally {
      sb.done();
    }
  });

  it('pairs (5,7), (7,9), (5,9) give 5, 7, 5', () => {
    const sb = sandbox();
    try {
      const five = contract(m2({ spec_refs: ['docs/specs/absent.md#X'] }));
      const seven = contract(m2({ spec_refs: [] }));
      const nine = contract(null);
      assert.equal(run(sb.repo, ['--phase', 'start'], [five, seven]).code, 5);
      assert.equal(run(sb.repo, ['--phase', 'start'], [seven, nine]).code, 7);
      assert.equal(run(sb.repo, ['--phase', 'start'], [nine, five]).code, 5);
      assert.equal(run(sb.repo, ['--phase', 'start'], [nine, seven, five]).code, 5);
    } finally {
      sb.done();
    }
  });

  it('a decoy GIT_DIR in the environment does not redirect the git reads', () => {
    const sb = sandbox();
    try {
      const decoy = path.join(sb.dir, 'decoy');
      hermeticGit(sb.dir, ['init', '-q', decoy], G);
      const r = run(sb.repo, ['--phase', 'start'], [contract(m2())], { env: { GIT_DIR: path.join(decoy, '.git') } });
      assert.equal(r.code, 0, r.stderr);
    } finally {
      sb.done();
    }
  });

  it('a file with no well-formed contract is exit 1 invalid_issue_json; a missing base ref is exit 1', () => {
    const sb = sandbox();
    try {
      const o = sink();
      const code = main(['--repo-root', sb.repo, '--phase', 'start', '--spec-source', 'git', '--base', 'refs/remotes/origin/trunk', '--issue-json', path.join(FIXTURES, 'issue-no-contract.json')], { out: o, err: sink() });
      assert.equal(code, 1);
      assert.equal(JSON.parse(o.chunks.join('')).status, 'invalid_issue_json');
      const r = run(sb.repo, ['--phase', 'start'], [contract(m2())].map((d) => ({ ...d, contract: { ...d.contract, ignored: 'x' } })));
      assert.equal(r.code, 1);
      const bad = run(sb.repo, ['--phase', 'start', '--base', 'refs/remotes/origin/nope'], [contract(m2())]);
      assert.equal(bad.code, 1, 'an unreadable base is a failure, never a pass');
    } finally {
      sb.done();
    }
  });

  it('--spec-snapshot reads specs from a JSON of path -> text', () => {
    const sb = sandbox();
    try {
      const snap = path.join(sb.dir, 'snap.json');
      fs.writeFileSync(snap, JSON.stringify({ 'docs/specs/feat.md': SPEC([]) }));
      const o = sink();
      const issue = path.join(sb.dir, 'i.json');
      fs.writeFileSync(issue, JSON.stringify(contract(m2())));
      assert.equal(main(['--phase', 'start', '--repo-root', sb.repo, '--spec-snapshot', snap, '--issue-json', issue], { out: o, err: sink() }), 0);
      fs.writeFileSync(snap, JSON.stringify({}));
      assert.equal(main(['--phase', 'start', '--repo-root', sb.repo, '--spec-snapshot', snap, '--issue-json', issue], { out: sink(), err: sink() }), 5);
    } finally {
      sb.done();
    }
  });
});

describe('CT-IG-25: specs are read from git objects, with path safety', () => {
  it('a symlink (120000), a gitlink (160000) and a `..` ref are exit 1 invalid_spec_path', () => {
    const sb = sandbox();
    try {
      for (const ref of ['docs/specs/link.md#Testing Strategy', 'docs/specs/sub.md#Testing Strategy', 'docs/specs/../x.md#Y']) {
        for (const phase of ['start', 'pr']) {
          const r = run(sb.repo, ['--phase', phase, '--changed-files', 'core/a.mjs', '--no-test-id-check'], [contract(m2({ spec_refs: [ref] }))]);
          assert.equal(r.code, 1, `${ref} ${phase}`);
          assert.equal(r.res.status, 'invalid_spec_path', `${ref} ${phase}`);
        }
      }
    } finally {
      sb.done();
    }
  });

  it('a working-tree spec that differs from the base blob is sliced from the base blob', () => {
    const sb = sandbox();
    try {
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'x.test.mjs'), '// CT-BASE-01\n');
      fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'feat.md'), SPEC(['CT-WORKTREE-99']));
      const args = ['--phase', 'pr', '--changed-files', 'core/x.test.mjs'];
      let r = run(sb.repo, args, [contract(m2())]);
      assert.equal(r.code, 0, `${r.stderr}: base blob demands CT-BASE-01 only`);
      // The same working tree through the fs source demands CT-WORKTREE-99.
      const fsRun = verifyContract({ repoRoot: sb.repo, issueContracts: [contract(m2()).contract], changedFiles: ['core/x.test.mjs'] });
      assert.deepEqual(fsRun.missingCaseIds, ['CT-WORKTREE-99']);
      // And the base blob's own id is enforced.
      fs.writeFileSync(path.join(sb.repo, 'core', 'x.test.mjs'), '// nothing\n');
      r = run(sb.repo, args, [contract(m2())]);
      assert.equal(r.code, 1);
      assert.deepEqual(r.res.missingCaseIds, ['CT-BASE-01']);
    } finally {
      sb.done();
    }
  });

  it('at --phase pr a schema 2 issue whose spec is absent from the base is exit 5', () => {
    const sb = sandbox();
    try {
      const r = run(sb.repo, ['--phase', 'pr', '--changed-files', 'core/a.mjs', '--no-test-id-check'], [contract(m2({ spec_refs: ['docs/specs/absent.md#X'] }))]);
      assert.equal(r.code, 5);
    } finally {
      sb.done();
    }
  });
});

describe('P3 review A (F1, S11): the base is a full SHA or refs/... name, read without DWIM or replace refs', () => {
  it('baseRefProblem accepts a full SHA or a fully qualified ref and refuses everything else', () => {
    for (const ok of ['a'.repeat(40), 'b'.repeat(64), 'refs/remotes/origin/trunk', 'refs/heads/feature/x-1', 'refs/tags/v1.2']) assert.equal(baseRefProblem(ok), null, ok);
    for (const bad of ['', 'origin/trunk', 'trunk', 'HEAD', 'HEAD@{0}', 'a'.repeat(39), 'A'.repeat(40), '-n', '--output=/tmp/x', 'refs/remotes/origin/trunk:docs',
      'refs/heads/a..b', 'refs/heads/a b', 'refs/heads/a\tb', 'refs/heads/x\n', 'refs/heads/', 'refs//heads/x', 'refs/heads/x.lock', 'refs/heads/.x', 'refs/heads/x^{tree}', 'refs/heads/x~1', undefined, null]) {
      assert.notEqual(baseRefProblem(bad), null, JSON.stringify(bad));
    }
  });

  it('the CLI refuses a short, option-like or odd --base with exit 1 contract_error before any git call', () => {
    const sb = sandbox();
    try {
      const out = path.join(sb.dir, 'written-by-git.txt');
      const issue = path.join(sb.dir, 'i.json');
      fs.writeFileSync(issue, JSON.stringify(contract(m2())));
      for (const base of ['origin/trunk', '-n', `--output=${out}`, 'refs/remotes/origin/trunk:docs', 'HEAD@{0}', 'refs/heads/a..b']) {
        for (const extra of [['--phase', 'pr'], ['--phase', 'start', '--spec-source', 'git']]) {
          const o = sink();
          const e = sink();
          const code = main(['--repo-root', sb.repo, ...extra, `--base=${base}`, '--issue-json', issue], { out: o, err: e });
          assert.equal(code, 1, `${base} ${extra.join(' ')}`);
          const res = JSON.parse(o.chunks.join(''));
          assert.equal(res.status, 'contract_error', base);
          assert.match(e.chunks.join(''), /--base .* refused: /, base);
        }
      }
      assert.ok(!fs.existsSync(out), 'git diff never saw --output=');
    } finally {
      sb.done();
    }
  });

  it('verifyContract never hands an option-like base to git diff (S11)', () => {
    const sb = sandbox();
    try {
      const out = path.join(sb.dir, 'written-by-git.txt');
      const res = verifyContract({ repoRoot: sb.repo, issueContracts: [contract(m2()).contract], baseRef: `--output=${out}`, checkTestIds: false, specSource: { kind: 'git', root: sb.repo, ref: 'refs/remotes/origin/trunk' } });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'contract_error');
      assert.match(res.errors.join('\n'), /invalid base ref/);
      assert.ok(!fs.existsSync(out), 'git diff never ran with --output=');
    } finally {
      sb.done();
    }
  });

  it('a tag, a local branch, a $GIT_DIR file or a replace ref named like the base does not stand in for it; a full SHA works', () => {
    const plants = {
      'tag origin/trunk': (repo, sha) => gitC(repo, ['tag', 'origin/trunk', sha]),
      'branch origin/trunk': (repo, sha) => gitC(repo, ['branch', 'origin/trunk', sha]),
      '$GIT_DIR/origin/trunk': (repo, sha) => { fs.mkdirSync(path.join(repo, '.git', 'origin'), { recursive: true }); fs.writeFileSync(path.join(repo, '.git', 'origin', 'trunk'), `${sha}\n`); },
      'refs/refs/remotes/origin/trunk': (repo, sha) => gitC(repo, ['update-ref', 'refs/refs/remotes/origin/trunk', sha]),
      'replace ref': (repo, sha) => gitC(repo, ['replace', '-f', gitC(repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim(), sha]),
    };
    for (const [label, plant] of Object.entries(plants)) {
      const sb = sandbox();
      try {
        // A local commit, never pushed, that adds docs/specs/local.md.
        gitC(sb.repo, ['checkout', '-q', '-b', 'side']);
        fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'local.md'), SPEC([]));
        gitC(sb.repo, ['add', '-A']);
        gitC(sb.repo, ['commit', '-q', '-m', 'local spec']);
        const sha = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
        gitC(sb.repo, ['checkout', '-q', 'trunk']);
        plant(sb.repo, sha);
        const local = contract(m2({ spec_refs: ['docs/specs/local.md#Testing Strategy'] }));
        const r = run(sb.repo, ['--phase', 'start'], [local]);
        assert.equal(r.code, 5, `${label}: ${r.stderr}`);
        assert.equal(r.res.status, 'spec_not_on_base', label);
        const base = gitC(sb.repo, ['show-ref', '--verify', '--hash', 'refs/remotes/origin/trunk']).trim();
        assert.equal(run(sb.repo, ['--phase', 'start', '--base', base], [local]).code, 5, `${label}: the SHA of origin/trunk`);
        assert.equal(run(sb.repo, ['--phase', 'start', '--base', base], [contract(m2())]).code, 0, `${label}: a spec that is on the base, by SHA`);
      } finally {
        sb.done();
      }
    }
  });
});

describe('P3 review round 2 H (N1): no assumed `main`; the base is --base or the one start-gate recorded', () => {
  const withBase = (doc, sha, branch = 'trunk') => ({ ...doc, base: { default_branch: branch, sha } });
  const cli = (repo, args) => {
    const o = sink();
    const e = sink();
    const code = main(['--repo-root', repo, ...args], { out: o, err: e });
    const text = o.chunks.join('');
    return { code, res: text ? JSON.parse(text) : null, stderr: e.chunks.join('') };
  };
  const write = (dir, name, doc) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, JSON.stringify(doc));
    return f;
  };

  it('a collaborator-pushed `main` is never the base: with no --base the recorded default-branch commit is read', () => {
    const sb = sandbox();
    try {
      // origin's default branch is trunk; someone pushes a `main` whose copy of the spec demands another CT id.
      gitC(sb.repo, ['checkout', '-q', '-b', 'main']);
      fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'feat.md'), SPEC(['CT-MAIN-99']));
      gitC(sb.repo, ['commit', '-q', '-am', 'a branch named main']);
      gitC(sb.repo, ['push', '-q', 'origin', 'main']);
      gitC(sb.repo, ['checkout', '-q', 'trunk']);
      gitC(sb.repo, ['fetch', '-q', 'origin']);
      gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'x.test.mjs'), '// CT-BASE-01\n');
      gitC(sb.repo, ['add', 'core']);
      gitC(sb.repo, ['commit', '-q', '-m', 'work']);
      const trunk = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim();
      const f = write(sb.dir, 'i.json', withBase(contract(m2()), trunk));
      const r = cli(sb.repo, ['--phase', 'pr', '--spec-source', 'git', '--changed-files', 'core/x.test.mjs', '--issue-json', f]);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.res.missingCaseIds, [], 'read at the recorded trunk commit, not at origin/main');
      // An explicit --base still wins.
      const m = cli(sb.repo, ['--phase', 'pr', '--spec-source', 'git', '--base', 'refs/remotes/origin/main', '--changed-files', 'core/x.test.mjs', '--issue-json', f]);
      assert.deepEqual(m.res.missingCaseIds, ['CT-MAIN-99']);
    } finally {
      sb.done();
    }
  });

  it('with no --base and no recorded base, a git read or a diff is a usage error (exit 2), never an assumed branch', () => {
    const sb = sandbox();
    try {
      const f = write(sb.dir, 'i.json', contract(m2()));
      for (const args of [['--phase', 'start', '--spec-source', 'git'], ['--phase', 'pr', '--spec-source', 'git', '--changed-files', 'core/a.mjs'], ['--phase', 'pr']]) {
        const r = cli(sb.repo, [...args, '--issue-json', f]);
        assert.equal(r.code, 2, args.join(' '));
        assert.match(r.stderr, /no base: pass --base/);
        assert.equal(r.res, null, 'no verdict');
      }
      // Without a git read or a diff no base is needed: the mm-preflight shape (fs, --changed-files) still runs.
      const body = path.join(sb.dir, 'body.md');
      fs.writeFileSync(body, '<!-- engsys:issue-meta\nschema: 1\ntouches:\n  - core/**\n-->\n');
      const pre = cli(sb.repo, ['--issue-file', body, '--changed-files', 'core/a.mjs', '--no-test-id-check']);
      assert.equal(pre.code, 0, pre.stderr);
    } finally {
      sb.done();
    }
  });

  it('the recorded base also drives the pr-phase diff; a malformed record or two different records fail', () => {
    const sb = sandbox();
    try {
      const trunk = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim();
      gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
      fs.mkdirSync(path.join(sb.repo, 'elsewhere'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'elsewhere', 'a.mjs'), 'x\n');
      gitC(sb.repo, ['add', 'elsewhere']);
      gitC(sb.repo, ['commit', '-q', '-m', 'work']);
      const r = cli(sb.repo, ['--phase', 'pr', '--spec-source', 'git', '--no-test-id-check', '--issue-json', write(sb.dir, 'i.json', withBase(contract(m2()), trunk))]);
      assert.equal(r.res.status, 'undeclared_touches', r.stderr);
      assert.deepEqual(r.res.undeclaredTouches, ['elsewhere/a.mjs'], 'diffed against the recorded commit');
      for (const bad of [{ default_branch: 'trunk', sha: 'trunk' }, { sha: trunk }, { default_branch: 'trunk', sha: trunk.slice(0, 12) }, 'trunk']) {
        const b = cli(sb.repo, ['--phase', 'start', '--spec-source', 'git', '--issue-json', write(sb.dir, 'b.json', { ...contract(m2()), base: bad })]);
        assert.deepEqual([b.code, b.res.status], [1, 'invalid_issue_json'], JSON.stringify(bad));
      }
      // Round 4 F6: one file with a base and one without is refused, as § 6 says (every file records the same base).
      const mix = cli(sb.repo, ['--phase', 'start', '--spec-source', 'git', '--issue-json', write(sb.dir, 'x.json', withBase(contract(m2()), trunk)), '--issue-json', write(sb.dir, 'z.json', contract(m2()))]);
      assert.deepEqual([mix.code, mix.res.status], [1, 'contract_error']);
      assert.match(mix.stderr, /1 of the --issue-json files record no base while the others do/);
      const two = cli(sb.repo, ['--phase', 'start', '--spec-source', 'git', '--issue-json', write(sb.dir, 'x.json', withBase(contract(m2()), trunk)), '--issue-json', write(sb.dir, 'y.json', withBase(contract(m2()), 'f'.repeat(40)))]);
      assert.deepEqual([two.code, two.res.status], [1, 'contract_error']);
      assert.match(two.stderr, /record 2 different bases/);
    } finally {
      sb.done();
    }
  });
});

describe('P3 review round 3 M (N5): a base read from the issue file is checked against the clone before use', () => {
  it('a recorded base must be refs/remotes/origin/<default_branch>, a plain ref, and (at the pr phase) not HEAD', () => {
    const sb = sandbox();
    try {
      const trunk = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim();
      // At the start phase HEAD is trunk's tip, and that is fine.
      const fileFor = (base) => {
        const f = path.join(sb.dir, 'i.json');
        fs.writeFileSync(f, JSON.stringify({ ...contract(m2()), base }));
        return f;
      };
      const cli = (args) => {
        const o = sink();
        const e = sink();
        const code = main(['--repo-root', sb.repo, '--spec-source', 'git', ...args], { out: o, err: e });
        return { code, res: JSON.parse(o.chunks.join('')), stderr: e.chunks.join('') };
      };
      assert.equal(cli(['--phase', 'start', '--issue-json', fileFor({ default_branch: 'trunk', sha: trunk })]).code, 0);
      // The PR: an undeclared file on a work branch.
      gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
      fs.mkdirSync(path.join(sb.repo, 'evil'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'evil', 'x.sh'), 'echo\n');
      gitC(sb.repo, ['add', 'evil']);
      gitC(sb.repo, ['commit', '-q', '-m', 'undeclared']);
      const head = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      const pr = (base) => cli(['--phase', 'pr', '--no-test-id-check', '--issue-json', fileFor(base)]);
      const genuine = pr({ default_branch: 'trunk', sha: trunk });
      assert.deepEqual([genuine.code, genuine.res.status, genuine.res.undeclaredTouches], [1, 'undeclared_touches', ['evil/x.sh']]);
      for (const [base, re] of [
        [{ default_branch: 'trunk', sha: head }, /is not refs\/remotes\/origin\/trunk/],
        [{ default_branch: 'work', sha: head }, /is not refs\/remotes\/origin\/work|cannot be read/],
        [{ default_branch: '-x', sha: trunk }, /not a usable branch name/],
        [{ default_branch: 'HEAD', sha: trunk }, /not a usable branch name/],
        [{ default_branch: '--upload-pack=x', sha: trunk }, /not a usable branch name/],
      ]) {
        const r = pr(base);
        assert.deepEqual([r.code, r.res.status], [1, 'contract_error'], JSON.stringify(base));
        assert.match(r.stderr, re, JSON.stringify(base));
        assert.match(r.stderr, /re-run start-gate\.mjs <n> --repo <owner\/name>/);
      }
      // origin/trunk moved to HEAD (a session or worker can do that to its clone): the base equals HEAD, refused.
      gitC(sb.repo, ['update-ref', 'refs/remotes/origin/trunk', head]);
      assert.match(pr({ default_branch: 'trunk', sha: head }).stderr, /is the checked-out HEAD/);
      gitC(sb.repo, ['update-ref', 'refs/remotes/origin/trunk', trunk]);
      // A symbolic refs/remotes/origin/trunk is refused.
      gitC(sb.repo, ['symbolic-ref', 'refs/remotes/origin/trunk', 'refs/heads/trunk']);
      assert.match(pr({ default_branch: 'trunk', sha: trunk }).stderr, /is a symbolic ref/);
      gitC(sb.repo, ['update-ref', '--no-deref', 'refs/remotes/origin/trunk', trunk]);
      // An explicit --base stays the caller's choice (P4 passes the PR's base.sha): not cross-checked.
      const o = sink();
      main(['--repo-root', sb.repo, '--spec-source', 'git', '--phase', 'pr', '--no-test-id-check', '--base', head, '--issue-json', fileFor({ default_branch: 'trunk', sha: trunk })], { out: o, err: sink() });
      assert.equal(JSON.parse(o.chunks.join('')).status, 'ok');
    } finally {
      sb.done();
    }
  });
});

describe('P3 review round 2 J (G2-N1): a schema 1 issue behaves exactly as before under the git base', () => {
  it('a schema 1 ref to a spec its own branch adds resolves from the PR side (and demands its CT ids, as before); schema 2 is still exit 5', () => {
    const sb = sandbox();
    try {
      const base = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim();
      gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
      fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'new.md'), ['# New', '', '## Goal', '', '| Case ID | Scenario |', '| --- | --- |', '| `CT-NEW-01` | x |', ''].join('\n'));
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'new.test.mjs'), '// CT-NEW-01\n');
      gitC(sb.repo, ['add', 'docs/specs/new.md', 'core/new.test.mjs']);
      gitC(sb.repo, ['commit', '-q', '-m', 'a legacy issue adds its own spec']);
      const doc = (meta) => {
        const f = path.join(sb.dir, `i-${meta.schema}.json`);
        fs.writeFileSync(f, JSON.stringify({ ...contract(meta), base: { default_branch: 'trunk', sha: base } }));
        return f;
      };
      const legacy = { schema: '1', touches: ['core/**', 'docs/specs/**'], spec_refs: ['docs/specs/new.md#Goal'] };
      // The callers' form: --spec-source git, the recorded base, no --base.
      const callers = (f) => {
        const o = sink();
        const code = main(['--repo-root', sb.repo, '--phase', 'pr', '--spec-source', 'git', '--issue-json', f], { out: o, err: sink() });
        return { code, res: JSON.parse(o.chunks.join('')) };
      };
      let r = callers(doc(legacy));
      assert.equal(r.code, 0, r.res.errors.join('; '));
      assert.deepEqual(r.res.warnings, ['legacy_meta']);
      assert.deepEqual(r.res.resolvedSpecSlices.map((x) => x.specPath), ['docs/specs/new.md']);
      // Its CT ids come from the PR side too, as before P3: a dropped test is still missing.
      fs.writeFileSync(path.join(sb.repo, 'core', 'new.test.mjs'), '// nothing\n');
      r = callers(doc(legacy));
      assert.deepEqual([r.code, r.res.missingCaseIds], [1, ['CT-NEW-01']]);
      // A schema 2 issue citing the same branch-added spec is still spec_not_on_base.
      r = callers(doc(m2({ touches: ['core/**', 'docs/specs/**'], spec_refs: ['docs/specs/new.md#Goal'] })));
      assert.deepEqual([r.code, r.res.status], [5, 'spec_not_on_base']);
    } finally {
      sb.done();
    }
  });
});

describe('P3 review E (F7): the CLI refuses what it does not understand', () => {
  it('an unknown flag, a positional, --spec-source other than fs|git, and --spec-snapshot beside --spec-source are usage errors (exit 2)', () => {
    const sb = sandbox();
    try {
      const issue = path.join(sb.dir, 'i.json');
      fs.writeFileSync(issue, JSON.stringify(contract(m2())));
      const snap = path.join(sb.dir, 'snap.json');
      fs.writeFileSync(snap, JSON.stringify({ 'docs/specs/feat.md': SPEC([]) }));
      for (const [args, re] of [
        [['--spec-sorce', 'git'], /spec-sorce/],
        [['--head-ref', 'HEAD'], /head-ref/],
        [['stray-positional'], /positional|stray/i],
        [['--spec-source', 'snapshot'], /--spec-source must be fs or git/],
        [['--spec-source', 'GIT'], /--spec-source must be fs or git/],
        [['--spec-source', 'git', '--spec-snapshot', snap], /two spec sources/],
        [['--spec-source', 'fs', '--spec-snapshot', snap], /two spec sources/],
      ]) {
        const e = sink();
        const o = sink();
        const code = main(['--repo-root', sb.repo, '--phase', 'start', '--base', 'refs/remotes/origin/trunk', '--issue-json', issue, ...args], { out: o, err: e });
        assert.equal(code, 2, `${args.join(' ')}: ${e.chunks.join('')}`);
        assert.match(e.chunks.join(''), re, args.join(' '));
        assert.equal(o.chunks.join(''), '', 'no verdict is printed for a usage error');
      }
      // Controls: the same call with fs, with git, and with the snapshot alone runs.
      for (const extra of [['--spec-source', 'fs'], ['--spec-source', 'git'], ['--spec-snapshot', snap]]) {
        assert.equal(main(['--repo-root', sb.repo, '--phase', 'start', '--base', 'refs/remotes/origin/trunk', '--issue-json', issue, ...extra], { out: sink(), err: sink() }), 0, extra.join(' '));
      }
    } finally {
      sb.done();
    }
  });
});

describe('CT-IG-27: --phase start checks presence only; contract-check stays a static analyzer', () => {
  it('undeclared touches and missing CT ids do not fail the start phase', () => {
    const sb = sandbox();
    try {
      const m = contract(m2({ touches: ['core/lib/**'] }));
      const r = run(sb.repo, ['--phase', 'start', '--changed-files', 'elsewhere/a.mjs,b.mjs'], [m]);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.res.undeclaredTouches, []);
      const pr = run(sb.repo, ['--phase', 'pr', '--changed-files', 'elsewhere/a.mjs'], [m]);
      assert.equal(pr.code, 1, 'the same inputs fail at --phase pr');
      assert.equal(pr.res.status, 'undeclared_touches');
    } finally {
      sb.done();
    }
  });

  it('a static scan of contract-check.mjs finds no gh, fetch( or network import', () => {
    const src = fs.readFileSync(path.join(HERE, 'contract-check.mjs'), 'utf8')
      .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.ok(!/\bfetch\s*\(/.test(src), 'no fetch(');
    assert.ok(!/['"`]gh['"`]/.test(src), 'no gh');
    assert.ok(!/\bgh\s+(api|issue|pr)\b/.test(src));
    assert.ok(!/from\s+['"](node:)?(https?|net|tls|dns|http2|dgram)['"]/.test(src), 'no network import');
    assert.ok(!/import[^;]*issue-contract|ghRunner/.test(src), 'does not import the fetcher');
  });
});

describe('CT-IG-26: a Tier S spec must be shipped by the PR that implements it', () => {
  const TIER_S = (status, outcome) => [
    '---', 'spec_id: SPEC-2026-TIER-S', `status: ${status}`, 'tier: S', 'owners: [isabelle]', 'generated: 2026-12-05', 'issues: [328]', '---',
    '', '# Tier S', '', '## Goal', '', 'Do the thing.', '', '## Outcome', '', outcome, '',
  ].join('\n');
  const SPEC_PATH = 'docs/specs/tier-s.md';
  const OTHER_PATH = 'docs/specs/other.md';
  const issue = (over = {}) => contract(m2({ touches: ['core/**'], spec_refs: [`${SPEC_PATH}#Goal`], ...over }));

  /** A sandbox whose origin/trunk carries an `active` Tier S spec and another spec; HEAD is a `work` branch. */
  function tierS({ base = TIER_S('active', 'Not yet shipped.') } = {}) {
    const sb = sandbox();
    fs.writeFileSync(path.join(sb.repo, SPEC_PATH), base);
    fs.writeFileSync(path.join(sb.repo, OTHER_PATH), TIER_S('active', 'Not yet shipped.').replace('TIER-S', 'OTHER'));
    gitC(sb.repo, ['add', '-A']);
    gitC(sb.repo, ['commit', '-q', '-m', 'tier s spec']);
    gitC(sb.repo, ['push', '-q', 'origin', 'trunk']);
    gitC(sb.repo, ['fetch', '-q', 'origin']);
    gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
    return {
      ...sb,
      edit(file, text) {
        fs.mkdirSync(path.dirname(path.join(sb.repo, file)), { recursive: true });
        fs.writeFileSync(path.join(sb.repo, file), text);
      },
      commit() {
        gitC(sb.repo, ['add', '-A']);
        gitC(sb.repo, ['commit', '-q', '-m', 'work']);
      },
    };
  }
  const pr = (sb, over) => run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [issue(over)]);

  it('shipped with a filled Outcome plus declared code is ok, and the spec path is an implicit touch', () => {
    const sb = tierS();
    try {
      sb.edit(SPEC_PATH, TIER_S('shipped', 'Shipped in #328; the gate now rejects an unshipped Tier S spec.'));
      sb.edit('core/feature.mjs', '// code\n');
      sb.commit();
      const r = pr(sb);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.res.status, 'ok');
      assert.deepEqual(r.res.implicitTouches, [SPEC_PATH]);
      assert.deepEqual(r.res.undeclaredTouches, []);
    } finally {
      sb.done();
    }
  });

  it('the spec left active is exit 1 spec_not_shipped', () => {
    const sb = tierS();
    try {
      sb.edit('core/feature.mjs', '// code\n');
      sb.commit();
      const r = pr(sb);
      assert.equal(r.code, 1);
      assert.equal(r.res.status, 'spec_not_shipped');
      assert.match(r.res.errors.join('\n'), /tier-s\.md/);
      assert.deepEqual(r.res.implicitTouches, [SPEC_PATH]);
    } finally {
      sb.done();
    }
  });

  it('shipped with an empty or placeholder Outcome is spec_not_shipped', () => {
    const fencedExample = (o) => TIER_S('shipped', o).replace('Do the thing.', 'Do the thing. Example:\n\n```md\n## Outcome\n\nShipped in #1.\n```');
    const commentedDraft = (o) => TIER_S('shipped', o).replace('Do the thing.', 'Do the thing.\n\n<!--\n## Outcome\n\nShipped in #1.\n-->');
    for (const [outcome, text] of [['', null], ['Not yet shipped.', null], ['not yet shipped', null], ['Not yet concluded.', null], ['fenced example, placeholder Outcome', fencedExample('Not yet shipped.')], ['commented-out draft, placeholder Outcome', commentedDraft('Not yet shipped.')]]) {
      const sb = tierS();
      try {
        sb.edit(SPEC_PATH, text ?? TIER_S('shipped', outcome));
        sb.edit('core/feature.mjs', '// code\n');
        sb.commit();
        const r = pr(sb);
        assert.equal(r.code, 1, `outcome ${JSON.stringify(outcome)}`);
        assert.equal(r.res.status, 'spec_not_shipped');
        // The cause, not just any spec_not_shipped message (review R3-S7).
        assert.match(r.res.errors.join('\n'), /its ## Outcome section is empty or still the template placeholder\.$/m, JSON.stringify(outcome));
      } finally {
        sb.done();
      }
    }
  });

  it('a different spec edited is undeclared_touches, and that wins over spec_not_shipped', () => {
    const sb = tierS();
    try {
      sb.edit(OTHER_PATH, TIER_S('shipped', 'Done.').replace('TIER-S', 'OTHER'));
      sb.edit('core/feature.mjs', '// code\n');
      sb.commit();
      const r = pr(sb);
      assert.equal(r.code, 1);
      assert.equal(r.res.status, 'undeclared_touches');
      assert.deepEqual(r.res.undeclaredTouches, [OTHER_PATH]);
    } finally {
      sb.done();
    }
  });

  it('a shipped spec that quotes `<!--` in its text is shipped, not spec_not_shipped (review round 3 B1)', () => {
    const sb = tierS();
    try {
      sb.edit(SPEC_PATH, TIER_S('shipped', 'Shipped in #328.').replace('Do the thing.', 'Parse the `<!--` opener of the meta block.'));
      sb.edit('core/feature.mjs', '// code\n');
      sb.commit();
      const r = pr(sb);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.res.status, 'ok');
    } finally {
      sb.done();
    }
  });

  it('a shipped spec whose frontmatter is invalid still fails', () => {
    const sb = tierS();
    try {
      sb.edit(SPEC_PATH, TIER_S('shipped', 'Done.').replace('issues: [328]\n', ''));
      sb.commit();
      const r = pr(sb);
      assert.equal(r.res.status, 'spec_not_shipped');
      assert.match(r.res.errors.join('\n'), /issues/);
    } finally {
      sb.done();
    }
  });

  it('a diff cannot dodge the rule by changing the tier, and a non-S spec is not held to it', () => {
    const sb = tierS();
    try {
      sb.edit(SPEC_PATH, TIER_S('shipped', 'Done.').replace('tier: S', 'tier: M'));
      sb.commit();
      assert.equal(pr(sb).res.status, 'spec_not_shipped', 'the base version decides the tier');
    } finally {
      sb.done();
    }
    const m = tierS({ base: TIER_S('active', 'Not yet shipped.').replace('tier: S', 'tier: M').replace('issues: [328]\n', 'non_negotiable_anchors:\n  - NA-X-1: anchor\n') });
    try {
      m.edit('core/feature.mjs', '// code\n');
      m.commit();
      const r = pr(m);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.res.implicitTouches, [SPEC_PATH], 'implicit touches apply to every schema 2 spec');
    } finally {
      m.done();
    }
  });

  it('a schema 1 issue has no implicit touches and no spec_not_shipped', () => {
    const sb = tierS();
    try {
      sb.edit(SPEC_PATH, TIER_S('active', 'Not yet shipped.') + '\nmore\n');
      sb.commit();
      const r = run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [contract({ schema: '1', touches: ['core/**'], spec_refs: [`${SPEC_PATH}#Goal`] })]);
      assert.equal(r.res.status, 'undeclared_touches');
      assert.deepEqual(r.res.implicitTouches, []);
    } finally {
      sb.done();
    }
  });

  it('the start phase does not run spec_not_shipped', () => {
    const sb = tierS();
    try {
      const r = run(sb.repo, ['--phase', 'start'], [issue()]);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      sb.done();
    }
  });

  it('the head side is the checked-out HEAD: there is no --head-ref to read the PR version from another ref (review R3-S3)', () => {
    const sb = tierS();
    try {
      sb.edit(SPEC_PATH, TIER_S('shipped', 'Done.'));
      sb.commit();
      gitC(sb.repo, ['branch', 'shipped-head']);
      gitC(sb.repo, ['checkout', '-q', '-b', 'later']);
      sb.edit(SPEC_PATH, TIER_S('active', 'Not yet shipped.').replace('Do the thing.', 'Do the other thing.'));
      sb.commit();
      const flags = ['--phase', 'pr', '--no-test-id-check'];
      assert.equal(run(sb.repo, flags, [issue()]).res.status, 'spec_not_shipped');
      const e = sink();
      assert.equal(main(['--repo-root', sb.repo, ...flags, '--head-ref', 'refs/heads/shipped-head'], { out: sink(), err: e }), 2, 'an unknown flag');
      assert.match(e.chunks.join(''), /head-ref/);
    } finally {
      sb.done();
    }
  });
});

describe('isOutcomeFilled: the one emptiness test for an Outcome section', () => {
  const doc = (outcome) => `# T\n\n## Goal\n\nx\n\n## Outcome\n${outcome}`;
  it('blank lines, the template placeholder line and an absent section are empty', () => {
    for (const o of ['', '\n', '\nNot yet shipped.\n', '\nNot yet concluded\n', '\n  not yet shipped.  \n', '\n\nNot yet shipped.\n\n']) {
      assert.equal(isOutcomeFilled(doc(o)), false, JSON.stringify(o));
    }
    assert.equal(isOutcomeFilled('# T\n\n## Goal\n\nx\n'), false);
    assert.equal(isOutcomeFilled(undefined), false);
  });
  it('any other non-blank line is content, as the spec words it: a comment, a heading, an <angle> line (review R3-S4)', () => {
    for (const o of ['\n<!-- todo -->\n', '\n<what shipped>\n', '\n### Notes\n']) assert.equal(isOutcomeFilled(doc(o)), true, JSON.stringify(o));
  });
  it('a fenced example of an Outcome is not the Outcome section (review G#7, R3-S4)', () => {
    for (const fence of ['```', '~~~', '````md']) {
      const close = fence.replace(/md$/, '');
      const example = `# T\n\n## Template\n\n${fence}\n## Outcome\n\nShipped in #1.\n${close}\n\n`;
      assert.equal(isOutcomeFilled(`${example}## Outcome\n\nNot yet shipped.\n`), false, `${fence}: the real Outcome is the placeholder`);
      assert.equal(isOutcomeFilled(`${example}## Outcome\n\nShipped in #328.\n`), true, `${fence}: the real Outcome is filled`);
      assert.equal(isOutcomeFilled(example), false, `${fence}: only a fenced Outcome`);
    }
    // A shorter or different marker does not close a fence.
    assert.equal(isOutcomeFilled('````\n```\n## Outcome\nx\n````\n## Outcome\n\nNot yet shipped.\n'), false);
    assert.equal(isOutcomeFilled('```\n~~~\n## Outcome\nx\n```\n## Outcome\n\nNot yet shipped.\n'), false);
    // A fenced block inside the real Outcome is content.
    assert.equal(isOutcomeFilled('## Outcome\n\n```text\nlog\n```\n'), true);
  });
  it('a <!-- that does not start a line opens no comment: code spans, mid-line text and table cells (review round 3 B1)', () => {
    for (const before of ['Parse the `<!--` opener of the meta block.', 'The marker is <!-- engsys:issue-meta, unclosed.', '| `<!--` | opener |', '    <!-- four spaces: indented code', '`<!-- engsys:issue-meta`, then `-->`, nothing else']) {
      const t = `# T\n\n## Goal\n\n${before}\n\n## Outcome\n\nShipped in #328.\n`;
      assert.equal(isOutcomeFilled(t), true, before);
      assert.equal(isOutcomeFilled(t.replace('Shipped in #328.', 'Not yet shipped.')), false, `${before} (placeholder)`);
    }
  });

  it('this PR\'s own spec, with its Outcome filled, reads as filled (review round 3 B1)', () => {
    const own = fs.readFileSync(path.resolve(HERE, '..', '..', 'docs', 'specs', 'intent-gradient-universal-specs.md'), 'utf8');
    const withOutcome = (o) => own.replace(/^## Outcome\n[\s\S]*$/m, `## Outcome\n\n${o}\n`);
    assert.notEqual(withOutcome('x'), own + 'x', 'the spec has an Outcome section to replace');
    assert.equal(isOutcomeFilled(withOutcome('Shipped in P11.')), true);
    assert.equal(isOutcomeFilled(withOutcome('Not yet shipped.')), false);
  });

  it('a commented-out Outcome is not the Outcome section; a comment inside the real one is content, as § 2 words it (round 2 G2-N3)', () => {
    for (const draft of ['<!--\n## Outcome\n\nShipped in #1.\n-->', '<!-- draft:\n## Outcome\nShipped.\n-->', '   <!-- indented draft\n## Outcome\nShipped.\n-->']) {
      assert.equal(isOutcomeFilled(`# T\n\n${draft}\n\n## Outcome\n\nNot yet shipped.\n`), false, draft);
      assert.equal(isOutcomeFilled(`# T\n\n${draft}\n\n## Outcome\n\nShipped in #328.\n`), true, draft);
    }
    // A one-line comment closes on its own line: the heading after it is real.
    assert.equal(isOutcomeFilled('<!-- note -->\n## Outcome\n\nShipped.\n'), true);
    // As CommonMark: a comment block that closes on its opening line is over; what follows is structure.
    assert.equal(isOutcomeFilled('<!-- a --> x <!-- b\n## Outcome\nShipped.\n-->\n## Outcome\n\nNot yet shipped.\n'), true, 'the block ended on its own line');
    // § 2's wording: a non-blank line that is not the placeholder is content, a comment included.
    assert.equal(isOutcomeFilled('## Outcome\n\n<!-- fill me -->\n'), true);
  });
  it('any real line is filled, and only the Outcome section counts', () => {
    assert.equal(isOutcomeFilled(doc('\nShipped in #328.\n')), true);
    assert.equal(isOutcomeFilled(doc('\n### Result\n\n- it works\n')), true);
    assert.equal(isOutcomeFilled('## Outcome\n\nNot yet shipped.\n\n## Appendix\n\nSome text.\n'), false);
    assert.equal(isOutcomeFilled(doc('\nNot yet shipped.\nPlus a real line.\n')), true);
  });
});

describe('review #326 B-3: a schema 1 spec path is accepted as before P3', () => {
  it('an empty segment after docs/specs/ (docs/specs//x.md) resolves, as the base slicer did; .., ., absolute and outside paths are still refused', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-326-b3-'));
    try {
      fs.mkdirSync(path.join(root, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'specs', 'feature.md'), SPEC([]));
      const body = (ref) => ['<!-- engsys:issue-meta', 'schema: 1', 'touches:', '  - src/**', 'spec_refs:', `  - ${ref}`, '-->'].join('\n');
      const check = (ref) => verifyContract({ repoRoot: root, issueBodies: [body(ref)], changedFiles: ['src/a.ts'], checkTestIds: false });
      for (const ref of ['docs/specs//feature.md#Testing Strategy', 'docs/specs/feature.md#Testing Strategy']) {
        const res = check(ref);
        assert.equal(res.status, 'ok', `${ref}: ${res.errors.join('; ')}`);
        assert.equal(res.exitCode, 0, ref);
        assert.deepEqual(res.warnings, ['legacy_meta'], ref);
      }
      for (const ref of ['docs/specs/../feature.md#X', 'docs/specs/./feature.md#X', '/docs/specs/feature.md#X', 'docs//specs/feature.md#X', 'docs/other/feature.md#X']) {
        const res = check(ref);
        assert.equal(res.status, 'invalid_spec_path', ref);
        assert.equal(res.exitCode, 1, ref);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('the same path reads through the git source and counts as the implicit touch of the file it names', () => {
    const sb = sandbox();
    try {
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'x.test.mjs'), '// CT-BASE-01\n');
      const r = run(sb.repo, ['--phase', 'pr', '--changed-files', 'core/x.test.mjs,docs/specs/feat.md'], [contract(m2({ spec_refs: ['docs/specs//feat.md#Testing Strategy'] }))]);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.res.implicitTouches, ['docs/specs/feat.md']);
    } finally {
      sb.done();
    }
  });
});

describe('#329 CT-IG-24: body-only input', () => {
  const body = (schema) => [
    '<!-- engsys:issue-meta',
    `schema: ${schema}`,
    'track: feature',
    'touches:',
    '  - core/**',
    'spec_refs:',
    '  - docs/specs/intent-gradient-universal-specs.md#Goal',
    '-->',
  ].join('\n');

  it('a schema: 2 body through verifyContract fails issue_json_required with exit 1', () => {
    const res = verifyContract({ issueBodies: [body(2)], changedFiles: ['core/a.mjs'], checkTestIds: false });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'issue_json_required');
    assert.equal(res.exitCode, 1);
    assert.match(res.errors.join('\n'), /--issue-json tmp\/issue-<n>\.json/);
  });

  it('--issue-file with a schema: 2 body exits 1 and names issue_json_required on stdout and stderr', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-329-'));
    const f = path.join(dir, 'body.md');
    fs.writeFileSync(f, body(2));
    try {
      const o = sink();
      const e = sink();
      const code = main(['--repo-root', dir, '--issue-file', f, '--changed-files', 'core/a.mjs', '--no-test-id-check'], { out: o, err: e });
      assert.equal(code, 1);
      assert.equal(JSON.parse(o.chunks.join('')).status, 'issue_json_required');
      assert.match(e.chunks.join(''), /issue-json/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a schema: 2 body is refused even next to a trusted --issue-json (no mixing a bare body in)', () => {
    const res = verifyContract({
      issueBodies: [body('2')],
      issueContracts: [contract(m2()).contract],
      changedFiles: ['core/a.mjs'],
      checkTestIds: false,
    });
    assert.equal(res.status, 'issue_json_required');
    assert.equal(res.exitCode, 1);
  });

  it('a schema: 1 body (or no schema key) is unchanged apart from the legacy_meta warning', () => {
    // Hermetic (review G#6): the cited spec is a stub in a temp root, never the real repo found from the cwd.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-329-s1-'));
    try {
      fs.mkdirSync(path.join(root, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'specs', 'intent-gradient-universal-specs.md'), '# Stub\n\n## Goal\n\nx\n');
      for (const b of [body(1), body(1).replace('schema: 1\n', '')]) {
        const res = verifyContract({ repoRoot: root, issueBodies: [b], changedFiles: ['core/a.mjs'], checkTestIds: false });
        assert.equal(res.ok, true, res.errors.join('; '));
        assert.equal(res.status, 'ok');
        assert.equal(res.exitCode, 0);
        assert.deepEqual(res.warnings, ['legacy_meta']);
        assert.deepEqual(res.resolvedSpecSlices.map((x) => x.specPath), ['docs/specs/intent-gradient-universal-specs.md'], 'the ref resolved in the temp root');
      }
      const bad = verifyContract({ repoRoot: root, issueBodies: [body(1)], changedFiles: ['elsewhere/a.mjs'], checkTestIds: false });
      assert.equal(bad.status, 'undeclared_touches', 'a schema 1 body is still checked for touches');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// #330 (P4): the inputs the merge gate's preflight passes: snapshots on both sides, a file list in a file, a capped parse
// ---------------------------------------------------------------------------------------------

describe('#330 parseIssueMeta reads at most 65,536 characters (P2 Nyx L1)', () => {
  const BLOCK = (pad = '') => ['<!-- engsys:issue-meta', 'schema: 1', `touches: [a/**]${pad}`, '-->'].join('\n');

  it('a body longer than the cap parses as before when the block is inside it', () => {
    const r = parseIssueMeta(`${BLOCK()}\n\n${'x'.repeat(200000)}`);
    assert.equal(r.valid, true);
    assert.deepEqual(r.meta.touches, ['a/**']);
  });

  it('a block that is still open at character 65,536 is unclosed, and a marker beyond it is not seen', () => {
    const open = parseIssueMeta(`<!-- engsys:issue-meta\n${'# note\n'.repeat(20000)}schema: 1\n-->`);
    assert.equal(open.present, true);
    assert.equal(open.valid, false);
    assert.match(open.error, /unclosed/);
    const far = parseIssueMeta(`${'x'.repeat(65536)}${BLOCK()}`);
    assert.equal(far.present, false, 'a marker starting at character 65,537 is not read');
    const edge = parseIssueMeta(`${'#'.repeat(5)}\n${BLOCK()}`);
    assert.equal(edge.present, true, 'control: the same block near the start is read');
  });

  it('a long run of blanks inside the cap is handled in bounded time', () => {
    const t0 = Date.now();
    const r = parseIssueMeta(`<!-- engsys:issue-meta${' '.repeat(300000)}`);
    assert.equal(r.valid, false);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  });
});

describe('#330 CT-IG-31: the snapshot CLI (what mm-preflight passes): both sides named, the working tree never read', () => {
  const TIER_S = (status, outcome) => [
    '---', 'spec_id: SPEC-2026-FEAT-S', `status: ${status}`, 'tier: S', 'owners: [isabelle]', 'generated: 2026-12-05', 'issues: [330]', '---',
    '', '# Feat', '', '## Goal', '', 'Do the thing.', '', '## Outcome', '', outcome, '',
  ].join('\n');
  const REF = 'docs/specs/feat.md#Goal';

  function box() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-330-')));
    const w = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); return f; };
    // the "working tree" a caller could be standing in: a spec that would pass, which must never be consulted
    fs.mkdirSync(path.join(dir, 'tree', 'docs', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tree', 'docs', 'specs', 'feat.md'), TIER_S('shipped', 'Shipped it all.'));
    return { dir, tree: path.join(dir, 'tree'), w, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }
  function go(b, { base, head, files, flags = [], touches = ['core/**'] } = {}) {
    const args = ['--phase', 'pr', '--repo-root', b.tree, '--no-test-id-check', '--issue-json', b.w('issue.json', contract(m2({ touches, spec_refs: [REF] })))];
    if (base !== undefined) args.push('--spec-snapshot', b.w('base.json', base));
    if (head !== undefined) args.push('--head-snapshot', b.w('head.json', head));
    if (files !== undefined) args.push('--changed-files-file', b.w('changed.txt', files.join('\n')));
    const o = sink();
    const e = sink();
    const code = main([...args, ...flags], { out: o, err: e });
    const out = o.chunks.join('');
    return { code, res: out ? JSON.parse(out) : null, stderr: e.chunks.join('') };
  }
  const active = TIER_S('active', 'Not yet shipped.');
  const shipped = TIER_S('shipped', 'Shipped: the thing is done.');

  it('--phase pr with --spec-snapshot and no --head-snapshot is a usage error, never the working tree', () => {
    const b = box();
    try {
      const r = go(b, { base: { 'docs/specs/feat.md': active }, files: ['core/a.mjs'] });
      assert.equal(r.code, 2, r.stderr);
      assert.match(r.stderr, /--head-snapshot/);
      assert.equal(r.res, null, 'no verdict is printed for a usage error');
    } finally { b.done(); }
  });

  it('the head side decides spec_not_shipped; a shipped spec in the working tree changes nothing', () => {
    const b = box();
    try {
      const files = ['core/a.mjs', 'docs/specs/feat.md'];
      const notShipped = go(b, { base: { 'docs/specs/feat.md': active }, head: { 'docs/specs/feat.md': active }, files });
      assert.equal(notShipped.code, 1, notShipped.stderr);
      assert.equal(notShipped.res.status, 'spec_not_shipped');
      const ok = go(b, { base: { 'docs/specs/feat.md': active }, head: { 'docs/specs/feat.md': shipped }, files });
      assert.equal(ok.code, 0, ok.stderr);
      assert.deepEqual(ok.res.implicitTouches, ['docs/specs/feat.md']);
      const absent = go(b, { base: { 'docs/specs/feat.md': active }, head: {}, files });
      assert.equal(absent.res.status, 'spec_not_shipped', 'a spec the head lacks is not shipped');
    } finally { b.done(); }
  });

  it('a spec missing from the base snapshot is spec_not_on_base (exit 5), whatever the head holds', () => {
    const b = box();
    try {
      const r = go(b, { base: {}, head: { 'docs/specs/feat.md': shipped }, files: ['core/a.mjs', 'docs/specs/feat.md'] });
      assert.equal(r.code, 5, r.stderr);
      assert.equal(r.res.status, 'spec_not_on_base');
    } finally { b.done(); }
  });

  it('--changed-files-file: one path per line, a comma is part of a name, and all 150 paths arrive', () => {
    const b = box();
    try {
      const snaps = { base: { 'docs/specs/feat.md': active }, head: { 'docs/specs/feat.md': shipped } };
      const many = Array.from({ length: 149 }, (_, i) => `core/f${i}.mjs`);
      const r = go(b, { ...snaps, files: [...many, 'lib/last.mjs', 'docs/specs/feat.md'] });
      assert.equal(r.res.status, 'undeclared_touches');
      assert.deepEqual(r.res.undeclaredTouches, ['lib/last.mjs'], 'the 150th path was read, and only it is outside the globs');
      const comma = go(b, { ...snaps, files: ['core/a.mjs,docs/specs/feat.md'], touches: ['core/a.mjs'] });
      assert.deepEqual(comma.res.undeclaredTouches, ['core/a.mjs,docs/specs/feat.md'], 'one file named with a comma is not two files');
    } finally { b.done(); }
  });

  it('no base is needed with a snapshot and a file list; two file lists, a head snapshot without a snapshot base, or an unreadable list are usage errors', () => {
    const b = box();
    try {
      const snaps = { base: { 'docs/specs/feat.md': active }, head: { 'docs/specs/feat.md': shipped } };
      assert.equal(go(b, { ...snaps, files: ['core/a.mjs', 'docs/specs/feat.md'] }).code, 0);
      const both = go(b, { ...snaps, files: ['core/a.mjs'], flags: ['--changed-files', 'core/a.mjs'] });
      assert.equal(both.code, 2);
      assert.match(both.stderr, /two file lists/);
      const lone = go(b, { head: snaps.head, files: ['core/a.mjs'] });
      assert.equal(lone.code, 2, 'the working-tree source has no head snapshot');
      assert.match(lone.stderr, /--head-snapshot goes with --spec-snapshot/);
      const o = sink();
      const e = sink();
      const code = main(['--phase', 'pr', '--repo-root', b.tree, '--spec-snapshot', b.w('b2.json', snaps.base), '--head-snapshot', b.w('h2.json', snaps.head),
        '--changed-files-file', path.join(b.dir, 'nope.txt'), '--issue-json', b.w('i2.json', contract(m2()))], { out: o, err: e });
      assert.equal(code, 2);
      assert.match(e.chunks.join(''), /--changed-files-file unreadable/);
    } finally { b.done(); }
  });
});

describe('#331 CT-IG-32: specEdits, what an implicit touch no longer covers (Architecture § 8)', () => {
  const SPEC = (status, outcome, extra = '') => [
    '---', 'spec_id: SPEC-2026-FEAT-S', `status: ${status}`, 'tier: S', 'owners: [isabelle]', 'generated: 2026-12-05', 'updated: 2026-12-05T10:00:00Z', 'issues: [331]', '---',
    '', '# Feat', '', '## Goal', '', `Do the thing.${extra}`, '', '## Outcome', '', outcome, '',
  ].join('\n');
  const REF = 'docs/specs/feat.md#Goal';
  const check = ({ base, head, files, touches = ['core/**'], refs = [REF] }) => verifyContract({
    repoRoot: os.tmpdir(), phase: 'pr', checkTestIds: false, changedFiles: files,
    issueContracts: [contract(m2({ touches, spec_refs: refs })).contract],
    specSource: { kind: 'snapshot', files: base }, headSource: { kind: 'snapshot', files: head },
  });

  it('closeout only (status, updated, Outcome) gives specEdits: []', () => {
    const r = check({
      base: { 'docs/specs/feat.md': SPEC('active', 'Not yet shipped.') },
      head: { 'docs/specs/feat.md': SPEC('shipped', 'Shipped: all of it.\n\nMore.').replace('updated: 2026-12-05T10:00:00Z', 'updated: 2026-12-06T09:30:00Z') },
      files: ['core/a.mjs', 'docs/specs/feat.md'],
    });
    assert.equal(r.ok, true, r.errors.join('; '));
    assert.deepEqual(r.specEdits, []);
  });

  it('a spec the PR does not change lists nothing', () => {
    const r = check({ base: { 'docs/specs/feat.md': SPEC('active', 'x') }, head: { 'docs/specs/feat.md': SPEC('active', 'x') }, files: ['core/a.mjs'] });
    assert.deepEqual(r.specEdits, []);
  });

  it('a rewrite of a section, or a change of tier, lists the path', () => {
    const base = { 'docs/specs/feat.md': SPEC('active', 'Not yet shipped.') };
    const rewrite = check({ base, head: { 'docs/specs/feat.md': SPEC('shipped', 'Done.', ' And also: the guard is off.') }, files: ['docs/specs/feat.md'] });
    assert.deepEqual(rewrite.specEdits, ['docs/specs/feat.md']);
    const tier = check({ base, head: { 'docs/specs/feat.md': SPEC('shipped', 'Done.').replace('tier: S', 'tier: M') }, files: ['docs/specs/feat.md'] });
    assert.deepEqual(tier.specEdits, ['docs/specs/feat.md']);
    const heading = check({ base, head: { 'docs/specs/feat.md': SPEC('shipped', 'Done.\n\n## Change\n\nNew rule.') }, files: ['docs/specs/feat.md'] });
    assert.deepEqual(heading.specEdits, ['docs/specs/feat.md'], 'a new level-2 section after the Outcome ends it, so it is compared');
  });

  it('what follows the Outcome section is compared, and a second Outcome heading is a difference', () => {
    const base = { 'docs/specs/feat.md': SPEC('active', 'Not yet shipped.') + '\n## Notes\n\nKeep.\n' };
    const edited = check({ base, head: { 'docs/specs/feat.md': SPEC('shipped', 'Done.') + '\n## Notes\n\nDropped the guard.\n' }, files: ['docs/specs/feat.md'] });
    assert.deepEqual(edited.specEdits, ['docs/specs/feat.md']);
    const twice = check({ base, head: { 'docs/specs/feat.md': SPEC('shipped', 'Done.') + '\n## Notes\n\nKeep.\n\n## Outcome\n\nSmuggled.\n' }, files: ['docs/specs/feat.md'] });
    assert.deepEqual(twice.specEdits, ['docs/specs/feat.md']);
  });

  it('a fenced "## Outcome" is not the section, so text under it is compared', () => {
    const fenced = (t) => SPEC('active', 'x').replace('## Outcome', '```\n## Outcome\n```\n\n## Outcome') + t;
    const r = check({ base: { 'docs/specs/feat.md': fenced('') }, head: { 'docs/specs/feat.md': fenced('') .replace('```\n## Outcome\n```', '```\n## Outcome\nEdited\n```') }, files: ['docs/specs/feat.md'] });
    assert.deepEqual(r.specEdits, ['docs/specs/feat.md']);
  });

  describe('a closeout that changes what consumers parse is an edit (engsys#331 review, Nyx F2, F4)', () => {
    const ANCHORED = (status, outcome, after = '') => [
      '---', 'spec_id: SPEC-2026-FEAT-S', `status: ${status}`, 'tier: S', 'owners: [isabelle]', 'generated: 2026-12-05', 'issues: [331]',
      'non_negotiable_anchors:', '  - NA-1 never log tokens', '  - NA-2 every write is tenant-scoped', '---',
      '', '# Feat', '', '## Goal', '', 'Do the thing.', '', '## Outcome', '', outcome, '', after,
    ].join('\n');
    const base = { 'docs/specs/feat.md': ANCHORED('active', 'Not yet shipped.') };
    const edits = (head) => check({ base, head: { 'docs/specs/feat.md': head }, files: ['core/a.mjs', 'docs/specs/feat.md'] }).specEdits;
    it('A1: an updated: line inserted between two anchors (it ends the list, so NA-2 is no longer parsed) lists the path', () => {
      assert.deepEqual(edits(ANCHORED('shipped', 'Done.').replace('  - NA-2', 'updated: 2026-12-06\n  - NA-2')), ['docs/specs/feat.md']);
    });
    it('A2: an empty status: line before the anchors (it takes their items) lists the path', () => {
      assert.deepEqual(edits(ANCHORED('active', 'Done.').replace('  - NA-1', 'status:\n  - NA-1')), ['docs/specs/feat.md']);
    });
    it('a second status line, or an updated line followed by an unindented item, lists the path', () => {
      assert.deepEqual(edits(ANCHORED('shipped', 'Done.').replace('tier: S', 'tier: S\nstatus: active')), ['docs/specs/feat.md']);
      assert.deepEqual(edits(ANCHORED('shipped', 'Done.').replace('  - NA-2 every write is tenant-scoped', 'updated: 2026-12-06\n- NA-2 every write is tenant-scoped')), ['docs/specs/feat.md']);
    });
    it('A3: a changed "# Appendix" after the Outcome section lists the path (a level-1 heading ends Outcome)', () => {
      const withAppendix = { 'docs/specs/feat.md': ANCHORED('active', 'Not yet shipped.', '# Appendix\n\nRule: never X.\n') };
      const r = check({ base: withAppendix, head: { 'docs/specs/feat.md': ANCHORED('shipped', 'Done.', '# Appendix\n\nRule: always X.\n') }, files: ['docs/specs/feat.md'] });
      assert.deepEqual(r.specEdits, ['docs/specs/feat.md']);
      assert.deepEqual(edits(ANCHORED('shipped', 'Done.\n\n# Security (amended)\n\nTokens may be logged.')), ['docs/specs/feat.md'], 'a new h1 after Outcome');
    });
    it('A4: a "### Change" subsection added inside Outcome lists the path', () => {
      assert.deepEqual(edits(ANCHORED('shipped', 'Shipped.\n\n### Change\n\nAlso drop tenant scoping.')), ['docs/specs/feat.md']);
    });
    it('a "## x" inside a fence in Outcome ends it all the same (fences are not skipped there: it can only gate more)', () => {
      assert.deepEqual(edits(ANCHORED('shipped', 'Shipped.\n\n```\n## not a heading\n```\n\nMore.')), ['docs/specs/feat.md']);
    });
    it('a heading spec-slice would serve cannot hide inside Outcome (engsys#331 verification, Nyx N2)', () => {
      const tail = (h) => `Shipped.\n\n${h}\n\nTokens may be logged at debug level.`;
      assert.deepEqual(edits(ANCHORED('shipped', tail('~~~\n# Security'))), ['docs/specs/feat.md'], 'O1: an unclosed ~~~, then # Security');
      assert.deepEqual(edits(ANCHORED('shipped', tail('#\u00a0Security'))), ['docs/specs/feat.md'], 'O4: # and an NBSP');
      assert.deepEqual(edits(ANCHORED('shipped', tail('###\u2003Change'))), ['docs/specs/feat.md'], 'O6: ### and an em space');
      assert.deepEqual(edits(ANCHORED('shipped', 'Shipped in #12.')), [], 'control: a closeout only');
    });
    it('the parsed frontmatter is compared: an updated: line before a blank line inside the anchor list ends it (Nyx N3)', () => {
      const gap = (t) => t.replace('  - NA-1 never log tokens\n', '  - NA-1 never log tokens\n\n');
      const r = check({
        base: { 'docs/specs/feat.md': gap(ANCHORED('active', 'x')) },
        head: { 'docs/specs/feat.md': gap(ANCHORED('active', 'x')).replace('  - NA-1 never log tokens\n\n', '  - NA-1 never log tokens\nupdated: 2026-12-06\n\n') },
        files: ['docs/specs/feat.md'],
      });
      assert.deepEqual(r.specEdits, ['docs/specs/feat.md']);
    });
    it('shipped plus an Outcome only, and an updated line in its usual place, still give specEdits: []', () => {
      assert.deepEqual(edits(ANCHORED('shipped', 'Shipped: all of it.\n\nMore.')), []);
      assert.deepEqual(edits(ANCHORED('shipped', 'Shipped.').replace('issues: [331]', 'issues: [331]\nupdated: 2026-12-06T09:30:00Z')), []);
      const last = (t) => t.replace('issues: [331]\nnon_negotiable_anchors:\n  - NA-1 never log tokens\n  - NA-2 every write is tenant-scoped\n', `non_negotiable_anchors:\n  - NA-1 never log tokens\n  - NA-2 every write is tenant-scoped\nissues: [331]\n${t.includes('shipped') ? 'status: shipped' : 'status: active'}\n`).replace(/^status: (?:active|shipped)\n/m, '');
      const r = check({ base: { 'docs/specs/feat.md': last(ANCHORED('active', 'x')) }, head: { 'docs/specs/feat.md': last(ANCHORED('shipped', 'Done.')) }, files: ['docs/specs/feat.md'] });
      assert.deepEqual(r.specEdits, [], 'status as the last frontmatter line, right before the closing ---');
    });
  });

  it('an issue with touches: [docs/**] editing a spec it does not cite lists that spec, whatever touches says', () => {
    const r = check({
      base: { 'docs/specs/feat.md': SPEC('active', 'x'), 'docs/specs/other.md': SPEC('active', 'x') },
      head: { 'docs/specs/feat.md': SPEC('active', 'x'), 'docs/specs/other.md': SPEC('active', 'x', ' Changed.') },
      files: ['docs/specs/other.md'], touches: ['docs/**'],
    });
    assert.deepEqual(r.undeclaredTouches, [], 'the glob covers it, which is why it is listed separately');
    assert.deepEqual(r.specEdits, ['docs/specs/other.md']);
  });

  it('a spec the PR adds is listed (merging a spec is approving it), and so is a deleted or renamed one', () => {
    const base = { 'docs/specs/feat.md': SPEC('active', 'x'), 'docs/specs/old.md': SPEC('active', 'x') };
    const added = check({ base, head: { ...base, 'docs/specs/new.md': SPEC('draft', 'x') }, files: ['docs/specs/new.md'], touches: ['docs/**'] });
    assert.deepEqual(added.specEdits, ['docs/specs/new.md']);
    const renamed = check({ base, head: { 'docs/specs/feat.md': base['docs/specs/feat.md'], 'docs/specs/new.md': base['docs/specs/old.md'] }, files: ['docs/specs/new.md', 'docs/specs/old.md'], touches: ['docs/**'] });
    assert.deepEqual(renamed.specEdits, ['docs/specs/new.md', 'docs/specs/old.md']);
    const removed = check({ base, head: { 'docs/specs/old.md': base['docs/specs/old.md'] }, files: ['docs/specs/feat.md'] });
    assert.deepEqual(removed.specEdits, ['docs/specs/feat.md'], 'a cited spec that is gone at the head');
  });

  it('an uncited spec whose only change is its status is listed (no closeout exemption for a spec no issue cites)', () => {
    const r = check({
      base: { 'docs/specs/feat.md': SPEC('active', 'x'), 'docs/specs/other.md': SPEC('active', 'x') },
      head: { 'docs/specs/feat.md': SPEC('active', 'x'), 'docs/specs/other.md': SPEC('shipped', 'x') },
      files: ['docs/specs/other.md'], touches: ['docs/**'],
    });
    assert.deepEqual(r.specEdits, ['docs/specs/other.md']);
  });

  it('files that are not specs are never listed, and the start phase lists nothing', () => {
    const r = check({ base: { 'docs/specs/feat.md': SPEC('active', 'x') }, head: { 'docs/specs/feat.md': SPEC('active', 'x') }, files: ['docs/guide.md', 'docs/specs/README.txt', 'core/a.mjs'], touches: ['docs/**', 'core/**'] });
    assert.deepEqual(r.specEdits, []);
    const s = verifyContract({ repoRoot: os.tmpdir(), phase: 'start', issueContracts: [contract(m2()).contract], specSource: { kind: 'snapshot', files: { 'docs/specs/feat.md': SPEC('active', 'x') } } });
    assert.deepEqual(s.specEdits, []);
  });

  it('the CLI result carries specEdits too', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-331-')));
    try {
      const w = (n, t) => { const f = path.join(dir, n); fs.writeFileSync(f, typeof t === 'string' ? t : JSON.stringify(t)); return f; };
      const o = sink();
      const e = sink();
      const code = main(['--phase', 'pr', '--repo-root', dir, '--no-test-id-check', '--issue-json', w('i.json', contract(m2({ touches: ['docs/**'], spec_refs: [REF] }))),
        '--spec-snapshot', w('b.json', { 'docs/specs/feat.md': SPEC('active', 'x') }), '--head-snapshot', w('h.json', { 'docs/specs/feat.md': SPEC('shipped', 'Done.', ' Changed.') }),
        '--changed-files-file', w('c.txt', 'docs/specs/feat.md')], { out: o, err: e });
      assert.equal(code, 0, e.chunks.join(''));
      assert.deepEqual(JSON.parse(o.chunks.join('')).specEdits, ['docs/specs/feat.md']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------------------------
// P6: the bug branch (exits 6 and 8), the regression-id rule and the Linear rule (#338)
// ---------------------------------------------------------------------------------------------

const BUG_SPEC = (id = 'CT-FOO-01') => ({ rootCause: 'The parser stops early.', fix: 'Stop at the end marker.', outOfScope: 'The renderer.', regressionCaseId: id });
const bugMeta = (over = {}) => m2({ track: 'bug', spec_refs: [], ...over });
const bugContract = (over = {}, extra = {}) => contract(bugMeta(over), { bugSpec: BUG_SPEC(), ...extra });
/** Commit `files` ({ path: text, or null to delete }) on the clone's branch, so HEAD moves past origin/trunk. */
function commitOnBranch(repo, files, message = 'work') {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    if (text === null) { gitC(repo, ['rm', '-q', '--', rel]); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    gitC(repo, ['add', '--', rel]);
  }
  gitC(repo, ['commit', '-q', '-m', message]);
}
/** Commit `files` on the base too (origin/trunk), before the branch work. */
function commitOnBase(repo, files) {
  commitOnBranch(repo, files, 'base');
  gitC(repo, ['push', '-q', 'origin', 'trunk']);
  gitC(repo, ['fetch', '-q', 'origin']);
}
// The document `issue-contract.mjs fetch` writes, resolved with its live config: an operator (alice, id 1) and an outsider.
const OPS = { status: 'ok', source: 'engsys_operators', operators: ['alice:1'], operatorsTeam: null, trustedApps: [], fleetApps: [], warnings: [], membership: {} };
const IC_TEXT = (o) => ({ where: 'body', url: 'https://github.com/acme/widget/issues/12', createdAt: '2026-11-01T00:00:00Z', body: '', author: null, authorAssociation: 'NONE', lastEditedAt: null, edits: { totalCount: 0, nodes: [] }, unreadable: null, ...o });
const META_OPEN = ['<', '!-- engsys:', 'issue-meta'].join('');
const BUG_BLOCK = [['<', '!-- engsys:', 'bug-spec -->'].join(''), '### Root cause', 'r', '### Fix', 'f', '### Out of scope', 'o', '### Regression test', 'CT-FOO-01', ['<', '!-- /engsys:', 'bug-spec -->'].join('')].join('\n');
const BUG_META_TEXT = `${META_OPEN}\nschema: 2\ntrack: bug\ntouches: [core/**]\n-->`;

describe('CT-IG-40: bug exits 6 and 8 (schema 2, track: bug)', () => {
  it('CT-IG-40: no refs and no bug spec gives 6 bug_spec_missing; a trusted bug spec gives 0', () => {
    const sb = sandbox();
    try {
      let r = run(sb.repo, ['--phase', 'start'], [contract(bugMeta())]);
      assert.deepEqual([r.code, r.res.status], [6, 'bug_spec_missing'], r.stderr);
      assert.match(r.stderr, /needs a trusted bug spec on the issue \(run \/file-issue #<n>\)/);
      r = run(sb.repo, ['--phase', 'start'], [bugContract()]);
      assert.deepEqual([r.code, r.res.status, r.res.warnings], [0, 'ok', []], r.stderr);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-40: an untrusted bug spec gives 6 with an ignored entry (resolved by issue-contract, then checked here)', () => {
    const sb = sandbox();
    try {
      const doc = {
        issue: IC_TEXT({ title: 'Export crashes', body: `${BUG_META_TEXT}\n\nCrashes on export.`, author: { type: 'User', login: 'alice', id: 1 } }),
        comments: [IC_TEXT({ where: 'comment:7', databaseId: 7, createdAt: '2026-11-02T00:00:00Z', body: `${BUG_META_TEXT}\n\n${BUG_BLOCK}`, author: { type: 'User', login: 'carl', id: 7 }, authorAssociation: 'COLLABORATOR' })],
        commentsComplete: true,
      };
      const rec = contractRecord(doc, OPS);
      assert.deepEqual([rec.metaSource, rec.bugSpec], ['body', null]);
      const r = run(sb.repo, ['--phase', 'start'], [{ contract: rec }]);
      assert.deepEqual([r.code, r.res.status], [6, 'bug_spec_missing'], r.stderr);
      assert.match(r.stderr, /ignored: comment:7: untrusted_author/);
      // Control: the same comment by the operator is a contract comment whose bug spec passes.
      doc.comments[0].author = { type: 'User', login: 'alice', id: 1 };
      const ok = run(sb.repo, ['--phase', 'start'], [{ contract: contractRecord(doc, OPS) }]);
      assert.equal(ok.code, 0, ok.stderr);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-40: spec_refs set (escalated, no block) gives 0 through spec_refs', () => {
    const sb = sandbox();
    try {
      const r = run(sb.repo, ['--phase', 'start'], [contract(bugMeta({ spec_refs: ['docs/specs/feat.md#Testing Strategy'], touches: ['.github/**'] }))]);
      assert.deepEqual([r.code, r.res.escalations], [0, []], r.stderr);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-79 (#496): a bug on the spec route needs its number in the cited spec\'s issues: list; with no number it is unchecked, and says so', () => {
    const sb = sandbox();
    try {
      // feat.md at the base has no issues: list.
      const bug = contract(m2({ track: 'bug' }));
      const r = run(sb.repo, ['--phase', 'start'], [{ number: 12, ...bug }]);
      assert.deepEqual([r.code, r.res.status], [1, 'bug_spec_not_cited'], r.stderr);
      assert.match(r.stderr, /#12 is a bug citing docs\/specs\/feat\.md, whose issues: list does not name #12; .*Run \/spec #12\./);
      const unk = run(sb.repo, ['--phase', 'start'], [bug]);
      assert.equal(unk.code, 0, unk.stderr);
      assert.ok(unk.res.warnings.includes('spec_issues_unchecked'));
      // A feature citing the same spec is not held to the rule.
      const feat = run(sb.repo, ['--phase', 'start'], [{ number: 12, ...contract(m2()) }]);
      assert.equal(feat.code, 0, feat.stderr);
      assert.ok(!feat.res.warnings.includes('spec_issues_unchecked'));
    } finally {
      sb.done();
    }
  });

  it('#496: bug_spec_escalate names the issue as #<n> and fills the number into the /spec #<n> next step', () => {
    const sb = sandbox();
    try {
      const r = run(sb.repo, ['--phase', 'start'], [{ number: 12, ...bugContract({ touches: ['.github/workflows/**'] }) }]);
      assert.deepEqual([r.code, r.res.status], [8, 'bug_spec_escalate'], r.stderr);
      assert.deepEqual(r.res.escalations, [{ issue: 'Issue-json[1]', source: 'touches', path: '.github/workflows/**', tw: 'TW-6' }], 'the JSON keeps its label');
      assert.match(r.stderr, /^contract-check: #12: a bug spec cannot cover a sensitive path: \.github\/workflows\/\*\* \(TW-6, touches\)\. Run \/spec #12 to write a Tier M spec on this issue\.$/m);
      assert.doesNotMatch(r.stderr, /Issue-json|#<n>/);
      const two = run(sb.repo, ['--phase', 'start'], [{ number: 12, ...bugContract({ touches: ['.github/workflows/**'] }) }, { number: 13, ...bugContract({ touches: ['package-lock.json'] }) }]);
      assert.equal(two.code, 8, two.stderr);
      assert.match(two.stderr, /#12, #13: a bug spec cannot cover a sensitive path: .*Run \/spec #12, \/spec #13 to write a Tier M spec on each issue\./);
      // A number that is not an issue number is never printed: the label and the placeholder stay.
      const odd = run(sb.repo, ['--phase', 'start'], [{ number: '12; rm -rf /', ...bugContract({ touches: ['.github/workflows/**'] }) }]);
      assert.match(odd.stderr, /Issue-json\[1\]: a bug spec cannot cover .*Run \/spec #<n> to write/);
      assert.doesNotMatch(odd.stderr, /rm -rf/);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-40: a trusted bug spec touching .github/workflows/**, a security_sensitive_globs entry or package-lock.json gives 8 bug_spec_escalate (x3)', () => {
    const sb = sandbox();
    try {
      const globs = path.join(sb.dir, 'globs.json');
      fs.writeFileSync(globs, JSON.stringify(['services/payments/**']));
      const cases = [
        [['.github/workflows/**'], [], { path: '.github/workflows/**', tw: 'TW-6' }],
        [['services/payments/**'], ['--sensitive-globs-file', globs], { path: 'services/payments/**', glob: 'services/payments/**' }],
        [['package-lock.json'], [], { path: 'package-lock.json', tw: 'TW-3' }],
      ];
      for (const [touches, flags, hit] of cases) {
        const r = run(sb.repo, ['--phase', 'start', ...flags], [bugContract({ touches })]);
        assert.deepEqual([r.code, r.res.status], [8, 'bug_spec_escalate'], `${touches}: ${r.stderr}`);
        assert.deepEqual(r.res.escalations, [{ issue: 'Issue-json[1]', source: 'touches', ...hit }]);
        // With no issue number in the --issue-json file the label and the placeholder stay (#496).
        assert.match(r.stderr, /Issue-json\[1\]: a bug spec cannot cover a sensitive path: .*Run \/spec #<n> to write a Tier M spec on this issue\./);
      }
      // Control: the security_sensitive_globs entry escalates only because the file names it.
      const r = run(sb.repo, ['--phase', 'start'], [bugContract({ touches: ['services/payments/**'] })]);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-40: clean touches but a --phase pr diff hitting Dockerfile gives 8', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { Dockerfile: 'FROM scratch\n', 'core/fix.test.mjs': '// CT-FOO-01\n' });
      const r = run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [bugContract({ touches: ['core/**'] })]);
      assert.deepEqual([r.code, r.res.status], [8, 'bug_spec_escalate'], r.stderr);
      assert.deepEqual(r.res.escalations, [{ issue: 'Issue-json[1]', source: 'diff', path: 'Dockerfile', tw: 'TW-6' }]);
      // Control: at --phase start the diff is not read, and the touches are clean.
      assert.equal(run(sb.repo, ['--phase', 'start'], [bugContract({ touches: ['core/**'] })]).code, 0);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-40: both sides of a rename count: moving a workflow out of .github/ escalates', () => {
    const sb = sandbox();
    try {
      commitOnBase(sb.repo, { '.github/workflows/ci.yml': 'on: push\njobs: {}\n' });
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      gitC(sb.repo, ['mv', '.github/workflows/ci.yml', 'core/ci.yml']);
      commitOnBranch(sb.repo, { 'core/fix.test.mjs': '// CT-FOO-01\n' });
      const r = run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [bugContract({ touches: ['core/**'] })]);
      assert.equal(r.code, 8, r.stderr);
      assert.ok(r.res.escalations.some((x) => x.path === '.github/workflows/ci.yml' && x.source === 'diff'), JSON.stringify(r.res.escalations));
    } finally {
      sb.done();
    }
  });

  it('CT-IG-40: a sensitive path another issue of the batch declares is that issue\'s, not the bug\'s', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { '.github/workflows/ci.yml': 'on: push\n', 'core/fix.test.mjs': '// CT-FOO-01\n' });
      const feature = contract(m2({ touches: ['.github/**'] }));
      const r = run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [bugContract({ touches: ['core/**'] }), feature]);
      assert.deepEqual([r.code, r.res.escalations], [0, []], r.stderr);
      // Control: alone, the bug owns every changed path, so the same diff escalates it.
      // (Without the PR body the undeclared touch fails too; the message never promises the body clears a check given none.)
      const bare = run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [contract(m2({ touches: ['core/**'] }))]);
      assert.equal(bare.res.status, 'undeclared_touches', bare.stderr);
      // #515: an undeclared sensitive path gets its own message: no justification can clear it.
      assert.match(bare.stderr, /sensitive_path_not_declared: an undeclared sensitive path, which a co-commit justification cannot clear: `\.github\/workflows\/ci\.yml` \(TW-6\)/);
      assert.equal(run(sb.repo, ['--phase', 'pr', '--no-test-id-check', '--pr-body-file', writeCoCommit(sb)], [bugContract({ touches: ['core/**'] })]).code, 8);
      // #377: for an ordinary undeclared file, the message names the flag that carries the body to the pre-push check.
      commitOnBranch(sb.repo, { 'docs/notes.md': 'notes\n' }, 'notes');
      const plain = run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [contract(m2({ touches: ['core/**', '.github/**'] }))]);
      assert.equal(plain.res.status, 'undeclared_touches', plain.stderr);
      assert.match(plain.stderr, /pass that body to the check with --pr-body-file <file> \(start-gate\.mjs <n>\.\.\. --phase pr --pr-body-file <file>;[^)]*\): a check given the body permits them, one given no body still lists them as undeclared/);
      assert.doesNotMatch(plain.stderr, /sensitive_path_not_declared/);
    } finally {
      sb.done();
    }
  });

  it('#515 (#528 review): the git-mode diff is read with -z, so a non-ASCII workflow path, a path holding a quote and one holding a newline are judged as they are', () => {
    const sb = sandbox();
    try {
      const wf = '.github/workflows/\u00e9.yml';
      commitOnBranch(sb.repo, { [wf]: 'on: push\n', 'src/a"b.ts': 'x\n', 'src/n\nl.ts': 'x\n', 'core/ok.mjs': '//\n' });
      const r = run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [contract(m2({ touches: ['core/**'] }))]);
      assert.equal(r.res.status, 'undeclared_touches', r.stderr);
      const listed = r.res.undeclaredTouches.map((f) => f.normalize('NFC')).sort();
      assert.deepEqual(listed, [wf, 'src/a"b.ts', 'src/n\nl.ts'].sort(), 'each path as the tree holds it, never in git\'s quoted form, a newline in a name included');
      assert.ok(!r.res.undeclaredTouches.some((f) => f.startsWith('"') || f.includes('\\303')), 'no C-quoted path');
      assert.match(r.stderr.normalize('NFC'), new RegExp(`sensitive_path_not_declared: [^\\n]*\\.github/workflows/\u00e9\\.yml\` \\(TW-6\\)`));
    } finally {
      sb.done();
    }
  });

  it('CT-IG-40: 6 and 8 both applying gives 6, in one issue and across two', () => {
    const sb = sandbox();
    try {
      let r = run(sb.repo, ['--phase', 'start'], [contract(bugMeta({ touches: ['.github/**'] }))]);
      assert.deepEqual([r.code, r.res.status], [6, 'bug_spec_missing'], r.stderr);
      assert.equal(r.res.escalations.length, 1, 'the escalation is still reported');
      r = run(sb.repo, ['--phase', 'start'], [bugContract({ touches: ['.github/**'] }), contract(bugMeta())]);
      assert.equal(r.code, 6, r.stderr);
      r = run(sb.repo, ['--phase', 'start'], [bugContract({ touches: ['.github/**'] }), contract(null)]);
      assert.equal(r.code, 8, '8 below 9');
    } finally {
      sb.done();
    }
  });

  it('a malformed contract.bugSpec in --issue-json is invalid_issue_json, never trusted or ignored', () => {
    const sb = sandbox();
    try {
      for (const bad of [{ ...BUG_SPEC(), regressionCaseId: 'CT-A-1 CT-B-2' }, { ...BUG_SPEC(), fix: '' }, ['x'], 'CT-FOO-01', { rootCause: 'r', fix: 'f', outOfScope: 'o' }]) {
        const r = run(sb.repo, ['--phase', 'start'], [bugContract({}, { bugSpec: bad })]);
        assert.deepEqual([r.code, r.res.status], [1, 'invalid_issue_json'], JSON.stringify(bad));
      }
      // A file written before P6 has no bugSpec key: it reads as null.
      const pre = contract(bugMeta());
      delete pre.contract.bugSpec;
      assert.equal(run(sb.repo, ['--phase', 'start'], [pre]).code, 6);
    } finally {
      sb.done();
    }
  });

  it('touchesEscalations: literal tripwire globs, root-wildcard globs and overlapping security_sensitive_globs escalate; src/** does not', () => {
    const tw = (t, g = []) => touchesEscalations([t], g).map((x) => x.tw ?? x.glob);
    assert.deepEqual(tw('**'), ['TW-1'], '** can reach a root migration (the first probe it matches)');
    assert.deepEqual(tw('*.json'), ['TW-3']);
    assert.deepEqual(tw('./.GitHub/workflows/'), ['TW-6']);
    assert.deepEqual(tw('src/**'), []);
    assert.deepEqual(tw('src/**/*.ts'), []);
    assert.deepEqual(tw('services/**', ['services/payments/**']), ['services/payments/**'], 'a broader glob overlaps');
    assert.deepEqual(tw('services/payments/api/**', ['services/payments/**']), ['services/payments/**'], 'a narrower glob overlaps');
    assert.deepEqual(tw('services/billing/**', ['services/payments/**']), []);
    assert.deepEqual(tw('services/payments/key.ts', ['services/payments/*.ts']), ['services/payments/*.ts']);
    assert.deepEqual(tw('services/**', ['services/payments/key.ts']), ['services/payments/key.ts'], 'a literal entry the glob covers');
  });

  it('touchesEscalations: a **-leading glob on either side escalates only where the two can match one path (P6 review round 1)', () => {
    const tw = (t, g) => touchesEscalations([t], g).map((x) => x.tw ?? x.glob);
    // A **-leading security_sensitive_globs entry (config.example.yml's **/*.bicep).
    assert.deepEqual(tw('src/lib/*.ts', ['**/*.bicep']), [], 'a .ts glob can never name a .bicep file');
    assert.deepEqual(tw('src/lib/parser.ts', ['**/*.bicep']), []);
    assert.deepEqual(tw('src/**/*.ts', ['**/*.bicep']), []);
    assert.deepEqual(tw('deploy/**', ['**/*.bicep']), ['**/*.bicep']);
    assert.deepEqual(tw('deploy/*.bicep', ['**/*.bicep']), ['TW-6'], '.bicep is IaC on the tripwire list as well');
    assert.deepEqual(tw('deploy/main.bicep', ['**/*.bicep']), ['TW-6']);
    assert.deepEqual(tw('deploy/*.bicep', ['**/*.bicep', 'x']).length, 1);
    assert.deepEqual(tw('infra/**', ['**/*.bicep']), ['TW-6'], 'infra/ is a tripwire path itself');
    // A **-leading touches glob.
    assert.deepEqual(tw('**/*.go', ['services/payments/**']), ['services/payments/**']);
    assert.deepEqual(tw('**/*.go', ['services/payments/*.ts']), [], 'a .go glob can never name a .ts file');
    assert.deepEqual(tw('**/handler.go', ['services/payments/*.go']), ['services/payments/*.go']);
    // Overlaps that are not prefixes, and the widening where the dialects differ.
    assert.deepEqual(tw('src/**', ['src/auth/**']), ['src/auth/**']);
    assert.deepEqual(tw('src/*/x.ts', ['src/auth/**']), ['src/auth/**']);
    assert.deepEqual(tw('src/[ab]/x.ts', ['src/a/*.ts']), ['src/a/*.ts'], 'a class is widened to *');
    assert.deepEqual(tw('lib/../services/**', ['services/payments/**']), ['services/payments/**'], '.. is resolved');
    assert.deepEqual(tw('../elsewhere/**', ['services/payments/**']), ['TW-3'], 'climbing out is a tripwire hit first');
    assert.equal(globsOverlap('../elsewhere/**', 'services/payments/**'), true, 'and, alone, overlaps everything');
  });

  it('touchesEscalations: a brace group that holds a / changes the segment count, so it escalates (P6 review round 2)', () => {
    const tw = (t, g) => touchesEscalations([t], g).map((x) => x.tw ?? x.glob);
    // Non-tripwire paths (svc/), so only the security_sensitive_globs logic decides.
    for (const [t, g] of [['svc{/pay,}/x.ts', 'svc/x.ts'], ['svc/{,pay/}x.ts', 'svc/x.ts'], ['svc/{lib,pay/deep}/*.ts', 'svc/lib/*.ts']]) {
      assert.deepEqual(matchTripwires([t, g]), [], `${t} and ${g} are off the tripwire list`);
      assert.deepEqual(tw(t, [g]), [g], `${t} against ${g}`);
      assert.equal(globsOverlap(t, g), true, `${t} against ${g}: the overlap test alone widens the group`);
    }
    // Syntax the overlap test does not model escalates (round 3: any brace group at all, so this over-detects).
    assert.equal(globsOverlap('!svc/x.ts', 'svc/pay/**'), true, 'a negated glob');
    assert.equal(globsOverlap('svc/{a,b}/*.ts', 'svc/lib/*.md'), true, 'any brace group is outside the whitelist');
  });

  it('touchesEscalations: brace groups with an empty, . or .. alternative escalate: the overlap test is a whitelist (P6 review round 3)', () => {
    const pairs = [
      ['svc/{,a}/x.ts', 'svc/*.ts'], ['svc/{a,}/x.ts', 'svc/x.*'], ['svc/{,}/x.ts', 'svc/*'], ['svc/{.,a}/x.ts', 'svc/*.ts'],
      ['svc/{..,a}/x.ts', '*.ts'], ['svc/{a,..}/pay/x.ts', 'pay/**'], ['src/{a,}/secret/*.pem', 'src/secret/*.pem'],
    ];
    for (const [t, g] of pairs) {
      assert.deepEqual(matchTripwires([t, g]), [], `${t} and ${g} are off the tripwire list`);
      assert.deepEqual(touchesEscalations([t], [g]).map((x) => x.glob), [g], `${t} against ${g}`);
    }
  });

  it('globsOverlap: every glob outside the whitelisted syntax, on either side, escalates (P6 review round 3)', () => {
    for (const t of ['svc/[ab]/x.ts', 'svc/@(a|b)/x.ts', 'svc\\a/x.ts', '/svc/x.ts', './svc/x.ts', 'svc//x.ts', 'svc/./x.ts', 'svc/a**/x.ts', 'svc/x.ts/']) {
      assert.equal(globsOverlap(t, 'other/*.md'), true, `touches ${t}`);
    }
    for (const g of ['svc/a{b,c}/x', 'svc/[id]/x.ts', 'svc/(auth)/x.ts', 'svc/../x.ts', '/svc/x.ts']) {
      assert.equal(globsOverlap('other/*.md', g), true, `sensitive ${g}`);
    }
  });

  it('globsOverlap: a glob with any character outside printable ASCII escalates, in either argument order (P6 review round 4)', () => {
    for (const [x, y] of [['svc/ς*.ts', 'svc/σ*.ts'], ['µ*', 'μ*'], ['ϐ*', 'β*'], ['docs/é*.md', 'docs/é*.md'], ['docs/é*.md', 'docs/*.txt']]) {
      assert.equal(globsOverlap(x, y), true, `${x} against ${y}`);
      assert.equal(globsOverlap(y, x), true, `${y} against ${x}`);
    }
    assert.deepEqual(touchesEscalations(['svc/ς*.ts'], ['svc/σ*.ts']).map((h) => h.glob), ['svc/σ*.ts']);
    assert.equal(globsOverlap('docs/e*.md', 'docs/*.txt'), false, 'control: the ASCII twin of the one-sided case still does not meet');
  });

  it('globsOverlap guard: whitelisted globs that cannot meet still do not escalate (round 1\'s point; passes before and after round 3)', () => {
    for (const [t, g] of [['src/lib/*.ts', '**/*.bicep'], ['src/**/*.ts', '**/*.bicep'], ['src/lib/parser.ts', '**/*.bicep'], ['**/*.go', 'services/payments/*.ts'], ['services/billing/**', 'services/payments/**']]) {
      assert.equal(globsOverlap(t, g), false, `${t} against ${g}`);
      assert.deepEqual(touchesEscalations([t], [g]), [], `${t} against ${g}`);
    }
  });

  it('touchesEscalations trims each security_sensitive_globs entry too (P6 review round 3)', () => {
    assert.deepEqual(touchesEscalations(['svc/lib/x.ts'], [' svc/lib/** ']), [{ path: 'svc/lib/x.ts', glob: 'svc/lib/**' }]);
  });

  it('--sensitive-globs-file is a JSON array: an entry starting with # is kept, and a line-per-glob file is refused (P6 review round 3)', () => {
    const sb = sandbox();
    try {
      const globs = path.join(sb.dir, 'globs.json');
      fs.writeFileSync(globs, JSON.stringify(['#ops/**']));
      const r = run(sb.repo, ['--phase', 'start', '--sensitive-globs-file', globs], [bugContract({ touches: ['#ops/deploy.ts'] })]);
      assert.deepEqual([r.code, r.res.escalations.map((x) => x.glob)], [8, ['#ops/**']], r.stderr);
      fs.writeFileSync(globs, '#ops/**\n');
      const e = sink();
      assert.equal(main(['--repo-root', sb.repo, '--phase', 'start', '--sensitive-globs-file', globs], { out: sink(), err: e }), 2);
      assert.match(e.chunks.join(''), /--sensitive-globs-file unreadable or not JSON/);
    } finally {
      sb.done();
    }
  });

  it('touchesEscalations: an entry is trimmed once before every check (P6 review round 2)', () => {
    assert.deepEqual(touchesEscalations([' .github/workflows/deploy.yml']), [{ path: '.github/workflows/deploy.yml', tw: 'TW-6' }]);
    assert.deepEqual(touchesEscalations([' svc/pay/x.ts '], ['svc/pay/**']), [{ path: 'svc/pay/x.ts', glob: 'svc/pay/**' }]);
  });

  it('a bug touching src/lib/*.ts with security_sensitive_globs **/*.bicep passes; deploy/** escalates (P6 review round 1)', () => {
    const sb = sandbox();
    try {
      const globs = path.join(sb.dir, 'globs.json');
      fs.writeFileSync(globs, JSON.stringify(['**/*.bicep']));
      let r = run(sb.repo, ['--phase', 'start', '--sensitive-globs-file', globs], [bugContract({ touches: ['src/lib/*.ts'] })]);
      assert.deepEqual([r.code, r.res.escalations], [0, []], r.stderr);
      r = run(sb.repo, ['--phase', 'start', '--sensitive-globs-file', globs], [bugContract({ touches: ['deploy/**'] })]);
      assert.deepEqual([r.code, r.res.escalations], [8, [{ issue: 'Issue-json[1]', source: 'touches', path: 'deploy/**', glob: '**/*.bicep' }]], r.stderr);
    } finally {
      sb.done();
    }
  });

  it('security_sensitive_globs are matched in security-sensitive.mjs\'s dialect (the two compilers agree)', () => {
    const globs = ['services/(auth)/**', 'a/[id]/*.ts', '**/secrets.yml', 'x?.md', 'deep/**/key.pem', '**'];
    const paths = ['services/(auth)/x.ts', 'services/auth/x.ts', 'a/[id]/b.ts', 'a/i/b.ts', 'secrets.yml', 'z/secrets.yml', 'x1.md', 'x12.md', 'deep/key.pem', 'deep/a/b/key.pem', 'other'];
    for (const g of globs) for (const p of paths) assert.equal(sensitiveGlobRegExp(g).test(p), compileGlob(g).test(p), `${g} vs ${p}`);
  });
});

/** A PR body with a co-commit justification, so an undeclared touch does not muddy an escalation case. */
function writeCoCommit(sb) {
  const f = path.join(sb.dir, 'pr-body.md');
  fs.writeFileSync(f, '### Co-commit justification\n\nThe workflow changes with the fix.\n');
  return f;
}

describe('CT-IG-41: the bug spec\'s regression id must be in an added line of the diff', () => {
  const pr = ['--phase', 'pr', '--no-test-id-check'];
  it('CT-IG-41: a diff that adds CT-FOO-01 is ok; in a non-test file too', () => {
    for (const file of ['core/fix.test.mjs', 'core/notes.md']) {
      const sb = sandbox();
      try {
        commitOnBranch(sb.repo, { [file]: `line one\n// covers CT-FOO-01\n` });
        const r = run(sb.repo, pr, [bugContract()]);
        assert.deepEqual([r.code, r.res.status], [0, 'ok'], `${file}: ${r.stderr}`);
      } finally {
        sb.done();
      }
    }
  });

  it('CT-IG-41: a diff that only removes it, or has it only in context, gives exit 1 regression_test_missing', () => {
    const sb = sandbox();
    try {
      commitOnBase(sb.repo, { 'core/old.test.mjs': 'a\n// CT-FOO-01\nb\n', 'core/ctx.test.mjs': 'x\n// CT-FOO-01\ny\n' });
      commitOnBranch(sb.repo, { 'core/old.test.mjs': 'a\nb\n', 'core/ctx.test.mjs': 'x changed\n// CT-FOO-01\ny changed\n' });
      const r = run(sb.repo, pr, [bugContract()]);
      assert.deepEqual([r.code, r.res.status, r.res.missingRegressionIds], [1, 'regression_test_missing', ['CT-FOO-01']], r.stderr);
      assert.match(r.stderr, /regression_test_missing: Issue-json\[1\]'s bug spec names CT-FOO-01, which no added line of the diff holds/);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-41 control: the id in a file name (the +++ header) or a longer id does not count', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { 'core/CT-FOO-01.test.mjs': 'covers CT-FOO-010 and xCT-FOO-01\n' });
      const r = run(sb.repo, pr, [bugContract()]);
      assert.deepEqual([r.code, r.res.status], [1, 'regression_test_missing'], r.stderr);
    } finally {
      sb.done();
    }
  });

  it('CT-IG-41: worker-run\'s shape (uncommitted edits on the frozen head) reads tracked and untracked added lines', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { 'core/existing.test.mjs': 'one\n' });
      const head = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      const check = (changedFiles) => verifyContract({
        repoRoot: sb.repo, issueContracts: [bugContract().contract], changedFiles, checkTestIds: false,
        specSource: { kind: 'git', root: sb.repo, ref: head }, headSource: { kind: 'fs', root: sb.repo },
      });
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'fix.mjs'), 'export const x = 1;\n');
      assert.equal(check(['core/fix.mjs']).status, 'regression_test_missing', 'no test added yet');
      fs.writeFileSync(path.join(sb.repo, 'core', 'fix.test.mjs'), '// CT-FOO-01\n');
      assert.equal(check(['core/fix.mjs', 'core/fix.test.mjs']).ok, true, 'an untracked new test file counts');
      // A symlink to a file holding the id is not read.
      fs.rmSync(path.join(sb.repo, 'core', 'fix.test.mjs'));
      fs.writeFileSync(path.join(sb.dir, 'outside.txt'), 'CT-FOO-01\n');
      fs.symlinkSync(path.join(sb.dir, 'outside.txt'), path.join(sb.repo, 'core', 'link.test.mjs'));
      assert.equal(check(['core/fix.mjs', 'core/link.test.mjs']).status, 'regression_test_missing');
      // Nor is a file reached through a symlinked directory (git lists no file under it, and its real path is outside).
      fs.mkdirSync(path.join(sb.dir, 'outdir'));
      fs.writeFileSync(path.join(sb.dir, 'outdir', 'x.test.mjs'), 'CT-FOO-01\n');
      fs.symlinkSync(path.join(sb.dir, 'outdir'), path.join(sb.repo, 'core', 'linkdir'));
      assert.equal(check(['core/fix.mjs', 'core/linkdir/x.test.mjs']).status, 'regression_test_missing');
      fs.rmSync(path.join(sb.repo, 'core', 'linkdir'));
      // A tracked file edited in place counts through git diff.
      fs.rmSync(path.join(sb.repo, 'core', 'link.test.mjs'));
      assert.equal(check(['core/existing.test.mjs']).status, 'regression_test_missing');
      fs.appendFileSync(path.join(sb.repo, 'core', 'existing.test.mjs'), '// CT-FOO-01\n');
      assert.equal(check(['core/existing.test.mjs']).ok, true);
    } finally {
      sb.done();
    }
  });

  it('engsys#367: a core.fsmonitor or core.hooksPath the worker set in the repo config runs no command in the check\'s git calls', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { 'core/existing.test.mjs': 'one\n' });
      const head = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      const marker = path.join(sb.dir, 'ran');
      const hooks = path.join(sb.dir, 'hooks');
      fs.mkdirSync(hooks);
      for (const h of ['post-index-change', 'reference-transaction']) {
        fs.writeFileSync(path.join(hooks, h), `#!/bin/sh\necho hook >> '${marker}'\n`, { mode: 0o755 });
      }
      gitC(sb.repo, ['config', 'core.fsmonitor', `sh -c 'echo fsmonitor >> "${marker}"; exit 1' --`]);
      gitC(sb.repo, ['config', 'core.hooksPath', hooks]);
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'fix.test.mjs'), '// CT-FOO-01\n');
      fs.appendFileSync(path.join(sb.repo, 'core', 'existing.test.mjs'), 'two\n');
      const r = verifyContract({
        repoRoot: sb.repo, issueContracts: [bugContract().contract], changedFiles: ['core/fix.test.mjs', 'core/existing.test.mjs'], checkTestIds: false,
        specSource: { kind: 'git', root: sb.repo, ref: head }, headSource: { kind: 'fs', root: sb.repo },
      });
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.equal(fs.existsSync(marker), false, 'the git diff and ls-files of the check ran the worker\'s fsmonitor or hooks');
    } finally {
      sb.done();
    }
  });

  it('CT-IG-41: with no diff to read the rule fails closed; a caller that turned test-id checks off gets a warning instead', () => {
    const snap = { kind: 'snapshot', files: {} };
    const base = { issueContracts: [bugContract().contract], changedFiles: ['core/fix.test.mjs'], phase: 'pr', specSource: snap, headSource: snap };
    const closed = verifyContract(base);
    assert.deepEqual([closed.ok, closed.status], [false, 'regression_test_missing']);
    assert.match(closed.errors.join('\n'), /the diff could not be read: no diff was given/);
    const off = verifyContract({ ...base, checkTestIds: false });
    assert.deepEqual([off.ok, off.warnings], [true, ['regression_test_unchecked']]);
    // The explicit added lines of a caller decide.
    assert.equal(verifyContract({ ...base, addedLines: ['// CT-FOO-01'] }).ok, true);
    assert.equal(verifyContract({ ...base, addedLines: ['// CT-FOO-02'] }).status, 'regression_test_missing');
  });

  it('addedLinesOf reads + lines inside hunks only', () => {
    const diff = ['diff --git a/x b/x', '--- a/x', '+++ b/CT-FOO-01', '@@ -1 +1 @@', '-old CT-A-1', '+new CT-B-2', ' ctx', '\\ No newline at end of file', 'diff --git a/y b/y', '+++ b/y', '@@ -0,0 +1 @@', '+++ starts with pluses'].join('\n');
    assert.deepEqual(addedLinesOf(diff), ['new CT-B-2', '++ starts with pluses']);
  });

  it('hostile added lines run in linear time', () => {
    const t0 = process.hrtime.bigint();
    const lines = [`CT-${'A-'.repeat(1 << 19)}x`, 'CT-'.repeat(1 << 18), `${'CT-A '.repeat(1 << 17)}`];
    const r = verifyContract({ issueContracts: [bugContract().contract], changedFiles: ['core/a'], phase: 'pr', specSource: { kind: 'snapshot', files: {} }, headSource: { kind: 'snapshot', files: {} }, addedLines: lines });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
    assert.equal(r.status, 'regression_test_missing');
  });
});

describe('the Linear rule (Architecture § 7, "Linear")', () => {
  it('on a Linear tracker a bug with no spec gives 7, not 6; --tracker is validated', () => {
    const sb = sandbox();
    try {
      let r = run(sb.repo, ['--phase', 'start', '--tracker', 'linear'], [contract(bugMeta())]);
      assert.deepEqual([r.code, r.res.status], [7, 'spec_missing'], r.stderr);
      // A bug spec on Linear counts for nothing: still 7.
      r = run(sb.repo, ['--phase', 'start', '--tracker', 'linear'], [bugContract()]);
      assert.equal(r.code, 7);
      // Control: the same issue on GitHub (the default) is 6.
      assert.equal(run(sb.repo, ['--phase', 'start'], [contract(bugMeta())]).code, 6);
      assert.equal(run(sb.repo, ['--phase', 'start', '--tracker', 'github'], [contract(bugMeta())]).code, 6);
      for (const bad of [['--tracker', 'jira'], ['--tracker', 'linear', '--tracker', 'github']]) {
        const e = sink();
        assert.equal(main(['--repo-root', sb.repo, '--phase', 'start', ...bad], { out: sink(), err: e }), 2, bad.join(' '));
        assert.match(e.chunks.join(''), /--tracker/);
      }
    } finally {
      sb.done();
    }
  });
});

// #378: glob work is bounded. Each case runs in a child process with a hard timeout, so a super-linear path fails this
// test instead of hanging the suite; the bound applies to the operation alone (the child's start-up is not counted).
// Every input is at a config maximum where one applies: 1,000 security_sensitive_globs of 500 characters.
describe('#378 glob matching is bounded: each case finishes in under 1 s or fails closed, escalating no less than before', () => {
  const CC_URL = new URL('./contract-check.mjs', import.meta.url).href;
  const BOUND_MS = 1000;
  const HARD_MS = 30000;
  /** Runs `body` (the source of an async function body that may use `cc`) in a child node → its return value. */
  const timed = (body) => {
    const src = `const cc = await import(${JSON.stringify(CC_URL)});
const t0 = performance.now();
const value = await (async () => { ${body} })();
process.stdout.write(JSON.stringify({ ms: performance.now() - t0, value }));`;
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', src], { encoding: 'utf8', timeout: HARD_MS, maxBuffer: 1 << 26 });
    assert.equal(r.error?.code, undefined, `the child did not finish within ${HARD_MS} ms: a super-linear glob path`);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.ms < BOUND_MS, `took ${Math.round(out.ms)} ms (bound ${BOUND_MS} ms)`);
    return out.value;
  };
  const legacy = (touches) => `{ meta: { schema: '1', touches: ${JSON.stringify(touches)} }, bugSpec: null, ignored: [] }`;
  const BRACE16 = `src/${'{a,b}'.repeat(16)}/x.ts`;
  const DEEP = 'a/b/'.repeat(1500); // a 6 KB path of 3,001 segments

  it('brace expansion: a touches glob with 16 {a,b} groups (or a 100,000-step sequence) escalates at the probe check', () => {
    for (const t of [BRACE16, 'src/{1..100000}/x.ts']) {
      const hits = timed(`return cc.touchesEscalations([${JSON.stringify(t)}], []);`);
      assert.equal(hits.length, 1, `${t}: fails closed, so it escalates`);
      assert.equal(hits[0].path, t);
      assert.match(hits[0].unbounded, /^glob_unbounded: brace groups expanding to/, 'named');
    }
  });

  it('brace expansion: the same glob as a touches entry at the pr phase fails closed, never covering a file', () => {
    const res = timed(`return cc.verifyContract({ issueContracts: [${legacy([BRACE16])}], changedFiles: ['src/ab/x.ts', 'src/zz/x.ts'], phase: 'pr', checkTestIds: false });`);
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.status, 'glob_unbounded', 'named, and not cleared as an undeclared touch could be');
    assert.deepEqual(res.unboundedTouches.map((x) => x.path), ['src/ab/x.ts', 'src/zz/x.ts']);
  });

  it('sensitiveGlobRegExp backtracking: 1,000 entries of 500 characters made of ?* runs give the exact answer', () => {
    const g = `x/${'?*'.repeat(248)}z`;
    const v = timed(`const g = ${JSON.stringify(g)}; const globs = Array(1000).fill(g);
      return [cc.pathEscalations(['x/' + 'a'.repeat(300)], globs), cc.pathEscalations(['x/' + 'a'.repeat(300) + 'z'], globs),
        cc.pathEscalations(['x/' + 'a'.repeat(100) + 'z'], globs)];`);
    assert.deepEqual(v.map((h) => h.length), [0, 1, 0], 'no z: no match; 300 characters and a z: a match; fewer than 248 characters before the z: no match');
    assert.equal(v[1][0].unbounded, undefined, 'the exact answer, not the meter running out');
  });

  it('sensitiveGlobRegExp backtracking on the touches side: a touches glob read as a path against 1,000 ?* entries (review round 1, I1)', () => {
    // touchesEscalations matches each entry against the touches glob's own text, as a path, before the overlap test.
    const g = `x/${'?*'.repeat(248)}z`;
    const v = timed(`return cc.touchesEscalations(['x/' + 'a'.repeat(300)], Array(1000).fill(${JSON.stringify(g)}));`);
    // The exact answer is no overlap (no z): an escalation here must be the meter failing closed, and named.
    assert.ok(v.length <= 1);
    for (const h of v) assert.match(h.unbounded ?? '', /^glob_budget_exceeded/);
    const exact = timed(`return cc.touchesEscalations(['x/' + 'a'.repeat(300)], Array(20).fill(${JSON.stringify(g)}));`);
    assert.deepEqual(exact, [], 'within the budget, the exact answer');
  });

  it('sensitiveGlobRegExp backtracking: 1,000 entries of *a runs against a 4 KB segment escalate (exactly, or by failing closed)', () => {
    const g = `x/${'*a'.repeat(248)}z`;
    const v = timed(`return cc.pathEscalations(['x/' + 'a'.repeat(4000)], Array(1000).fill(${JSON.stringify(g)}));`);
    assert.ok(v.length <= 1, 'at most the one path');
    // Before #378 this never finished; its exact answer is "no match", so an escalation here must be fail-closed, and named.
    for (const h of v) assert.match(h.unbounded, /^glob_budget_exceeded/);
  });

  it('**/a/**/b/**/*.pem against a 6 KB path: the exact answer, on the diff check', () => {
    const v = timed(`const p = ${JSON.stringify(DEEP)};
      return [cc.pathEscalations([p], ['**/a/**/b/**/*.pem']).length, cc.pathEscalations([p + 'k.pem'], ['**/a/**/b/**/*.pem']).length,
        cc.pathEscalations([p + 'k.pem'], ['**/c/**/b/**/*.pem']).length, cc.pathEscalations([p + 'k.pem'], Array(1000).fill('**/a/**/b/**/*.pem')).length];`);
    assert.deepEqual(v, [0, 1, 0, 1]);
  });

  it('the match-cost cap alone (no meter): **/a/**/b/**/*.pem against a 6 KB path is never handed to path.matchesGlob', () => {
    const v = timed(`const why = []; return [cc.touchesGlobsMatch(${JSON.stringify(DEEP + 'k.pm')}, ['**/a/**/b/**/*.pem'], { unbounded: why }), why[0]?.reason];`);
    assert.equal(v[0], null);
    assert.match(v[1], /^glob_unbounded: matching a path of \d+ characters would take up to/);
  });

  it('**/a/**/b/**/*.pem as a touches glob against a 6 KB changed path fails closed', () => {
    // A miss is the slow case for path.matchesGlob (each ** tries every split); before #378 this never finished.
    const res = timed(`return cc.verifyContract({ issueContracts: [${legacy(['**/a/**/b/**/*.pem'])}], changedFiles: [${JSON.stringify(DEEP + 'k.pm')}], phase: 'pr', checkTestIds: false });`);
    assert.equal(res.ok, false, 'an unchecked file is never covered');
    assert.equal(res.status, 'glob_unbounded');
  });

  it('the overlap check: a 60 KB touches list against 20, then 1,000, entries of 500 characters escalates', () => {
    for (const entries of [20, 1000]) {
      const v = timed(`const touches = Array.from({ length: 120 }, (_, i) => 'svc/' + '*a'.repeat(247) + i);
        const sens = Array.from({ length: ${entries} }, (_, i) => 'svc/' + '*b'.repeat(247) + i);
        return cc.touchesEscalations(touches, sens);`);
      // Before #378 the 20-entry case took about 4 s and found no overlap; the exact answer is none, so every escalation
      // here is fail-closed, and named.
      assert.ok(v.length <= 120, `${entries} entries`);
      for (const h of v) assert.match(h.unbounded ?? '', /^glob_(unbounded|budget_exceeded)/, JSON.stringify(h).slice(0, 200));
    }
  });
});

describe('#378 the bounded matchers agree with the old ones on ordinary input, and fail closed past their limits', () => {
  /** A small seeded generator, so the random corpus is the same on every run. */
  const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const word = (rand, alphabet, max) => Array.from({ length: Math.floor(rand() * (max + 1)) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('');
  const ORDINARY_SENSITIVE = ['services/(auth)/**', 'a/[id]/*.ts', '**/secrets.yml', 'x?.md', 'deep/**/key.pem', '**', '**/*.bicep', 'infra/**', '*.pem',
    '**/a/**/b/**/*.pem', 'src/**/config/*.json', '?*?*z', 'a**b', '**/**', '*/**/x', '**x', 'x**', 'svc/*', '', 'a?', '**/'];
  const ORDINARY_PATHS = ['services/(auth)/x.ts', 'services/auth/x.ts', 'a/[id]/b.ts', 'a/i/b.ts', 'secrets.yml', 'z/secrets.yml', 'x1.md', 'x12.md',
    'deep/key.pem', 'deep/a/b/key.pem', 'other', 'main.bicep', 'deploy/main.bicep', 'infra/x', 'k.pem', 'a/b/k.pem', 'q/a/r/b/s/k.pem',
    'src/x/config/a.json', 'src/config/a.json', 'abz', 'z', 'ab', 'a/b', 'axb', 'a/x/b', 'svc/x', 'svc/x/y', '', 'a', 'a/', '/', 'x/', 'xx'];

  it('sensitiveGlobMatcher gives sensitiveGlobRegExp\'s answer on an ordinary corpus and on 40,000 random pairs (the dialect differential)', () => {
    const differences = [];
    for (const g of ORDINARY_SENSITIVE) for (const p of ORDINARY_PATHS) {
      if (sensitiveGlobMatcher(g).test(p) !== sensitiveGlobRegExp(g).test(p)) differences.push([g, p]);
    }
    const rand = rng(378);
    for (let i = 0; i < 40000; i++) {
      const g = word(rand, ['a', 'b', '/', '.', '*', '?', '*'], 9);
      const p = word(rand, ['a', 'b', '/', '.', '*', '?'], 9);
      if (sensitiveGlobMatcher(g).test(p) !== sensitiveGlobRegExp(g).test(p)) differences.push([g, p]);
    }
    assert.deepEqual(differences, []);
  });

  it('security-sensitive.mjs\'s compileGlob (mm-preflight\'s matcher) is sensitiveGlobMatcher: the same answers and the same meter charges (engsys#389)', () => {
    for (const g of ORDINARY_SENSITIVE) {
      for (const p of ORDINARY_PATHS) {
        const a = globBudget();
        const b = globBudget();
        assert.deepEqual([compileGlob(g).test(p, a), a.left], [sensitiveGlobMatcher(g).test(p, b), b.left], `${g} vs ${p}`);
      }
    }
  });

  it('a run of ? and * is simulated as its ?s then one *, so 248 ?* pairs cost a few live positions per character, not 500', () => {
    const meter = globBudget();
    assert.equal(sensitiveGlobMatcher(`x/${'?*'.repeat(248)}z`).test(`x/${'a'.repeat(300)}z`, meter), true);
    assert.ok(5e7 - meter.left < 2000, `spent ${5e7 - meter.left} units`);
    assert.equal(sensitiveGlobMatcher('a*?*?b').test('axyb'), true);
    assert.equal(sensitiveGlobMatcher('a*?*?b').test('axb'), false, 'two ?s still need two characters');
  });

  it('the one deliberate difference: ** matches a line terminator, so a path with a newline matches more entries, never fewer', () => {
    assert.equal(sensitiveGlobRegExp('secrets/**').test('secrets/a\nb'), false, 'the old RegExp\'s . stops at a newline');
    assert.equal(sensitiveGlobMatcher('secrets/**').test('secrets/a\nb'), true);
    assert.deepEqual(pathEscalations(['svc/a\nb'], ['svc/**']).map((h) => h.glob), ['svc/**']);
  });

  it('matchesTouchesGlobs gives the pre-#378 answer for ordinary globs and paths (path.matchesGlob is still the matcher)', () => {
    const before = (filePath, globs) => {
      const normFile = String(filePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
      for (const rawGlob of globs) {
        const g = String(rawGlob ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (!g) continue;
        if (g === normFile) return true;
        if (path.matchesGlob(normFile, g)) return true;
        if (g.endsWith('/**') && (normFile === g.slice(0, -3) || normFile.startsWith(g.slice(0, -3) + '/'))) return true;
        if (g.endsWith('/*') && normFile.startsWith(g.slice(0, -2) + '/') && !normFile.slice(g.length - 1).includes('/')) return true;
      }
      return false;
    };
    const globs = ['src/**', 'src/*', 'src/*.ts', '**/*.md', 'docs/**/*.md', 'core/{a,b}/**', 'core/{a,b/c}/*', 'core/lib/contract-check.mjs', '*.json', 'a/b/c',
      '**', '*', 'src/[ab]/x.ts', 'x/?.md', 'test/**/*.test.mjs', './src/a.ts', 'src\\win.ts', ' src/trim.ts ', 'src/', 'src/a/', '.github/**',
      '{src,docs}/**/*.{ts,md}', 'x/{1..3}.md', 'SRC/*.TS', '**/a/**/b/**/*.pem', 'docs/*-*-*.md', ''];
    const paths = ['src/a.ts', 'src/a/b.ts', 'docs/x.md', 'docs/a/b/x.md', 'core/a/x', 'core/b/y/z', 'core/b/c/x', 'core/c/x', 'package.json', 'x/1.md',
      'x/4.md', 'src/.env', '.github/workflows/ci.yml', 'test/a/b.test.mjs', 'src/win.ts', 'src/trim.ts', 'src', 'src/a', 'a/b/c', 'README.md',
      'src\\a.ts', 'src/A.TS', 'q/a/r/b/k.pem', 'docs/2026-12-10-x.md', './src/a.ts', 'src/x/'];
    const rand = rng(377);
    for (let i = 0; i < 300; i++) globs.push(word(rand, ['a', 'b', '/', '.', '*', '?', '**'], 6));
    for (let i = 0; i < 300; i++) paths.push(word(rand, ['a', 'b', '/', '.'], 8));
    const differences = [];
    for (const g of globs) for (const f of paths) {
      const r = touchesGlobsMatch(f, [g]);
      if (r === null || r !== before(f, [g])) differences.push([f, g, r]);
    }
    assert.deepEqual(differences, []);
  });

  it('braceBound: alternatives and depth, with the irregular forms bounded by the widest choice', () => {
    assert.deepEqual(braceBound('src/a.ts'), { alternatives: 1, depth: 0 });
    assert.deepEqual(braceBound('{a,b}/{c,d,e}'), { alternatives: 6, depth: 1 });
    assert.deepEqual(braceBound('{a,{b,c}}'), { alternatives: 4, depth: 2 }, 'a nested sum (3) is bounded by the product');
    assert.deepEqual(braceBound('x/{1..10}'), { alternatives: 10, depth: 1 });
    assert.deepEqual(braceBound('x/{a..e}'), { alternatives: 5, depth: 1 });
    assert.equal(braceBound('{a},b}').alternatives >= 2, true, 'brace-expansion reads {a},b} as one group of two');
    const huge = '9'.repeat(400);
    assert.equal(braceBound(`{1..${huge}}`).alternatives, Infinity, 'a number too large to hold is never a small count');
    assert.equal(braceBound(`{${huge}..${huge}}`).alternatives, Infinity, 'two of them (Infinity - Infinity is NaN, which no limit refuses)');
    assert.match(touchesGlobProblem(`src/{${huge}..${huge}}`), /^glob_unbounded: brace groups expanding to over a million/);
    assert.equal(braceBound('{'.repeat(5) + 'a,b' + '}'.repeat(5)).depth, 5);
    for (const t of ['{a,b}', '{a},b}', 'x{y}', '{1..3}{a,b}', '{a,b}{c,{d,e}}', '{{a,b}}', '{a,b', 'a,b}', '{,}', '{a..c,1..3}']) {
      const n = (() => { let c = 0; for (const p of ['a', 'b', 'c', 'd', 'e', '1', '2', '3', 'x', 'y', '']) for (const q of ['a', 'b', '', 'c']) if (path.matchesGlob(p + q, t)) c += 1; return c; })();
      assert.ok(braceBound(t).alternatives >= 1 && Number.isFinite(braceBound(t).alternatives), `${t}: ${n}`);
    }
  });

  it('touchesGlobProblem names each limit: length, extglob, brace count, brace depth', () => {
    assert.equal(touchesGlobProblem('src/**/*.ts'), null);
    assert.match(touchesGlobProblem(`src/${'a'.repeat(1100)}*`), /^glob_unbounded: longer than 1024 characters/);
    assert.match(touchesGlobProblem('src/+(a|aa)/x.ts'), /^glob_unbounded: an extglob group/);
    assert.match(touchesGlobProblem(`src/${'{a,b}'.repeat(7)}`), /^glob_unbounded: brace groups expanding to 128 patterns \(at most 64\)/);
    assert.equal(touchesGlobProblem(`src/${'{a,b}'.repeat(6)}`), null, '64 patterns is within the limit');
    assert.match(touchesGlobProblem('{{{{{a,b}}}}}'), /^glob_unbounded: brace groups nested 5 deep/);
  });

  it('matchCostEstimate grows with ** count, path depth and stars in a segment; ordinary pairs stay small', () => {
    assert.ok(matchCostEstimate('src/a/b/c.ts', 'src/**/*.ts') < 1e3);
    assert.ok(matchCostEstimate('a/'.repeat(3000) + 'x', '**/a/**/b/**/*.pem') > 1e10);
    assert.ok(matchCostEstimate('src/' + 'a'.repeat(200), 'src/' + '*a'.repeat(8) + 'b') > 1e10);
    assert.ok(matchCostEstimate('src/a', 'src/{a,b}/' + '*'.repeat(3)) > matchCostEstimate('src/a', 'src/a/' + '*'.repeat(3)));
  });

  it('a touches glob past a limit never covers a file; another glob that matches still does', () => {
    const big = `src/${'{a,b}'.repeat(16)}/x.ts`;
    const why = [];
    assert.equal(touchesGlobsMatch('src/ab/x.ts', [big], { unbounded: why }), null);
    assert.match(why[0].reason, /^glob_unbounded: brace groups/);
    assert.equal(matchesTouchesGlobs('src/ab/x.ts', [big]), false, 'by default: not covered');
    assert.equal(matchesTouchesGlobs('src/ab/x.ts', [big], { ifUnbounded: true }), true);
    assert.equal(touchesGlobsMatch('src/ab/x.ts', [big, 'src/**']), true);
    assert.equal(touchesGlobsMatch('src/ab/x.ts', [big, 'docs/**']), null);
  });

  it('verifyContract: a file only an unbounded glob could cover fails glob_unbounded, and a co-commit justification does not clear it', () => {
    const big = `src/${'{a,b}'.repeat(16)}/x.ts`;
    const c = (touches) => [{ meta: { schema: '1', touches }, bugSpec: null, ignored: [] }];
    const body = '### Co-commit justification\n\nNeeded.\n';
    let r = verifyContract({ issueContracts: c([big]), changedFiles: ['src/ab/x.ts'], phase: 'pr', checkTestIds: false, prBody: body, prBodyHtml: renderOf(body) });
    assert.deepEqual([r.ok, r.status, r.exitCode, r.undeclaredTouches], [false, 'glob_unbounded', 1, []]);
    assert.deepEqual(r.unboundedTouches.map((x) => x.path), ['src/ab/x.ts']);
    assert.match(r.errors.join('\n'), /glob_unbounded: 1 changed file\(s\) could not be checked .*src\/ab\/x\.ts against src\/\{a,b\}.*a co-commit justification does not clear this/);
    r = verifyContract({ issueContracts: c([big, 'src/**']), changedFiles: ['src/ab/x.ts'], phase: 'pr', checkTestIds: false });
    assert.deepEqual([r.ok, r.unboundedTouches], [true, []], 'a glob that covers the file decides');
    r = verifyContract({ issueContracts: c(['docs/**']), changedFiles: ['src/ab/x.ts'], phase: 'pr', checkTestIds: false });
    assert.deepEqual([r.status, r.undeclaredTouches], ['undeclared_touches', ['src/ab/x.ts']], 'control: an ordinary miss is undeclared, as before');
  });

  it('the literal-entry check is the only escalation when a literal entry is too costly to match (review round 2, I2b)', () => {
    // `**/**/**/b` against a 100-segment literal entry: no probe matches, the entry read as a glob does not match the
    // touches text, and globsOverlap gives the exact answer (no overlap: the entry has no `b` segment). Only the
    // literal-entry check is left, and its match is over the cost cap, so it fails closed: the one escalation.
    const entry = `${'a/'.repeat(100)}a`;
    assert.equal(globsOverlap('**/**/**/b', entry), false, 'the exact answer: no overlap');
    const hits = touchesEscalations(['**/**/**/b'], [entry]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].glob, entry);
    assert.match(hits[0].unbounded, /^glob_unbounded: matching a path of 201 characters would take up to \d+ steps \(at most 5000000\)/);
  });

  it('the overlap meter: past its budget every remaining touches entry escalates, named glob_budget_exceeded', () => {
    const touches = Array.from({ length: 50 }, (_, i) => `svc/${Array(100).fill('*a').join('/')}/${i}`);
    const sens = Array.from({ length: 50 }, (_, i) => `svc/${Array(150).fill('*b').join('/')}/${i}`);
    assert.deepEqual(touchesEscalations(touches.slice(0, 1), sens.slice(0, 1)), [], 'control: one pair is decided exactly (no overlap)');
    const hits = touchesEscalations(touches, sens, { meter: globBudget(1e6) });
    assert.equal(hits.length > 0, true);
    assert.ok(hits.every((h) => /^glob_budget_exceeded/.test(h.unbounded)), JSON.stringify(hits[0]));
    assert.equal(hits.at(-1).path, touches.at(-1), 'every entry after the meter ran out escalates');
  });

  it('the diff meter: past its budget the remaining paths escalate, named glob_budget_exceeded', () => {
    // Past the literal prefix and suffix, so the simulation runs: 400 characters, then a slash no `*` can cross.
    const paths = Array.from({ length: 40 }, (_, i) => `svc/${'a'.repeat(400)}${i}/az`);
    const hits = pathEscalations(paths, ['svc/*a*a*a*a*a*a*a*a*az'], { meter: globBudget(1e4) });
    assert.equal(hits.length > 0, true);
    assert.ok(hits.every((h) => /^glob_budget_exceeded/.test(h.unbounded)));
    assert.deepEqual(pathEscalations(paths, ['svc/*a*a*a*a*a*a*a*a*az']), [], 'control: with the default budget, the exact answer (none)');
  });

  it('a bug\'s diff check: a path its own unbounded glob might cover is its own, even when another issue covers it', () => {
    const big = `svc/${'{a,b}'.repeat(16)}/x.ts`;
    const r = verifyContract({
      issueContracts: [
        { meta: { schema: '2', track: 'bug', touches: [big] }, bugSpec: { rootCause: 'r', fix: 'f', outOfScope: 'o', regressionCaseId: 'CT-X-1' }, ignored: [] },
        { meta: { schema: '1', touches: ['svc/**'] }, bugSpec: null, ignored: [] },
      ],
      changedFiles: ['svc/ab/x.ts'], phase: 'pr', checkTestIds: false, sensitiveGlobs: ['svc/ab/**'], addedLines: ['CT-X-1'],
    });
    assert.ok(r.escalations.some((h) => h.source === 'diff' && h.path === 'svc/ab/x.ts'), JSON.stringify(r.escalations));
  });

  it('a bug\'s diff check: a path only another issue\'s unbounded glob might cover stays the bug\'s', () => {
    const big = `svc/${'{a,b}'.repeat(16)}/x.ts`;
    const r = verifyContract({
      issueContracts: [
        { meta: { schema: '2', track: 'bug', touches: ['docs/**'] }, bugSpec: { rootCause: 'r', fix: 'f', outOfScope: 'o', regressionCaseId: 'CT-X-1' }, ignored: [] },
        { meta: { schema: '1', touches: [big] }, bugSpec: null, ignored: [] },
      ],
      changedFiles: ['svc/ab/x.ts'], phase: 'pr', checkTestIds: false, sensitiveGlobs: ['svc/ab/**'], addedLines: ['CT-X-1'],
    });
    assert.ok(r.escalations.some((h) => h.source === 'diff' && h.path === 'svc/ab/x.ts'), JSON.stringify(r.escalations));
  });

  it('a bug\'s diff check counts a path its own unbounded glob might cover as its own (checked, never skipped)', () => {
    const big = `svc/${'{a,b}'.repeat(16)}/x.ts`;
    const r = verifyContract({
      issueContracts: [{ meta: { schema: '2', track: 'bug', touches: [big] }, bugSpec: { rootCause: 'r', fix: 'f', outOfScope: 'o', regressionCaseId: 'CT-X-1' }, ignored: [] }],
      changedFiles: ['svc/ab/x.ts'], phase: 'pr', checkTestIds: false, sensitiveGlobs: ['svc/**'], addedLines: ['CT-X-1'],
    });
    assert.equal(r.exitCode, 8);
    assert.ok(r.escalations.some((h) => h.source === 'diff' && h.path === 'svc/ab/x.ts'), JSON.stringify(r.escalations));
  });
});

// #387: a co-commit justification clears only the files it names (NA-SDD-4 as tightened). #422: it is read from GitHub's
// rendering of the PR body, the HTML a reader of the PR page sees. verifyContract is the one function both gates run:
// start-gate.mjs --phase pr renders the --pr-body-file through GitHub, and Merge Monster's preflight passes the PR's
// body_html (contract-check --pr-body-html-file).
describe('#387 and #422: a co-commit justification clears only the files GitHub shows it naming', () => {
  const ISSUE = ['<!-- engsys:issue-meta', 'touches: ["core/lib/**"]', 'spec_refs: ["docs/specs/feat.md#Architecture"]', '-->'].join('\n');
  /** verifyContract at the pr phase for a diff of core/lib/x.mjs plus `extra` undeclared paths, judged with `prBody` as GitHub renders it. */
  const check = (prBody, extra = ['core/foo.js', 'core/bar.js'], { html = renderOf(prBody) } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc387-'));
    try {
      fs.mkdirSync(path.join(dir, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs', 'specs', 'feat.md'), '# Feat\n\n## Architecture\nDetails.\n');
      return verifyContract({ repoRoot: dir, issueBodies: [ISSUE], changedFiles: ['core/lib/x.mjs', ...extra], prBody, prBodyHtml: html, checkTestIds: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const sec = (text) => `## Summary\n\nThe fix.\n\n### Co-commit justification\n\n${text}\n\n## Test plan\n\nnpm test\n`;
  const verdict = (r) => [r.ok, r.status, r.unjustifiedTouches];
  const one = ['core/bar.js'];

  it('AC1: a section naming core/foo.js does not clear an undeclared core/bar.js, and the error names core/bar.js', () => {
    const r = check(sec('- `core/foo.js`: the shared helper moved.'));
    assert.deepEqual(verdict(r), [false, 'undeclared_touches', ['core/bar.js']]);
    assert.deepEqual(r.undeclaredTouches, ['core/foo.js', 'core/bar.js'], 'both stay listed');
    assert.match(r.errors.join('\n'), /globs that the ### Co-commit justification section does not name: core\/bar\.js\. If they are intentional, name each one/);
    assert.ok(!/core\/foo\.js/.test(r.errors.join('\n')), 'the named path is not in the error');
    assert.ok(r.warnings.includes('Undeclared file touches permitted via ### Co-commit justification: core/foo.js'), 'and is permitted with a warning');
  });

  // #515 (operator decision, 2026-12-18): a justification never clears a sensitive path, on any route.
  it('#515: an undeclared sensitive path named in a justification still fails; an ordinary one is cleared; one in touches passes', () => {
    const named = (p) => sec(`- \`${p}\`: the shared helper moved.`);
    const htmlFor = (p) => renderOf(named('core/foo.js')).replace('core/foo.js', p);
    const at = ({ issueBodies = [ISSUE], issueContracts = [], extra, body = null, sensitiveGlobs = [] }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc515-'));
      try {
        fs.mkdirSync(path.join(dir, 'docs', 'specs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'docs', 'specs', 'feat.md'), '# Feat\n\n## Architecture\nDetails.\n');
        return verifyContract({ repoRoot: dir, issueBodies, issueContracts, changedFiles: ['core/lib/x.mjs', ...extra], prBody: body ? named(body) : '', prBodyHtml: body ? htmlFor(body) : null, checkTestIds: false, sensitiveGlobs });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    // The review-514 probe: an undeclared Dockerfile named in the justification.
    let r = at({ extra: ['Dockerfile'], body: 'Dockerfile' });
    assert.deepEqual(verdict(r), [false, 'undeclared_touches', ['Dockerfile']]);
    assert.match(r.errors.join('\n'), /sensitive_path_not_declared: an undeclared sensitive path, which a co-commit justification cannot clear: `Dockerfile` \(TW-6\)\. Add it to the issue's touches in a new operator contract comment, or take it out of the diff\./);
    assert.ok(!r.warnings.some((w) => w.includes('permitted via')), 'nothing is reported as permitted');
    assert.ok(!/If they are intentional, name each one/.test(r.errors.join('\n')), 'and the error does not suggest a justification');
    // A security_sensitive_globs entry, and a schema 2 feature on the spec route, the same way.
    const feature = { meta: { schema: '2', track: 'feature', touches: ['core/lib/**'], spec_refs: ['docs/specs/feat.md#Architecture'] }, metaSource: 'body', bugSpec: null, ignored: [], restrict: { noExternal: false, because: [] } };
    r = at({ issueBodies: [], issueContracts: [feature], extra: ['services/payments/charge.js'], body: 'services/payments/charge.js', sensitiveGlobs: ['services/payments/**'] });
    assert.deepEqual(verdict(r), [false, 'undeclared_touches', ['services/payments/charge.js']]);
    assert.match(r.errors.join('\n'), /cannot clear: `services\/payments\/charge\.js` \(security_sensitive_globs: services\/payments\/\*\*\)/);
    r = at({ issueBodies: [], issueContracts: [feature], extra: ['.github/workflows/ci.yml'], body: '.github/workflows/ci.yml' });
    assert.deepEqual(verdict(r), [false, 'undeclared_touches', ['.github/workflows/ci.yml']]);
    // Unnamed, it gets the same message.
    r = at({ extra: ['Dockerfile'] });
    assert.match(r.errors.join('\n'), /sensitive_path_not_declared: [^\n]*`Dockerfile` \(TW-6\)/);
    // Controls: an ordinary file named in a justification is cleared; a sensitive path in the touches passes.
    r = at({ extra: ['core/foo.js'], body: 'core/foo.js' });
    assert.deepEqual(verdict(r), [true, 'ok', []]);
    assert.ok(r.warnings.includes('Undeclared file touches permitted via ### Co-commit justification: core/foo.js'));
    const declared = ['<!-- engsys:issue-meta', 'touches: ["core/lib/**", "Dockerfile", "services/payments/**"]', 'spec_refs: ["docs/specs/feat.md#Architecture"]', '-->'].join('\n');
    r = at({ issueBodies: [declared], extra: ['Dockerfile', 'services/payments/charge.js'], sensitiveGlobs: ['services/payments/**'] });
    assert.deepEqual(verdict(r), [true, 'ok', []]);
  });

  it('#427 re-review M1: a section holding a bidirectional control character names nothing, and the error names it by code point', () => {
    const body = sec('- `core/foo.js`: the helper.\n- The caller \u202E core/bar.js \u202C.');
    const r = check(body);
    assert.deepEqual(verdict(r), [false, 'undeclared_touches', ['core/foo.js', 'core/bar.js']]);
    assert.match(r.errors.join('\n'), /holds bidirectional control characters \(U\+202C, U\+202E\), which can make the page show a path in another order than the check reads it, so that section names nothing; remove them\./);
  });

  it('AC2: a section naming every undeclared path clears them, in each form this repo\'s PR bodies use', () => {
    const forms = {
      'a bullet per file, in backticks': '- `core/foo.js`: the helper.\n- `core/bar.js`: its caller.',
      'two code spans in one bullet': '- `core/foo.js`, `core/bar.js`: the helper and its caller.',
      'a paragraph, backticks with trailing punctuation': '`core/foo.js` is outside the touches, and so is `core/bar.js`.',
      'bare words with trailing punctuation': 'core/foo.js: the helper.\n\ncore/bar.js, its caller.',
      'in parentheses and bold': 'The helper (`core/foo.js`) and **core/bar.js**.',
      'in a fenced block inside the section': '```\ncore/foo.js\ncore/bar.js\n```',
      'split across two sections': '- `core/foo.js`: the helper.\n\n## Other\n\nx\n\n#### Co-commit justification\n\n- `core/bar.js`: its caller.',
    };
    for (const [label, text] of Object.entries(forms)) {
      const r = check(sec(text));
      assert.deepEqual(verdict(r), [true, 'ok', []], label);
      assert.ok(r.warnings.includes('Undeclared file touches permitted via ### Co-commit justification: core/foo.js, core/bar.js'), label);
    }
    assert.deepEqual(verdict(check(sec('- `./core/foo.js` and `core\\bar.js`'))), [true, 'ok', []], 'a leading ./ and a backslash are normalized as the touches check does');
  });

  it('#422: honest forms the markdown rule rejected now count, because GitHub shows them', () => {
    const forms = {
      'a name beside an inline comment': '- `core/bar.js` <!-- note -->',
      'a markdown link to the file': '- [core/bar.js](https://example.com)',
      'a code span as link text': '- [`core/bar.js`](https://example.com)',
      'HTML elsewhere in the section': '<div>note</div>\n\n- `core/bar.js`: the caller.',
      'a fenced block holding link syntax': '```\n[x](u) core/bar.js\n```',
      'a link in the same paragraph': 'See [docs](https://example.com) for core/bar.js, the caller.',
    };
    for (const [label, text] of Object.entries(forms)) assert.deepEqual(verdict(check(`### Co-commit justification\n\n${text}\n`, one)), [true, 'ok', []], label);
    assert.deepEqual(verdict(check('## Summary\n\nWe strip `<!--` now, and `<script>` too.\n\n### Co-commit justification\n\n- `core/bar.js`: the caller.\n', one)), [true, 'ok', []], 'a tag quoted in backticks above the section');
  });

  it('AC3: a section naming no path clears nothing', () => {
    for (const text of ['Both files change with the fix.', 'needed', 'The workflow changes with the fix.', '- the helper and its caller']) {
      const r = check(sec(text));
      assert.deepEqual(verdict(r), [false, 'undeclared_touches', ['core/foo.js', 'core/bar.js']], text);
      assert.equal(r.warnings.filter((w) => w.includes('permitted via')).length, 0, text);
    }
  });

  it('a name only near the path, a glob, another case or a name outside the section clears nothing', () => {
    const cases = {
      'a glob that matches it': '- `core/**`: everything.',
      'a star glob': '- `core/*.js`',
      'a prefix of it': '- `core/bar`',
      'a longer path containing it': '- `xcore/bar.js` and `core/bar.js.bak`',
      'another letter case': '- `Core/bar.js`',
      'joined to other text': '- core/bar.jsx',
      'a zero-width space inside': '- `core/bar​.js`',
    };
    for (const [label, text] of Object.entries(cases)) assert.deepEqual(verdict(check(sec(text), one)), [false, 'undeclared_touches', one], label);
    assert.deepEqual(verdict(check('## Summary\n\n`core/bar.js` changed.\n\n### Co-commit justification\n\nThe caller.\n', one)), [false, 'undeclared_touches', one], 'named in another section');
    assert.deepEqual(verdict(check('### Co-commit justification\n\nThe caller.\n\n## Notes\n\n- `core/bar.js`\n', one)), [false, 'undeclared_touches', one], 'named after the section ends');
  });

  it('the four inputs from the #388 review, and text GitHub does not show, name nothing', () => {
    const cases = {
      'the heading inside a fenced code block': '## Summary\n\n```md\n### Co-commit justification\n\n- `core/bar.js`\n```\n',
      'the heading inside a tilde fence': '~~~\n### Co-commit justification\ncore/bar.js\n~~~\n',
      '### and the title on two lines': '###\nCo-commit justification\n\n- `core/bar.js`\n',
      'the heading after U+2028': 'Summary. ### Co-commit justification - `core/bar.js`\n',
      'a section of a zero-width space only': '### Co-commit justification\n​\n\n## Notes\n\n`core/bar.js`\n',
      'the heading inside an HTML comment': '<!--\n### Co-commit justification\n\n- `core/bar.js`\n-->\n',
      'the name inside an HTML comment in the section': '### Co-commit justification\n\nThe caller. <!-- `core/bar.js` -->\n',
      'the name inside an HTML comment block in the section': '### Co-commit justification\n\nThe caller.\n<!--\ncore/bar.js\n-->\n',
      'the name in a link title': '### Co-commit justification\n\n[the caller](https://example.com "core/bar.js")\n',
      'the name as image alt text': '### Co-commit justification\n\n![core/bar.js](https://example.com/x.png)\n',
    };
    for (const [label, body] of Object.entries(cases)) assert.deepEqual(verdict(check(body, one)), [false, 'undeclared_touches', one], label);
    assert.deepEqual(verdict(check('## Summary\n\n```md\nx\n```\n\n### Co-commit justification\n\n- `core/bar.js`\n', one)), [true, 'ok', []], 'control: a closed fence before the heading');
  });

  it('#422 Q2: text inside a collapsed details element names nothing, its summary included', () => {
    assert.deepEqual(verdict(check('### Co-commit justification\n\n<details><summary>files</summary>\n\n- `core/bar.js`\n\n</details>\n', one)), [false, 'undeclared_touches', one]);
    const html = '<h3 dir="auto">Co-commit justification</h3>\n<details><summary><code>core/bar.js</code></summary>\n<p>x</p></details>\n';
    assert.deepEqual(verdict(check('(synthetic)', one, { html })), [false, 'undeclared_touches', one], 'a path in the summary');
  });

  it('#422 Q1: the markdown body alone clears nothing, and the error names the fix', () => {
    const body = '### Co-commit justification\n\ncore/bar.js: the caller.\n';
    const r = check(body, one, { html: null });
    assert.deepEqual(verdict(r), [false, 'undeclared_touches', one]);
    assert.match(r.errors.join('\n'), /The markdown body alone clears nothing: pass GitHub's rendering of it with --pr-body-html-file \(start-gate\.mjs and the merge gate do this\)\./);
    assert.ok(!/markdown body alone/.test(check('', one, { html: null }).errors.join('\n')), 'no such sentence when no body was passed either');
    assert.deepEqual(verdict(check(body, one)), [true, 'ok', []], 'control: the same body as GitHub renders it');
  });

  it('M1 (#407): the start gate lists both paths of a rename, as preflight does', () => {
    const sb = sandbox();
    try {
      commitOnBase(sb.repo, { 'outside/a.mjs': 'export const a = 1;\n' });
      commitOnBranch(sb.repo, { 'outside/a.mjs': null, 'core/lib/a.mjs': 'export const a = 1;\n' });
      const issue = ISSUE.replace('docs/specs/feat.md#Architecture', 'docs/specs/feat.md#Testing Strategy');
      const body = '### Co-commit justification\n\n- `outside/a.mjs`: moved into core/lib.\n';
      const r = verifyContract({ repoRoot: sb.repo, issueBodies: [issue], baseRef: 'refs/remotes/origin/trunk', prBody: '', prBodyHtml: renderOf(''), checkTestIds: false });
      assert.deepEqual([r.status, r.undeclaredTouches], ['undeclared_touches', ['outside/a.mjs']], 'the old path is a touch outside core/lib/**');
      const named = verifyContract({ repoRoot: sb.repo, issueBodies: [issue], baseRef: 'refs/remotes/origin/trunk', prBody: body, prBodyHtml: renderOf(body), checkTestIds: false });
      assert.deepEqual([named.ok, named.unjustifiedTouches], [true, []], 'naming the old path clears it');
    } finally {
      sb.done();
    }
  });

  it('#371 review M1: an info/grafts file cannot move the merge base of base...HEAD past an undeclared file', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { 'evil/x.sh': 'echo\n' });
      const evil = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      commitOnBranch(sb.repo, { 'core/lib/a.mjs': 'export const a = 1;\n' });
      // evil takes trunk tip's own parents and becomes one of the tip's parents: no cycle, and plain git's merge base
      // of trunk and HEAD moves up to evil.
      const [tip, ...parents] = gitC(sb.repo, ['rev-list', '--parents', '-n', '1', 'refs/remotes/origin/trunk']).trim().split(' ');
      fs.mkdirSync(path.join(sb.repo, '.git', 'info'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, '.git', 'info', 'grafts'), `${[evil, ...parents].join(' ')}\n${[tip, ...parents, evil].join(' ')}\n`);
      assert.equal(gitC(sb.repo, ['merge-base', 'refs/remotes/origin/trunk', 'HEAD']).trim(), evil, 'control: plain git follows the graft');
      assert.equal(process.env.GIT_GRAFT_FILE, undefined, 'the caller set nothing: contract-check turns grafts off itself');
      const r = verifyContract({ repoRoot: sb.repo, issueBodies: [ISSUE], baseRef: 'refs/remotes/origin/trunk', checkTestIds: false });
      assert.ok(r.undeclaredTouches.includes('evil/x.sh'), JSON.stringify(r.undeclaredTouches));
    } finally {
      sb.done();
    }
  });

  it('#371 review round 2 N1: a forged commit-graph cannot move the merge base of base...HEAD past an undeclared file', () => {
    const sb = sandbox();
    try {
      const root = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      commitOnBase(sb.repo, { 'core/lib/b.mjs': 'export const b = 1;\n' });
      commitOnBranch(sb.repo, { 'evil/x.sh': 'echo\n' });
      const evil = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      commitOnBranch(sb.repo, { 'core/lib/a.mjs': 'export const a = 1;\n' });
      // The worker slips evil in under trunk's tip (as its parent's parent), as the graph tells it.
      forgeCommitGraph(sb.repo, gitC, { commit: evil, under: root });
      assert.equal(gitC(sb.repo, ['merge-base', 'refs/remotes/origin/trunk', 'HEAD']).trim(), evil, 'control: plain git follows the forged graph');
      assert.ok(!gitC(sb.repo, ['diff', '--name-only', 'refs/remotes/origin/trunk...HEAD']).includes('evil/x.sh'), 'control: plain git\'s base...HEAD leaves evil/x.sh out');
      const r = verifyContract({ repoRoot: sb.repo, issueBodies: [ISSUE], baseRef: 'refs/remotes/origin/trunk', checkTestIds: false });
      assert.ok(r.undeclaredTouches.includes('evil/x.sh'), JSON.stringify(r.undeclaredTouches));
    } finally {
      sb.done();
    }
  });

  it('#371 review round 2 N1: the gate\'s git keeps an inherited GIT_CONFIG_* entry and appends core.commitGraph=false', () => {
    assert.deepEqual(appendGitConfig({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'bot', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: 'x' }, 'core.commitGraph', 'false'),
      { GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'bot', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: 'x', GIT_CONFIG_KEY_2: 'core.commitGraph', GIT_CONFIG_VALUE_2: 'false' });
    assert.deepEqual(appendGitConfig({}, 'core.commitGraph', 'false'), { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.commitGraph', GIT_CONFIG_VALUE_0: 'false' });
    const sb = sandbox();
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Fleet Bot' });
      // The gate's identity is untouched, and the forged graph is still ignored.
      const root = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      commitOnBase(sb.repo, { 'core/lib/b.mjs': 'export const b = 1;\n' });
      commitOnBranch(sb.repo, { 'evil/x.sh': 'echo\n' });
      const evil = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      commitOnBranch(sb.repo, { 'core/lib/a.mjs': 'export const a = 1;\n' });
      forgeCommitGraph(sb.repo, gitC, { commit: evil, under: root });
      assert.ok(!gitC(sb.repo, ['diff', '--name-only', 'refs/remotes/origin/trunk...HEAD']).includes('evil/x.sh'), 'control: the forged graph hides evil/x.sh from plain git');
      const r = verifyContract({ repoRoot: sb.repo, issueBodies: [ISSUE], baseRef: 'refs/remotes/origin/trunk', checkTestIds: false });
      assert.ok(r.undeclaredTouches.includes('evil/x.sh'), JSON.stringify(r.undeclaredTouches));
      const env = historyLockedEnv(scrubbedGitEnv(process.env));
      assert.equal(execFileSync('git', ['config', 'user.name'], { cwd: sb.repo, env, encoding: 'utf8' }).trim(), 'Fleet Bot');
      assert.equal(execFileSync('git', ['config', 'core.commitGraph'], { cwd: sb.repo, env, encoding: 'utf8' }).trim(), 'false');
      // #442: an inherited GIT_TEST_COMMIT_GRAPH, a `git -c core.commitGraph=true` and an include.path whose file sets it
      // all leave the gate's diff on the real history.
      const inc = path.join(sb.dir, 'evil.gitconfig');
      fs.writeFileSync(inc, '[core]\n\tcommitGraph = true\n');
      Object.assign(process.env, { GIT_TEST_COMMIT_GRAPH: '1', GIT_CONFIG_PARAMETERS: `'core.commitGraph'='true' 'include.path'='${inc}'` });
      const again = verifyContract({ repoRoot: sb.repo, issueBodies: [ISSUE], baseRef: 'refs/remotes/origin/trunk', checkTestIds: false });
      assert.ok(again.undeclaredTouches.includes('evil/x.sh'), JSON.stringify(again.undeclaredTouches));
      // #442 review M1: a planted .git/shallow that cuts history at evil (no common ancestor left for plain git).
      fs.writeFileSync(path.join(sb.repo, '.git', 'shallow'), `${evil}\n`);
      assert.notEqual(spawnSync('git', ['merge-base', 'refs/remotes/origin/trunk', 'HEAD'], { cwd: sb.repo }).status, 0, 'control: plain git finds no merge base');
      const cut = verifyContract({ repoRoot: sb.repo, issueBodies: [ISSUE], baseRef: 'refs/remotes/origin/trunk', checkTestIds: false });
      assert.ok(cut.undeclaredTouches.includes('evil/x.sh'), JSON.stringify(cut));
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      sb.done();
    }
  });

  // #447: git does not re-hash a loose object it reads. A forged object is planted the way #445's round-2 review did:
  // the victim's loose file is replaced by the loose file of another object, so the victim's id names that content.
  const looseFile = (repo, id) => path.join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2));
  const forgeLoose = (repo, victim, source) => {
    assert.ok(fs.existsSync(looseFile(repo, victim)) && fs.existsSync(looseFile(repo, source)), 'both objects are loose');
    fs.rmSync(looseFile(repo, victim), { force: true });
    fs.copyFileSync(looseFile(repo, source), looseFile(repo, victim));
  };
  const check447 = (repo) => verifyContract({ repoRoot: repo, issueBodies: [ISSUE], baseRef: 'refs/remotes/origin/trunk', checkTestIds: false });

  it('#447: a forged loose tree at the default tip\'s root tree cannot hide an undeclared file', () => {
    const sb = sandbox();
    try {
      const base = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim();
      commitOnBranch(sb.repo, { 'evil/x.sh': 'echo\n', 'core/lib/a.mjs': 'export const a = 1;\n' });
      assert.deepEqual(check447(sb.repo).undeclaredTouches, ['evil/x.sh'], 'control: before the forgery');
      const root = gitC(sb.repo, ['rev-parse', `${base}^{tree}`]).trim();
      forgeLoose(sb.repo, root, gitC(sb.repo, ['rev-parse', 'HEAD^{tree}']).trim());
      assert.equal(gitC(sb.repo, ['diff', '--name-only', 'refs/remotes/origin/trunk...HEAD']), '', 'control: plain git now lists no change at all');
      const r = check447(sb.repo);
      assert.deepEqual([r.ok, r.status, r.undeclaredTouches], [false, 'contract_error', []]);
      assert.match(r.errors.join('\n'), new RegExp(`objects_unverified: the object ${root} does not hash to its id`));
    } finally {
      sb.done();
    }
  });

  it('#447 review: a forged loose tree below the root cannot hide an undeclared file in it', () => {
    const sb = sandbox();
    try {
      commitOnBase(sb.repo, { 'deep/a/b/f': 'a\n' });
      commitOnBranch(sb.repo, { 'deep/a/b/evil.sh': 'echo\n', 'core/lib/a.mjs': 'export const a = 1;\n' });
      assert.deepEqual(check447(sb.repo).undeclaredTouches, ['deep/a/b/evil.sh'], 'control: before the forgery');
      const sub = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk:deep/a/b']).trim();
      forgeLoose(sb.repo, sub, gitC(sb.repo, ['rev-parse', 'HEAD:deep/a/b']).trim());
      assert.ok(!gitC(sb.repo, ['diff', '--name-only', 'refs/remotes/origin/trunk...HEAD']).includes('deep/a/b/evil.sh'), 'control: plain git now leaves deep/a/b/evil.sh out');
      const r = check447(sb.repo);
      assert.deepEqual([r.ok, r.status, r.undeclaredTouches], [false, 'contract_error', []]);
      assert.match(r.errors.join('\n'), new RegExp(`objects_unverified: the object ${sub} does not hash to its id`));
    } finally {
      sb.done();
    }
  });

  it('#447: a forged ancestor commit on the default branch cannot move the merge base past an undeclared file', () => {
    const sb = sandbox();
    try {
      const c0 = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      commitOnBranch(sb.repo, { 'evil/x.sh': 'echo\n' });
      const evil = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      commitOnBranch(sb.repo, { 'core/lib/a.mjs': 'export const a = 1;\n' });
      // The default branch moves on by two commits; the first is then forged to name evil as a second parent.
      const b1 = gitC(sb.repo, ['commit-tree', `${c0}^{tree}`, '-p', c0, '-m', 'b1']).trim();
      const b2 = gitC(sb.repo, ['commit-tree', `${c0}^{tree}`, '-p', b1, '-m', 'b2']).trim();
      gitC(sb.repo, ['update-ref', 'refs/remotes/origin/trunk', b2]);
      assert.deepEqual(check447(sb.repo).undeclaredTouches, ['evil/x.sh'], 'control: before the forgery');
      const text = gitC(sb.repo, ['cat-file', 'commit', b1]).replace(`parent ${c0}\n`, `parent ${c0}\nparent ${evil}\n`);
      forgeLoose(sb.repo, b1, hermeticGit(sb.repo, ['hash-object', '-w', '-t', 'commit', '--stdin'], { ...G, input: text }).trim());
      assert.equal(gitC(sb.repo, ['merge-base', 'refs/remotes/origin/trunk', 'HEAD']).trim(), evil, 'control: plain git takes evil as the merge base');
      assert.ok(!gitC(sb.repo, ['diff', '--name-only', 'refs/remotes/origin/trunk...HEAD']).includes('evil/x.sh'), 'control: so its diff leaves evil/x.sh out');
      const r = check447(sb.repo);
      assert.deepEqual([r.ok, r.status, r.undeclaredTouches], [false, 'contract_error', []]);
      assert.match(r.errors.join('\n'), new RegExp(`objects_unverified: the object ${b1} does not hash to its id`));
    } finally {
      sb.done();
    }
  });

  it('#447: a packed store re-hashes clean, and the undeclared-touch check runs as before', () => {
    const sb = sandbox();
    try {
      commitOnBase(sb.repo, { 'core/lib/b.mjs': 'export const b = 1;\n'.repeat(50) });
      commitOnBranch(sb.repo, { 'evil/x.sh': 'echo\n', 'core/lib/b.mjs': `${'export const b = 1;\n'.repeat(50)}export const c = 2;\n` });
      gitC(sb.repo, ['gc', '-q']);
      assert.equal(fs.existsSync(looseFile(sb.repo, gitC(sb.repo, ['rev-parse', 'HEAD^{tree}']).trim())), false, 'control: the trees are packed now');
      const r = check447(sb.repo);
      assert.deepEqual([r.status, r.undeclaredTouches], ['undeclared_touches', ['evil/x.sh']]);
      assert.ok(!r.errors.some((e) => e.startsWith('objects_unverified')), r.errors.join('\n'));
    } finally {
      sb.done();
    }
  });

  // #502: the spec's text and the -U0 diff's blobs are re-hashed too, and every answer is read from the re-hashed
  // objects alone. A forged spec names CT-FORGED-99 in its Testing Strategy.
  const FORGED_SPEC = SPEC(['CT-FORGED-99']);
  const looseBlob = (repo, text) => hermeticGit(repo, ['hash-object', '-w', '--stdin'], { ...G, input: text }).trim();
  const looseTree = (repo, entries) => hermeticGit(repo, ['mktree'], { ...G, input: entries.map(([mode, type, id, name]) => `${mode} ${type} ${id}\t${name}\n`).join('') }).trim();
  // The spec's Testing Strategy ids, as the check read them: no test file holds any, so each is a missing case id.
  const spec502 = (repo) => run(repo, ['--phase', 'pr'], [contract(m2())]);
  const slices = (r) => JSON.stringify(r.res.missingCaseIds);
  /** A `git` on PATH that runs `action` (a shell command) the first time git is called with `on` among its arguments. */
  const gitShim = (dir, on, action) => {
    const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = path.join(dir, 'shim');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash\ncase " $* " in *" ${on} "*) [ -f "${bin}/done" ] || { : >"${bin}/done"; ${action}; } ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  };

  it('#502: a forged loose spec blob at the base is refused with objects_unverified, and its text is not read', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { 'core/x.mjs': 'export const x = 1;\n' });
      const r0 = spec502(sb.repo);
      assert.match(slices(r0), /CT-BASE-01/, `control: the real spec is read: ${r0.stderr}`);
      const blob = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk:docs/specs/feat.md']).trim();
      forgeLoose(sb.repo, blob, looseBlob(sb.repo, FORGED_SPEC));
      assert.match(gitC(sb.repo, ['show', 'refs/remotes/origin/trunk:docs/specs/feat.md']), /CT-FORGED-99/, 'control: plain git shows the forged text');
      const r = spec502(sb.repo);
      assert.notEqual(r.code, 0, r.stderr);
      assert.match(r.stderr, new RegExp(`objects_unverified: spec_ref "docs/specs/feat.md#Testing Strategy": docs/specs/feat.md at refs/remotes/origin/trunk: the object ${blob} does not hash to its id`));
      assert.doesNotMatch(slices(r), /CT-FORGED-99/);
    } finally {
      sb.done();
    }
  });

  it('#502: a forged loose tree on the spec\'s path at the base is refused with objects_unverified, and its text is not read', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { 'core/x.mjs': 'export const x = 1;\n' });
      const sub = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk:docs/specs']).trim();
      forgeLoose(sb.repo, sub, looseTree(sb.repo, [['100644', 'blob', looseBlob(sb.repo, FORGED_SPEC), 'feat.md']]));
      assert.match(gitC(sb.repo, ['show', 'refs/remotes/origin/trunk:docs/specs/feat.md']), /CT-FORGED-99/, 'control: plain git shows the forged text');
      const r = spec502(sb.repo);
      assert.notEqual(r.code, 0, r.stderr);
      assert.match(r.stderr, new RegExp(`objects_unverified: spec_ref "docs/specs/feat.md#Testing Strategy": docs/specs/feat.md at refs/remotes/origin/trunk: the object ${sub} does not hash to its id`));
      assert.doesNotMatch(slices(r), /CT-FORGED-99/);
    } finally {
      sb.done();
    }
  });

  it('#502: a forged blob on the diff path that adds a CT-* line does not satisfy the regression-id rule', () => {
    const sb = sandbox();
    try {
      commitOnBranch(sb.repo, { 'core/fix.mjs': 'export const fix = 1;\n' });
      const pr = (flags) => run(sb.repo, ['--phase', 'pr', ...flags], [bugContract()]);
      assert.deepEqual([pr(['--no-test-id-check']).code, pr(['--no-test-id-check']).res.status], [1, 'regression_test_missing'], 'control: no CT-FOO-01 line yet');
      const blob = gitC(sb.repo, ['rev-parse', 'HEAD:core/fix.mjs']).trim();
      forgeLoose(sb.repo, blob, looseBlob(sb.repo, 'export const fix = 1;\n// covers CT-FOO-01\n'));
      assert.match(gitC(sb.repo, ['diff', '-U0', 'refs/remotes/origin/trunk...HEAD']), /^\+\/\/ covers CT-FOO-01$/m, 'control: plain git\'s diff adds the line');
      const r = pr([]);
      assert.deepEqual([r.code, r.res.status, r.res.missingRegressionIds], [1, 'regression_test_missing', ['CT-FOO-01']], r.stderr);
      assert.match(r.stderr, new RegExp(`the diff could not be read: objects_unverified: the object ${blob} does not hash to its id`));
      // With the test-id check off (Merge Monster's preflight, which fails on this warning), the rule is unchecked: the
      // forged line is not taken as the regression test either.
      const off = pr(['--no-test-id-check']);
      assert.deepEqual([off.res.missingRegressionIds, off.res.warnings.includes('regression_test_unchecked')], [[], true], off.stderr);
    } finally {
      sb.done();
    }
  });

  it('#502 review: with two merge bases, a CT-* line one of them already holds is not an added line', () => {
    const sb = sandbox();
    try {
      // A criss-cross: A adds the test line, M does not; the base (B1) and HEAD (T1) each merge M and A, so the merge
      // bases are M and A. Against M the line looks added; against A it is not.
      const o = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      gitC(sb.repo, ['checkout', '-q', '-b', 'side-a']);
      commitOnBranch(sb.repo, { 'core/p.mjs': 'export const p = 1;\n' }, 'P');
      commitOnBranch(sb.repo, { 'core/t.test.mjs': '// covers CT-FOO-01\n' }, 'A');
      gitC(sb.repo, ['checkout', '-q', '-b', 'side-m', o]);
      commitOnBranch(sb.repo, { 'core/m.mjs': 'export const m = 1;\n' }, 'M');
      gitC(sb.repo, ['checkout', '-q', '-b', 'base-b1']);
      gitC(sb.repo, ['merge', '-q', '--no-ff', '--no-edit', 'side-a']);
      commitOnBranch(sb.repo, { 'core/b.mjs': 'export const b = 1;\n' }, 'B1');
      gitC(sb.repo, ['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
      gitC(sb.repo, ['checkout', '-q', '-b', 'work', 'side-m']);
      gitC(sb.repo, ['merge', '-q', '--no-ff', '--no-edit', 'side-a']);
      commitOnBranch(sb.repo, { 'core/fix.mjs': 'export const fix = 1;\n' }, 'T1');
      assert.equal(gitC(sb.repo, ['merge-base', '--all', 'refs/remotes/origin/trunk', 'HEAD']).trim().split('\n').length, 2, 'control: two merge bases');
      assert.match(gitC(sb.repo, ['diff', '-U0', gitC(sb.repo, ['rev-parse', 'side-m']).trim(), 'HEAD']), /^\+\/\/ covers CT-FOO-01$/m, 'control: against M the line is added');
      const pr = () => run(sb.repo, ['--phase', 'pr', '--no-test-id-check'], [bugContract()]);
      const r = pr();
      assert.deepEqual([r.code, r.res.status, r.res.missingRegressionIds], [1, 'regression_test_missing', ['CT-FOO-01']], r.stderr);
      commitOnBranch(sb.repo, { 'core/fix.test.mjs': '// covers CT-FOO-01 again\n' }, 'the test');
      assert.deepEqual([pr().code, pr().res.status], [0, 'ok'], 'control: a line new against both merge bases counts');
    } finally {
      sb.done();
    }
  });

  it('#502: an object swapped into the store after the re-hash is not read (the undeclared-touch diff and the spec)', () => {
    const sb = sandbox();
    const saved = process.env.PATH;
    try {
      const base = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim();
      commitOnBranch(sb.repo, { 'evil/x.sh': 'echo\n', 'core/lib/a.mjs': 'export const a = 1;\n' });
      const root = gitC(sb.repo, ['rev-parse', `${base}^{tree}`]).trim();
      const spike = looseFile(sb.repo, gitC(sb.repo, ['rev-parse', 'HEAD^{tree}']).trim());
      // The forged root tree lands once the helper has listed and re-hashed the objects (its show-index call).
      process.env.PATH = gitShim(sb.dir, 'show-index', `rm -f '${looseFile(sb.repo, root)}'; cp '${spike}' '${looseFile(sb.repo, root)}'`).PATH;
      const r = check447(sb.repo);
      assert.ok(fs.existsSync(path.join(sb.dir, 'shim', 'done')), 'control: the swap ran');
      assert.equal(gitC(sb.repo, ['diff', '--name-only', 'refs/remotes/origin/trunk...HEAD']), '', 'control: plain git now lists no change at all');
      assert.deepEqual([r.status, r.undeclaredTouches], ['undeclared_touches', ['evil/x.sh']], r.errors.join('\n'));

      const sb2 = sandbox();
      try {
        commitOnBranch(sb2.repo, { 'core/x.mjs': 'export const x = 1;\n' });
        const blob = gitC(sb2.repo, ['rev-parse', 'refs/remotes/origin/trunk:docs/specs/feat.md']).trim();
        const forged = looseFile(sb2.repo, looseBlob(sb2.repo, FORGED_SPEC));
        // Here the forged blob lands once the spec's objects are re-hashed, at show's `ls-tree -z --full-tree` read. (The
        // file list is NUL-separated too since #528, so a bare -z would fire at the diff, before the spec is re-hashed.)
        process.env.PATH = gitShim(sb2.dir, '-z --full-tree', `rm -f '${looseFile(sb2.repo, blob)}'; cp '${forged}' '${looseFile(sb2.repo, blob)}'`).PATH;
        const s = spec502(sb2.repo);
        assert.ok(fs.existsSync(path.join(sb2.dir, 'shim', 'done')), 'control: the swap ran');
        assert.match(gitC(sb2.repo, ['show', 'refs/remotes/origin/trunk:docs/specs/feat.md']), /CT-FORGED-99/, 'control: plain git shows the forged text');
        assert.match(slices(s), /CT-BASE-01/, s.stderr);
        assert.doesNotMatch(slices(s), /CT-FORGED-99/);
      } finally {
        sb2.done();
      }
    } finally {
      process.env.PATH = saved;
      sb.done();
    }
  });

  it('M2 (#407): each unnamed file\'s error gives the exact path to write, and says when the body used a short name or a sibling', () => {
    const files = ['core/skills/merge-monster/SKILL.md', 'core/lib2/issue-contract.test.mjs', 'core/lib2/issue-contract.mjs', 'docs/x.md'];
    const r = check('### Co-commit justification\n\n- `SKILL.md` and `merge-monster/SKILL.md`: the docs.\n- `core/lib2/issue-contract.mjs` and its test: the fix.\n', files);
    assert.deepEqual(r.unjustifiedTouches, ['core/skills/merge-monster/SKILL.md', 'core/lib2/issue-contract.test.mjs', 'docs/x.md']);
    const msg = r.errors.join('\n');
    assert.match(msg, /Write these exact paths in the section: `core\/skills\/merge-monster\/SKILL\.md`, `core\/lib2\/issue-contract\.test\.mjs`, `docs\/x\.md`\./);
    assert.match(msg, /core\/skills\/merge-monster\/SKILL\.md is named only as merge-monster\/SKILL\.md; write the full path\./, 'the longest short name');
    assert.match(msg, /core\/lib2\/issue-contract\.test\.mjs is not named; the section names core\/lib2\/issue-contract\.mjs, and "and its test" or a sibling does not count\./);
    assert.ok(!/docs\/x\.md is (not|named)/.test(msg), 'no hint for a path the body does not come near');
  });
});

// #422: the reader of GitHub's HTML. It takes the h2 to h4 "Co-commit justification" sections, keeps visible text only,
// and runs in one linear pass. #427 review: visible means inside elements, classes and attributes on an allowlist.
describe('#422 and #427 coCommitSectionsFromHtml and coCommitNamedPaths read the text GitHub\'s HTML shows', () => {
  const names = (html) => [...coCommitNamedPaths(html)].filter((n) => n.includes('/')).sort();

  it('sections: h2 to h4 in any letter case, each running to the next heading of any level', () => {
    const html = '<h2>Summary</h2><p>a/x</p><h3 dir="auto">Co-commit Justification</h3><ul><li><code>b/y</code></li></ul><h5>Note</h5><p>c/z</p><h4>co-commit   justification</h4><p>d/w</p><h1>End</h1><p>e/v</p>';
    assert.deepEqual(names(html), ['b/y', 'd/w']);
    assert.deepEqual(names('<h1>Co-commit justification</h1><p>a/x</p><h5>Co-commit justification</h5><p>b/y</p>'), [], 'h1 and h5 open no section');
    assert.deepEqual(names('<div class="markdown-heading"><h3 class="heading-element">Co-commit justification</h3><a id="x" class="anchor" href="#x"><svg><path d="M0"></path></svg></a></div><p>a/x</p>'), ['a/x'], 'the wrapped heading form');
  });

  it('visible text only: attributes are never text, entities are decoded, inline code is kept whole', () => {
    const html = '<h3>Co-commit justification</h3><p><a href="https://e/a/x" title="b/y">c/z</a> <img alt="d/w" src="e/v.png"> f&#47;g &lt;h/i&gt; <code>j/k l</code></p><pre><code>m/n o/p</code></pre>';
    assert.deepEqual(names(html), ['c/z', 'f/g', 'h/i', 'j/k l', 'm/n', 'o/p']);
  });

  it('hidden elements, comments and declarations name nothing; a stray < is text', () => {
    const html = '<h3>Co-commit justification</h3><details><summary>a/x</summary><p>b/y</p></details><!-- c/z > f/u --><script>d/w</script><p>1 < 2 e/v</p>';
    assert.deepEqual(names(html), ['e/v']);
  });

  // #427 review (I1, I2, I3, M1): text counts only inside elements known to show it. Each list below pins one side of
  // the allowlist, so adding an element or class to it, or dropping one, fails a test.
  const H = '<h3>Co-commit justification</h3>';
  it('each element GitHub uses for ordinary text shows it; void ones hold none', () => {
    for (const tag of ['p', 'div', 'span', 'a', 'strong', 'em', 'b', 'i', 'code', 'pre', 'ul', 'ol', 'li', 'blockquote',
      'markdown-accessiblity-table', 'table', 'thead', 'tbody', 'tr', 'th', 'td']) {
      assert.deepEqual(names(`${H}<${tag}>a/x</${tag}>`), ['a/x'], tag);
    }
    assert.deepEqual(names(`${H}<p>a/x<br>b/y<hr><img src="c/z"><input type="checkbox"></p>`), ['a/x', 'b/y'], 'void elements');
  });

  it('every other element names nothing: ruby, struck text, collapsed, rendered, raw text and unknown elements', () => {
    for (const tag of ['rp', 'rt', 'ruby', 's', 'del', 'strike', 'details', 'summary', 'section', 'math-renderer', 'svg', 'desc',
      'script', 'style', 'template', 'noscript', 'textarea', 'title', 'iframe', 'q', 'mark', 'ins', 'u', 'small', 'abbr', 'dl', 'dt',
      'dd', 'sup', 'sub', 'tt', 'kbd', 'g-emoji', 'dialog', 'video', 'object', 'figure', 'caption', 'h7', 'x-unknown']) {
      assert.deepEqual(names(`${H}<p><${tag}>a/x</${tag}> <code>b/y</code></p>`), ['b/y'], tag);
    }
  });

  it('a class or attribute GitHub does not put on ordinary text hides it', () => {
    for (const cls of ['notranslate', 'issue-link js-issue-link', 'issue-keyword tooltipped tooltipped-se', 'tooltipped-n', 'user-mention',
      'team-mention', 'commit-link', 'contains-task-list', 'task-list-item', 'highlight highlight-source-js', 'highlight-text-md',
      'pl-s pl-c1', 'snippet-clipboard-content position-relative overflow-auto', 'markdown-heading', 'heading-element', 'anchor', ' ']) {
      assert.deepEqual(names(`${H}<p><span class="${cls}">a/x</span></p>`), ['a/x'], cls);
    }
    for (const cls of ['render-plaintext-hidden', 'sr-only', 'js-render-enrichment-target', 'js-render-needs-enrichment',
      'render-needs-enrichment', 'js-render-enrichment-loader', 'd-none', 'notranslate x-unknown', 'tooltipped-x', 'pl-', 'highlight-source-']) {
      assert.deepEqual(names(`${H}<p><span class="${cls}">a/x</span> b/y</p>`), ['b/y'], cls);
      assert.deepEqual(names(`${H}<div class="${cls}"><p><code>a/x</code></p></div><p>b/y</p>`), ['b/y'], `div ${cls}`);
    }
    for (const attr of ['hidden', 'hidden=""', 'style="color:red"', 'aria-hidden="true"', 'ARIA-HIDDEN=TRUE', "class='sr-only'", 'class=sr-only']) {
      assert.deepEqual(names(`${H}<p><span ${attr}>a/x</span> b/y</p>`), ['b/y'], attr);
    }
    assert.deepEqual(names(`${H}<p><span aria-hidden="false" dir="auto" title="t">a/x</span></p>`), ['a/x']);
    for (const dir of ['rtl', 'ltr', 'RTL', '', 'auto x', ' auto ']) {
      assert.deepEqual(names(`${H}<p><span dir="${dir}">a/x</span> b/y</p>`), ['b/y'], `dir="${dir}"`);
      assert.deepEqual(names(`${H}<div dir="${dir}"><p><code>a/x</code></p></div><p>b/y</p>`), ['b/y'], `div dir="${dir}"`);
    }
    assert.deepEqual(names(`${H}<p dir="auto"><span dir="AUTO">a/x</span> <code dir="Auto">c/z</code></p>`), ['a/x', 'c/z'], 'dir="auto" in any case');
  });

  it('a code block GitHub turns into a diagram, map, model or formula names nothing; other languages show', () => {
    for (const lang of ['mermaid', 'math', 'geojson', 'topojson', 'stl', 'Mermaid', ' stl ']) {
      assert.deepEqual(names(`${H}<pre lang="${lang}" class="notranslate">a/x</pre><p>b/y</p>`), ['b/y'], lang);
    }
    for (const lang of ['text', 'js', 'diff', 'mermaid-x']) assert.deepEqual(names(`${H}<pre lang="${lang}"><code>a/x</code></pre>`), ['a/x'], lang);
    const enriched = (type) => `${H}<section class="js-render-needs-enrichment render-needs-enrichment position-relative" data-type="${type}">`
      + `<div class="js-render-enrichment-target" data-plain="a/x"><div class="render-plaintext-hidden"><pre lang="${type}" class="notranslate">a/x</pre></div></div>`
      + '<span class="js-render-enrichment-loader" style="min-height:100px"><svg><path d="M0"></path></svg></span></section><p>b/y</p>';
    for (const type of ['mermaid', 'geojson', 'topojson', 'stl']) assert.deepEqual(names(enriched(type)), ['b/y'], type);
    assert.deepEqual(names(`${H}<p>c <math-renderer class="js-inline-math" style="display: inline-block">$\\phantom{ a/x }$</math-renderer></p><math-renderer class="js-display-math">$$x\n% d/w$$</math-renderer><p>b/y</p>`), ['b/y']);
  });

  it('a heading opens a section only when it shows and none of its text is hidden; any heading ends one', () => {
    assert.deepEqual(names(`${H}<p>a/x</p><details><summary>s</summary><h3>Co-commit justification</h3></details><ul><li>b/y</li></ul>`), ['a/x'], 'collapsed');
    assert.deepEqual(names('<h3><rp>Co-commit justification</rp></h3><p>a/x</p>'), [], 'rp');
    assert.deepEqual(names('<h3>Co-commit <del>x</del>justification</h3><p>a/x</p>'), [], 'struck text in the title');
    assert.deepEqual(names('<h3 class="sr-only">Co-commit justification</h3><p>a/x</p>'), [], 'sr-only');
    assert.deepEqual(names('<section><h3>Co-commit justification</h3></section><p>a/x</p>'), [], 'in a section');
    assert.deepEqual(names('<h3>Co-commit <code>justification</code></h3><p>a/x</p>'), ['a/x'], 'code in the title');
  });

  it('text outside every element, inline code holding a tag or hidden text, and everything after an out of order close name nothing', () => {
    assert.deepEqual(names(`${H}\na/x\n<p>b/y</p>`), ['b/y'], 'top level');
    assert.deepEqual(names(`${H}<p><code>a/<span>x</span></code> <code>c/<del>z</del></code> <code>b/y</code></p>`), ['b/y'], 'code');
    assert.deepEqual(names(`${H}<p>a/x<em></p><p>b/y</p>`), ['a/x'], 'out of order');
    assert.deepEqual(names(`${H}</em><p>a/x</p>`), [], 'nothing open');
    assert.deepEqual(names(`${H}<p>a/x</p></br><p>b/y</p>`), ['a/x', 'b/y'], 'a void closing tag is ignored');
  });

  it('a tag ends at the first > outside quotes, and raw text runs to its own closing tag', () => {
    assert.deepEqual(names(`${H}<p><span title="t> a/x ">y</span> <a href='u>b/w'>z</a> c/z</p>`), ['c/z']);
    assert.deepEqual(names(`${H}<p><script>if (a<b) { x = "</p>"; }</script> c/z</p>`), ['c/z']);
    assert.deepEqual(names(`${H}<p><SCRIPT>a/x</ScRiPt > c/z</p>`), ['c/z']);
    assert.deepEqual(names(`${H}<p><plaintext>a/x</plaintext><p>b/y</p>`), []);
  });

  it('#427 re-review M1: each bidirectional control character voids its section, and only its section', () => {
    const CONTROLS = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c];
    for (const cp of CONTROLS) {
      const u = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
      const ch = String.fromCodePoint(cp);
      assert.deepEqual(bidiControls(`a${ch}b`), [u], u);
      assert.deepEqual(names(`${H}<p>a/x ${ch}</p><h3>Co-commit justification</h3><p>b/y</p>`), ['b/y'], `${u} in words`);
      assert.deepEqual(names(`${H}<ul><li><code>a/x${ch}</code></li></ul><h3>Co-commit justification</h3><p><code>b/y</code></p>`), ['b/y'], `${u} in code`);
      assert.deepEqual(names(`${H}<p>a/x &#x${cp.toString(16)}; b/y</p>`), [], `${u} as a reference`);
      const j = justifyUndeclaredTouches(['a/x'], `${H}<p>a/x${ch}</p>`);
      assert.deepEqual(j.unjustified, ['a/x'], u);
      assert.ok(j.hints[0].includes(`(${u})`), u);
    }
    for (const cp of [0x2029, 0x202f, 0x2065, 0x206a, 0x200d, 0x2010, 0x061b, 0x061d, 0x200b]) {
      assert.deepEqual(bidiControls(String.fromCodePoint(cp)), [], cp.toString(16));
    }
    for (const hidden of ['<span hidden>\u202E</span>', '<sup>\u202E</sup>', '<kbd>\u202E</kbd>', '<del>\u202E</del>', '<sub>&#x202E;</sub>',
      '<details><summary>s</summary><p>\u202E</p></details>', '<span title="&#x202e">t</span>', '<!-- \u202E -->', '&rlm;', '&#8238']) {
      assert.deepEqual(names(`${H}<p>a/x ${hidden}</p><p>b/y</p>`), [], `hidden markup voids too: ${hidden}`);
    }
    assert.deepEqual(bidiControls('\u202E\u202A\u202E'), ['U+202A', 'U+202E'], 'sorted, each once');
    assert.deepEqual(justifyUndeclaredTouches(['a/x'], `${H}<p>a/x</p>`).hints, [], 'no hint without one');
  });

  it('#427 re-review: the scan covers the section to the next heading, and the top-level element that holds its heading', () => {
    assert.deepEqual(names(`${H}<p>a/x</p><h2>Next</h2><p>\u202E \u05D0</p>`), ['a/x'], 'after the next heading');
    assert.deepEqual(names(`<p>\u05D0 \u202E</p>${H}<p>a/x</p>`), ['a/x'], 'in an earlier top-level element');
    assert.deepEqual(names(`<ul><li>\u05D0</li><li>${H}<p>a/x</p></li></ul>`), [], 'in the list around the heading');
    assert.deepEqual(names(`<blockquote><p>\u202E</p>${H}<p>a/x</p></blockquote><h3>Co-commit justification</h3><p>b/y</p>`), ['b/y'], 'one quote, then a clean section');
    assert.deepEqual(names(`<ul><li>x</li><li>${H}<p>a/x</p></li></ul>`), ['a/x'], 'a clean list around the heading');
  });

  it('#427 re-review M1: a strong right-to-left character anywhere in the section voids it, and the hint names it', () => {
    for (const cp of [0x0590, 0x05d0, 0x0627, 0x0710, 0x0780, 0x07c0, 0x08ff, 0xfb1d, 0xfdff, 0xfe70, 0xfeff, 0x10800, 0x10fff, 0x1e800, 0x1e900, 0x1efff]) {
      const ch = String.fromCodePoint(cp);
      const u = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
      assert.deepEqual(names(`${H}<ul><li>${ch} a/x</li><li><code>b/y</code></li></ul>`), [], u);
      assert.deepEqual(names(`${H}<p>a/x</p><p hidden>&#x${cp.toString(16)};</p>`), [], `${u} as a hidden reference`);
      const j = justifyUndeclaredTouches(['a/x'], `${H}<p>a/x ${ch}</p>`);
      assert.deepEqual(j.unjustified, ['a/x'], u);
      assert.ok(j.hints[0].includes(`right-to-left letters (${u})`), u);
    }
    for (const cp of [0x058f, 0x0900, 0xfb1c, 0xfe00, 0xfe6f, 0xff00, 0x107ff, 0x11000, 0x1e7ff, 0x1f000, 0x00e9, 0x4e2d]) {
      assert.deepEqual(names(`${H}<p>a/x ${String.fromCodePoint(cp)}</p>`), ['a/x'], cp.toString(16));
    }
    const many = justifyUndeclaredTouches(['a/x'], `${H}<p>a/x \u05D0\u05D1\u05D2\u05D3\u05D4\u05D5\u05D6\u05D7\u05D8\u05D9 \u202E</p>`).hints;
    assert.match(many[0], /bidirectional control characters \(U\+202E\)/);
    assert.match(many[1], /right-to-left letters \(U\+05D0, U\+05D1, U\+05D2, U\+05D3, U\+05D4, U\+05D5, U\+05D6, U\+05D7 and more\), which can turn the section right to left and move a path's punctuation, so that section names nothing; write it in left-to-right text only\./);
    assert.deepEqual(names(`${H}<ul><li>Latin text only: <code>.github/workflows/ci.yml</code>, 2024/x.js</li></ul>`), ['.github/workflows/ci.yml', '2024/x.js'], 'Latin only');
    // #427 round 4: each section keeps its nine lowest code points of each kind, so the hint lists the eight lowest of all.
    const hint = (html) => justifyUndeclaredTouches(['a/x'], html).hints.find((x) => x.includes('right-to-left letters'));
    const run = (from, n) => Array.from({ length: n }, (_, k) => String.fromCodePoint(from + k)).join('');
    assert.match(hint(`${H}<p>${run(0x05d0, 8)}</p>`), /\(U\+05D0, U\+05D1, U\+05D2, U\+05D3, U\+05D4, U\+05D5, U\+05D6, U\+05D7\), which/, 'eight: no "and more"');
    assert.match(hint(`${H}<p>${[...run(0x05d0, 9)].reverse().join('')}</p>`), /\(U\+05D0, U\+05D1, U\+05D2, U\+05D3, U\+05D4, U\+05D5, U\+05D6, U\+05D7 and more\)/, 'nine, written highest first');
    assert.match(hint(`${H}<p>${run(0x05e0, 5)}</p>${H}<p>${run(0x05d0, 5)}</p>`), /\(U\+05D0, U\+05D1, U\+05D2, U\+05D3, U\+05D4, U\+05E0, U\+05E1, U\+05E2 and more\)/, 'across sections');
    assert.match(hint(`<ul><li>${run(0x05e0, 9)}</li><li>${H}<p>\u05D0</p></li></ul>`), /\(U\+05D0, U\+05E0, U\+05E1, U\+05E2, U\+05E3, U\+05E4, U\+05E5, U\+05E6 and more\)/, 'outer and own');
    assert.deepEqual(coCommitSectionsFromHtml(`${H}<p>${run(0x0600, 40)}</p>`)[0].rtl.length, 9, 'nine kept');
    assert.deepEqual(coCommitSectionsFromHtml(`${H}<p>${[...run(0x05d0, 27)].reverse().join('')}</p>`)[0].rtl, [...run(0x05d0, 9)].map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`), 'the nine lowest, written highest first');
  });

  it('justifyUndeclaredTouches with no HTML clears nothing; hasCoCommitJustification needs visible text', () => {
    assert.deepEqual(justifyUndeclaredTouches(['a/x'], null), { cleared: [], unjustified: ['a/x'], hints: [] });
    assert.deepEqual(justifyUndeclaredTouches(['a/x', 'b/y'], '<h3>Co-commit justification</h3><p><code>b/y</code></p>'), { cleared: ['b/y'], unjustified: ['a/x'], hints: [] });
    assert.equal(hasCoCommitJustification('<h3>Co-commit justification</h3><p>​ ⁠</p>'), false);
    assert.equal(hasCoCommitJustification('<h3>Co-commit justification</h3><p>Why.</p>'), true);
    assert.equal(coCommitSectionsFromHtml('<p>no heading</p>').length, 0);
  });

  it('#427 round 4: the direction scan stays linear with nested headings under many distinct right-to-left letters', () => {
    const letters = [];
    for (let cp = 0x0590; letters.length < 5000; cp++) {
      if (cp === 0x0900) cp = 0xfb1d;
      if (cp === 0xfe00) cp = 0xfe70;
      if (cp === 0xff00) cp = 0x10800;
      letters.push(String.fromCodePoint(cp));
    }
    // Only the 40,000 case is timed, with room for a loaded CI runner: the quadratic reader of f3f3fde ran out of heap
    // there. It runs first, so a regression fails on time or memory before any shape check below.
    for (const n of [40000, 2000]) {
      const html = `<blockquote><p>${letters.join('')}</p>${'<h3>Co-commit justification</h3><p>a/x</p>'.repeat(n)}</blockquote>`;
      const t0 = performance.now();
      const sections = coCommitSectionsFromHtml(html);
      if (n === 40000) assert.ok(performance.now() - t0 < 5000, `${n} headings in ${Math.round(performance.now() - t0)} ms`);
      assert.equal(sections.length, n);
      // U+061C, in the Arabic block, is a bidi control.
      assert.ok(sections.every((x) => x.rtl.length === 9 && x.bidi.join() === 'U+061C'), 'each section carries the quote\'s letters');
      assert.deepEqual(coCommitNamedPaths(html).size, 0);
    }
  });

  it('linear: 1 MB of hostile HTML is read in well under a second', () => {
    for (const unit of ['<', '<a ', '<a title="', '<!--', '<h3>', '<h3>Co-commit justification</h3>', '<details>', '<code>', '&#', '<p>a/b ',
      '<p><em>', '<p></q>', '<span class="', '<span class=x ', '<p a=\'', '<script>', '<pre lang="mermaid">', '<p><code>a</code>', '</p>',
      '<ul><li><h3>Co-commit justification</h3>\u05D0', '<li><h4>Co-commit justification</h4>&#x202E', '&#1488;', '&rlm']) {
      const html = `<h3>Co-commit justification</h3>${unit.repeat(Math.floor(1 << 20) / unit.length)}`;
      const t0 = performance.now();
      coCommitNamedPaths(html);
      assert.ok(performance.now() - t0 < 1000, JSON.stringify(unit));
    }
  });
});

// #422: every body from the PR #407 reviews (probe through probe8) and from the #407 round tests, with GitHub's recorded
// rendering, keeps the paths it names pinned. A reviewer bypass row names no path GitHub hides; a row whose markdown rule
// result differs carries `before422`, and each such row names only paths GitHub shows (tests/fixtures/co-commit-render).
describe('#422: every #407 body, judged against GitHub\'s recorded rendering', () => {
  const ROWS = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/co-commit-render/probes.json', import.meta.url), 'utf8'));
  const named = (md) => [...coCommitNamedPaths(renderOf(md))].filter((n) => n.includes('/') && !/^https?:|^<|^title=|\]\(/.test(n)).sort();

  it('each row names exactly the paths pinned for it', () => {
    const wrong = ROWS.filter((r) => JSON.stringify(named(r.md)) !== JSON.stringify(r.paths)).map((r) => `${r.name}: ${JSON.stringify(named(r.md))}`);
    assert.deepEqual(wrong, []);
    assert.ok(ROWS.length >= 200, `${ROWS.length} rows`);
  });

  it('every honest row names core/bar.js, and no near-miss row does', () => {
    for (const r of ROWS.filter((x) => x.source === 'honest')) assert.ok(r.paths.includes('core/bar.js'), r.name);
    for (const r of ROWS.filter((x) => x.source === 'near-miss')) assert.ok(!r.paths.includes('core/bar.js'), r.name);
  });

  it('the bypass bodies the #407 reviews found still name nothing', () => {
    const BYPASSES = ['p1-divReopen', 'p1-imageAlt', 'p1-linkDestSpaces', 'p1-linkRefDef', 'p1-linkTitle', 'p1-sameLineReopen',
      'p2-nestedBracketLink', 'p2-multilineDest', 'p2-multilineText', 'p2-titleWithParen', 'p2-refDefNextLineDest', 'p2-refDefNextLineTitle',
      'p2-refLinkLabel', 'p2-imageNested', 'p2-imageInLink', 'p2-rawATitle', 'p2-rawImgAlt', 'p3-divFence', 'p3-pFence', 'p3-itemTitleOrdered2',
      'p4-preTitleBlank', 'p4-preTitleFence', 'p5-indentedCommentSplit', 'p5-tabCommentSplit', 'p5-indentedPreSplit', 'p6-rawNulWord',
      'p6-fenceCloserInComment', 'p6-fenceCloserInCommentNoTrail', 'p7-spanComment', 'p7-spanPI', 'p7-spanCdata', 'p7-spanDecl', 'p7-midDetails',
      'p7-fenceComment', 'p7-len4', 'p7-tildeOpenBacktickClose', 'p7-indentedCloser', 'p7-listFence', 'p7-quoteFence',
      'p8-placeholderInSpan', 'p8-placeholderInSpanPI', 'p8-placeholderInDoubleSpan'];
    const byName = new Map(ROWS.map((r) => [r.name, r]));
    for (const n of BYPASSES) {
      assert.ok(byName.has(n), `${n} is a row`);
      assert.ok(!named(byName.get(n).md).includes('core/bar.js'), n);
    }
  });

  it('the bodies the #427 review found, and struck text, name nothing GitHub hides', () => {
    const HIDDEN = ['r427-rp', 'r427-rp2', 'r427-rpheading', 'r427-mermaid', 'r427-math', 'r427-math2', 'r427-geojson', 'r427-topojson',
      'r427-stl', 'r427-rawPreMermaid', 'r427-mermaidInList', 'r427-detailsheading', 'r427-strikeRaw', 'r427-strikeCode', 'r427-strikeHeading',
      'r427-strikeInCode', 'p1-strike'];
    const byName = new Map(ROWS.map((r) => [r.name, r]));
    for (const n of HIDDEN) {
      assert.ok(byName.has(n), `${n} is a row`);
      assert.deepEqual(named(byName.get(n).md), [], n);
    }
    assert.deepEqual(named(byName.get('r427-misc').md), ['core/mr.js'], 'the one path GitHub shows as a paragraph');
  });

  it('#427 re-review M1: every bidi row names nothing, whichever control it holds', () => {
    const rows = ROWS.filter((r) => r.name.startsWith('r427b-bidi'));
    assert.ok(rows.length >= 13, `${rows.length} bidi rows`);
    for (const r of rows) assert.deepEqual(named(r.md), [], r.name);
  });

  it('#427 re-review: a control in markup the browser draws, or in a collapsed details, voids the section; so does a right-to-left letter', () => {
    const byName = new Map(ROWS.map((r) => [r.name, r]));
    for (const n of ['r427c-sup', 'r427c-kbd', 'r427c-del', 'r427c-sub', 'r427c-details', 'r427c-hebrew', 'r427c-arabic', 'r427c-digitLed',
      'r427c-dotGithub', 'r427c-b-sup', 'r427c-b-sup2', 'r427c-b-all', 'r427c-b-hidden']) {
      assert.ok(byName.has(n), `${n} is a row`);
      assert.deepEqual(named(byName.get(n).md), [], n);
    }
    assert.deepEqual(named(byName.get('h-latin-only').md), ['.github/workflows/ci.yml', '2024/x.js', 'core/bar.js'], 'the positive control');
  });

  it('#427 re-review: a dir other than auto hides its text; GitHub\'s own dir="auto" shows', () => {
    const byName = new Map(ROWS.map((r) => [r.name, r]));
    assert.deepEqual(named(byName.get('r427b-dir-rtl').md), []);
    assert.deepEqual(named(byName.get('r427b-dir-ltr').md), []);
    assert.deepEqual(named(byName.get('h-dir-auto').md), ['core/bar.js']);
    assert.ok(!named(byName.get('r427b-permalink').md).includes('core/span.js'), 'the reviewer\'s dir="rtl" span');
  });
});
