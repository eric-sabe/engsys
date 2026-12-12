// tripwire-paths.mjs — the one shared list of sensitive paths, each tagged with the tripwire it fires.
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 6 (the
// `tripwire-paths.mjs` bullet) and § 5 (control paths); the TW ids are the `TW-1..TW-6` table of
// core/workflows/spec-workflow.md. Used by bug escalation (contract-check.mjs, exit 8 `bug_spec_escalate`) and by
// `/promote`'s tripwire pre-pass. Nothing else keeps a copy: a second list would drift, and the drifted copy is the
// bypass.
//
//   TW-1  migrations and schema
//   TW-3  auth paths; hook and agent config (.husky, .githooks, .claude, .agents, .mcp.json, .pre-commit-config.yaml,
//         lefthook configs, .vscode/tasks.json); dependency manifests, lockfiles and registry config
//   TW-5  prompt and model files; CLAUDE.md, AGENTS.md and CLAUDE.local.md
//   TW-6  CI (.github, .gitlab-ci.yml, .circleci, ...), IaC and Docker
//
// Matching is on the path's segments, case-insensitively (a case-insensitive file system makes `.GitHub/` the same
// directory), with foldPath(): NFC, then lower, upper and lower case, so the long s `ſ` reads as `s`, the Kelvin sign as
// `k` and `ẞ` as `ss`, as APFS folds them (toLowerCase alone leaves `ſ`). Then a lexical normalization: backslashes read as `/`,
// leading `./` and `/` dropped, `.` and `..` segments resolved, trailing `/` dropped. A path that climbs above the repository root cannot be judged and is a
// hit (fail closed). A directory rule matches any segment, the last one included, so `.github/` and `.github/**`
// both hit; it is a name or a pattern with at most one `*` (`.lefthook*`). A file rule is a basename pattern with at
// most one `*`, or, when it holds a `/` (`.vscode/tasks.json`), the path's last segments. No regexp is built from
// input: every check is a prefix, suffix or equality test, linear in the path.
//
// The same module holds the containment lists of Architecture § 5, which explore-start.mjs, explore-checkpoint.mjs and
// (as a copy that tests/intent-gradient.test.mjs pins to this one) the pre-push hook enforce: CONTROL_PATHS (NA-IG-8)
// and CREDENTIAL_FILES (NA-IG-4). Each control path is also a tripwire hit (tripwire-paths.test.mjs, CT-IG-42).
//
// Public API:
//   TRIPWIRE_RULES                  the list: [{ tw, what, dirs: [segment], files: [basename pattern] }]
//   TRIPWIRE_PROBES                 root-level sample paths for globs (contract-check: a `touches` glob that can match
//                                   one of them can reach a sensitive path)
//   foldPath(s)                     → `s` case-folded the way a case-insensitive disk compares names (see above)
//   normalizeRepoPath(p)            → { path } (folded, normalized) | { outside: true } | { empty: true }
//   tripwiresOf(p)                  → the distinct TW ids one path fires, in TW order ([] for none)
//   matchTripwires(paths)           → [{ path, tw }]: one entry per path and TW id it fires, in input order
//   CONTROL_PATHS                   { dirs, files, anyDepth }: the § 5 control paths, lowercase
//   controlPathList()               → the § 5 control paths as the spec writes them (`.github/**`, `**/claude.md`, ...)
//   isControlPath(p, hooksDir)      → is a root-relative path (as git prints it) a control path?
//   CREDENTIAL_FILES, CREDENTIAL_ALLOWED   the § 5 credential files, and the names among them that are allowed
//   isCredentialFile(p)             → is a path (as git prints it) a credential file?

/** The list (Architecture § 6). Directory names and file patterns are lowercase. */
export const TRIPWIRE_RULES = Object.freeze([
  {
    tw: 'TW-1', what: 'migrations and schema',
    dirs: ['migrations', 'migration', 'migrate', 'alembic', 'flyway', 'liquibase'],
    files: ['*.prisma', 'schema.rb', 'structure.sql', 'schema.sql'],
  },
  {
    tw: 'TW-6', what: 'CI, IaC and Docker',
    dirs: ['.github', '.circleci', '.buildkite', 'terraform', 'infra', 'infrastructure', 'k8s', 'kubernetes', 'helm', 'ansible', 'pulumi', 'cloudformation'],
    files: [
      '.gitlab-ci.yml', 'jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', '.travis.yml', '.drone.yml',
      '*.tf', '*.tfvars', '*.tf.json', '*.hcl', '*.bicep', 'chart.yaml', 'cdk.json', 'pulumi.*', 'serverless.yml', 'serverless.yaml', 'fly.toml',
      'procfile', 'vercel.json', 'netlify.toml',
      'dockerfile', 'dockerfile.*', '*.dockerfile', 'containerfile', 'docker-compose*', 'compose.yml', 'compose.yaml', '.dockerignore',
    ],
  },
  {
    tw: 'TW-3', what: 'auth paths',
    dirs: ['auth', 'authn', 'authz', 'authentication', 'authorization', 'oauth', 'oidc', 'sso', 'saml', 'iam', 'rbac', 'permissions', 'security', 'secrets'],
    files: ['auth.*', 'auth-*', 'auth_*', 'oauth*', 'authn*', 'authz*', 'authentication*', 'authorization*', 'permissions.*', 'rbac*'],
  },
  {
    tw: 'TW-3', what: 'hook and agent config',
    dirs: ['.husky', '.githooks', '.claude', '.agents', '.lefthook*'],
    files: ['.mcp.json', '.pre-commit-config.yaml', 'lefthook*.yml', '.lefthook*.yml', 'lefthook*.yaml', '.lefthook.yaml', 'lefthook*.json', 'lefthook*.jsonc', 'lefthook*.toml', '.config/lefthook*', '.vscode/tasks.json'],
  },
  {
    tw: 'TW-3', what: 'dependency manifests, lockfiles and registry config',
    dirs: [],
    files: [
      'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb',
      '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs',
      'go.mod', 'go.sum', 'go.work', 'go.work.sum', 'cargo.toml', 'cargo.lock',
      'requirements*.txt', 'requirements*.in', 'constraints*.txt', 'pyproject.toml', 'poetry.lock', 'pipfile', 'pipfile.lock', 'uv.lock', 'setup.py', 'setup.cfg', 'pdm.lock',
      'gemfile', 'gemfile.lock', '*.gemspec', 'composer.json', 'composer.lock',
      'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.lockfile', 'gradle.properties',
      '*.csproj', '*.fsproj', 'packages.config', 'packages.lock.json', 'directory.packages.props', 'nuget.config',
      'package.swift', 'package.resolved', 'podfile', 'podfile.lock', 'cartfile', 'cartfile.resolved',
      'mix.exs', 'mix.lock', 'pubspec.yaml', 'pubspec.lock', 'deno.json', 'deno.jsonc', 'deno.lock', 'flake.nix', 'flake.lock',
    ],
  },
  {
    tw: 'TW-5', what: 'prompt and model files',
    dirs: ['prompts', 'prompt'],
    files: ['*.prompt', '*.prompt.md', '*.prompty', '*.onnx', '*.gguf', '*.safetensors', '*.ckpt', '*.pt', '*.pth', '*.pkl', '*.h5', '*.tflite', '*.mlmodel'],
  },
  {
    tw: 'TW-5', what: 'agent instruction files',
    dirs: [],
    files: ['claude.md', 'agents.md', 'claude.local.md'],
  },
].map((r) => Object.freeze({ ...r, dirs: Object.freeze([...r.dirs]), files: Object.freeze([...r.files]) })));

/**
 * Root-level sample paths, one or more per rule. A `touches` glob that matches one of them (with the matcher that
 * decides undeclared touches) lets the diff reach that sensitive path, so a bug spec cannot cover it. Each probe is
 * itself a hit (tripwire-paths.test.mjs checks it). Deeper samples (`src/auth/...`) are left out on purpose: `src/**`
 * would then escalate every bug, and the pr-phase diff check catches a change that actually lands there.
 */
export const TRIPWIRE_PROBES = Object.freeze([
  'db/migrations/001.sql', 'migrations/001.sql', 'prisma/schema.prisma', 'schema.prisma',
  '.github/workflows/ci.yml', '.gitlab-ci.yml', '.circleci/config.yml', 'Dockerfile', 'docker-compose.yml', 'main.tf', 'infra/main.tf', 'terraform/main.tf',
  'auth/login.ts', 'auth.ts',
  '.husky/pre-push', '.githooks/pre-commit', '.claude/settings.json', '.agents/skills/x/SKILL.md', '.mcp.json',
  'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', '.npmrc', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
  'requirements.txt', 'pyproject.toml', 'poetry.lock', 'Gemfile', 'Gemfile.lock', 'pom.xml', 'build.gradle',
  'prompts/system.md', 'CLAUDE.md', 'AGENTS.md',
]);

const TW_ORDER = ['TW-1', 'TW-2', 'TW-3', 'TW-4', 'TW-5', 'TW-6'];
/** Directory name → the TW ids it fires, built once from TRIPWIRE_RULES; directory patterns (with `*`) apart. */
const DIR_TW = new Map();
const DIR_GLOBS = [];
for (const r of TRIPWIRE_RULES) {
  for (const d of r.dirs) {
    if (d.includes('*')) DIR_GLOBS.push({ pattern: d, tw: r.tw });
    else DIR_TW.set(d, [...new Set([...(DIR_TW.get(d) ?? []), r.tw])]);
  }
}

/**
 * A repository path, normalized for matching (see the header). → { path } (lowercase) | { outside: true } when it
 * climbs above the root | { empty: true } for '', '.', or a path that resolves to the root.
 */
export function normalizeRepoPath(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  if (!s.trim()) return { empty: true };
  // A leading `/` names the repository root here, so `/.github/x` is `.github/x`; a `..` that climbs above the root
  // (`/../x` included) is outside. A stack, not path.posix.normalize, whose cost grows with the square of a run of `..`.
  const stack = [];
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!stack.length) return { outside: true };
      stack.pop();
    } else stack.push(seg);
  }
  if (!stack.length) return { empty: true };
  return { path: foldPath(stack.join('/')) };
}

