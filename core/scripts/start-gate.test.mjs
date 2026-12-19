// start-gate.test.mjs — SPEC-2026-INTENT-GRADIENT Architecture § 4 / § 5 (Start gate), Product § 9 (G1, G1b, G4, G6).
// Test titles carry their CT-IG id. Hermetic: a bare origin whose default branch is `trunk`, a clone of it, and a
// PATH stub `gh` (tests/fixtures/start-gate/gh-stub.mjs) serving canned JSON and logging argv. No network.
// Marker literals are built from fragments.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forgeCommitGraph } from '../../tests/fixtures/start-gate/forge-commit-graph.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticGit } from '../lib/git-env.mjs';
import { MAX_PR_BODY_CHARS, MESSAGES, isSpecHead, readCapped, readPrBodyFile, specSlug } from './start-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(HERE, 'start-gate.mjs');
const CHECK = path.join(HERE, '..', 'lib', 'contract-check.mjs');
const STUB = path.resolve(HERE, '..', '..', 'tests', 'fixtures', 'start-gate', 'gh-stub.mjs');
// #422: GitHub's recorded renderings of the PR bodies these tests pass (tests/fixtures/co-commit-render/README.md).
const RENDERS = JSON.parse(fs.readFileSync(path.resolve(HERE, '..', '..', 'tests', 'fixtures', 'co-commit-render', 'renders.json'), 'utf8')).renders;
const META_OPEN = ['<', '!-- engsys:', 'issue-meta'].join('');
const G = { isolateConfig: true };
const gitC = (cwd, args) => hermeticGit(cwd, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], G);

const SPEC = ['# Demo', '', '## Architecture', 'text', ''].join('\n');
const REF = 'docs/specs/demo.md#Architecture';
const meta = (lines) => `${META_OPEN}\n${lines.join('\n')}\n-->\n\nDo the thing.`;
const META_OK = meta(['schema: 2', 'track: feature', 'touches:', '  - core/**', 'spec_refs:', `  - ${REF}`]);
const META_NO_REFS = meta(['schema: 2', 'track: feature', 'touches:', '  - core/**']);

