// tripwire-paths.mjs — the one shared list of sensitive paths, each tagged with the tripwire it fires.
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 6 (the
// `tripwire-paths.mjs` bullet) and § 5 (control paths); the TW ids are the `TW-1..TW-6` table of
// core/workflows/spec-workflow.md. Used by bug escalation (contract-check.mjs, exit 8 `bug_spec_escalate`) and by
// `/promote`'s tripwire pre-pass. Nothing else keeps a copy: a second list would drift, and the drifted copy is the
// bypass.
//
//   TW-1  migrations and schema
//   TW-3  auth paths; hook and agent config (.husky, .githooks, .claude, .agents, .mcp.json); dependency manifests,
//         lockfiles and registry config
//   TW-5  prompt and model files; CLAUDE.md and AGENTS.md
//   TW-6  CI (.github, .gitlab-ci.yml, .circleci, ...), IaC and Docker
//
// Matching is on the path's segments, case-insensitively (a case-insensitive file system makes `.GitHub/` the same
// directory), after a lexical normalization: backslashes read as `/`, leading `./` and `/` dropped, `.` and `..`
// segments resolved, trailing `/` dropped. A path that climbs above the repository root cannot be judged and is a
// hit (fail closed). A directory rule matches any segment, the last one included, so `.github/` and `.github/**`
// both hit. A file rule is a basename pattern with at most one `*`. No regexp is built from input: every check is a
// prefix, suffix or equality test, linear in the path.
//
// Public API:
//   TRIPWIRE_RULES                  the list: [{ tw, what, dirs: [segment], files: [basename pattern] }]
//   TRIPWIRE_PROBES                 root-level sample paths for globs (contract-check: a `touches` glob that can match
//                                   one of them can reach a sensitive path)
//   normalizeRepoPath(p)            → { path } (lowercase, normalized) | { outside: true } | { empty: true }
//   tripwiresOf(p)                  → the distinct TW ids one path fires, in TW order ([] for none)
//   matchTripwires(paths)           → [{ path, tw }]: one entry per path and TW id it fires, in input order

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
    dirs: ['.husky', '.githooks', '.claude', '.agents'],
    files: ['.mcp.json'],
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
    files: ['claude.md', 'agents.md'],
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
/** Directory name → the TW ids it fires, built once from TRIPWIRE_RULES. */
const DIR_TW = new Map();
for (const r of TRIPWIRE_RULES) for (const d of r.dirs) DIR_TW.set(d, [...new Set([...(DIR_TW.get(d) ?? []), r.tw])]);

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
  return { path: stack.join('/').toLowerCase() };
}

/** Does `name` (lowercase) match a basename pattern with at most one `*`? Prefix and suffix tests only. */
function nameMatches(name, pattern) {
  const star = pattern.indexOf('*');
  if (star === -1) return name === pattern;
  const pre = pattern.slice(0, star);
  const suf = pattern.slice(star + 1);
  return name.length >= pre.length + suf.length && name.startsWith(pre) && name.endsWith(suf);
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
  const base = segs[segs.length - 1];
  const fired = new Set();
  // One map lookup per segment, so a path of many segments costs no more than its length.
  for (const s of segs) for (const tw of DIR_TW.get(s) ?? []) fired.add(tw);
  for (const rule of TRIPWIRE_RULES) {
    if (!fired.has(rule.tw) && rule.files.some((f) => nameMatches(base, f))) fired.add(rule.tw);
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
