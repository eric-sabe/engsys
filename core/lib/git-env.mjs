// git-env.mjs — a hermetic environment for child `git` processes.
//
// Zero-dependency ESM, Node >= 20. Public API:
//   GIT_LOCATION_VARS            the env vars git uses to locate the repository it operates on
//   scrubbedGitEnv(base?, opts?) a copy of `base` (default process.env) with those removed
//   hermeticGit(cwd, args, opts?) run `git` in `cwd` with the scrubbed env, return stdout
//   isListedWorktree(p, opts?)   whether `p` is the top of a worktree git lists (engsys#367)
//   movedWorktrees(p, opts?)     the `<p>.run-*` siblings that are listed worktrees (engsys#367)
//
// The hazard. When a process shells out to `git`, an inherited `GIT_DIR` (and its siblings) makes
// git operate on THAT repository instead of the directory the command runs in. A git hook exports
// them: `git push` runs the pre-push hook with `GIT_DIR` / `GIT_WORK_TREE` set, and everything the
// hook starts (a precheck script, a test runner) inherits them. A read-only call then reads the
// wrong tree; `git init` / `git config` silently rewrites the developer's REAL repository config:
// flipping `core.bare=true` (which breaks every linked worktree on the machine) and injecting a
// bogus `[user]` identity.
//
// The fix is to strip the location variables from the child's environment so every git call
// targets its own `cwd`. It is invisible in a plain local test run (nothing exports GIT_DIR), which
// is why it needs a test that exports one on purpose (see git-env.test.mjs).

import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/** The env vars git uses to locate the repository (and index, objects) it operates on. */
export const GIT_LOCATION_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
]);

/**
 * A copy of `base` (default `process.env`) with every git repo-location variable removed, so a
 * spawned git command acts on its `cwd`, not on an inherited `GIT_DIR`. Never mutates `base`.
 *
 * Options:
 *   isolateConfig  also ignore the machine's system/global git config (`GIT_CONFIG_NOSYSTEM=1`,
 *                  `GIT_CONFIG_GLOBAL=/dev/null`) and drop an inherited `GIT_CONFIG` plus any
 *                  environment-scoped config (`GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`, `GIT_CONFIG_PARAMETERS`). Use it for
 *                  throwaway temp repos so their behavior can't depend on, or leak into, the
 *                  developer's config.
 */