const SOLO = { __typename: 'User', login: 'solo', databaseId: 42 };
const issueNode = (body) => ({
  number: 12, title: 'Test issue', url: 'https://github.com/acme/widget/issues/12', state: 'OPEN', createdAt: '2026-11-01T00:00:00Z',
  body, authorAssociation: 'OWNER', lastEditedAt: null, author: SOLO, userContentEdits: { totalCount: 0, nodes: [] },
});
const NO_COMMENTS = { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
const OPERATORS = 'operators:\n  - solo:42\n';
const contentsOf = (rel, text) => ({ status: 200, json: { type: 'file', path: rel, size: Buffer.byteLength(text), encoding: 'base64', content: Buffer.from(text).toString('base64') } });

/**
 * A bare origin `<dir>/acme/widget.git` (default branch `trunk`, so the clone's origin names acme/widget), a clone of it,
 * and a PATH stub gh. `opts.spec` puts docs/specs/demo.md on origin/trunk. `fixture()` writes what the stub serves.
 */
function sandbox({ spec = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'start-gate-')));
  const bare = path.join(dir, 'acme', 'widget.git');
  const repo = path.join(dir, 'clone');
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  for (const d of [path.dirname(bare), bin, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
  hermeticGit(dir, ['init', '-q', '--bare', '-b', 'trunk', bare], G);
  hermeticGit(dir, ['clone', '-q', bare, repo], G);
  gitC(repo, ['checkout', '-q', '-b', 'trunk']);
  if (spec) {
    fs.mkdirSync(path.join(repo, 'docs', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'specs', 'demo.md'), SPEC);
  } else {
    fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  }
  gitC(repo, ['add', '-A']);
  gitC(repo, ['commit', '-q', '-m', 'base']);
  gitC(repo, ['push', '-q', 'origin', 'trunk']);
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, IC_STUB: path.join(dir, 'fx.json'), IC_LOG: path.join(dir, 'gh.log'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const sb = {
    dir, repo, env, bare,
    /** What gh serves: the issue `body`, an operators config (or none), the open PRs, and any extra fixture keys. */
    fixture({ body = META_OK, operators = OPERATORS, prs = [], graphql, rest = {}, markdown = RENDERS, ...more } = {}) {
      const restAll = {
        '/repos/acme/widget': { status: 200, json: { default_branch: 'trunk' } },
        ...(operators ? { '/repos/acme/widget/contents/.claude/engsys-operators.yml?ref=trunk': contentsOf('.claude/engsys-operators.yml', operators) } : {}),
        '/user': { status: 200, json: { login: 'solo', id: 42, type: 'User' } },
        ...rest,
      };
      fs.writeFileSync(env.IC_STUB, JSON.stringify({ graphql: graphql ?? { issue: issueNode(body), 'comments:first': NO_COMMENTS }, rest: restAll, prs, markdown, bare, ...more }));
    },
    gate(args, { cwd = repo, extraEnv = {} } = {}) {
      const r = spawnSync(process.execPath, [GATE, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 60000 });
      return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    log() { return fs.existsSync(env.IC_LOG) ? fs.readFileSync(env.IC_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; },
    done() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
  return sb;
}

/** Run `fn(sb)` in a sandbox and always remove it. */
function withSandbox(opts, fn) {
  if (typeof opts === 'function') { fn = opts; opts = {}; }
  const sb = sandbox(opts);
  try { return fn(sb); } finally { sb.done(); }
}

const ARGS = (n = '12') => [n, '--repo', 'acme/widget'];

// --- CT-IG-28 -------------------------------------------------------------------------------------
describe('CT-IG-28: start-gate.mjs runs the whole start gate and prints the catalog message (#327)', () => {
  test('CT-IG-28: a passing issue is rc 0 and silent; the default branch `trunk` is resolved, and the gate fetched first', () => {
    withSandbox((sb) => {
      sb.fixture();
      const r = sb.gate(ARGS());
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stderr, '');
      assert.equal(r.stdout, '');
      assert.ok(fs.existsSync(path.join(sb.repo, 'tmp', 'issue-12.json')), 'issue-contract fetch wrote tmp/issue-12.json');
      assert.equal(sb.log().some((a) => a[0] === 'pr'), false, 'a passing issue never looks up a PR');
    });
  });

  test('CT-IG-28: the fetch is real: a spec that landed on origin/trunk after the clone was made is seen', () => {
    withSandbox({ spec: false }, (sb) => {
      sb.fixture();
      assert.equal(sb.gate(ARGS()).code, 5, 'docs/specs/demo.md is not on origin/trunk yet');
      // Land the spec on origin through a second clone; the first clone has not fetched.
      const other = path.join(sb.dir, 'other');
      hermeticGit(sb.dir, ['clone', '-q', '-b', 'trunk', sb.bare, other], G);
      fs.mkdirSync(path.join(other, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(other, 'docs', 'specs', 'demo.md'), SPEC);
      gitC(other, ['add', '-A']);
      gitC(other, ['commit', '-q', '-m', 'spec']);
      gitC(other, ['push', '-q', 'origin', 'trunk']);
      const r = sb.gate(ARGS());
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stderr, '');
    });
  });

  test('CT-IG-28: the default branch is asked of the GitHub API, not read from origin/HEAD (missing, or pointing elsewhere)', () => {
    withSandbox((sb) => {
      sb.fixture();
      gitC(sb.repo, ['remote', 'set-head', 'origin', '-d']);
      assert.throws(() => gitC(sb.repo, ['symbolic-ref', 'refs/remotes/origin/HEAD']), 'origin/HEAD is gone');
      const r = sb.gate(ARGS());
      assert.equal(r.code, 0, r.stderr);
      assert.ok(sb.log().some((a) => a[0] === 'api' && a.at(-1) === '/repos/acme/widget'), 'GET /repos/acme/widget');
    });
    withSandbox({ spec: false }, (sb) => {
      // origin/HEAD names a branch that carries the spec; the API says the default branch is trunk, which does not.
      const other = path.join(sb.dir, 'other');
      hermeticGit(sb.dir, ['clone', '-q', '-b', 'trunk', sb.bare, other], G);
      gitC(other, ['checkout', '-q', '-b', 'decoy']);
      fs.mkdirSync(path.join(other, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(other, 'docs', 'specs', 'demo.md'), SPEC);
      gitC(other, ['add', '-A']);
      gitC(other, ['commit', '-q', '-m', 'spec on a decoy branch']);
      gitC(other, ['push', '-q', 'origin', 'decoy']);
      gitC(sb.repo, ['fetch', '-q', 'origin']);
      gitC(sb.repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/decoy']);
      hermeticGit(sb.bare, ['symbolic-ref', 'HEAD', 'refs/heads/decoy'], G); // the remote's own HEAD too
      sb.fixture();
      const r = sb.gate(ARGS());
      assert.equal(r.code, 5, r.stderr);
    });
  });

  test('CT-IG-28 (review F1): an unreadable or unusable default branch from the API is exit 1, never a pass', () => {
    withSandbox((sb) => {
      for (const [answer, re] of [[{ status: 404, json: { message: 'Not Found' } }, /HTTP 404/], [{ status: 200, json: { default_branch: '-x' } }, /unusable default branch name/],
        [{ status: 200, json: { default_branch: 'a..b' } }, /unusable/], [{ status: 200, json: {} }, /unusable/],
        // Round 2 N3: HEAD names the clone's own origin/HEAD symref, never a branch.
        [{ status: 200, json: { default_branch: 'HEAD' } }, /unusable/], [{ status: 200, json: { default_branch: 'x/HEAD' } }, /unusable/], [{ status: 200, json: { default_branch: 'HEAD/x' } }, /unusable/]]) {
        sb.fixture({ rest: { '/repos/acme/widget': answer } });
        const r = sb.gate(ARGS());
        assert.equal(r.code, 1, `${JSON.stringify(answer)}: ${r.stderr}`);
        assert.match(r.stderr, /start-gate: cannot resolve the default branch of acme\/widget: /);
        assert.match(r.stderr, re);
      }
    });
  });

  test('CT-IG-28 (review round 2 N1): the gate records the default branch and its commit in tmp/issue-<n>.json', () => {
    withSandbox((sb) => {
      sb.fixture();
      assert.equal(sb.gate(ARGS()).code, 0);
      const doc = JSON.parse(fs.readFileSync(path.join(sb.repo, 'tmp', 'issue-12.json'), 'utf8'));
      assert.deepEqual(doc.base, { default_branch: 'trunk', sha: gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim() });
      assert.ok(doc.contract && doc.number === 12, 'the rest of the file is issue-contract\'s');
      // contract-check on that file needs no --base.
      const cc = spawnSync(process.execPath, [CHECK, '--repo-root', sb.repo, '--phase', 'start', '--spec-source', 'git', '--issue-json', path.join(sb.repo, 'tmp', 'issue-12.json')], { cwd: sb.repo, env: sb.env, encoding: 'utf8' });
      assert.equal(cc.status, 0, cc.stderr);
    });
  });

  test('CT-IG-28 (review round 2 F5, rewritten by CT-IG-40): a trusted bug with no spec_refs and no bug spec stops with exit 6; a feature stays silent', () => {
    withSandbox((sb) => {
      sb.fixture({ body: meta(['schema: 2', 'track: bug', 'touches:', '  - core/**']) });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 6, r.stderr);
      assert.doesNotMatch(r.stderr, /bug_spec_deferred/);
      sb.fixture();
      assert.equal(sb.gate(ARGS()).stderr, '', 'a passing feature issue is still silent');
    });
  });

  test('CT-IG-28 (review round 2 G2-N4): a missing spec cited as docs/specs//x.md is named, collapsed, in G1b', () => {
    withSandbox({ spec: false }, (sb) => {
      sb.fixture({ body: meta(['schema: 2', 'track: feature', 'touches:', '  - core/**', 'spec_refs:', '  - docs/specs//demo.md#Architecture']) });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 5, r.stderr);
      assert.equal(r.stderr, '#12 cites docs/specs/demo.md, which is not on trunk and has no open PR. Re-run /spec #12 or close the issue.\n');
    });
  });

  test('CT-IG-28 (review round 2 N3): a symbolic refs/remotes/origin/<default> is refused (exit 1), not followed', () => {
    withSandbox({ spec: false }, (sb) => {
      sb.fixture();
      const other = path.join(sb.dir, 'other');
      hermeticGit(sb.dir, ['clone', '-q', '-b', 'trunk', sb.bare, other], G);
      gitC(other, ['checkout', '-q', '-b', 'spec/demo']);
      fs.mkdirSync(path.join(other, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(other, 'docs', 'specs', 'demo.md'), SPEC);
      gitC(other, ['add', '-A']);
      gitC(other, ['commit', '-q', '-m', 'spec PR, not merged']);
      gitC(other, ['push', '-q', 'origin', 'spec/demo']);
      gitC(sb.repo, ['fetch', '-q', 'origin']);
      gitC(sb.repo, ['symbolic-ref', 'refs/remotes/origin/trunk', 'refs/remotes/origin/spec/demo']);
      const r = sb.gate(ARGS());
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /refs\/remotes\/origin\/trunk was not fetched, or is a symbolic ref/);
    });
  });

  test('CT-IG-28 (review F1): a tag, local branch, $GIT_DIR file or replace ref named origin/<default> cannot make an unmerged spec pass', () => {
    const plants = {
      'tag origin/trunk': (repo, sha) => gitC(repo, ['tag', 'origin/trunk', sha]),
      'branch origin/trunk': (repo, sha) => gitC(repo, ['branch', 'origin/trunk', sha]),
      '$GIT_DIR/origin/trunk': (repo, sha) => { fs.mkdirSync(path.join(repo, '.git', 'origin'), { recursive: true }); fs.writeFileSync(path.join(repo, '.git', 'origin', 'trunk'), `${sha}\n`); },
      'replace ref': (repo, sha) => gitC(repo, ['replace', '-f', gitC(repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim(), sha]),
    };
    for (const [label, plant] of Object.entries(plants)) {
      withSandbox({ spec: false }, (sb) => {
        sb.fixture();
        gitC(sb.repo, ['checkout', '-q', '-b', 'side']);
        fs.mkdirSync(path.join(sb.repo, 'docs', 'specs'), { recursive: true });
        fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'demo.md'), SPEC);
        gitC(sb.repo, ['add', '-A']);
        gitC(sb.repo, ['commit', '-q', '-m', 'local spec, never pushed']);
        const sha = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
        gitC(sb.repo, ['checkout', '-q', 'trunk']);
        plant(sb.repo, sha);
        const r = sb.gate(ARGS());
        assert.equal(r.code, 5, `${label}: ${r.stderr}`);
        assert.match(r.stderr, /#12 cites docs\/specs\/demo\.md, which is not on /, label);
      });
    }
  });

  test('CT-IG-28 (review F1): a tag named origin/<default> pushed to origin by a collaborator is not fetched and changes nothing', () => {
    withSandbox({ spec: false }, (sb) => {
      sb.fixture();
      assert.equal(sb.gate(ARGS()).code, 5);
      const other = path.join(sb.dir, 'collab');
      hermeticGit(sb.dir, ['clone', '-q', '-b', 'trunk', sb.bare, other], G);
      gitC(other, ['checkout', '-q', '-b', 'spec/demo']);
      fs.mkdirSync(path.join(other, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(other, 'docs', 'specs', 'demo.md'), SPEC);
      gitC(other, ['add', '-A']);
      gitC(other, ['commit', '-q', '-m', 'spec PR, not merged']);
      gitC(other, ['push', '-q', 'origin', 'spec/demo']);
      gitC(other, ['tag', 'origin/trunk']);
      gitC(other, ['push', '-q', 'origin', 'refs/tags/origin/trunk']);
      const r = sb.gate(ARGS());
      assert.equal(r.code, 5, r.stderr);
      assert.equal(gitC(sb.repo, ['tag', '-l']).trim(), '', 'the gate fetched no tag');
    });
  });

  for (const head of ['spec/demo', 'spec/fleet-a/demo']) {
    test(`CT-IG-28: exit 5 with an open PR on head ${head} prints G1 naming the PR`, () => {
      withSandbox({ spec: false }, (sb) => {
        sb.fixture({ prs: [
          { number: 3, headRefName: 'spec/other', isCrossRepository: false },
          { number: 4, headRefName: 'spec/demo-two', isCrossRepository: false },
          { number: 5, headRefName: 'spec/a/b/demo', isCrossRepository: false },
          { number: 6, headRefName: 'feature/spec/demo', isCrossRepository: false },
          { number: 8, headRefName: head, isCrossRepository: true },
          { number: 9, headRefName: head, isCrossRepository: false },
          { number: 10, headRefName: head, isCrossRepository: false },
        ] });
        const r = sb.gate(ARGS());
        assert.equal(r.code, 5, r.stderr);
        assert.equal(r.stderr, 'Spec PR #9 for #12 is open, not merged. Merge it to approve the spec.\n');
        assert.equal(r.stdout, '');
        const call = sb.log().find((a) => a[0] === 'pr');
        assert.deepEqual(call.slice(0, 6), ['pr', 'list', '--repo', 'acme/widget', '--state', 'open']);
      });
    });
  }

  test('CT-IG-28: exit 5 with no open PR on the spec head (a fork PR, a look-alike head) prints G1b', () => {
    withSandbox({ spec: false }, (sb) => {
      sb.fixture({ prs: [{ number: 8, headRefName: 'spec/demo', isCrossRepository: true }, { number: 4, headRefName: 'spec/demo-two', isCrossRepository: false }] });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 5);
      assert.equal(r.stderr, '#12 cites docs/specs/demo.md, which is not on trunk and has no open PR. Re-run /spec #12 or close the issue.\n', 'G1b names the actual default branch');
    });
  });

  test('CT-IG-28 (review R2-S3): a failed PR lookup prints the lookup error only, never G1b; the exit code is still contract-check\'s', () => {
    withSandbox({ spec: false }, (sb) => {
      sb.fixture({ prError: 'gh: HTTP 502' });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 5);
      assert.equal(r.stderr, 'start-gate: docs/specs/demo.md is not on trunk, and the spec PR lookup failed: gh: HTTP 502\n');
      assert.doesNotMatch(r.stderr, /has no open PR|Re-run \/spec/, 'nothing was checked, so G1b is not printed');
    });
  });

  test('CT-IG-28 (review G#8): contract-check\'s usage exit 2 is start-gate\'s exit 1, never its own "bad arguments" 2', () => {
    withSandbox((sb) => {
      sb.fixture();
      // A copy of the installed layout whose contract-check exits 2 as a usage error, as a flag drift would.
      const lay = path.join(sb.dir, 'layout');
      fs.cpSync(path.join(HERE, '..', 'lib'), path.join(lay, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(lay, 'scripts'));
      fs.copyFileSync(GATE, path.join(lay, 'scripts', 'start-gate.mjs'));
      fs.writeFileSync(path.join(lay, 'lib', 'contract-check.mjs'), [
        `export * from ${JSON.stringify(pathToFileURL(CHECK).href)};`,
        "import { isMainEntry } from './is-main.mjs';",
        "if (isMainEntry(import.meta.url)) { process.stderr.write('contract-check: Unknown option \\'--spec-source\\'\\n'); process.exit(2); }",
      ].join('\n'));
      const r = spawnSync(process.execPath, [path.join(lay, 'scripts', 'start-gate.mjs'), ...ARGS()], { cwd: sb.repo, env: sb.env, encoding: 'utf8', timeout: 60000 });
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /contract-check: Unknown option/);
      assert.match(r.stderr, /start-gate: contract-check refused the arguments start-gate passed it \(its exit 2\)/);
    });
  });

  test('CT-IG-28: exit 7 prints G4', () => {
    withSandbox((sb) => {
      sb.fixture({ body: META_NO_REFS });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 7, r.stderr);
      assert.equal(r.stderr, '#12 has no spec. Run /spec #12.\n');
      assert.equal(sb.log().some((a) => a[0] === 'pr'), false);
    });
  });

  test('CT-IG-28, CT-IG-43: exit 9 prints G6, which from P6 ends with the /file-issue #<n> clause', () => {
    withSandbox((sb) => {
      sb.fixture({ body: 'No meta block here.' });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 9, r.stderr);
      assert.equal(r.stderr, '#12 has no trusted engsys meta. Run /spec #12. If it is a bug, run /file-issue #12.\n');
      assert.ok(r.stderr.trimEnd().endsWith('If it is a bug, run /file-issue #12.'));
    });
  });

  test('CT-IG-28: a meta block written by someone who is not an operator is not trusted: exit 9', () => {
    withSandbox((sb) => {
      sb.fixture({ graphql: { issue: { ...issueNode(META_OK), author: { __typename: 'User', login: 'mallory', databaseId: 666 } }, 'comments:first': NO_COMMENTS } });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 9, r.stderr);
      assert.ok(r.stderr.trimEnd().endsWith('#12 has no trusted engsys meta. Run /spec #12. If it is a bug, run /file-issue #12.'));
    });
  });

  test('CT-IG-28: a fetch failure is non-zero, never 0 (issue unreadable, and git fetch failing)', () => {
    withSandbox((sb) => {
      sb.fixture({ graphql: { issue: { __status: 502 } } });
      const r = sb.gate(ARGS());
      assert.notEqual(r.code, 0);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /issue-contract fetch of #12 failed/);
      assert.ok(!/Run \/spec/.test(r.stderr), 'no catalog message is guessed when nothing was read');
      // A stale tmp/issue-12.json from an earlier run must not be what the gate decides on.
      sb.fixture();
      assert.equal(sb.gate(ARGS()).code, 0);
      sb.fixture({ graphql: { issue: { __status: 502 } } });
      assert.equal(sb.gate(ARGS()).code, 1);
    });
    withSandbox((sb) => {
      sb.fixture();
      fs.rmSync(sb.bare, { recursive: true, force: true });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 1);
      assert.match(r.stderr, /git fetch failed/);
      assert.deepEqual(sb.log(), [], 'no gh call after a failed git fetch');
    });
  });

  test('CT-IG-28: argument `12;rm` (and every non-digit form) is refused before any git or gh call', () => {
    withSandbox((sb) => {
      sb.fixture();
      const outside = path.join(sb.dir, 'not-a-repo');
      fs.mkdirSync(outside);
      for (const bad of ['12;rm', '12 ', '', '-1', '+12', '0', '012', '1e3', '$(id)', '12\n13', '１２', '99999999999']) {
        // From a directory that is no git checkout: any git call would report that instead of the refusal.
        for (const cwd of [outside, sb.repo]) {
          const r = sb.gate([bad, '--repo', 'acme/widget'], { cwd });
          assert.equal(r.code, 2, `${JSON.stringify(bad)}: ${r.stderr}`);
          assert.match(r.stderr, /the issue number must be digits|Unknown option/, JSON.stringify(bad)); // `-1` is stopped by the option parser, the rest by the digits check
          assert.ok(!/not inside a git checkout/.test(r.stderr), `${JSON.stringify(bad)} reached git`);
        }
      }
      assert.deepEqual(sb.log(), [], 'the gh stub log is empty');
      assert.ok(!fs.existsSync(path.join(sb.repo, 'tmp')), 'nothing was fetched');
      assert.ok(!fs.existsSync(path.join(sb.repo, '.git', 'FETCH_HEAD')), 'git fetch never ran');
    });
  });

  test('CT-IG-28 (amendment): --repo is required and validated like issue-contract: a missing or invalid one is exit 2 before any git or gh call', () => {
    withSandbox((sb) => {
      sb.fixture();
      const outside = path.join(sb.dir, 'not-a-repo');
      fs.mkdirSync(outside);
      const cases = [[['12'], /--repo owner\/name is required/], [['12', '--repo', ''], /--repo owner\/name is required/], [['12', '--repo', 'widget'], /--repo must be owner\/name/],
        [['12', '--repo', 'acme/widget;rm'], /--repo must be owner\/name/], [['12', '--repo', 'acme/..'], /--repo must be owner\/name/], [['12', '--repo', '-x/widget'], /ambiguous/],
        [['12', '13', '--repo', 'acme/widget'], /usage/], [[], /usage/], [['12', '--repo', 'acme/widget', '--bogus'], /start-gate:/]];
      for (const [args, re] of cases) {
        const r = sb.gate(args, { cwd: outside });
        assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
        assert.match(r.stderr, re);
        assert.ok(!/not inside a git checkout/.test(r.stderr), `${args.join(' ')} reached git`);
      }
      assert.deepEqual(sb.log(), []);
    });
  });

  test('CT-IG-28 (amendment): --repo is never inferred from origin: a --repo that is not the clone\'s origin is not fetched for', () => {
    withSandbox((sb) => {
      sb.fixture();
      const r = sb.gate(['12', '--repo', 'other/place']);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /issue-contract fetch of #12 failed/);
      assert.match(r.stderr, /is not this checkout's origin/);
      assert.deepEqual(sb.log(), [], 'no gh call for the wrong repository');
    });
  });

  test('CT-IG-28 (amendment): each `warnings` entry of the file is printed on stderr once, before the verdict; a pass stays rc 0', () => {
    withSandbox((sb) => {
      sb.fixture({ operators: null }); // no operator config anywhere: the gh user is the sole operator
      const r = sb.gate(ARGS());
      assert.equal(r.code, 0, r.stderr);
      const doc = JSON.parse(fs.readFileSync(path.join(sb.repo, 'tmp', 'issue-12.json'), 'utf8'));
      assert.deepEqual(doc.warnings, ['operator_source_default']);
      assert.equal(r.stderr.split('operator_source_default').length - 1, 1, `printed once: ${r.stderr}`);
      assert.match(r.stderr, /^start-gate: warning: operator_source_default \(/);
      // And ahead of a failing verdict.
      sb.fixture({ operators: null, body: META_NO_REFS });
      const r7 = sb.gate(ARGS());
      assert.equal(r7.code, 7);
      const [warn, verdict] = [r7.stderr.indexOf('operator_source_default'), r7.stderr.indexOf('#12 has no spec.')];
      assert.ok(warn >= 0 && verdict >= 0, `both the warning and the verdict are printed (review R2-S6): ${r7.stderr}`);
      assert.ok(warn < verdict, r7.stderr);
    });
  });

  test('CT-IG-28: messages are on stderr, stdout stays empty, and rc equals contract-check\'s on the file just written', () => {
    withSandbox({ spec: false }, (sb) => {
      for (const [fx, want] of [[{ body: META_OK }, 5], [{ body: META_NO_REFS }, 7], [{ body: 'nothing' }, 9]]) {
        sb.fixture(fx);
        const r = sb.gate(ARGS());
        assert.equal(r.stdout, '', `want ${want}`);
        assert.ok(r.stderr.length > 0);
        const cc = spawnSync(process.execPath, [CHECK, '--repo-root', sb.repo, '--phase', 'start', '--spec-source', 'git', '--base', 'refs/remotes/origin/trunk', '--issue-json', path.join(sb.repo, 'tmp', 'issue-12.json')], { cwd: sb.repo, env: sb.env, encoding: 'utf8' });
        assert.equal(cc.status, want);
        assert.equal(r.code, cc.status);
      }
    });
  });

  test('CT-IG-28: a decoy GIT_DIR in the environment redirects nothing (the gate still reads the clone)', () => {
    withSandbox((sb) => {
      sb.fixture();
      const decoy = path.join(sb.dir, 'decoy');
      hermeticGit(sb.dir, ['init', '-q', decoy], G);
      const r = sb.gate(ARGS(), { extraEnv: { GIT_DIR: path.join(decoy, '.git'), GIT_WORK_TREE: decoy } });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stderr, '');
      assert.ok(fs.existsSync(path.join(sb.repo, 'tmp', 'issue-12.json')), 'the file went to the clone, not the decoy');
      assert.ok(!fs.existsSync(path.join(decoy, 'tmp')));
      assert.ok(!fs.existsSync(path.join(decoy, '.git', 'FETCH_HEAD')), 'git fetch did not run in the decoy');
    });
  });

  test('CT-IG-28: --help exits 0 on stdout', () => {
    withSandbox((sb) => {
      const r = sb.gate(['--help'], { cwd: sb.dir });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /start-gate\.mjs <n> --repo <owner\/name>/);
      assert.equal(r.stderr, '');
      assert.deepEqual(sb.log(), []);
    });
  });
});