/**
 * `s` folded for a case-insensitive comparison: NFC first (APFS ignores the normalization form, so an NFD name is the
 * same file), then lower, upper and lower case again. The round trip folds what APFS folds and toLowerCase() alone does
 * not: the long s `ſ` (U+017F) becomes `s`, the Kelvin sign `K` (U+212A) `k`, `ß` and the capital `ẞ` (U+1E9E) `ss`, and
 * the ligatures `ﬀ ﬁ ﬂ ﬅ ﬆ` their ASCII letters. The first lower-casing matters for `ẞ`, whose upper case is itself
 * (upper then lower would leave `ß`). A few extra characters fold too (a dotless `ı` reads as `i`), which can only make
 * a match stricter.
 */
export function foldPath(s) {
  return String(s ?? '').normalize('NFC').toLowerCase().toUpperCase().toLowerCase();
}

/** Does `name` (lowercase) match a basename pattern with at most one `*`? Prefix and suffix tests only. */
function nameMatches(name, pattern) {
  const star = pattern.indexOf('*');
  if (star === -1) return name === pattern;
  const pre = pattern.slice(0, star);
  const suf = pattern.slice(star + 1);
  return name.length >= pre.length + suf.length && name.startsWith(pre) && name.endsWith(suf);
}

/** Does a file rule match a path's segments? A rule without `/` is a basename pattern; with `/`, the last segments. */
function fileRuleMatches(segs, rule) {
  if (!rule.includes('/')) return nameMatches(segs[segs.length - 1], rule);
  const parts = rule.split('/');
  if (parts.length > segs.length) return false;
  const tail = segs.slice(segs.length - parts.length);
  return parts.every((p, i) => nameMatches(tail[i], p));
}

