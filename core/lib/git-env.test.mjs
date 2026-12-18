// Tests for git-env.mjs — run by `node --test core/lib/git-env.test.mjs`.
//
// The bug: a child git started with no scrubbed env inherits the parent's GIT_DIR. Under a git
// pre-push hook that is the developer's real repo, so `git init` / `git config` rewrite its config.
// These tests simulate the hook (export GIT_DIR/GIT_WORK_TREE at a throwaway "real" repo) and prove
// the helper leaves that repo untouched.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT_LOCATION_VARS, appendGitConfig, scrubbedGitEnv, hermeticGit, historyLockedEnv, isListedWorktree, movedWorktrees } from './git-env.mjs';

const mkTmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

describe('hermetic git helper', () => {
  let realRepo; // stands in for the developer's repo that a pre-push hook points GIT_DIR at
  let scratch; // where a test's throwaway git operations run
  const saved = {};

  beforeEach(() => {
    realRepo = mkTmp('hermetic-realrepo-');
    scratch = mkTmp('hermetic-scratch-');
    // Build the "real" repo with a known identity, hermetically, BEFORE GIT_DIR is exported.
    hermeticGit(realRepo, ['init', '-q'], { isolateConfig: true });
    hermeticGit(realRepo, ['config', 'user.email', 'dev@example.com'], { isolateConfig: true });
    hermeticGit(realRepo, ['config', 'user.name', 'Real Dev'], { isolateConfig: true });
    // Now behave like the hook: export GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE at the real repo.
    for (const v of GIT_LOCATION_VARS) saved[v] = process.env[v];
    process.env.GIT_DIR = path.join(realRepo, '.git');
    process.env.GIT_WORK_TREE = realRepo;
    process.env.GIT_INDEX_FILE = path.join(realRepo, '.git', 'index');
  });

  afterEach(() => {
    for (const v of GIT_LOCATION_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
    fs.rmSync(realRepo, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const outerConfig = () => path.join(realRepo, '.git', 'config');

  test('control: an UN-scrubbed child git really does rewrite the inherited repo', () => {
    // Guards against a vacuous pass: proves the hazard exists in this environment.
    const before = fs.readFileSync(outerConfig());
    // raw-git-ok: deliberate raw call
    execFileSync('git', ['config', 'user.name', 'Injected Identity'], { cwd: scratch, env: process.env });
    const after = fs.readFileSync(outerConfig());
    assert.ok(!after.equals(before), 'raw git config with an inherited GIT_DIR did not touch the outer repo');
    assert.match(after.toString('utf8'), /Injected Identity/);
  });

  test('leaves the hook repo config byte-identical when running throwaway git ops', () => {
    const before = fs.readFileSync(outerConfig());

    hermeticGit(scratch, ['init', '-q'], { isolateConfig: true });
    hermeticGit(scratch, ['config', 'user.email', 'test@example.invalid'], { isolateConfig: true });
    hermeticGit(scratch, ['config', 'core.autocrlf', 'false'], { isolateConfig: true });
    hermeticGit(
      scratch,
      ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false',
        'commit', '-q', '--allow-empty', '-m', 'seed'],
      { isolateConfig: true },
    );

    const after = fs.readFileSync(outerConfig());
    assert.ok(after.equals(before), 'outer repo config changed');
    const text = after.toString('utf8');
    assert.doesNotMatch(text, /bare\s*=\s*true/);
    assert.doesNotMatch(text, /example\.invalid/);
    // The throwaway config landed in the scratch repo instead.
    assert.match(fs.readFileSync(path.join(scratch, '.git', 'config'), 'utf8'), /example\.invalid/);
  });

  test('a child `git init` with an inherited GIT_DIR stays out of the outer repo', () => {
    const before = fs.readFileSync(outerConfig());
    hermeticGit(scratch, ['init', '-q']);
    assert.ok(fs.existsSync(path.join(scratch, '.git', 'HEAD')));
    assert.ok(fs.readFileSync(outerConfig()).equals(before));
    assert.equal(hermeticGit(realRepo, ['config', '--get', 'core.bare']).trim(), 'false');
  });

  test('the scrub redirects git from the inherited GIT_DIR to cwd', () => {
    const inherited = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: scratch, encoding: 'utf8', env: process.env,
    }).trim();
    assert.equal(fs.realpathSync(inherited), path.join(realRepo, '.git'));

    hermeticGit(scratch, ['init', '-q'], { isolateConfig: true });
    const scrubbed = hermeticGit(scratch, ['rev-parse', '--absolute-git-dir'], { isolateConfig: true }).trim();
    assert.equal(fs.realpathSync(scrubbed), path.join(scratch, '.git'));
  });

  test('read-only calls inspect the cwd repo, not the inherited one', () => {
    hermeticGit(scratch, ['init', '-q'], { isolateConfig: true });
    hermeticGit(
      scratch,
      ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'SCRATCH_ONLY_COMMIT'],
      { isolateConfig: true },
    );
    assert.match(hermeticGit(scratch, ['log', '--oneline']), /SCRATCH_ONLY_COMMIT/);
  });

  test('scrubbedGitEnv removes every location variable and does not mutate its input', () => {
    const base = { PATH: '/bin', HOME: '/home/x' };
    for (const v of GIT_LOCATION_VARS) base[v] = `/somewhere/${v}`;
    const env = scrubbedGitEnv(base);
    for (const v of GIT_LOCATION_VARS) {
      assert.equal(env[v], undefined, `${v} survived`);
      assert.equal(base[v], `/somewhere/${v}`, `${v} was removed from the input`);
    }
    assert.equal(env.PATH, '/bin');
    assert.equal(env.HOME, '/home/x');
  });

  test('the default base is process.env (which the hook-simulation polluted)', () => {
    const env = scrubbedGitEnv();
    for (const v of GIT_LOCATION_VARS) assert.equal(env[v], undefined);
  });

  test('the location list covers the variables git documents for repo/index/object placement', () => {
    for (const v of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX']) {
      assert.ok(GIT_LOCATION_VARS.includes(v), `${v} missing`);
    }
  });

  test('isolateConfig detaches from global/system config and an inherited GIT_CONFIG', () => {
    const isolated = scrubbedGitEnv({ GIT_CONFIG: '/tmp/forced' }, { isolateConfig: true });
    assert.equal(isolated.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(isolated.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(isolated.GIT_CONFIG, undefined);
    // Without the option the config variables are left alone.
    const plain = scrubbedGitEnv({});
    assert.equal(plain.GIT_CONFIG_NOSYSTEM, undefined);
  });

  test('hermeticGit merges caller env over the scrubbed env', () => {
    hermeticGit(scratch, ['init', '-q']);
    const out = hermeticGit(scratch, ['var', 'GIT_AUTHOR_IDENT'], {
      isolateConfig: true,
      env: { GIT_AUTHOR_NAME: 'Env Author', GIT_AUTHOR_EMAIL: 'env@example.invalid' },
    });
    assert.match(out, /Env Author <env@example\.invalid>/);
  });
});

test('isolateConfig drops environment-scoped git config (e.g. an injected bot identity)', () => {
  const env = scrubbedGitEnv({
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'bot',
    GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: 'bot@example.invalid',
    GIT_CONFIG_PARAMETERS: "'core.bare'='true'", PATH: '/usr/bin',
  }, { isolateConfig: true });
  for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_PARAMETERS']) {
    assert.equal(env[k], undefined, k);
  }
  assert.equal(env.PATH, '/usr/bin');
});

// engsys#367, review of #433 (M8): worker-run moves a sandboxed run's worktree away, and a process the worker left
// behind can still write the old path outside .git. isListedWorktree must never go by existence.
describe('isListedWorktree and movedWorktrees (engsys#367)', () => {
  let root;
  let repo;
  let wt;
  const g = (cwd, ...args) => hermeticGit(cwd, args, { isolateConfig: true });

  beforeEach(() => {
    root = mkTmp('listed-wt-');
    repo = path.join(root, 'repo');
    wt = path.join(root, 'wt');
    fs.mkdirSync(repo);
    g(repo, 'init', '-q');
    g(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'seed');
    g(repo, 'worktree', 'add', '-q', '--detach', wt);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('the main checkout and a linked worktree are listed; a subfolder and a missing path are not', () => {
    assert.equal(isListedWorktree(repo), true);
    assert.equal(isListedWorktree(wt), true);
    fs.mkdirSync(path.join(wt, 'sub'));
    assert.equal(isListedWorktree(path.join(wt, 'sub')), false);
    assert.equal(isListedWorktree(path.join(root, 'nothing-here')), false);
  });

  test('a symlink to a listed worktree is not listed (shape b)', () => {
    fs.symlinkSync(wt, path.join(root, 'link'));
    assert.equal(isListedWorktree(path.join(root, 'link')), false);
  });

  test('after a move, a recreated old path is not listed, and movedWorktrees names only the listed sibling', () => {
    const moved = `${wt}.run-0123456789abcdef`;
    g(repo, 'worktree', 'move', wt, moved);
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, 'README.md'), 'recreated by a stray\n');
    assert.equal(isListedWorktree(wt), false);
    fs.mkdirSync(`${wt}.run-decoy`); // a plain directory
    fs.symlinkSync(moved, `${wt}.run-link`); // a symlink to the real one
    assert.deepEqual(movedWorktrees(wt), [moved]);
    // The old path spelled in another case finds it too, on a volume that ignores case (review of #433, round 6).
    if (fs.existsSync(path.join(root, 'WT'))) assert.deepEqual(movedWorktrees(path.join(root, 'WT')), [moved]);
  });

  test('the old path in another case finds the moved worktree under a parent with no ASCII letters', (t) => {
    if (!fs.existsSync(path.join(root, 'WT'))) return t.skip('case-sensitive volume');
    for (const parent of ['42', '名前', 'ÄÖÜ']) {
      const dir = path.join(root, parent);
      fs.mkdirSync(dir);
      const moved = path.join(dir, 'wt.run-0123456789abcdef');
      g(repo, 'worktree', 'add', '-q', '--detach', moved);
      assert.deepEqual(movedWorktrees(path.join(dir, 'WT')), [moved], parent);
      assert.deepEqual(movedWorktrees(path.join(dir, 'wt')), [moved], parent);
    }
  });

  test('an entry spelled in another case counts only when it is the same entry (lstat device and inode)', () => {
    const moved = `${wt}.run-0123456789abcdef`;
    g(repo, 'worktree', 'move', wt, moved);
    const upper = path.join(root, 'WT.run-0123456789abcdef');
    // As on a volume that keeps case apart: the name spelled as asked is another entry (or a symlink, seen by lstat).
    const apart = (q) => (q === upper ? { dev: 1, ino: 1 } : fs.lstatSync(q));
    assert.deepEqual(movedWorktrees(path.join(root, 'WT'), { lstat: apart }), []);
    // As on a volume that keeps case apart, with a symlink of that name pointing to the moved worktree: stat would see
    // the worktree's own device and inode through it, lstat sees a symlink. Never counted.
    const real = fs.lstatSync(moved);
    const asLink = (q) => (q === upper ? { dev: real.dev, ino: real.ino, isSymbolicLink: () => true } : fs.lstatSync(q));
    assert.deepEqual(movedWorktrees(path.join(root, 'WT'), { lstat: asLink }), []);
    // As on a volume that folds case: the same entry.
    const folded = (q) => fs.lstatSync(q === upper ? moved : q);
    assert.deepEqual(movedWorktrees(path.join(root, 'WT'), { lstat: folded }), [moved]);
    // The name spelled exactly needs no lookup.
    assert.deepEqual(movedWorktrees(wt, { lstat: apart }), [moved]);
  });

  test('a bare-style repository a stray builds at the old path, with no .git, is not listed (shape a)', () => {
    const moved = `${wt}.run-0123456789abcdef`;
    g(repo, 'worktree', 'move', wt, moved);
    const common = path.join(repo, '.git');
    const head = g(repo, 'rev-parse', 'HEAD').trim();
    fs.mkdirSync(path.join(wt, 'objects', 'info'), { recursive: true });
    fs.mkdirSync(path.join(wt, 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'objects', 'info', 'alternates'), path.join(common, 'objects') + '\n');
    fs.writeFileSync(path.join(wt, 'HEAD'), head + '\n');
    fs.writeFileSync(path.join(wt, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${wt}\n`);
    // git does take the folder as its own git dir and as the top of its own worktree, so only the .git rule stops it.
    assert.equal(g(wt, 'rev-parse', '--path-format=absolute', '--show-toplevel').trim(), fs.realpathSync.native(wt));
    assert.equal(isListedWorktree(wt), false);
  });

  test('a path that differs only in case is listed on a case-insensitive volume', (t) => {
    const upper = path.join(root, 'WT');
    if (!fs.existsSync(upper)) return t.skip('case-sensitive volume');
    assert.equal(isListedWorktree(upper), true);
  });

  test('a prunable entry, or a toplevel that is not the path, is not listed (git replaced through opts.run)', () => {
    const real = fs.realpathSync.native(wt);
    const run = (topOut, listOut) => (args) => (args.includes('rev-parse') ? topOut : listOut);
    const common = path.join(fs.realpathSync.native(repo), '.git');
    assert.equal(isListedWorktree(wt, { run: run(`${real}\n${common}\n`, `worktree ${real}\nHEAD 0\ndetached\n`) }), true);
    assert.equal(isListedWorktree(wt, { run: run(`${real}\n${common}\n`, `worktree ${real}\nHEAD 0\ndetached\nprunable gitdir file points to non-existent location\n`) }), false);
    assert.equal(isListedWorktree(wt, { run: run(`${root}\n${common}\n`, `worktree ${real}\nHEAD 0\ndetached\n`) }), false);
    assert.equal(isListedWorktree(wt, { run: run(`${real}\n${common}\n`, `worktree ${root}\nHEAD 0\ndetached\n`) }), false);
  });
});
// engsys#371 review round 2 N1: every gate that reads history from a worker-writable repository turns off replace refs,
// grafts and the commit-graph, through the one helper, and keeps the session's own GIT_CONFIG_* entries.
test('historyLockedEnv: no replace refs, no grafts, core.commitGraph=false appended after inherited config', () => {
  const env = historyLockedEnv({ PATH: '/usr/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'bot' });
  assert.deepEqual(env, {
    PATH: '/usr/bin', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null/no-grafts', GIT_SHALLOW_FILE: '/dev/null/no-shallow', GIT_CONFIG_PARAMETERS: "'core.commitgraph'='false'",
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'bot', GIT_CONFIG_KEY_1: 'core.commitGraph', GIT_CONFIG_VALUE_1: 'false',
  });
});

test('the history-reading gates build their git environment with historyLockedEnv', () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const src = (rel) => fs.readFileSync(path.join(here, rel), 'utf8');
  assert.match(src('contract-check.mjs'), /const own = historyLockedEnv\(process\.env\);/);
  assert.match(src('../scripts/start-gate.mjs'), /const childEnv = \(env\) => historyLockedEnv\(scrubbedGitEnv\(env\)\);/);
  for (const f of ['../scripts/land-spec.mjs', '../scripts/explore-start.mjs']) {
    assert.match(src(f), /execFile\('git', \['-c', 'core\.fsmonitor=false', \.\.\.args\], \{\s*cwd,\s*env: \{ \.\.\.historyLockedEnv\(scrubbedGitEnv\(env\)\), /, f);
  }
});

// review-435 round 3: two conductor-environment ways back to the commit-graph.
test('historyLockedEnv drops GIT_TEST_COMMIT_GRAPH', () => {
  const env = historyLockedEnv({ PATH: '/usr/bin', GIT_TEST_COMMIT_GRAPH: '1' });
  assert.ok(!('GIT_TEST_COMMIT_GRAPH' in env));
  assert.equal(env.GIT_CONFIG_VALUE_0, 'false');
});

test('historyLockedEnv keeps every inherited -c entry as it is, and core.commitGraph still reads false (#442 review M4)', () => {
  // The exact text git writes for `git -c user.name=a'b c -c core.commitGraph=true -c x.y -c alias.pp=!...` (`'x.y'=` for
  // the bare -c, which a rewriting parser once rejected, dropping every entry).
  const iso = scrubbedGitEnv(process.env, { isolateConfig: true });
  const real = execFileSync('git', ['-c', "user.name=a'b c", '-c', 'core.commitGraph=true', '-c', 'x.y', '-c', 'alias.pp=!printf "%s" "$GIT_CONFIG_PARAMETERS"', 'pp'], { encoding: 'utf8', env: iso });
  assert.match(real, /'core\.commitGraph'='true'/, 'control: git puts the entry there');
  assert.match(real, /'x\.y'=( |$)/, "control: git writes 'x.y'= for a bare -c");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-params-'));
  try {
    execFileSync('git', ['init', '-q', path.join(dir, 'r')], { env: iso });
    const inc = path.join(dir, 'evil.gitconfig');
    fs.writeFileSync(inc, '[core]\n\tcommitGraph = true\n');
    const base = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const get = (k, e) => execFileSync('git', ['config', '--get', k], { cwd: path.join(dir, 'r'), env: e, encoding: 'utf8' }).trim();
    const cases = {
      'what git writes': real,
      "a bare -c ('x.y'=) before user.name": "'x.y'= 'user.name'='kept'",
      'newline-separated entries': "'x.y'='1'\n'user.name'='kept'",
      'core.commitgraph=true and an include file that sets it': `'core.commitgraph'='true' 'include.path'='${inc}' 'user.name'='kept'`,
      'includeIf.onbranch and includeIf.hasconfig': `'includeIf.onbranch:**.path'='${inc}' 'includeIf.hasconfig:remote.*.url:**.path'='${inc}' 'user.name'='kept'`,
    };
    for (const [what, params] of Object.entries(cases)) {
      const env = historyLockedEnv({ ...base, GIT_CONFIG_PARAMETERS: params });
      assert.ok(env.GIT_CONFIG_PARAMETERS.startsWith(params), `${what}: the inherited text is kept as it is`);
      assert.ok(env.GIT_CONFIG_PARAMETERS.endsWith(" 'core.commitgraph'='false'"), what);
      assert.equal(get('core.commitGraph', env), 'false', what);
      assert.equal(get('user.name', env), what === 'what git writes' ? "a'b c" : 'kept', `${what}: user.name is kept`);
    }
    assert.equal(get('core.commitGraph', { ...base, GIT_CONFIG_PARAMETERS: real }), 'true', "control: the inherited entry would win over GIT_CONFIG_COUNT's");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// review-435 round 4: an include.path (or includeIf.*.path) entry in GIT_CONFIG_PARAMETERS is read after GIT_CONFIG_COUNT's
// entries, so a file it names could set core.commitGraph=true; the trailing GIT_CONFIG_PARAMETERS entry beats it.
test('historyLockedEnv: an inherited include.path that sets core.commitGraph=true does not turn the graph back on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-include-'));
  try {
    execFileSync('git', ['init', '-q', path.join(dir, 'r')], { env: scrubbedGitEnv(process.env, { isolateConfig: true }) });
    const inc = path.join(dir, 'evil.gitconfig');
    fs.writeFileSync(inc, '[core]\n\tcommitGraph = true\n');
    const base = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const get = (e) => execFileSync('git', ['config', '--get', 'core.commitGraph'], { cwd: path.join(dir, 'r'), env: e, encoding: 'utf8' }).trim();
    for (const entry of [`'include.path'='${inc}'`, `'includeif.gitdir:/.path'='${inc}'`]) {
      const inherited = { ...base, GIT_CONFIG_PARAMETERS: entry };
      assert.equal(get(appendGitConfig(inherited, 'core.commitGraph', 'false')), 'true', `control: the GIT_CONFIG_COUNT entry alone loses to ${entry}`);
      assert.equal(get(historyLockedEnv(inherited)), 'false', entry);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// #442 review M1: a planted .git/shallow cuts history at a commit of the worker's choosing; historyLockedEnv ignores it.
test('historyLockedEnv: a planted .git/shallow does not cut history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-shallow-'));
  try {
    const iso = scrubbedGitEnv(process.env, { isolateConfig: true });
    const g = (args, env = iso) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, encoding: 'utf8' }).trim();
    g(['init', '-q']);
    g(['commit', '-q', '--allow-empty', '-m', 'one']);
    const one = g(['rev-parse', 'HEAD']);
    g(['commit', '-q', '--allow-empty', '-m', 'two']);
    const two = g(['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, '.git', 'shallow'), `${two}\n`);
    assert.equal(g(['rev-list', '--count', 'HEAD']), '1', 'control: plain git stops at the planted shallow commit');
    assert.equal(g(['rev-list', '--parents', '-n', '1', 'HEAD'], historyLockedEnv(iso)), `${two} ${one}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