// --- Round 3 (N5): the pr-phase check in one process ---------------------------------------------------
describe('CT-IG-28 (round 3 N5): start-gate.mjs --phase pr, the Phase 3 contract check with no file in between', () => {
  const TIER_S = (status, tier = 'S', rows = ['| `CT-DEMO-01` | a | b |'], outcome = 'Not yet shipped.') => [
    '---', 'spec_id: SPEC-2026-DEMO', `status: ${status}`, `tier: ${tier}`, 'owners: [eric]', 'generated: 2026-12-01', 'issues: [12]',
    ...(tier === 'S' ? [] : ['non_negotiable_anchors:', '  - NA-X-1: anchor']), '---', '',
    '# Demo', '', '## Architecture', '', '| Case ID | Scenario | Expected |', '| :--- | :--- | :--- |', ...rows, '', '## Outcome', '', outcome, ''].join('\n');
  /** A sandbox whose trunk carries a Tier S spec with a CT row, a test naming it, and a `work` branch checked out. */
  function prSandbox() {
    const sb = sandbox({ spec: false });
    fs.mkdirSync(path.join(sb.repo, 'docs', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'demo.md'), TIER_S('active'));
    fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, 'core', 'demo.test.mjs'), '// CT-DEMO-01\n');
    gitC(sb.repo, ['add', '-A']);
    gitC(sb.repo, ['commit', '-q', '-m', 'tier s spec']);
    gitC(sb.repo, ['push', '-q', 'origin', 'trunk']);
    gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
    sb.fixture();
    sb.commit = (files) => {
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(sb.repo, rel)), { recursive: true });
        fs.writeFileSync(path.join(sb.repo, rel), text);
      }
      gitC(sb.repo, ['add', '-A']);
      gitC(sb.repo, ['commit', '-q', '-m', 'work']);
    };
    return sb;
  }
  const PR = (...issues) => [...(issues.length ? issues : ['12']), '--repo', 'acme/widget', '--phase', 'pr'];
  const json = (r) => JSON.parse(r.stdout);

  test('a shipped Tier S spec plus declared code passes; the result is contract-check\'s JSON and no tmp/issue file is written', () => {
    const sb = prSandbox();
    try {
      sb.commit({ 'core/feature.mjs': '// code\n', 'docs/specs/demo.md': TIER_S('shipped', 'S', undefined, 'Shipped in #12.') });
      const r = sb.gate(PR());
      assert.equal(r.code, 0, r.stderr);
      const res = json(r);
      assert.equal(res.status, 'ok');
      assert.equal(res.phase, 'pr');
      assert.deepEqual(res.implicitTouches, ['docs/specs/demo.md']);
      assert.deepEqual(res.base, { default_branch: 'trunk', sha: gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim() });
      assert.ok(!fs.existsSync(path.join(sb.repo, 'tmp', 'issue-12.json')), 'no file is handed from one step to the next');
    } finally {
      sb.done();
    }
  });

  test('a tier rewrite, a dropped CT row and an undeclared file each fail; a planted tmp/issue-12.json changes nothing', () => {
    const sb = prSandbox();
    try {
      // What a watcher left behind by a worker would write (review round 3 N5): base = HEAD, legacy contract.
      fs.mkdirSync(path.join(sb.repo, 'tmp'), { recursive: true });
      sb.commit({ 'core/feature.mjs': '// code\n', 'evil/x.sh': 'echo\n', 'docs/specs/demo.md': TIER_S('active', 'M', []) });
      fs.writeFileSync(path.join(sb.repo, 'tmp', 'issue-12.json'), JSON.stringify({ repo: 'acme/widget', number: 12, contract: { meta: { schema: '1', touches: ['**'] } }, base: { default_branch: 'trunk', sha: gitC(sb.repo, ['rev-parse', 'HEAD']).trim() } }));
      fs.rmSync(path.join(sb.repo, 'core', 'demo.test.mjs'));
      const r = sb.gate(PR());
      assert.equal(r.code, 1, r.stderr);
      const res = json(r);
      assert.equal(res.status, 'undeclared_touches');
      assert.deepEqual(res.undeclaredTouches, ['evil/x.sh']);
      assert.match(res.errors.join('\n'), /spec_not_shipped: docs\/specs\/demo\.md is tier S/);
      assert.deepEqual(res.missingCaseIds, ['CT-DEMO-01']);
      assert.match(r.stderr, /^start-gate: Undeclared file touches/m);
    } finally {
      sb.done();
    }
  });

  test('several issues are checked together (their touches add up); a fetch or base failure is exit 1; bad arguments are exit 2', () => {
    const sb = prSandbox();
    try {
      sb.commit({ 'core/feature.mjs': '// code\n', 'docs/specs/demo.md': TIER_S('shipped', 'S', undefined, 'Shipped in #12.') });
      const two = sb.gate(PR('12', '13'));
      assert.equal(two.code, 0, two.stderr);
      assert.equal(sb.log().filter((a) => a[0] === 'api' && a[1] === 'graphql').length >= 2, true, 'both issues were fetched');
      sb.fixture({ graphql: { issue: { __status: 502 } } });
      const bad = sb.gate(PR());
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /#12 could not be read|the fetch of #12 failed/);
      sb.fixture({ rest: { '/repos/acme/widget': { status: 404, json: {} } } });
      assert.equal(sb.gate(PR()).code, 1);
      for (const args of [['--repo', 'acme/widget', '--phase', 'pr'], ['12', '--repo', 'acme/widget', '--phase', 'merge'], ['12', '13', '--repo', 'acme/widget'], ['12', 'x', '--repo', 'acme/widget', '--phase', 'pr']]) {
        assert.equal(sb.gate(args).code, 2, args.join(' '));
      }
    } finally {
      sb.done();
    }
  });

  test('#371 review M1: an info/grafts file cannot move the merge base past an undeclared file', () => {
    const sb = prSandbox();
    try {
      sb.commit({ 'evil/x.sh': 'echo\n' });
      const evil = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      sb.commit({ 'core/feature.mjs': '// code\n', 'docs/specs/demo.md': TIER_S('shipped', 'S', undefined, 'Shipped in #12.') });
      const before = sb.gate(PR());
      assert.equal(before.code, 1, before.stderr);
      assert.deepEqual(json(before).undeclaredTouches, ['evil/x.sh']);
      // The worker grafts the commit that adds evil/x.sh in under trunk's tip (and gives it the tip's own parents, so
      // the history has no cycle): plain git now sees that commit as already on trunk, so `trunk...HEAD` leaves it out.
      const [tip, ...parents] = gitC(sb.repo, ['rev-list', '--parents', '-n', '1', 'refs/remotes/origin/trunk']).trim().split(' ');
      const gitDir = gitC(sb.repo, ['rev-parse', '--absolute-git-dir']).trim();
      fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
      fs.writeFileSync(path.join(gitDir, 'info', 'grafts'), `${[evil, ...parents].join(' ')}\n${[tip, ...parents, evil].join(' ')}\n`);
      assert.equal(gitC(sb.repo, ['merge-base', 'refs/remotes/origin/trunk', 'HEAD']).trim(), evil, 'control: the graft does move plain git\'s merge base');
      const after = sb.gate(PR());
      assert.equal(after.code, 1, after.stderr);
      assert.deepEqual(json(after).undeclaredTouches, ['evil/x.sh'], 'the gate ignores the graft');
    } finally {
      sb.done();
    }
  });

  test('#371 review round 2 N1: a forged commit-graph cannot move the merge base past an undeclared file', () => {
    const sb = prSandbox();
    try {
      sb.commit({ 'evil/x.sh': 'echo\n' });
      const evil = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
      sb.commit({ 'core/feature.mjs': '// code\n', 'docs/specs/demo.md': TIER_S('shipped', 'S', undefined, 'Shipped in #12.') });
      const before = sb.gate(PR());
      assert.deepEqual([before.code, json(before).undeclaredTouches], [1, ['evil/x.sh']], before.stderr);
      // The worker slips evil in under trunk's tip, as the tip's parent's parent, as the graph tells it.
      forgeCommitGraph(sb.repo, gitC, { commit: evil, under: gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk^']).trim() });
      assert.equal(gitC(sb.repo, ['merge-base', 'refs/remotes/origin/trunk', 'HEAD']).trim(), evil, 'control: plain git follows the forged graph');
      assert.ok(!gitC(sb.repo, ['diff', '--name-only', 'refs/remotes/origin/trunk...HEAD']).includes('evil/x.sh'), 'control: plain git\'s trunk...HEAD leaves evil/x.sh out');
      const after = sb.gate(PR());
      assert.equal(after.code, 1, after.stderr);
      assert.deepEqual(json(after).undeclaredTouches, ['evil/x.sh'], 'the gate ignores the forged graph');
    } finally {
      sb.done();
    }
  });

  test('round 4 N10: a base equal to HEAD (no commits on the branch, or origin moved to HEAD) is exit 1, never a pass', () => {
    const sb = prSandbox();
    try {
      const r = sb.gate(PR());
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /the base, refs\/remotes\/origin\/trunk \([0-9a-f]{12}\), is the checked-out HEAD/);
      assert.equal(r.stdout, '', 'no verdict');
      // The PR's own commit pushed to origin's default branch: the base is HEAD again.
      sb.commit({ 'core/feature.mjs': '// code\n', 'evil/x.sh': 'echo\n' });
      gitC(sb.repo, ['push', '-q', 'origin', 'HEAD:trunk']);
      assert.equal(sb.gate(PR()).code, 1);
    } finally {
      sb.done();
    }
  });

  test('round 4 N15: a repeated --phase is a usage error (exit 2), in start-gate and in contract-check', () => {
    withSandbox((sb) => {
      sb.fixture();
      for (const args of [['12', '--repo', 'acme/widget', '--phase', 'pr', '--phase', 'start'], ['12', '--repo', 'acme/widget', '--phase=start', '--phase=start']]) {
        const r = sb.gate(args);
        assert.equal(r.code, 2, args.join(' '));
        assert.match(r.stderr, /--phase given more than once/);
      }
      assert.deepEqual(sb.log(), [], 'refused before any gh call');
      const cc = spawnSync(process.execPath, [CHECK, '--repo-root', sb.repo, '--phase', 'pr', '--phase', 'start', '--base', 'refs/remotes/origin/trunk'], { cwd: sb.repo, env: sb.env, encoding: 'utf8' });
      assert.equal(cc.status, 2);
      assert.match(cc.stderr, /--phase given more than once/);
    });
  });

  test('review G#1/F3: the Phase 3 command each caller documents, run as written, fails a tier rewrite and passes a shipped spec', () => {
    const ROOT = path.resolve(HERE, '..', '..');
    for (const rel of ['core/workflows/agent-implementation-workflow.md', 'core/agents/isabelle.md', 'core/workflows/implement-project-workflow.md', 'core/commands/implement-issue.md']) {
      const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter((l) => /start-gate\.mjs [^`\n]*--phase pr\b/.test(l));
      assert.ok(lines.length >= 1, `${rel} documents the Phase 3 command`);
      for (const line of lines) {
        const cmd = line.slice(line.indexOf('start-gate.mjs') + 'start-gate.mjs'.length).split(/`|\s#\s/)[0].replace(/\[[^\]]*\]/g, ' ');
        const argv = cmd.trim().split(/\s+/).map((t) => (/^(<n>|<num>|\$ARGUMENTS)$/.test(t) ? '12' : t === '<owner/name>' ? 'acme/widget' : t));
        for (const [label, spec, want] of [['tier S rewritten to M, left active', TIER_S('active', 'M'), 1], ['shipped with a filled Outcome', TIER_S('shipped', 'S', undefined, 'Shipped in #12.'), 0]]) {
          const sb = prSandbox();
          try {
            sb.commit({ 'core/feature.mjs': '// code\n', 'docs/specs/demo.md': spec });
            // A documented --pr-body-file (#377) names the body Phase 4 writes; give it one, untracked as tmp/ is.
            const at = argv.indexOf('--pr-body-file');
            if (at !== -1) {
              fs.mkdirSync(path.dirname(path.join(sb.repo, argv[at + 1])), { recursive: true });
              fs.writeFileSync(path.join(sb.repo, argv[at + 1]), '## Summary\n\nThe work.\n');
            }
            const r = sb.gate(argv);
            assert.equal(r.code, want, `${rel} (${label}): ${line.trim().slice(0, 140)} -> ${r.stderr}`);
            if (want) assert.equal(json(r).status, 'spec_not_shipped', `${rel} (${label})`);
          } finally {
            sb.done();
          }
        }
      }
    }
  });
});