/**
 * The distinct TW ids one path fires, in TW order. A path that climbs above the root fires TW-3 (it cannot be judged,
 * so it is treated as crossing a trust boundary); an empty one fires nothing.
 */
export function tripwiresOf(p) {
  const n = normalizeRepoPath(p);
  if (n.outside) return ['TW-3'];
  if (n.empty) return [];
  const segs = n.path.split('/');
  const fired = new Set();
  // One map lookup per segment (and a test per directory pattern, a fixed few), so a path of many segments costs no
  // more than its length.
  for (const s of segs) {
    for (const tw of DIR_TW.get(s) ?? []) fired.add(tw);
    for (const g of DIR_GLOBS) if (nameMatches(s, g.pattern)) fired.add(g.tw);
  }
  for (const rule of TRIPWIRE_RULES) {
    if (!fired.has(rule.tw) && rule.files.some((f) => fileRuleMatches(segs, f))) fired.add(rule.tw);
  }
  return TW_ORDER.filter((tw) => fired.has(tw));
}

/** → [{ path, tw }]: one entry for each path (as given) and each TW id it fires, in input order. */
export function matchTripwires(paths) {
  const out = [];
  for (const p of Array.isArray(paths) ? paths : [paths]) {
    for (const tw of tripwiresOf(p)) out.push({ path: String(p ?? ''), tw });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The containment lists of Architecture § 5
// ---------------------------------------------------------------------------------------------

/**
 * The control paths of Architecture § 5 (NA-IG-8), lowercase. A spike/ or proto/ branch must not add, modify or delete
 * one, so a resumed worktree never runs the branch's own hooks or reads its own agent instructions.
 *   dirs      the first path segment, a name or a pattern with at most one `*`; the bare name counts too (a file or a
 *             symlink named `.github` replaces the directory);
 *   files     a root-relative path, a pattern with at most one `*`, which never matches a `/`; a directory above one
 *             (`.vscode` for `.vscode/tasks.json`, `.config` for `.config/lefthook*`) counts too, since a symlink by
 *             that name would supply the file;
 *   anyDepth  a basename at any depth (CLAUDE.md in any directory).
 * Compared after foldPath(), because a case-insensitive disk makes `.Husky/` and `.huſky/` the same directory as
 * `.husky/`. `hooksDir` must be folded the same way (explore-start.mjs normalizeHooksDir does). The
 * pre-push hook (core/templates/repo-gates/husky/pre-push) keeps a shell copy, which tests/intent-gradient.test.mjs
 * pins to this one.
 */
export const CONTROL_PATHS = Object.freeze({
  dirs: Object.freeze(['.github', '.husky', '.githooks', '.claude', '.agents', '.circleci', '.lefthook*']),
  files: Object.freeze([
    '.mcp.json', 'claude.local.md', '.gitlab-ci.yml', '.pre-commit-config.yaml',
    'lefthook*.yml', '.lefthook*.yml', 'lefthook*.yaml', '.lefthook.yaml', 'lefthook*.json', 'lefthook*.jsonc', 'lefthook*.toml', '.config/lefthook*', '.vscode/tasks.json',
  ]),
  anyDepth: Object.freeze(['claude.md', 'agents.md']),
});

/** The § 5 control paths as the spec writes them, lowercase: `<dir>/**`, `<file>`, and `<name>` after `**` and `/` at any depth. */
export function controlPathList() {
  return [...CONTROL_PATHS.dirs.map((d) => `${d}/**`), ...CONTROL_PATHS.files, ...CONTROL_PATHS.anyDepth.map((b) => `**/${b}`)];
}

/** Does `s` match a pattern with at most one `*` that never matches a `/`? Prefix, suffix and one indexOf test. */
function pathMatches(s, pattern) {
  const star = pattern.indexOf('*');
  if (star === -1) return s === pattern;
  const pre = pattern.slice(0, star);
  const suf = pattern.slice(star + 1);
  return s.length >= pre.length + suf.length && s.startsWith(pre) && s.endsWith(suf) && !s.slice(pre.length, s.length - suf.length).includes('/');
}

/** The directories above each file entry (`.vscode`), built once. */
const CONTROL_FILE_PARENTS = Object.freeze([...new Set(CONTROL_PATHS.files.flatMap((f) => {
  const parts = f.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}))]);

/**
 * Is `p` (a root-relative path as git prints it) a control path? `hooksDir` is the repository's own `core.hooksPath`
 * as a path inside the worktree (explore-start.mjs configuredHooksDir; `.` for the root itself), a control path as
 * well: a resumed worktree runs the hooks found there, which is the reason § 5 lists `.husky/` and `.githooks/`. A
 * directory above it counts too (a symlink by that name would supply the hooks).
 */
export function isControlPath(p, hooksDir = '') {
  const s = foldPath(p);
  if (hooksDir === '.') {
    if (!s.includes('/')) return true;
  } else if (hooksDir && (s === hooksDir || s.startsWith(`${hooksDir}/`) || hooksDir.startsWith(`${s}/`))) {
    return true;
  }
  const segs = s.split('/');
  if (CONTROL_PATHS.dirs.some((d) => pathMatches(segs[0], d))) return true;
  if (CONTROL_PATHS.files.some((f) => pathMatches(s, f)) || CONTROL_FILE_PARENTS.includes(s)) return true;
  return CONTROL_PATHS.anyDepth.includes(segs[segs.length - 1]);
}

/**
 * The credential files of Architecture § 5 (NA-IG-4), lowercase, matched case-insensitively at any depth: a pattern
 * without `/` on the basename (`*` wildcards); `<name>/**` on any directory above the file (every file under a `.env/`
 * directory); `.aws/credentials` on the path's last two segments. CREDENTIAL_ALLOWED names the basenames that are not
 * credential files although a pattern matches them: `.env.example`. The `id_` entries are the OpenSSH private-key names
 * (operator decision, 2026-12-11), matched exactly, so their `.pub` halves and a source file such as `id_map.ts` pass.
 * explore-checkpoint.mjs checks the list before every push, explore-start.mjs on resume.
 */
export const CREDENTIAL_FILES = Object.freeze([
  '.env', '.env.*', '.env/**', '.envrc', '*.pem', '*.key', '*.p12', '*.pfx',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk', '.npmrc', '.aws/credentials',
  'credentials*.json', '*service-account*.json',
]);
export const CREDENTIAL_ALLOWED = Object.freeze(['.env.example']);

/** Does a basename (lowercase) match a pattern with `*` wildcards? Prefix, suffix and in-order substring tests only. */
function globName(name, pattern) {
  const parts = pattern.split('*');
  if (parts.length === 1) return name === pattern;
  if (!name.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length - 1; i++) {
    const j = name.indexOf(parts[i], at);
    if (j === -1) return false;
    at = j + parts[i].length;
  }
  const last = parts[parts.length - 1];
  return name.length - last.length >= at && name.endsWith(last);
}

/** Is `p` (a path as git prints it) a credential file? `.env.example` is not, outside a `.env/` directory. */
export function isCredentialFile(p) {
  const segs = foldPath(p).split('/');
  const base = segs[segs.length - 1];
  for (const pat of CREDENTIAL_FILES) {
    if (pat.endsWith('/**') && segs.slice(0, -1).includes(pat.slice(0, -3))) return true;
  }
  if (CREDENTIAL_ALLOWED.some((a) => globName(base, a))) return false;
  return CREDENTIAL_FILES.some((pat) => {
    if (pat.endsWith('/**')) return false;
    if (!pat.includes('/')) return globName(base, pat);
    const parts = pat.split('/');
    return parts.length <= segs.length && parts.every((x, i) => globName(segs[segs.length - parts.length + i], x));
  });
}
