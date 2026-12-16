// git-env.mjs — a hermetic environment for child `git` processes.
//
// Zero-dependency ESM, Node >= 20. Public API:
//   GIT_LOCATION_VARS            the env vars git uses to locate the repository it operates on
//   scrubbedGitEnv(base?, opts?) a copy of `base` (default process.env) with those removed
//   hermeticGit(cwd, args, opts?) run `git` in `cwd` with the scrubbed env, return stdout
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
 * The environment additions that keep a gate's view of history its own (engsys#371 review): no `refs/replace/*`, no
 * `info/grafts` file, and no commit-graph, whose parent lists git trusts without checking them against the commits
 * (a forged `.git/objects/info/commit-graph` moves a merge base just as a graft does). `env` is the environment the
 * child will otherwise get; its own `GIT_CONFIG_*` entries are kept.
 */
export function historyLockedEnv(env) {
  const out = { ...env, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null/no-grafts' };
  // Two more ways an inherited environment turns the commit-graph back on (review-435 round 3): GIT_TEST_COMMIT_GRAPH,
  // and a core.commitGraph entry in GIT_CONFIG_PARAMETERS (`git -c`), which git reads after GIT_CONFIG_COUNT's entries.
  delete out.GIT_TEST_COMMIT_GRAPH;
  if (out.GIT_CONFIG_PARAMETERS !== undefined) {
    const kept = withoutConfigKey(String(out.GIT_CONFIG_PARAMETERS), 'core.commitgraph');
    if (kept === null || kept === '') delete out.GIT_CONFIG_PARAMETERS; // unparsable: drop it whole rather than guess
    else out.GIT_CONFIG_PARAMETERS = kept;
  }
  // An include.path or includeIf.*.path entry left in GIT_CONFIG_PARAMETERS is read after the GIT_CONFIG_COUNT entries
  // and can set core.commitGraph=true from its file (review-435 round 4). A trailing core.commitgraph=false entry, the
  // last thing git reads, beats any earlier include.
  out.GIT_CONFIG_PARAMETERS = `${out.GIT_CONFIG_PARAMETERS ? `${out.GIT_CONFIG_PARAMETERS} ` : ''}'core.commitgraph'='false'`;
  return appendGitConfig(out, 'core.commitGraph', 'false');
}

/**
 * GIT_CONFIG_PARAMETERS (git's `-c` list: space-separated entries `'key'='value'` or `'key=value'`, each part
 * single-quoted, with `'\''` for a quote and `'\!'` for a `!`, as git's sq_quote writes it) without the entries
 * whose key is `key` (case-insensitive). null when the text does not parse.
 */
export function withoutConfigKey(params, key) {
  const quoted = /'((?:[^']|'\\[!']')*)'/y;
  const unq = (s) => s.replace(/'\\([!'])'/g, '$1');
  const kept = [];
  let i = 0;
  while (i < params.length) {
    if (params[i] === ' ') { i += 1; continue; }
    const start = i;
    quoted.lastIndex = i;
    const k = quoted.exec(params);
    if (!k) return null;
    i = quoted.lastIndex;
    let name = unq(k[1]);
    if (params[i] === '=') {
      quoted.lastIndex = i + 1;
      const v = quoted.exec(params);
      if (!v) return null;
      i = quoted.lastIndex;
    } else {
      const eq = name.indexOf('=');
      if (eq >= 0) name = name.slice(0, eq);
    }
    if (i < params.length && params[i] !== ' ') return null;
    if (name.trim().toLowerCase() !== key.toLowerCase()) kept.push(params.slice(start, i));
  }
  return kept.join(' ');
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