// --- #377: --phase pr takes the PR body ---------------------------------------------------------------
describe('#377 start-gate.mjs --phase pr --pr-body-file: the co-commit justification is judged as at the merge gate', () => {
  const TIER_S_SHIPPED = ['---', 'spec_id: SPEC-2026-DEMO', 'status: shipped', 'tier: S', 'owners: [eric]', 'generated: 2026-12-01', 'issues: [12]', '---', '',
    '# Demo', '', '## Architecture', '', '| Case ID | Scenario | Expected |', '| :--- | :--- | :--- |', '| `CT-DEMO-01` | a | b |', '', '## Outcome', '', 'Shipped in #12.', ''].join('\n');
  /** origin/trunk holds the active Tier S spec; the `work` branch ships it, adds declared code and an undeclared evil/x.sh. */
  function bodySandbox() {
    const sb = sandbox({ spec: false });
    fs.mkdirSync(path.join(sb.repo, 'docs', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'demo.md'), TIER_S_SHIPPED.replace('status: shipped', 'status: active').replace('Shipped in #12.', 'Not yet shipped.'));
    fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, 'core', 'demo.test.mjs'), '// CT-DEMO-01\n');
    gitC(sb.repo, ['add', '-A']);
    gitC(sb.repo, ['commit', '-q', '-m', 'tier s spec']);
    gitC(sb.repo, ['push', '-q', 'origin', 'trunk']);
    gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
    fs.mkdirSync(path.join(sb.repo, 'evil'), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, 'core', 'feature.mjs'), '// code\n');
    fs.writeFileSync(path.join(sb.repo, 'evil', 'x.sh'), 'echo\n');
    fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'demo.md'), TIER_S_SHIPPED);
    gitC(sb.repo, ['add', '-A']);
    gitC(sb.repo, ['commit', '-q', '-m', 'work']);
    sb.fixture();
    sb.body = (text, name = 'pr-body.md') => {
      const f = path.join(sb.dir, name);
      fs.writeFileSync(f, text);
      return f;
    };
    return sb;
  }
  const PR = (...extra) => ['12', '--repo', 'acme/widget', '--phase', 'pr', ...extra];
  const verdict = (res) => ({ ok: res.ok, status: res.status, exitCode: res.exitCode, undeclaredTouches: res.undeclaredTouches, warnings: res.warnings, errors: res.errors });
  const JUSTIFIED = '## Summary\n\nThe fix.\n\n### Co-commit justification\n\nevil/x.sh: the hook the fix needs.\n\nCloses #12\n';

  // #515 (the review-514 probe): a justification naming an undeclared Dockerfile no longer clears it, on any route.
  test('#515: an undeclared Dockerfile named in the justification fails; the ordinary file beside it is still cleared', () => {
    const sb = bodySandbox();
    try {
      fs.writeFileSync(path.join(sb.repo, 'Dockerfile'), 'FROM scratch\n');
      gitC(sb.repo, ['add', '-A']);
      gitC(sb.repo, ['commit', '-q', '-m', 'docker']);
      const html = RENDERS[JUSTIFIED];
      assert.ok(html && html.includes('evil/x.sh'), 'the recorded rendering of JUSTIFIED');
      const body = JUSTIFIED.replace('evil/x.sh: the hook the fix needs.', 'evil/x.sh: the hook the fix needs.\n\nDockerfile: the image the fix needs.');
      const bodyHtml = html.replace('</p>\n<p dir="auto">Closes', '</p>\n<p dir="auto">Dockerfile: the image the fix needs.</p>\n<p dir="auto">Closes');
      assert.notEqual(bodyHtml, html, 'the rendering names Dockerfile');
      sb.fixture({ markdown: { [body]: bodyHtml } });
      const r = sb.gate(PR('--pr-body-file', sb.body(body)));
      assert.equal(r.code, 1, r.stderr);
      const res = JSON.parse(r.stdout);
      assert.deepEqual([res.status, res.unjustifiedTouches], ['undeclared_touches', ['Dockerfile']]);
      assert.match(r.stderr, /start-gate: sensitive_path_not_declared: an undeclared sensitive path, which a co-commit justification cannot clear: `Dockerfile` \(TW-6\)/);
      assert.ok(res.warnings.includes('Undeclared file touches permitted via ### Co-commit justification: evil/x.sh'), 'the ordinary file is still cleared');
    } finally {
      sb.done();
    }
  });

  // #528 review: the pr phase reads security_sensitive_globs for any PR body, not only for a bug.
  test('#515: with a body, an undeclared security_sensitive_globs path (no tripwire) is refused; unreadable globs fail a feature closed', () => {
    const sb = bodySandbox();
    try {
      sb.fixture({ rest: mergeConfig('security_sensitive_globs:\n  - "evil/**"\n') });
      let r = sb.gate(PR('--pr-body-file', sb.body(JUSTIFIED)));
      assert.equal(r.code, 1, r.stderr);
      assert.deepEqual([JSON.parse(r.stdout).status, JSON.parse(r.stdout).unjustifiedTouches], ['undeclared_touches', ['evil/x.sh']]);
      assert.match(r.stderr, /sensitive_path_not_declared: [^\n]*`evil\/x\.sh` \(security_sensitive_globs: evil\/\*\*\)/);
      // Control: the same body clears evil/x.sh when no glob covers it.
      sb.fixture({ rest: mergeConfig('security_sensitive_globs:\n  - "other/**"\n') });
      r = sb.gate(PR('--pr-body-file', sb.body(JUSTIFIED)));
      assert.equal(r.code, 0, r.stderr);
      // Globs that cannot be read fail the feature closed, naming what cannot be decided.
      sb.fixture({ rest: mergeConfig('security_sensitive_globs: oops\n') });
      r = sb.gate(PR('--pr-body-file', sb.body(JUSTIFIED)));
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /cannot read security_sensitive_globs, so which undeclared paths a co-commit justification may clear cannot be decided/);
    } finally {
      sb.done();
    }
  });

  test('with no body the undeclared touch still fails, and the message names --pr-body-file', () => {
    const sb = bodySandbox();
    try {
      const r = sb.gate(PR());
      assert.equal(r.code, 1, r.stderr);
      assert.deepEqual([JSON.parse(r.stdout).status, JSON.parse(r.stdout).undeclaredTouches], ['undeclared_touches', ['evil/x.sh']]);
      assert.match(r.stderr, /start-gate: Undeclared file touches .*evil\/x\.sh.* --pr-body-file <file> \(start-gate\.mjs <n>\.\.\. --phase pr --pr-body-file <file>/);
    } finally {
      sb.done();
    }
  });

  test('each body gets the verdict contract-check gives it through --pr-body-html-file, the path mm-preflight takes', () => {
    const sb = bodySandbox();
    try {
      // The merge gate's call, minus the API plumbing: contract-check's pr phase with GitHub's rendering of the PR body as
      // --pr-body-html-file (#422), on the issue JSON the start gate writes and against the same base.
      assert.equal(sb.gate(['12', '--repo', 'acme/widget']).code, 0, 'the start phase writes tmp/issue-12.json');
      const base = gitC(sb.repo, ['rev-parse', 'refs/remotes/origin/trunk']).trim();
      const bodies = {
        justified: JUSTIFIED,
        'no section': '## Summary\n\nevil/x.sh changed too.\n',
        'an empty section': '## Summary\n\nThe fix.\n\n### Co-commit justification\n\n## Test plan\n\nevil/x.sh\n',
        'the heading in a list item': '- ### Co-commit justification evil/x.sh\n',
        // #422: GitHub drops a leading BOM and shows the heading, so the section counts at both gates.
        'a leading BOM': '\ufeff### Co-commit justification\n\nevil/x.sh: the hook the fix needs.\n',
        empty: '',
      };
      const want = { justified: 0, 'no section': 1, 'an empty section': 1, 'the heading in a list item': 1, 'a leading BOM': 0, empty: 1 };
      for (const [label, text] of Object.entries(bodies)) {
        const f = sb.body(text);
        const gate = sb.gate(PR('--pr-body-file', f));
        const h = sb.body(RENDERS[text], 'pr-body.html');
        const cc = spawnSync(process.execPath, [CHECK, '--repo-root', sb.repo, '--phase', 'pr', '--spec-source', 'git', '--base', base, '--issue-json', 'tmp/issue-12.json', '--pr-body-file', f, '--pr-body-html-file', h],
          { cwd: sb.repo, env: { ...sb.env, GIT_NO_REPLACE_OBJECTS: '1' }, encoding: 'utf8' });
        assert.equal(gate.code, want[label], `${label}: ${gate.stderr}`);
        assert.equal(gate.code, cc.status, `${label}: the same exit as contract-check --pr-body-html-file`);
        assert.deepEqual(verdict(JSON.parse(gate.stdout)), verdict(JSON.parse(cc.stdout)), label);
      }
      const ok = JSON.parse(sb.gate(PR('--pr-body-file', sb.body(JUSTIFIED))).stdout);
      assert.deepEqual(ok.undeclaredTouches, ['evil/x.sh'], 'still listed');
      assert.ok(ok.warnings.includes('Undeclared file touches permitted via ### Co-commit justification: evil/x.sh'), 'and named as a warning the merge gate sees again');
    } finally {
      sb.done();
    }
  });

  test('a body that names the undeclared files outside a co-commit justification section does not clear them', () => {
    const sb = bodySandbox();
    try {
      for (const text of ['## Summary\n\nevil/x.sh: the hook the fix needs.\n', '## Co-commit\n\nevil/x.sh\n', '#### Co-commit justification\n']) {
        const r = sb.gate(PR('--pr-body-file', sb.body(text)));
        assert.equal(r.code, 1, text);
        assert.equal(JSON.parse(r.stdout).status, 'undeclared_touches', text);
      }
    } finally {
      sb.done();
    }
  });

  test('#422: the body is rendered through GitHub (POST /markdown, gfm, the repo as context), and a failed render fails the check', () => {
    const sb = bodySandbox();
    try {
      fs.writeFileSync(sb.env.IC_LOG, '');
      const ok = sb.gate(PR('--pr-body-file', sb.body(JUSTIFIED)));
      assert.equal(ok.code, 0, ok.stderr);
      assert.ok(sb.log().some((a) => a.join(' ') === 'api -X POST markdown --input -'), 'one render call');
      // The markdown body alone, without GitHub's rendering, clears nothing: a render that fails ends the check.
      sb.fixture({ markdownError: 'gh: HTTP 502 Bad Gateway' });
      const bad = sb.gate(PR('--pr-body-file', sb.body(JUSTIFIED)));
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /start-gate: GitHub could not render the --pr-body-file, so its co-commit justification cannot be read: .*502/);
      assert.equal(bad.stdout, '', 'no verdict');
      // No body, no render call.
      sb.fixture();
      fs.writeFileSync(sb.env.IC_LOG, '');
      sb.gate(PR());
      assert.ok(!sb.log().some((a) => a.includes('markdown')), 'no render without --pr-body-file');
    } finally {
      sb.done();
    }
  });

  test('the body file is untrusted input: a missing file, a directory, a symlink, non-UTF-8 bytes and an oversize body are exit 2, before any gh call', () => {
    const sb = bodySandbox();
    try {
      const real = sb.body(JUSTIFIED);
      const link = path.join(sb.dir, 'link.md');
      fs.symlinkSync(real, link);
      const cases = {
        missing: [path.join(sb.dir, 'nope.md'), /cannot be read: ENOENT/],
        directory: [sb.dir, /is not a regular file/],
        symlink: [link, /is a symbolic link/],
        'non-UTF-8': [sb.body(Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]), 'bad.md'), /is not valid UTF-8/],
        'over 65,536 characters': [sb.body('x'.repeat(MAX_PR_BODY_CHARS + 1), 'big.md'), /more than GitHub's 65536-character PR body limit/],
        // The byte rule, on the bounded read: the message is its own, so the character check below does not stand in for it.
        'over 4 bytes a character': [sb.body(Buffer.alloc(MAX_PR_BODY_CHARS * 4 + 1, 0x78), 'huge.md'), /is more than 262144 bytes, more than a 65536-character PR body can be/],
        empty: ['', /is not a regular file/],
      };
      fs.writeFileSync(sb.env.IC_LOG, '');
      for (const [label, [file, re]] of Object.entries(cases)) {
        const r = sb.gate(PR('--pr-body-file', file));
        assert.equal(r.code, 2, `${label}: ${r.stderr}`);
        assert.match(r.stderr, re, label);
        assert.equal(r.stdout, '', `${label}: no verdict`);
      }
      assert.deepEqual(sb.log(), [], 'refused before any gh call');
      // The flag belongs to --phase pr, and is given once.
      let r = sb.gate(['12', '--repo', 'acme/widget', '--pr-body-file', real]);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /--pr-body-file goes with --phase pr only/);
      r = sb.gate(PR('--pr-body-file', real, '--pr-body-file', sb.body('', 'other.md')));
      assert.equal(r.code, 2);
      assert.match(r.stderr, /--pr-body-file given more than once/);
      // The read itself is capped: never more than the cap plus one byte, whatever the file holds when it is read.
      const fd = fs.openSync(sb.body('y'.repeat(5000), 'grow.md'), 'r');
      try { assert.equal(readCapped(fd, 100).length, 101, 'stops one byte past the cap'); } finally { fs.closeSync(fd); }
      const fd2 = fs.openSync(sb.body('y'.repeat(100), 'exact.md'), 'r');
      try { assert.equal(readCapped(fd2, 100).length, 100, 'a file at the cap is read whole'); } finally { fs.closeSync(fd2); }
      // A BOM is kept (as contract-check keeps it), not stripped.
      assert.equal(readPrBodyFile(sb.body('\ufeffx', 'bom.md'), sb.dir).body, '\ufeffx');
      // At the limit is accepted, and a relative path is read from the caller's directory.
      assert.equal(readPrBodyFile(sb.body('é'.repeat(MAX_PR_BODY_CHARS), 'limit.md'), sb.dir).body?.length, MAX_PR_BODY_CHARS);
      assert.equal(readPrBodyFile('pr-body.md', sb.dir).body, fs.readFileSync(path.join(sb.dir, 'pr-body.md'), 'utf8'));
      assert.equal(sb.gate(PR('--pr-body-file', path.relative(sb.repo, real))).code, 0, 'relative to the cwd');
    } finally {
      sb.done();
    }
  });
});

