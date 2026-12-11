// explore-start.test.mjs — SPEC-2026-INTENT-GRADIENT Architecture § 4 (the explore-start rows), § 5 (control paths),
// Product § 5 step 2, § 7 (Resume), § 9 (K5); CT-IG-60, CT-IG-61, CT-IG-64 (#348).
// Test titles carry their CT-IG id. Hermetic: a bare origin whose default branch is `trunk` (named acme/widget, so the
// clone's origin names the --repo), an operator clone checked out on `trunk`, a PATH stub `gh`
// (tests/fixtures/explore-start/gh-stub.mjs) that serves the repository record and branch heads and logs argv, and a
// clean `gitleaks` stub. No network, no sleeps, times relative to now.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticGit } from '../lib/git-env.mjs';
import { parseSpecFrontmatter, validateSpecFrontmatter } from '../lib/spec-slice.mjs';
import { CONTROL_PATHS, expectedBranch, isControlPath, isCredentialFile, k5, stamp } from './explore-start.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'explore-start.mjs');
const STUB = path.resolve(HERE, '..', '..', 'tests', 'fixtures', 'explore-start', 'gh-stub.mjs');
const G = { isolateConfig: true };
const gitC = (cwd, args, opts = {}) => hermeticGit(cwd, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { ...G, ...opts });
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** A spike (X) or prototype (P) spec as the template writes it: status active, no started_at, no containment. */
function spec({ tier = 'X', slug = 'a', branch, extra = [] } = {}) {
  const prefix = tier === 'X' ? 'spike' : 'proto';
  return [
    '---', 'spec_id: SPEC-2026-A', 'status: active', `tier: ${tier}`, 'owners: [eric]', 'generated: 2026-12-10',
    `branch: ${branch ?? `${prefix}/${slug}`}`, `timebox: ${tier === 'X' ? '90m' : '1d'}`, ...extra, '---', '',
    '# Spike: a', '', '## Question', '', 'Can it work?', '', '## Log', '', '## Next step', '', 'try it', '', '## Outcome', '', 'Not yet concluded.', '',
  ].join('\n');
}

function sandbox() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'explore-start-')));
  const bare = path.join(dir, 'acme', 'widget.git');
  const repo = path.join(dir, 'clone');
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  for (const d of [path.dirname(bare), bin, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gitleaks'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  hermeticGit(dir, ['init', '-q', '--bare', '-b', 'trunk', bare], G);
  hermeticGit(dir, ['clone', '-q', bare, repo], G);
  gitC(repo, ['checkout', '-q', '-b', 'trunk']);
  fs.mkdirSync(path.join(repo, 'docs', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme\n');
  fs.writeFileSync(path.join(repo, 'docs', 'specs', 'other.md'), 'other\n');
  gitC(repo, ['add', '-A']);
  gitC(repo, ['commit', '-q', '-m', 'base']);
  gitC(repo, ['push', '-q', 'origin', 'trunk']);
  const statePath = path.join(dir, 'state.json');
  const logPath = path.join(dir, 'gh.log');
  fs.writeFileSync(statePath, JSON.stringify({ repo: 'acme/widget', default: 'trunk', bare, private: true }));
  const sb = {
    dir, repo, bare, bin, statePath, logPath,
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ES_STATE: statePath, ES_LOG: logPath, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' },
    bareGit: (args) => hermeticGit(dir, ['--git-dir', bare, ...args], G).trim(),
    remote(branch) { try { return sb.bareGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]); } catch { return null; } },
    tip: () => sb.remote('trunk'),
    write(rel, text, root = repo) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); },
    run(args, { cwd = repo, extraEnv = {} } = {}) {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: { ...sb.env, ...extraEnv }, encoding: 'utf8', timeout: 60000 });
      return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    start(rel = 'docs/specs/a.md', opts) { return sb.run(['--repo', 'acme/widget', rel], opts); },
    resume(slug, opts) { return sb.run(['--repo', 'acme/widget', '--resume', slug], opts); },
    wt: (name) => path.join(dir, 'worktrees', name),
    /** A fresh clone of the origin: another machine. */
    other(name = 'other') {
      const o = path.join(dir, name, 'clone'); // its own ../worktrees, as on another machine
      if (!fs.existsSync(o)) { fs.mkdirSync(path.dirname(o), { recursive: true }); hermeticGit(dir, ['clone', '-q', '-b', 'trunk', bare, o], G); }
      return o;
    },
    /** Make origin refuse every push (a pre-receive hook), or accept again. */
    writable(ok) {
      const hook = path.join(bare, 'hooks', 'pre-receive');
      if (ok) fs.rmSync(hook, { force: true }); else fs.writeFileSync(hook, '#!/bin/sh\necho "permission denied: origin is read-only" >&2\nexit 1\n', { mode: 0o755 });
    },
    done() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
  return sb;
}