export function scrubbedGitEnv(base = process.env, opts = {}) {
  const env = { ...base };
  for (const key of GIT_LOCATION_VARS) delete env[key];
  if (opts.isolateConfig) {
    // An inherited GIT_CONFIG would force git to read that exact file, defeating the isolation.
    delete env.GIT_CONFIG;
    // Environment-scoped config (GIT_CONFIG_COUNT/KEY_n/VALUE_n, GIT_CONFIG_PARAMETERS) outranks every
    // file — e.g. a fleet session's bot identity and credential helper — so drop it too.
    delete env.GIT_CONFIG_PARAMETERS;
    for (const k of Object.keys(env)) {
      if (k === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete env[k];
    }
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = '/dev/null';
  }
  return env;
}

/**
 * `env` with one more environment-scoped git config entry (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`),
 * appended after any entries `env` already carries, so a fleet session's own entries (its bot identity, its credential
 * helper) are kept. Environment-scoped config outranks every config file, the repository's `.git/config` included.
 */
export function appendGitConfig(env, key, value) {
  const raw = String(env?.GIT_CONFIG_COUNT ?? '');
  const n = /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
  return { ...env, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: value };
}

/**
 * The environment additions that keep a gate's view of history its own (engsys#371 review, #442): no `refs/replace/*`,
 * no `info/grafts` file, no `shallow` file, and no commit-graph, whose parent lists and root-tree ids git trusts without
 * checking them against the commits (a forged `.git/objects/info/commit-graph` moves a merge base, or swaps a tree, just
 * as a graft does). `env` is the environment the
 * child will otherwise get; its own `GIT_CONFIG_*` entries are kept.
 */
export function historyLockedEnv(env) {
  // No shallow file either (#442 review M1): a planted .git/shallow cuts history at a commit of the worker's choosing,
  // which moves a merge base as a graft does. A real shallow clone then fails closed.
  const out = { ...env, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null/no-grafts', GIT_SHALLOW_FILE: '/dev/null/no-shallow' };
  // GIT_TEST_COMMIT_GRAPH turns the commit-graph on whatever the config says (review-435 round 3).
  delete out.GIT_TEST_COMMIT_GRAPH;
  // GIT_CONFIG_PARAMETERS (`git -c`) is read after GIT_CONFIG_COUNT's entries, so an inherited core.commitGraph=true,
  // or an include.path / includeIf.*.path entry whose file sets it, would win over the COUNT entry (review-435 rounds 3
  // and 4). A trailing core.commitgraph=false entry, the last config git reads, beats them all. Every inherited entry is
  // kept as it is (#442 review M4): git's own format has forms (`'x.y'=` for a bare -c, newline separators) that a
  // rewrite could get wrong, and the trailing entry makes rewriting unnecessary.
  out.GIT_CONFIG_PARAMETERS = `${out.GIT_CONFIG_PARAMETERS ? `${out.GIT_CONFIG_PARAMETERS} ` : ''}'core.commitgraph'='false'`;
  return appendGitConfig(out, 'core.commitGraph', 'false');
}

/**
 * Run `git <args>` in `cwd` hermetically and return stdout as a string (throws on a non-zero exit,
 * like `execFileSync`). Repo-location variables are scrubbed, so it acts on `cwd`, never on an
 * inherited `GIT_DIR`.
 *
 * NEVER set author identity with `git config`; that writes a config file, which is exactly the
 * damage this module prevents. Pass it per invocation instead:
 *
 *   hermeticGit(repo, ['-c', 'user.name=Test', '-c', 'user.email=t@example.com',
 *                      'commit', '--allow-empty', '-m', 'seed'], { isolateConfig: true });
 *
 * Options: `isolateConfig` (see `scrubbedGitEnv`), `env` (extra variables merged over the scrubbed
 * env), `input` (stdin text), `stdio` (passed through; default pipes).
 */
export function hermeticGit(cwd, args, opts = {}) {
  const { isolateConfig, env: extra, ...rest } = opts;
  return execFileSync('git', args, {
    encoding: 'utf8',
    ...rest,
    cwd,
    env: { ...scrubbedGitEnv(process.env, { isolateConfig }), ...extra },
  });
}

const nativeReal = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Whether `p` is the top of a worktree that git lists (engsys#367, review of #433, rounds 4 and 5, M8). worker-run
 * moves a sandboxed run's worktree away. The sandbox profile denies the worktree path itself, so a process the worker
 * left behind cannot recreate the old path, but existence must prove nothing either way. Every condition must hold:
 *   - `p` is a directory, not a symlink, and its real path is its real parent joined with its own name (the name may
 *     differ in case only, on a case-insensitive volume);
 *   - `p/.git` exists. Without it, git in `p` would take a repository a process built there, or one that encloses
 *     `p`. No process a sandboxed worker left behind can put one there: its profile denies writes to `<worktree>/.git`
 *     and to the worktree path itself as a literal, so after worker-run moves the worktree that process cannot mkdir,
 *     symlink or rename anything into the old path (a folder it built elsewhere with a .git included);
 *   - `git rev-parse --show-toplevel` in `p` names `p`;
 *   - `git worktree list --porcelain`, run against that repository's common dir, lists `p` and does not mark it
 *     prunable.
 * Both git calls run with fsmonitor and hooks off, the scrubbed environment and the history lock (historyLockedEnv).
 * `opts.run(args)` replaces git, for tests.
 */
export function isListedWorktree(p, opts = {}) {
  const run =
    opts.run ??
    ((args) =>
      execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
        encoding: 'utf8',
        env: historyLockedEnv(scrubbedGitEnv(process.env)),
        stdio: ['ignore', 'pipe', 'pipe'],
      }));
  try {
    const abs = resolve(p);
    const st = lstatSync(abs);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const real = realpathSync.native(abs);
    const viaParent = join(realpathSync.native(dirname(abs)), basename(abs));
    if (viaParent !== real && !(dirname(viaParent) === dirname(real) && basename(viaParent).toLowerCase() === basename(real).toLowerCase())) {
      return false;
    }
    lstatSync(join(abs, '.git')); // throws when there is none
    const [top, common] = String(run(['-C', real, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']))
      .trim()
      .split('\n');
    if (!top || !common || nativeReal(top) !== real) return false;
    return String(run(['--git-dir', common, 'worktree', 'list', '--porcelain']))
      .split('\n\n')
      .map((block) => block.split('\n'))
      .some((lines) => !lines.some((l) => /^prunable( |$)/.test(l)) && lines.some((l) => l.startsWith('worktree ') && nativeReal(l.slice(9)) === real));
  } catch {
    return false;
  }
}

/**
 * The `<p>.run-*` siblings of `p` that are listed worktrees: where worker-run moved `p` after a sandboxed run.
 * isListedWorktree accepts a path that differs only in case on a volume that ignores case, so this must find `<wt>.run-*`
 * for `<WT>` there too (review of #433, round 6). An entry spelled differently counts only when the volume folds case
 * for that very name: `<p's name>.run-<rest>`, looked up with lstat (no symlink followed), is the same entry (device and
 * inode), and neither lookup is a symlink. That holds whatever letters the parent's name has, and a symlink or a second
 * entry on a volume that keeps case apart never passes. `opts.lstat` replaces lstatSync for that lookup, for tests.
 */
export function movedWorktrees(p, opts = {}) {
  const abs = resolve(p);
  const dir = dirname(abs);
  const prefix = `${basename(abs)}.run-`;
  const lst = opts.lstat ?? lstatSync;
  const sameEntry = (n) => {
    try {
      const a = lst(join(dir, n));
      const b = lst(join(dir, prefix + n.slice(prefix.length)));
      return !a.isSymbolicLink() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino;
    } catch {
      return false;
    }
  };
  try {
    return readdirSync(dir)
      .filter((n) => n.startsWith(prefix) || (n.toLowerCase().startsWith(prefix.toLowerCase()) && sameEntry(n)))
      .map((n) => join(dirname(abs), n))
      .filter((q) => isListedWorktree(q, opts));
  } catch {
    return [];
  }
}