describe('start-gate pure helpers and the message text (#327)', () => {
  test('specSlug takes the slug from a spec_refs path, and only from a spec path', () => {
    assert.equal(specSlug('docs/specs/intent-gradient-universal-specs.md#Architecture Specification'), 'intent-gradient-universal-specs');
    assert.equal(specSlug('docs/specs/demo.md'), 'demo');
    assert.equal(specSlug('docs/specs/sub/demo.v2.md#X'), 'demo.v2');
    for (const bad of ['', 'demo.md', 'docs/other/demo.md', 'docs/specs/../demo.md', '/docs/specs/demo.md', 'docs/specs/demo.txt', 'docs/specs/-x.md', 'docs/specs/a b.md', null]) assert.equal(specSlug(bad), null, String(bad));
  });

  test('isSpecHead accepts spec/<slug> and spec/<fleet>/<slug> only', () => {
    assert.ok(isSpecHead('spec/demo', 'demo'));
    assert.ok(isSpecHead('spec/fleet-1/demo', 'demo'));
    assert.ok(isSpecHead('spec/demo.v2', 'demo.v2'));
    for (const bad of ['spec/demo2', 'spec/xdemo', 'spec/a/b/demo', 'spike/demo', 'proto/demo', 'agent/spec/demo', 'spec/', 'spec//demo', 'spec/demoXv2', 'demo', undefined]) assert.ok(!isSpecHead(bad, 'demo'), String(bad));
    assert.ok(!isSpecHead('spec/demoXv2', 'demo.v2'), 'the dot in a slug is literal');
  });

  test('the messages are the Product § 9 catalog text', () => {
    assert.equal(MESSAGES.G1(12, 9), 'Spec PR #9 for #12 is open, not merged. Merge it to approve the spec.');
    assert.equal(MESSAGES.G1b(12, 'docs/specs/a.md', 'main'), '#12 cites docs/specs/a.md, which is not on main and has no open PR. Re-run /spec #12 or close the issue.');
    assert.equal(MESSAGES.G1b(12, 'docs/specs/a.md', 'trunk'), '#12 cites docs/specs/a.md, which is not on trunk and has no open PR. Re-run /spec #12 or close the issue.');
    assert.equal(MESSAGES.G4(12), '#12 has no spec. Run /spec #12.');
    assert.equal(MESSAGES.G2(12), '#12 is a bug with no bug spec. Run /file-issue #12 to analyse it, then re-run /implement-issue 12.');
    assert.equal(MESSAGES.G3(12, 'malformed_block'), 'A bug-spec block on #12 was ignored: malformed_block.');
    assert.equal(MESSAGES.G5(12, '.github/workflows/x.yml'), '#12 touches .github/workflows/x.yml: a bug spec cannot cover it. Run /spec #12 to write a Tier M spec on this issue.');
    assert.equal(MESSAGES.G6(12), '#12 has no trusted engsys meta. Run /spec #12. If it is a bug, run /file-issue #12.');
  });
});