function withSandbox(fn) {
  const sb = sandbox();
  try { return fn(sb); } finally { sb.done(); }
}

/** Everything about the operator's checkout that a start must leave alone (the draft spec aside). */
function snapshot(repo, { skip = [] } = {}) {
  gitC(repo, ['status', '--porcelain']); // refresh the index once, so the bytes below are stable
  const files = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (!skip.includes(path.relative(repo, p))) files[path.relative(repo, p)] = sha256(fs.readFileSync(p));
    }
  };
  walk(repo);
  const quiet = { env: { GIT_OPTIONAL_LOCKS: '0' } };
  return {
    head: gitC(repo, ['rev-parse', 'HEAD']).trim(), branch: gitC(repo, ['symbolic-ref', 'HEAD']).trim(),
    index: sha256(fs.readFileSync(path.join(repo, '.git', 'index'))), config: sha256(fs.readFileSync(path.join(repo, '.git', 'config'))),
    status: gitC(repo, ['status', '--porcelain=v1', '-uall', '--', '.', ':!docs/specs/a.md'], quiet), files,
  };
}

/** Nothing was left behind by a refusal: no worktree, no local or remote spike/proto branch, the draft still in place. */
function assertNothingLeft(sb, { slug = 'a', draft = true } = {}) {
  for (const k of ['spike', 'proto']) {
    assert.equal(fs.existsSync(sb.wt(`${k}-${slug}`)), false, `no ${k} worktree`);
    assert.equal(gitC(sb.repo, ['for-each-ref', `refs/heads/${k}/`]).trim(), '', `no local ${k}/ branch`);
  }
  assert.equal(sb.bareGit(['for-each-ref', 'refs/heads/spike/', 'refs/heads/proto/']), '', 'nothing pushed');
  if (draft) assert.ok(fs.existsSync(path.join(sb.repo, `docs/specs/${slug}.md`)), 'the draft is still in the main checkout');
}

// --- CT-IG-60 -------------------------------------------------------------------------------------
describe('CT-IG-60: explore-start makes the spec-first commit in a contained worktree (#348)', () => {
  test('CT-IG-60: tier X: worktree spike-a on spike/a from the default branch, one commit with only the stamped spec, pushed; the main checkout is untouched', () => {
    withSandbox((sb) => {
      sb.write('README.md', 'readme, edited and unstaged\n');
      sb.write('scratch/untracked.txt', 'untracked\n');
      sb.write('docs/specs/a.md', spec());
      const decoy = path.join(sb.dir, 'decoy.git');
      hermeticGit(sb.dir, ['init', '-q', '--bare', decoy], G);
      const decoyConfig = fs.readFileSync(path.join(decoy, 'config'), 'utf8');
      const before = snapshot(sb.repo, { skip: ['docs/specs/a.md'] });
      const tip = sb.tip();
      const t0 = Date.now();

      const r = sb.start('docs/specs/a.md', { extraEnv: { GIT_DIR: decoy, GIT_INDEX_FILE: path.join(sb.dir, 'decoy-index'), GIT_WORK_TREE: path.join(sb.dir, 'decoy-wt') } });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);

      // The worktree, on the branch, from the default branch's tip.
      const wt = sb.wt('spike-a');
      assert.equal(gitC(wt, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/spike/a');
      const head = sb.remote('spike/a');
      assert.equal(gitC(wt, ['rev-parse', 'HEAD']).trim(), head, 'the worktree is at the pushed commit');
      // Exactly one commit on the default tip, touching only the spec, with the agreed message.
      assert.equal(sb.bareGit(['rev-list', '--parents', '-n', '1', head]).split(' ').slice(1).join(' '), tip, 'one parent: the default branch tip');
      assert.equal(sb.bareGit(['rev-list', '--count', `${tip}..${head}`]), '1');
      assert.equal(sb.bareGit(['diff-tree', '-r', '--no-commit-id', '--name-only', head]), 'docs/specs/a.md');
      assert.equal(sb.bareGit(['log', '-1', '--format=%s', head]), 'spec(a): open spike spec');
      const blob = sb.bareGit(['show', `${head}:docs/specs/a.md`]);
      const { frontmatter } = parseSpecFrontmatter(blob);
      assert.ok(Math.abs(Date.parse(frontmatter.started_at) - t0) < 10 * 60000, `started_at is now: ${frontmatter.started_at}`);
      assert.match(frontmatter.started_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      assert.ok(['enforced', 'advisory', 'convention'].includes(frontmatter.containment), `containment stamped: ${frontmatter.containment}`);
      assert.deepEqual(validateSpecFrontmatter(frontmatter).errors, []);
      assert.equal(fs.readFileSync(path.join(wt, 'docs/specs/a.md'), 'utf8'), `${blob}\n`, 'the worktree holds the committed spec');

      // The spec moved out of the main checkout; everything else there is byte-identical.
      assert.equal(fs.existsSync(path.join(sb.repo, 'docs/specs/a.md')), false, 'the draft left the main checkout');
      assert.match(r.stdout, /moved docs\/specs\/a\.md out of this checkout/);
      assert.deepEqual(snapshot(sb.repo, { skip: ['docs/specs/a.md'] }), before, 'HEAD, branch, index, config, status and every other file are unchanged');
      assert.equal(fs.readFileSync(path.join(decoy, 'config'), 'utf8'), decoyConfig, 'the decoy GIT_DIR config is unchanged');
      assert.equal(fs.existsSync(path.join(sb.dir, 'decoy-index')), false, 'the decoy GIT_INDEX_FILE was never written');
      assert.equal(sb.tip(), tip, 'the default branch itself was not touched');
      assert.match(r.stdout.trim().split('\n').at(-1), /^started kind=spike slug=a branch=spike\/a worktree=\S+ commit=[0-9a-f]{40} timebox=90m containment=\w+$/);
    });
  });

  test('CT-IG-60: tier P gives worktree proto-a on proto/a with `spec(a): open prototype spec`', () => {
    withSandbox((sb) => {
      sb.write('docs/specs/a.md', spec({ tier: 'P' }));
      const r = sb.start();
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(gitC(sb.wt('proto-a'), ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/proto/a');
      assert.equal(sb.bareGit(['log', '-1', '--format=%s', 'refs/heads/proto/a']), 'spec(a): open prototype spec');
      assert.equal(sb.remote('spike/a'), null);
    });
  });

  test('CT-IG-60: the worktree is set up with hooks off, so a project post-checkout hook never runs', () => {
    withSandbox((sb) => {
      const hooks = path.join(sb.repo, '.git', 'hooks');
      const sentinel = path.join(sb.dir, 'post-checkout.ran');
      fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch "${sentinel}"\n`, { mode: 0o755 });
      sb.write('docs/specs/a.md', spec());
      const r = sb.start();
      assert.equal(r.code, 0, r.stderr);
      assert.equal(fs.existsSync(sentinel), false);
    });
  });
});

// --- CT-IG-61 -------------------------------------------------------------------------------------
describe('CT-IG-61: explore-start refusals and the K5 retry (#348)', () => {
  test('CT-IG-61: a spec with started_at exits non-zero with nothing left behind', () => {
    withSandbox((sb) => {
      sb.write('docs/specs/a.md', spec({ extra: ['started_at: 2026-12-10T10:00:00Z'] }));
      const r = sb.start();
      assert.equal(r.code, 1, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.startsWith('already_started:'), r.stderr);
      assertNothingLeft(sb);
    });
  });

  test('CT-IG-61: slug A_b exits non-zero with nothing left behind', () => {
    withSandbox((sb) => {
      sb.write('docs/specs/A_b.md', spec({ slug: 'A_b', branch: 'spike/a-b' }));
      const r = sb.start('docs/specs/A_b.md');
      assert.equal(r.code, 1, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.startsWith('invalid_spec_path:'), r.stderr);
      assertNothingLeft(sb, { slug: 'A_b' });
      assertNothingLeft(sb, { slug: 'a-b', draft: false });
      assert.deepEqual(fs.existsSync(sb.logPath) ? fs.readFileSync(sb.logPath, 'utf8') : '', '', 'gh was not called');
    });
  });

  test('CT-IG-61: a branch already on origin (either kind) exits non-zero with nothing left behind', () => {
    withSandbox((sb) => {
      for (const existing of ['spike/a', 'proto/a']) {
        sb.bareGit(['update-ref', `refs/heads/${existing}`, sb.tip()]);
        sb.write('docs/specs/a.md', spec());
        const r = sb.start();
        assert.equal(r.code, 1, `${r.stdout}\n${r.stderr}`);
        assert.ok(r.stderr.startsWith('branch_exists:'), r.stderr);
        assert.match(r.stderr, new RegExp(existing.replace('/', '\\/')));
        for (const k of ['spike', 'proto']) assert.equal(fs.existsSync(sb.wt(`${k}-a`)), false);
        assert.equal(gitC(sb.repo, ['for-each-ref', 'refs/heads/spike/', 'refs/heads/proto/']).trim(), '');
        assert.ok(fs.existsSync(path.join(sb.repo, 'docs/specs/a.md')));
        sb.bareGit(['update-ref', '-d', `refs/heads/${existing}`]);
      }
    });
  });

  test('CT-IG-61: other refusals leave nothing behind: wrong branch for the tier, status not active, a symlinked spec, a tracked spec, a slug on the default branch', () => {
    withSandbox((sb) => {
      const cases = [
        ['invalid_branch', () => sb.write('docs/specs/a.md', spec({ branch: 'proto/a' }))],
        ['invalid_branch', () => sb.write('docs/specs/a.md', spec({ branch: 'spike/b' }))],
        ['status_not_active', () => sb.write('docs/specs/a.md', spec().replace('status: active', 'status: draft'))],
        ['tier_not_exploration', () => sb.write('docs/specs/a.md', spec().replace('tier: X', 'tier: S'))],
        ['already_started', () => sb.write('docs/specs/a.md', spec({ extra: ['containment: enforced'] }))],
        ['invalid_spec_path', () => { sb.write('elsewhere.md', spec()); fs.symlinkSync(path.join(sb.repo, 'elsewhere.md'), path.join(sb.repo, 'docs/specs/a.md')); }],
      ];
      for (const [token, setup] of cases) {
        fs.rmSync(path.join(sb.repo, 'docs/specs/a.md'), { force: true });
        setup();
        const r = sb.start();
        assert.equal(r.code, 1, `${token}: ${r.stdout}\n${r.stderr}`);
        assert.ok(r.stderr.startsWith(`${token}:`), `${token}: ${r.stderr}`);
        assertNothingLeft(sb, { draft: false });
      }
      fs.rmSync(path.join(sb.repo, 'docs/specs/a.md'), { force: true });
      // A tracked draft, and a slug the default branch already holds.
      sb.write('docs/specs/a.md', spec());
      gitC(sb.repo, ['add', 'docs/specs/a.md']);
      let r = sb.start();
      assert.ok(r.code === 1 && r.stderr.startsWith('spec_tracked:'), r.stderr);
      gitC(sb.repo, ['commit', '-q', '-m', 'a']);
      gitC(sb.repo, ['push', '-q', 'origin', 'trunk']);
      gitC(sb.repo, ['rm', '-q', '--cached', 'docs/specs/a.md']);
      r = sb.start();
      assert.ok(r.code === 1 && r.stderr.startsWith('slug_taken:'), r.stderr);
      assertNothingLeft(sb);
    });
  });

  test('CT-IG-61: with origin not writable: K5, the worktree and local branch are kept; --resume retries the push and succeeds once origin is writable', () => {
    withSandbox((sb) => {
      sb.write('docs/specs/a.md', spec());
      sb.writable(false);
      const r = sb.start();
      assert.equal(r.code, 5, `${r.stdout}\n${r.stderr}`);
      const msg = k5('spike/a', 'X', 'spike', 'a').split('X').map((s) => s.trim());
      assert.ok(r.stderr.startsWith('Could not push spike/a: '), r.stderr);
      assert.ok(r.stderr.includes(msg[1]), r.stderr);
      assert.match(r.stderr, /pre-receive|read-only|declined|rejected/, 'the git error is named');
      assert.ok(fs.existsSync(sb.wt('spike-a')), 'the worktree is kept');
      const local = gitC(sb.repo, ['rev-parse', 'refs/heads/spike/a']).trim();
      assert.equal(sb.remote('spike/a'), null, 'nothing reached origin');
      assert.match(r.stdout.trim().split('\n').at(-1), /^not_pushed kind=spike slug=a /);

      // Still read-only: the retry fails with K5 again and changes nothing.
      const again = sb.resume('a');
      assert.equal(again.code, 5, `${again.stdout}\n${again.stderr}`);
      assert.ok(again.stderr.startsWith('Could not push spike/a: '));

      sb.writable(true);
      const ok = sb.resume('a');
      assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
      assert.equal(sb.remote('spike/a'), local, 'the retry pushed the spec-first commit');
      assert.match(ok.stdout.trim().split('\n').at(-1), /^resumed kind=spike slug=a branch=spike\/a /);
    });
  });

  test('CT-IG-61: hostile slugs and arguments are refused before any git or gh call, and nothing executes', () => {
    withSandbox((sb) => {
      for (const slug of ['$(touch p)', 'A_b', '../a', 'a;touch p', '`touch p`', '']) {
        const r = sb.resume(slug);
        assert.equal(r.code, 1, `${slug}: ${r.stderr}`);
        assert.ok(r.stderr.startsWith('invalid_slug:'), r.stderr);
      }
      const dash = sb.resume('-x'); // parseArgs reads it as an unknown option
      assert.equal(dash.code, 2, dash.stderr);
      for (const p of ['docs/specs/../a.md', '/etc/passwd', 'docs/specs/$(touch p).md', '-x']) {
        const r = sb.start(p);
        assert.notEqual(r.code, 0, p);
      }
      assert.equal(fs.existsSync(path.join(sb.repo, 'p')), false);
      assert.equal(fs.existsSync(path.join(sb.dir, 'p')), false);
      assert.equal(fs.existsSync(sb.logPath), false, 'gh was never called');
      const noRepo = sb.run(['docs/specs/a.md']);
      assert.equal(noRepo.code, 2);
      assert.ok(noRepo.stderr.startsWith('repo_required:'));
    });
  });
});

// --- CT-IG-64 -------------------------------------------------------------------------------------
describe('CT-IG-64: resume refuses control paths before checkout (#348)', () => {
  test('CT-IG-64: an origin proto/x tip that adds .husky/post-checkout (a sentinel writer), with core.hooksPath=.husky, is refused naming the path: no worktree, no sentinel', () => {
    withSandbox((sb) => {
      // Another machine made proto/x: the spec-first commit, then a commit adding a post-checkout hook.
      const o = sb.other();
      const sentinel = path.join(sb.dir, 'sentinel');
      gitC(o, ['checkout', '-q', '-b', 'proto/x']);
      sb.write('docs/specs/x.md', spec({ tier: 'P', slug: 'x' }), o);
      gitC(o, ['add', '-A']);
      gitC(o, ['commit', '-q', '-m', 'spec(x): open prototype spec']);
      sb.write('.husky/post-checkout', `#!/bin/sh\ntouch "${sentinel}"\n`, o);
      fs.chmodSync(path.join(o, '.husky/post-checkout'), 0o755);
      gitC(o, ['add', '-A']);
      gitC(o, ['commit', '-q', '-m', 'hook']);
      gitC(o, ['push', '-q', 'origin', 'proto/x']);

      gitC(sb.repo, ['config', 'core.hooksPath', '.husky']);
      const r = sb.resume('x');
      assert.equal(r.code, 1, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.startsWith('control_path:'), r.stderr);
      assert.match(r.stderr, /"\.husky\/post-checkout"/);
      assert.equal(fs.existsSync(sb.wt('proto-x')), false, 'no worktree');
      assert.equal(gitC(sb.repo, ['for-each-ref', 'refs/heads/proto/']).trim(), '', 'no local branch');
      assert.equal(fs.existsSync(sentinel), false, 'no sentinel');
    });
  });

  test('CT-IG-64: each control path, in any case, is refused on resume; a credential file is not a control path', () => {
    for (const p of ['.github/workflows/x.yml', '.githooks/pre-commit', '.claude/settings.json', '.agents/x.md', '.mcp.json', 'CLAUDE.md', 'AGENTS.md', '.gitlab-ci.yml', '.circleci/config.yml', '.Husky/pre-push', '.GITHUB']) {
      assert.equal(isControlPath(p), true, p);
    }
    for (const p of ['src/.github/x', 'docs/CLAUDE.md', 'src/a.ts', 'docs/specs/a.md', '.env', 'githooks']) assert.equal(isControlPath(p), false, p);
    for (const p of ['.env', '.env.local', 'config/.ENV.production', 'k.pem', 'a/b.key', 'c.p12', 'd.pfx', 'id_rsa', 'id_rsa.pub', 'credentials.json', 'credentials-prod.json', 'x-service-account.json', 'gcp-service-account-key.json']) {
      assert.equal(isCredentialFile(p), true, p);
    }
    for (const p of ['.env.example', 'src/.ENV.EXAMPLE', 'env.ts', 'keys.md', 'credentials.yaml', 'service.json', 'README.md']) assert.equal(isCredentialFile(p), false, p);
    assert.deepEqual([...CONTROL_PATHS.dirs, ...CONTROL_PATHS.files].length, 10, 'the ten control paths of Architecture § 5');
  });

  test('CT-IG-64: a clean spike/y resumed from a fresh clone gets a worktree at the origin tip with the spec readable', () => {
    withSandbox((sb) => {
      sb.write('docs/specs/y.md', spec({ slug: 'y' }));
      assert.equal(sb.start('docs/specs/y.md').code, 0);
      // The first machine adds a checkpoint commit; the session then dies.
      sb.write('src/y.ts', 'export const y = 1;\n', sb.wt('spike-y'));
      gitC(sb.wt('spike-y'), ['add', '-A']);
      gitC(sb.wt('spike-y'), ['commit', '-q', '-m', 'spike(y): checkpoint']);
      gitC(sb.wt('spike-y'), ['push', '-q', 'origin', 'spike/y']);
      const originTip = sb.remote('spike/y');

      const fresh = sb.other('fresh');
      const decoy = path.join(sb.dir, 'decoy.git');
      hermeticGit(sb.dir, ['init', '-q', '--bare', decoy], G);
      const decoyConfig = fs.readFileSync(path.join(decoy, 'config'), 'utf8');
      const r = sb.resume('y', { cwd: fresh, extraEnv: { GIT_DIR: decoy } });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      const wt = path.join(sb.dir, 'fresh', 'worktrees', 'spike-y');
      assert.equal(gitC(wt, ['rev-parse', 'HEAD']).trim(), originTip, 'the worktree is at the origin tip');
      assert.equal(gitC(wt, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/spike/y');
      assert.match(fs.readFileSync(path.join(wt, 'docs/specs/y.md'), 'utf8'), /^## Next step$/m, 'the spec is readable');
      assert.equal(gitC(fresh, ['worktree', 'list', '--porcelain']).includes(wt), true, 'registered with the fresh clone');
      assert.equal(fs.readFileSync(path.join(decoy, 'config'), 'utf8'), decoyConfig);
      assert.match(r.stdout.trim().split('\n').at(-1), new RegExp(`^resumed kind=spike slug=y branch=spike/y worktree=\\S+ tip=${originTip} `));

      // Resuming again where the worktree already exists creates nothing.
      const again = sb.resume('y', { cwd: fresh });
      assert.equal(again.code, 0, again.stderr);
      assert.match(again.stdout, /already checked out on spike\/y, at the origin tip; nothing was created/);
    });
  });

  test('CT-IG-64: resume with nothing to resume, or a local branch that differs from origin, is refused and changes nothing', () => {
    withSandbox((sb) => {
      let r = sb.resume('zz');
      assert.equal(r.code, 1);
      assert.ok(r.stderr.startsWith('nothing_to_resume:'), r.stderr);
      sb.write('docs/specs/y.md', spec({ slug: 'y' }));
      assert.equal(sb.start('docs/specs/y.md').code, 0);
      const fresh = sb.other('fresh');
      gitC(fresh, ['branch', 'spike/y', 'trunk']);
      r = sb.resume('y', { cwd: fresh });
      assert.equal(r.code, 1, r.stderr);
      assert.ok(r.stderr.startsWith('local_branch_differs:'), r.stderr);
      assert.equal(fs.existsSync(path.join(sb.dir, 'fresh', 'worktrees', 'spike-y')), false, 'no worktree on the second machine');
      assert.equal(gitC(fresh, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
    });
  });
});

describe('explore-start pure helpers (#348)', () => {
  test('expectedBranch and stamp refuse what only explore-start may write, and stamp keeps every other byte', () => {
    assert.equal(expectedBranch({ tier: 'X', branch: 'spike/a' }, 'a'), 'spike/a');
    assert.equal(expectedBranch({ tier: 'P', branch: 'proto/bob/a' }, 'a', 'bob'), 'proto/bob/a');
    assert.throws(() => expectedBranch({ tier: 'P', branch: 'proto/bob/a' }, 'a'), /invalid_branch/);
    assert.throws(() => expectedBranch({ tier: 'X', branch: 'spike/$(id)' }, 'a'), /invalid_branch/);
    const text = spec();
    const { text: out } = stamp(text, { startedAt: '2026-12-10T10:00:00Z', containment: 'advisory' });
    assert.equal(out, text.replace('timebox: 90m\n', 'timebox: 90m\nstarted_at: 2026-12-10T10:00:00Z\ncontainment: advisory\n'));
    assert.throws(() => stamp(text.replace('timebox: 90m', 'timebox: 90m\ntimebox: 2h'), { startedAt: '2026-12-10T10:00:00Z', containment: 'advisory' }), /duplicate_frontmatter_key/);
  });
});