// ---------------------------------------------------------------------------------------------
// CT-IG-43: the bug messages G2, G3, G5 and the G6 clause; the bug branch's inputs (#339)
// ---------------------------------------------------------------------------------------------

const BUG_OPEN = ['<', '!-- engsys:', 'bug-spec -->'].join('');
const BUG_CLOSE = ['<', '!-- /engsys:', 'bug-spec -->'].join('');
const bugBlock = (regression = 'CT-FOO-01') => [BUG_OPEN, '### Root cause', 'r', '### Fix', 'f', '### Out of scope', 'o', '### Regression test', regression, BUG_CLOSE].join('\n');
const bugMetaLines = (touches = 'core/**') => ['schema: 2', 'track: bug', 'touches:', `  - ${touches}`];
const bugBody = (touches, block = bugBlock()) => `${meta(bugMetaLines(touches))}\n\n${block}`;
const commentNode = (i, login, id, body) => ({ id: `C${i}`, databaseId: 500 + i, url: `https://github.com/acme/widget/issues/12#issuecomment-${500 + i}`, createdAt: `2026-11-0${i + 1}T00:00:00Z`, body,
  authorAssociation: 'COLLABORATOR', lastEditedAt: null, author: { __typename: 'User', login, databaseId: id }, userContentEdits: { totalCount: 0, nodes: [] } });
/** Commit `files` on origin/trunk (the default branch), as the operator would have merged them. */
function onDefaultBranch(sb, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(sb.repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, rel), text);
  }
  gitC(sb.repo, ['add', '-A']);
  gitC(sb.repo, ['commit', '-q', '-m', 'config']);
  gitC(sb.repo, ['push', '-q', 'origin', 'trunk']);
}
const mergeConfig = (extra) => ({ '/repos/acme/widget/contents/.claude/merge-monster.yml?ref=trunk': contentsOf('.claude/merge-monster.yml', `operators:\n  - solo:42\n${extra}`) });

describe('CT-IG-43: start-gate bug messages (#339)', () => {
  test('CT-IG-43: exit 6 with an ignored malformed_block gives G3 naming malformed_block, then G2', () => {
    withSandbox((sb) => {
      sb.fixture({ body: bugBody('core/**', bugBlock('no id here')) });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 6, r.stderr);
      assert.equal(r.stderr, 'A bug-spec block on #12 was ignored: malformed_block.\n#12 is a bug with no bug spec. Run /file-issue #12 to analyse it, then re-run /implement-issue 12.\n');
    });
  });

  test('CT-IG-43: exit 6 with no block gives G2 only', () => {
    withSandbox((sb) => {
      sb.fixture({ body: meta(bugMetaLines()) });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 6, r.stderr);
      assert.equal(r.stderr, '#12 is a bug with no bug spec. Run /file-issue #12 to analyse it, then re-run /implement-issue 12.\n');
      assert.equal(sb.log().some((a) => a[0] === 'pr'), false, 'no PR lookup');
    });
  });

  test('CT-IG-43: an outsider\'s bug-spec comment gives G3 naming untrusted_author, then G2', () => {
    withSandbox((sb) => {
      sb.fixture({ graphql: { issue: issueNode(meta(bugMetaLines())), 'comments:first': { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [commentNode(0, 'mallory', 666, bugBody('core/**'))] } } });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 6, r.stderr);
      assert.equal(r.stderr, 'A bug-spec block on #12 was ignored: untrusted_author.\n#12 is a bug with no bug spec. Run /file-issue #12 to analyse it, then re-run /implement-issue 12.\n');
    });
  });

  test('CT-IG-43: exit 8 on .github/workflows/x.yml gives G5 naming the path', () => {
    withSandbox((sb) => {
      sb.fixture({ body: bugBody('.github/workflows/x.yml') });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 8, r.stderr);
      assert.equal(r.stderr, '#12 touches .github/workflows/x.yml: a bug spec cannot cover it. Run /spec #12 to write a Tier M spec on this issue.\n');
    });
  });

  test('CT-IG-43 control: a trusted bug spec with clean touches passes, silent', () => {
    withSandbox((sb) => {
      sb.fixture({ body: bugBody('core/**') });
      const r = sb.gate(ARGS());
      assert.deepEqual([r.code, r.stderr], [0, '']);
    });
  });

  test('security_sensitive_globs come from the merge config on the default branch: an entry the touches reach gives G5', () => {
    withSandbox((sb) => {
      sb.fixture({ body: bugBody('services/payments/**'), rest: mergeConfig('security_sensitive_globs:\n  - services/payments/**\n') });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 8, r.stderr);
      assert.equal(r.stderr, '#12 touches services/payments/**: a bug spec cannot cover it. Run /spec #12 to write a Tier M spec on this issue.\n');
      // Control: without the entry the same bug passes.
      sb.fixture({ body: bugBody('services/payments/**'), rest: mergeConfig('') });
      assert.equal(sb.gate(ARGS()).code, 0);
    });
  });

  test('a security_sensitive_globs entry that starts with # reaches contract-check intact: G5 (P6 review round 3)', () => {
    withSandbox((sb) => {
      sb.fixture({ body: bugBody('"#ops/deploy.ts"'), rest: mergeConfig('security_sensitive_globs:\n  - "#ops/**"\n') });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 8, r.stderr);
      assert.equal(r.stderr, '#12 touches #ops/deploy.ts: a bug spec cannot cover it. Run /spec #12 to write a Tier M spec on this issue.\n');
    });
  });

  test('security_sensitive_globs past contract-check\'s limits fail a bug closed, named, at both phases (review round 1, I5)', () => {
    withSandbox((sb) => {
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'fix.test.mjs'), '// CT-FOO-01\n');
      gitC(sb.repo, ['add', '-A']);
      gitC(sb.repo, ['commit', '-q', '-m', 'fix']);
      const long = `svc/${'a'.repeat(497)}`; // 501 characters
      const many = Array.from({ length: 1001 }, (_, i) => `  - svc/${i}/**`).join('\n');
      for (const [label, cfg, re] of [
        ['an entry of 501 characters', `security_sensitive_globs:\n  - ${long}\n`, /security_sensitive_globs_too_large: .* has an entry of 501 characters \(at most 500\)/],
        ['1,001 entries', `security_sensitive_globs:\n${many}\n`, /security_sensitive_globs_too_large: 1001 entries in all \(at most 1000\)/],
      ]) {
        sb.fixture({ body: bugBody('core/**'), rest: mergeConfig(cfg) });
        for (const args of [ARGS(), ['12', '--repo', 'acme/widget', '--phase', 'pr']]) {
          const r = sb.gate(args);
          assert.equal(r.code, 1, `${label} ${args.join(' ')}: ${r.stderr}`);
          assert.match(r.stderr, /cannot read security_sensitive_globs, so bug escalation cannot be decided: /, label);
          assert.match(r.stderr, re, label);
          assert.equal(r.stdout, '', `${label}: no verdict`);
        }
      }
      // The host-level config ($ENGSYS_MM_CONFIG) has no 64 KB cap of its own: an entry of 200,000 characters, which threw
      // a RangeError at the pr phase before, is the same named error.
      const host = path.join(sb.dir, 'host-mm.yml');
      fs.writeFileSync(host, `security_sensitive_globs:\n  - svc/${'a'.repeat(200000)}\n`);
      sb.fixture({ body: bugBody('core/**'), rest: mergeConfig('') });
      for (const [label, cfg, re] of [['an entry of 200,000 characters (host config)', null, /security_sensitive_globs_too_large: .* has an entry of 200004 characters \(at most 500\)/]]) {
        for (const args of [ARGS(), ['12', '--repo', 'acme/widget', '--phase', 'pr']]) {
          const r = sb.gate(args, { extraEnv: { ENGSYS_MM_CONFIG: host } });
          assert.equal(r.code, 1, `${label} ${args.join(' ')}: ${r.stderr}`);
          assert.match(r.stderr, /cannot read security_sensitive_globs, so bug escalation cannot be decided: /, label);
          assert.match(r.stderr, re, label);
          assert.equal(r.stdout, '', `${label}: no verdict`);
        }
      }
      // At the limits is accepted.
      sb.fixture({ body: bugBody('core/**'), rest: mergeConfig(`security_sensitive_globs:\n  - svc/${'a'.repeat(496)}\n`) });
      assert.equal(sb.gate(['12', '--repo', 'acme/widget', '--phase', 'pr']).code, 0);
    });
  });

  test('a malformed security_sensitive_globs fails a bug closed (exit 1), and does not touch a feature issue', () => {
    withSandbox((sb) => {
      sb.fixture({ body: bugBody('core/**'), rest: mergeConfig('security_sensitive_globs: oops\n') });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /cannot read security_sensitive_globs, so bug escalation cannot be decided/);
      sb.fixture({ rest: mergeConfig('security_sensitive_globs: oops\n') });
      assert.equal(sb.gate(ARGS()).code, 0, 'a feature issue does not read the globs');
    });
  });

  test('the tracker comes from engsys.config.yaml on the default branch: on Linear a bug with no spec is G4, never G2', () => {
    withSandbox((sb) => {
      sb.fixture({ body: meta(bugMetaLines()) });
      // An uncommitted working-tree config changes nothing.
      fs.writeFileSync(path.join(sb.repo, 'engsys.config.yaml'), 'issue_tracker: linear\n');
      assert.equal(sb.gate(ARGS()).code, 6);
      onDefaultBranch(sb, { 'engsys.config.yaml': 'issue_tracker: linear\n' });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 7, r.stderr);
      assert.equal(r.stderr, '#12 has no spec. Run /spec #12.\n');
      // Linear and GitHub both: bug specs live on GitHub issues, so the bug rule stands.
      onDefaultBranch(sb, { 'engsys.config.yaml': 'issue_tracker: [linear, github]\n' });
      assert.equal(sb.gate(ARGS()).code, 6);
    });
  });

  test('a malformed engsys.config.yaml on the default branch fails a bug closed (exit 1) and is never read for a feature', () => {
    withSandbox((sb) => {
      onDefaultBranch(sb, { 'engsys.config.json': '{ "issue_tracker": ' });
      sb.fixture({ body: meta(bugMetaLines()) });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /cannot read the tracker setting: engsys\.config\.json at the default branch does not parse/);
      sb.fixture();
      assert.equal(sb.gate(ARGS()).code, 0, 'a feature issue does not read the tracker');
    });
  });

  test('--phase pr passes the tracker and the globs: a bug spec whose diff adds the regression id passes; a diff hitting Dockerfile is 8', () => {
    withSandbox((sb) => {
      sb.fixture({ body: bugBody('core/**') });
      fs.mkdirSync(path.join(sb.repo, 'core'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, 'core', 'fix.test.mjs'), '// CT-FOO-01\n');
      gitC(sb.repo, ['add', '-A']);
      gitC(sb.repo, ['commit', '-q', '-m', 'fix']);
      let r = sb.gate(['12', '--repo', 'acme/widget', '--phase', 'pr']);
      assert.equal(r.code, 0, r.stderr);
      fs.writeFileSync(path.join(sb.repo, 'Dockerfile'), 'FROM scratch\n');
      gitC(sb.repo, ['add', '-A']);
      gitC(sb.repo, ['commit', '-q', '-m', 'docker']);
      r = sb.gate(['12', '--repo', 'acme/widget', '--phase', 'pr']);
      assert.equal(r.code, 8, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout).escalations.map((x) => [x.path, x.source]), [['Dockerfile', 'diff']]);
      assert.doesNotMatch(r.stderr, /Run \/spec #12\.\n$/, 'the pr phase prints no G message');
      // #496: contract-check's own message names the issue and fills its number into the next step.
      assert.ok(r.stderr.includes('start-gate: #12: a bug spec cannot cover a sensitive path: Dockerfile (TW-6, diff). Run /spec #12 to write a Tier M spec on this issue.\n'), r.stderr);
      assert.doesNotMatch(r.stderr, /Issue-json|#<n>/);
    });
  });
});

// #496: the route for a bug a bug spec cannot cover. G5 sends it to /spec #<n>, which writes a Tier M spec on the same
// issue and posts a contract comment that keeps `track: bug` and adds `spec_refs`. The gate then takes the spec route:
// G1 while the spec PR is open, a pass once it merges, and a pr phase whose diff reaches the sensitive path passes.
describe('#496: a sensitive-path bug reaches the gate through its Tier M spec', () => {
  const CI = '.github/workflows/ci.yml';
  const TIER_M = ['---', 'spec_id: SPEC-2026-CI-FIX', 'status: active', 'tier: M', 'owners: [solo]', 'generated: 2026-12-18', 'issues: [12]',
    'supercedes: []', 'non_negotiable_anchors: []', '---', '', '# Fix the CI cache key', '', '## Change', '', `- ${CI}`, ''].join('\n');
  const specComment = (login = 'solo', id = 42) => commentNode(0, login, id, meta(['schema: 2', 'track: bug', 'touches:', `  - ${CI}`, 'spec_refs:', '  - docs/specs/ci-fix.md']));
  const withComment = (c) => ({ issue: issueNode(bugBody(CI)), 'comments:first': { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [c] } });

  test('G5, then the contract comment: G1 while the spec PR is open, then rc 0 once it merges; the pr phase passes a diff on the path', () => {
    withSandbox({ spec: false }, (sb) => {
      // 1. The bug as /file-issue filed it: a bug spec whose touches reach a control path.
      sb.fixture({ body: bugBody(CI) });
      let r = sb.gate(ARGS());
      assert.deepEqual([r.code, r.stderr], [8, `#12 touches ${CI}: a bug spec cannot cover it. Run /spec #12 to write a Tier M spec on this issue.\n`]);
      // 2. /spec #12 landed the Tier M spec (PR #7 open) and the operator posted its contract comment.
      sb.fixture({ graphql: withComment(specComment()), prs: [{ number: 7, headRefName: 'spec/ci-fix', isCrossRepository: false, files: [{ filename: 'docs/specs/ci-fix.md', status: 'added' }] }] });
      r = sb.gate(ARGS());
      assert.deepEqual([r.code, r.stderr], [5, 'Spec PR #7 for #12 is open, not merged. Merge it to approve the spec.\n']);
      // 3. The operator merged the spec PR: the bug passes the start gate, silent.
      fs.rmSync(path.join(sb.repo, 'tmp'), { recursive: true, force: true }); // the gate's tmp/issue-12.json, never committed
      onDefaultBranch(sb, { 'docs/specs/ci-fix.md': TIER_M });
      sb.fixture({ graphql: withComment(specComment()) });
      r = sb.gate(ARGS());
      assert.deepEqual([r.code, r.stderr], [0, ''], r.stderr);
      // 4. The fix itself edits the control path; the spec covers it, so the pr phase does not escalate.
      gitC(sb.repo, ['checkout', '-q', '-b', 'agent/12-ci-fix']);
      fs.mkdirSync(path.join(sb.repo, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, CI), 'on: push\n');
      gitC(sb.repo, ['add', '--', CI]); // the start gate's tmp/issue-12.json stays untracked, as tmp/ is in a project
      gitC(sb.repo, ['commit', '-q', '-m', 'fix the cache key (#12)']);
      r = sb.gate(['12', '--repo', 'acme/widget', '--phase', 'pr']);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout).escalations, []);
    });
  });

  test('CT-IG-79: a merged spec whose issues: list does not name the bug fails, at both phases, even when the branch adds it', () => {
    withSandbox({ spec: false }, (sb) => {
      onDefaultBranch(sb, { 'docs/specs/ci-fix.md': TIER_M.replace('issues: [12]', 'issues: [99]') });
      sb.fixture({ graphql: withComment(specComment()) });
      let r = sb.gate(ARGS());
      assert.equal(r.code, 1, r.stderr);
      assert.ok(r.stderr.includes("#12 is a bug citing docs/specs/ci-fix.md, whose issues: list does not name #12; a bug builds only from a spec written for it. Run /spec #12."), r.stderr);
      fs.rmSync(path.join(sb.repo, 'tmp'), { recursive: true, force: true });
      gitC(sb.repo, ['checkout', '-q', '-b', 'agent/12-ci-fix']);
      fs.mkdirSync(path.join(sb.repo, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, CI), 'on: push\n');
      gitC(sb.repo, ['add', '--', CI]);
      gitC(sb.repo, ['commit', '-q', '-m', 'fix (#12)']);
      r = sb.gate(['12', '--repo', 'acme/widget', '--phase', 'pr']);
      assert.equal(r.code, 1, r.stderr);
      assert.equal(JSON.parse(r.stdout).status, 'bug_spec_not_cited');
      // The list is read at the base: the branch adding 12 to it changes nothing (CT-IG-79).
      fs.writeFileSync(path.join(sb.repo, 'docs', 'specs', 'ci-fix.md'), TIER_M);
      gitC(sb.repo, ['add', '--', 'docs/specs/ci-fix.md']);
      gitC(sb.repo, ['commit', '-q', '-m', 'list #12 in the spec']);
      r = sb.gate(['12', '--repo', 'acme/widget', '--phase', 'pr']);
      assert.equal(r.code, 1, r.stderr);
      assert.equal(JSON.parse(r.stdout).status, 'bug_spec_not_cited');
      assert.ok(r.stderr.includes('whose issues: list does not name #12'), r.stderr);
      // A feature citing the same spec is not held to the rule.
      gitC(sb.repo, ['checkout', '-q', 'trunk']);
      fs.rmSync(path.join(sb.repo, 'tmp'), { recursive: true, force: true });
      sb.fixture({ body: meta(['schema: 2', 'track: feature', 'touches:', `  - ${CI}`, 'spec_refs:', '  - docs/specs/ci-fix.md']) });
      r = sb.gate(ARGS());
      assert.deepEqual([r.code, r.stderr], [0, ''], r.stderr);
    });
  });

  test('control: the same comment from a non-operator is ignored, so the bug still gives G5', () => {
    withSandbox({ spec: false }, (sb) => {
      onDefaultBranch(sb, { 'docs/specs/ci-fix.md': TIER_M });
      sb.fixture({ graphql: withComment(specComment('mallory', 666)) });
      const r = sb.gate(ARGS());
      assert.equal(r.code, 8, r.stderr);
      assert.match(r.stderr, /Run \/spec #12 to write a Tier M spec on this issue\.\n$/);
    });
  });
});

// #371 item 1: the base is the clone's refs/remotes/origin/<default> only when GitHub's API gives the same commit for
// that branch (GET /repos/<repo>/branches/<default>), in both phases. The stub answers that call from the bare origin.
describe('#371: the base is checked against GitHub\'s commit for the default branch, in both phases', () => {
  const PRARGS = ['12', '--repo', 'acme/widget', '--phase', 'pr'];
  const branchCalls = (sb) => sb.log().filter((a) => a[0] === 'api' && /\/branches\/trunk$/.test(a[a.length - 1] ?? ''));
  /** A worker that can write the clone: fetch into another namespace, then point origin/trunk at its own commit. */
  const moveOriginTrunk = (sb) => {
    gitC(sb.repo, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/mirror/*']);
    gitC(sb.repo, ['commit', '-q', '--allow-empty', '-m', 'decoy base']);
    const decoy = gitC(sb.repo, ['rev-parse', 'HEAD']).trim();
    gitC(sb.repo, ['update-ref', 'refs/remotes/origin/trunk', decoy]);
    return decoy;
  };

  test('start phase: a matching clone behaves as before (exit 0, silent) and the branch was read from GitHub', () => {
    withSandbox((sb) => {
      sb.fixture();
      const r = sb.gate(ARGS());
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stderr, '');
      assert.equal(branchCalls(sb).length, 1);
    });
  });

  test('start phase: refs/remotes/origin/trunk moved to another commit is exit 1 and says to fetch; nothing is recorded', () => {
    withSandbox((sb) => {
      sb.fixture();
      const decoy = moveOriginTrunk(sb);
      const real = hermeticGit(sb.dir, ['--git-dir', sb.bare, 'rev-parse', 'refs/heads/trunk'], G).trim();
      const r = sb.gate(ARGS());
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, new RegExp(`refs/remotes/origin/trunk is at ${decoy.slice(0, 12)}, but GitHub's trunk is at ${real.slice(0, 12)}: .*Run \`git fetch origin\``));
      const doc = JSON.parse(fs.readFileSync(path.join(sb.repo, 'tmp', 'issue-12.json'), 'utf8'));
      assert.equal(doc.base, undefined, 'no base was recorded');
    });
  });

  test('pr phase: a moved ref is exit 1 with no verdict; a matching clone gets to the check; an unreadable branch is exit 1', () => {
    withSandbox((sb) => {
      sb.fixture();
      gitC(sb.repo, ['checkout', '-q', '-b', 'work']);
      fs.writeFileSync(path.join(sb.repo, 'core.txt'), 'x\n');
      gitC(sb.repo, ['add', '-A']);
      gitC(sb.repo, ['commit', '-q', '-m', 'work']);
      const ok = sb.gate(PRARGS);
      assert.doesNotMatch(ok.stderr, /GitHub's trunk is at|cannot read trunk from GitHub/);
      assert.ok(ok.stdout.trim().startsWith('{'), 'contract-check ran and printed its verdict');
      assert.equal(branchCalls(sb).length, 1);
      sb.fixture({ rest: { '/repos/acme/widget/branches/trunk': { status: 502, json: { message: 'Bad Gateway' } } } });
      const down = sb.gate(PRARGS);
      assert.equal(down.code, 1);
      assert.match(down.stderr, /cannot read trunk from GitHub, so the base cannot be confirmed: GET \/repos\/acme\/widget\/branches\/trunk gave HTTP 502/);
      assert.equal(down.stdout, '');
      sb.fixture();
      gitC(sb.repo, ['checkout', '-q', 'trunk']);
      moveOriginTrunk(sb);
      gitC(sb.repo, ['checkout', '-q', 'work']);
      const moved = sb.gate(PRARGS);
      assert.equal(moved.code, 1, moved.stderr);
      assert.match(moved.stderr, /refs\/remotes\/origin\/trunk is at [0-9a-f]{12}, but GitHub's trunk is at [0-9a-f]{12}/);
      assert.equal(moved.stdout, '', 'no verdict against a base GitHub does not have');
    });
  });
});

// #371 item 3 (operator decision, 2026-12-15): G1 names a spec PR only when it is the shape land-spec.mjs makes (it
// changes exactly the cited docs/specs/<slug>.md) and its author passes issue-contract's author rule (an operator, or a
// registered fleet App). Otherwise G1b prints with its current wording.
describe('#371: G1 names only a land-spec-shaped spec PR from an operator or a registered fleet App', () => {
  const G1 = (pr) => `Spec PR #${pr} for #12 is open, not merged. Merge it to approve the spec.\n`;
  const G1B = '#12 cites docs/specs/demo.md, which is not on trunk and has no open PR. Re-run /spec #12 or close the issue.\n';
  const SPEC = { filename: 'docs/specs/demo.md', status: 'added' };
  const MALLORY_U = { login: 'mallory', id: 666, type: 'User' };
  const gate = (prs, { more = {}, extraEnv = {} } = {}) => withSandbox({ spec: false }, (sb) => {
    sb.fixture({ prs, ...more });
    const r = sb.gate(ARGS(), { extraEnv });
    assert.equal(r.code, 5, r.stderr);
    return r.stderr;
  });

  test('a spec/<slug> PR opened by a non-operator, non-App user is not named; an operator\'s later one is', () => {
    assert.equal(gate([{ number: 9, headRefName: 'spec/demo', isCrossRepository: false, user: MALLORY_U }]), G1B);
    assert.equal(gate([
      { number: 9, headRefName: 'spec/demo', isCrossRepository: false, user: MALLORY_U },
      { number: 10, headRefName: 'spec/fleet-a/demo', isCrossRepository: false },
    ]), G1(10), 'the decoy is skipped, the operator\'s PR is named');
    assert.equal(gate([{ number: 9, headRefName: 'spec/demo', isCrossRepository: false, user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' } }]), G1B, 'a bot that is not a fleet App');
  });

  test('an operator\'s spec PR that changes another file, renames, or deletes the spec is not named', () => {
    for (const files of [
      [SPEC, { filename: 'core/x.mjs', status: 'added' }],
      [{ filename: 'docs/specs/other.md', status: 'added' }],
      [{ filename: 'docs/specs/demo.md', status: 'renamed', previous_filename: 'docs/specs/old.md' }],
      [{ filename: 'docs/specs/demo.md', status: 'removed' }],
      [],
    ]) {
      assert.equal(gate([{ number: 9, headRefName: 'spec/demo', isCrossRepository: false, files }]), G1B, JSON.stringify(files));
    }
  });

  test('the PR is read again through the REST API: a fork head, a closed PR or another head there is not named', () => {
    const base = { number: 9, headRefName: 'spec/demo', isCrossRepository: false };
    const rest = (over) => ({ more: { rest: { '/repos/acme/widget/pulls/9': { status: 200, json: {
      number: 9, state: 'open', user: { login: 'solo', id: 42, type: 'User' }, changed_files: 1, head: { ref: 'spec/demo', repo: { full_name: 'acme/widget' } },
      base: { ref: 'trunk', repo: { full_name: 'acme/widget' } }, ...over } } } } });
    assert.equal(gate([base], rest({})), G1(9), 'positive control: the same answer, written out, is named');
    assert.equal(gate([base], rest({ head: { ref: 'spec/demo', repo: { full_name: 'mallory/widget' } } })), G1B);
    assert.equal(gate([base], rest({ state: 'closed' })), G1B);
    assert.equal(gate([base], rest({ head: { ref: 'feature/x', repo: { full_name: 'acme/widget' } } })), G1B);
  });

  test('#371 review M3: a spec PR retargeted to another base branch or repository is not named', () => {
    const pr = { number: 9, headRefName: 'spec/demo', isCrossRepository: false };
    assert.equal(gate([pr]), G1(9), 'control: base trunk of acme/widget');
    assert.equal(gate([{ ...pr, baseRefName: 'release' }]), G1B);
    assert.equal(gate([{ ...pr, baseRepo: 'mallory/widget' }]), G1B);
  });

  test('when no open PR qualifies, G1b prints with its current wording', () => {
    assert.equal(gate([
      { number: 9, headRefName: 'spec/demo', isCrossRepository: false, user: MALLORY_U },
      { number: 10, headRefName: 'spec/demo', isCrossRepository: false, files: [SPEC, { filename: 'README.md', status: 'modified' }] },
    ]), G1B);
  });

  test('a land-spec-shaped PR from an operator, and one from a registered fleet App, are named in G1', () => {
    assert.equal(gate([{ number: 9, headRefName: 'spec/demo', isCrossRepository: false, files: [{ filename: 'docs/specs/demo.md', status: 'modified' }] }]), G1(9));
    withSandbox({ spec: false }, (sb) => {
      const fed = path.join(sb.dir, 'federation.yml');
      fs.writeFileSync(fed, 'version: 1\nfleets:\n  bob:\n    enabled: true\n    github_app: bob-fleet\n');
      sb.fixture({ prs: [{ number: 11, headRefName: 'spec/bob/demo', isCrossRepository: false, user: { login: 'bob-fleet[bot]', id: 9001, type: 'Bot' } }] });
      const r = sb.gate(ARGS(), { extraEnv: { FEDERATION_FILE: fed } });
      assert.equal(r.code, 5, r.stderr);
      assert.equal(r.stderr, G1(11));
      // Positive control for the registry: without it, the same bot is not trusted.
      const bare = sb.gate(ARGS());
      assert.equal(bare.stderr, G1B);
    });
  });

  test('a pinned fleet App is named only while GET /apps/<slug> still gives its id; an unreadable author is a lookup error, never G1b', () => {
    withSandbox({ spec: false }, (sb) => {
      const fed = path.join(sb.dir, 'federation.yml');
      fs.writeFileSync(fed, 'version: 1\nfleets:\n  bob:\n    enabled: true\n    github_app: bob-fleet\n    github_app_id: 1234\n');
      const prs = [{ number: 11, headRefName: 'spec/demo', isCrossRepository: false, user: { login: 'bob-fleet[bot]', id: 9001, type: 'Bot' } }];
      sb.fixture({ prs, rest: { '/apps/bob-fleet': { status: 200, json: { id: 1234, slug: 'bob-fleet' } } } });
      assert.equal(sb.gate(ARGS(), { extraEnv: { FEDERATION_FILE: fed } }).stderr, G1(11));
      sb.fixture({ prs, rest: { '/apps/bob-fleet': { status: 200, json: { id: 999, slug: 'bob-fleet' } } } });
      assert.equal(sb.gate(ARGS(), { extraEnv: { FEDERATION_FILE: fed } }).stderr, G1B, 'a slug now held by another App');
      sb.fixture({ prs, rest: { '/apps/bob-fleet': { status: 502, json: {} } } });
      const down = sb.gate(ARGS(), { extraEnv: { FEDERATION_FILE: fed } });
      assert.equal(down.code, 5);
      assert.match(down.stderr, /^start-gate: docs\/specs\/demo\.md is not on trunk, and the spec PR lookup failed: the author of #11 cannot be checked/);
      sb.fixture({ prs, rest: { '/repos/acme/widget/pulls/11': { status: 502, json: {} } } });
      assert.match(sb.gate(ARGS()).stderr, /spec PR lookup failed: GET \/repos\/acme\/widget\/pulls\/11 gave HTTP 502/);
    });
  });

  test('with a team source, a member\'s PR is named and a non-member\'s is not', () => {
    withSandbox({ spec: false }, (sb) => {
      const prs = (login) => [{ number: 9, headRefName: 'spec/demo', isCrossRepository: false, user: { login, id: 77, type: 'User' } }];
      const team = { operators: 'operators_team: acme/ops\n', rest: { '/orgs/acme/teams/ops': { status: 200, json: {} }, '/orgs/acme/teams/ops/memberships/tess': { status: 200, json: { state: 'active' } },
        // solo, the issue's author, is a member too, so the issue's meta stays trusted
        '/orgs/acme/teams/ops/memberships/solo': { status: 200, json: { state: 'active' } } } };
      sb.fixture({ prs: prs('tess'), operators: team.operators, rest: team.rest });
      assert.equal(sb.gate(ARGS()).stderr, G1(9));
      sb.fixture({ prs: prs('mallory'), operators: team.operators, rest: team.rest });
      assert.equal(sb.gate(ARGS()).stderr, G1B, 'mallory: 404, not a member');
    });
  });
});
