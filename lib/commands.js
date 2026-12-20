'use strict';

const {
  fs, path, relPath, ensureDir, readText, writeText, exists, sha256,
  copyDir, loadConfig, copyToDest, uniq,
} = require('./util');
const { buildManifest, PACK_REL_RE } = require('./manifest');
const render = require('./render');
const crypto = require('crypto');

const ENGSYS_VERSION = require('../package.json').version;
const PF_MARKER = 'ENGSYS:PROJECT-FACTS:START';
const BACKUP_DIR = '.claude/.engsys-backup';
// Printed when a project's own unmanaged .claude/commands/spec.md blocks engsys /spec (SPEC-2026-INTENT-GRADIENT A § 9).
const SPEC_SHADOW_WARNING = 'Your .claude/commands/spec.md shadows engsys /spec. Rename yours, then re-run install.';

function resolveConfigPath(into, explicit) {
  if (explicit) return explicit;
  for (const name of ['engsys.config.yaml', 'engsys.config.yml', 'engsys.config.json']) {
    const p = path.join(into, name);
    if (exists(p)) return p;
  }
  throw new Error(`No engsys.config.{yaml,yml,json} found in ${into} (pass --config to override).`);
}

// A stack-specific lesson carries a `**Stack:** <name> …` line (core/lessons-library/README.md). Seed it only
// when the project installs a matching pack; lessons without the line apply everywhere.
const LESSON_STACK_PACKS = {
  pnpm: ['lang/typescript'],
  react: ['platform/web'],
  web: ['platform/web'],
  prisma: ['db/prisma'],
};
function lessonAppliesToPacks(text, packs) {
  const m = /^\*\*Stack:\*\*\s*([A-Za-z0-9_-]+)/m.exec(text);
  if (!m) return true;
  const stack = m[1].toLowerCase();
  const wanted = LESSON_STACK_PACKS[stack] || [];
  return (packs || []).some((p) => wanted.includes(p) || p.split('/').pop() === stack);
}

function plural(n, w) { return `${n} ${w}${n === 1 ? '' : 's'}`; }
function safeJson(t) { try { return JSON.parse(t); } catch { return null; } }
function nowIso() { return new Date().toISOString(); }

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

// #423: the one table of files the installer generates, as project-relative paths. Every writeGen and
// seedOverlay call takes its path from here, and both refuse a path that is not listed, so a new
// generated file cannot be left off. A previous lock's `generated` entry is honoured only when it
// names one of these files; any other entry is the user's file, whatever the lock says.
const GENERATED_FILES = Object.freeze({
  claudeMd: 'CLAUDE.md',
  agentsMd: 'AGENTS.md',
  geminiMd: 'GEMINI.md',
  claudeSettings: '.claude/settings.json',
  claudeSettingsLocal: '.claude/settings.local.json',
  mcpJson: '.mcp.json',
  copilotSettings: '.github/copilot/settings.json',
  claudeHookEdit: '.claude/hooks/post-edit-reminders.sh',
  claudeHookCompact: '.claude/hooks/post-compact-reground.sh',
  claudeHookClear: '.claude/hooks/post-clear-reground.sh',
  agyHooksJson: '.agents/hooks.json',
  agyMcp: '.agents/mcp_config.json',
  claudeProviders: '.claude/scripts/providers.json',
  agyProviders: '.agents/scripts/providers.json',
  claudeOverlay: '.claude/workflows/briefs/project-brief-overlay.md',
  agyOverlay: '.agents/workflows/briefs/project-brief-overlay.md',
});
const GENERATED_PATHS = new Set(Object.values(GENERATED_FILES));
function assertGeneratedPath(rel) {
  if (!GENERATED_PATHS.has(rel)) throw new Error(`engsys bug: ${rel} is generated but not listed in GENERATED_FILES`);
}
// engsys#527: generated files an install no longer writes. An Antigravity install wrote these Claude Code hook
// scripts under .agents/hooks/ before 2.4.2, though .agents/hooks.json runs neither them nor anything that calls
// them. A previous lock's entry for one is still honoured, so an update can remove engsys's unchanged copy.
const RETIRED_GENERATED_PATHS = new Set([
  '.agents/hooks/post-edit-reminders.sh',
  '.agents/hooks/post-compact-reground.sh',
  '.agents/hooks/post-clear-reground.sh',
]);
// engsys#527: managed copies an Antigravity install no longer writes. .agents/hooks.json runs only fleet-inbox.mjs
// and weather-check.mjs (render.AGY_HOOK_SCRIPTS); these four Claude Code hooks ran from nothing there, and
// nothing installed under .agents/ imports them. Their lock entries are managed ones, already trusted under hooks/.
const RETIRED_AGY_MANAGED_HOOKS = new Set([
  '.agents/hooks/handback-guard.mjs',
  '.agents/hooks/subagent-memory-inject.mjs',
  '.agents/hooks/session-transcript.mjs',
  '.agents/hooks/explore-relay.mjs',
]);
// engsys#527: a stack pack's post-edit-reminders.<pack>.sh runs only from post-edit-reminders.sh, so an
// Antigravity install no longer copies it to .agents/hooks/ either.
const AGY_RETIRED_PACK_HOOK_RE = /^post-edit-reminders\.[^/]+\.sh$/;
const isRetiredAgyHook = (rel) => RETIRED_GENERATED_PATHS.has(rel) || RETIRED_AGY_MANAGED_HOOKS.has(rel) ||
  (rel.startsWith('.agents/hooks/') && AGY_RETIRED_PACK_HOOK_RE.test(rel.slice('.agents/hooks/'.length)));

// #426: enable-providers snapshots the project's config before it appends to it, so a restore entry for
// one of these names is the installer's own even though no lock lists the config.
const CONFIG_NAMES = Object.freeze(['engsys.config.yaml', 'engsys.config.yml', 'engsys.config.json']);
// #536: `install init` writes the config from engsys.config.example.yaml, whose first line has been the
// same since the template began. A config that still opens with that line was made by engsys (init, or a
// copy of the template), so it is not a file the project had before engsys and is never snapshotted as
// one. A config without it (written by hand) is snapshotted as before; either way its content stays.
const CONFIG_TEMPLATE_HEADER = '# engsys project config — copy to your project root as engsys.config.yaml,';
const configFromTemplate = (text) => typeof text === 'string' && text.replace(/^\uFEFF/, '').startsWith(CONFIG_TEMPLATE_HEADER);

// #423: snapshots of foreign AI config live here, and a previous lock's `imported` entry is honoured
// only under it.
const IMPORT_DIR_REL = 'docs/imported-ai-config';
const IMPORT_INDEX_REL = `${IMPORT_DIR_REL}/README.md`;
// The snapshot path an import writes for the foreign config file at `rel`.
const importSnapshotRel = (rel) => `${IMPORT_DIR_REL}/${rel.replace(/^[./]+/, '').replace(/[/\\]/g, '__')}`;
// The index an import writes for its foreign config files ({ tool, rel }).
function importIndexText(foreign) {
  const index = ['# Imported AI config', '',
    'Snapshots of pre-existing AI assistant config found at install time. Run',
    '`/naturalize` to fold the durable rules into `CLAUDE.md` (and convert any',
    'agent definitions to engsys agents). One-time snapshots — originals are left',
    'in place; delete this folder once folded in.', '', '| Tool | Original | Snapshot |', '|------|----------|----------|'];
  for (const { tool, rel } of foreign) index.push(`| ${tool} | \`${rel}\` | \`${importSnapshotRel(rel)}\` |`);
  return index.join('\n') + '\n';
}
const isImportedPath = (rel) => typeof rel === 'string' && rel.startsWith(`${IMPORT_DIR_REL}/`) && !rel.includes('..');

// #426 review (M1): the directories engsys writes managed files into, for each harness root, plus the
// configured lessons directory. A previous lock's `managed` entry is honoured only under one of them,
// and writeManaged refuses any other path, so a new managed directory cannot be left off.
const MANAGED_ROOT_DIRS = Object.freeze(['agents', 'commands', 'workflows', 'scripts', 'lib', 'fleet', 'templates', 'hooks', 'skills', 'rules']);
const DEFAULT_LESSONS_INTO = 'docs/agent-lessons/library';
// #426 re-review (Minor 2): the lesson files engsys seeds. Under a lessons.into the project's config
// names, only these names are managed: the config is a project file too, so it cannot widen trust to a
// whole directory such as src/. The default directory is engsys's own and stays trusted as a whole.
const LESSON_LIBRARY = path.join(__dirname, '..', 'core', 'lessons-library');
let lessonNames = null;
function isLessonName(name) {
  if (!lessonNames) {
    try { lessonNames = new Set(fs.readdirSync(LESSON_LIBRARY).filter((f) => f.endsWith('.md') && f !== 'README.md')); }
    catch { lessonNames = new Set(); }
  }
  return lessonNames.has(name);
}
// #426 round 3 (I1): lessons.into in one spelling, the one managed paths use: POSIX-normalized, with no
// leading ./ and no trailing /. So ./docs/lessons and docs/lessons/ name the same directory.
function normLessonsInto(v) {
  if (typeof v !== 'string') return v;
  return path.posix.normalize(v.replace(/\\/g, '/')).replace(/^(\.\/)+/, '').replace(/\/+$/, '');
}
function isManagedPath(rel, lessonsInto = DEFAULT_LESSONS_INTO) {
  if (typeof rel !== 'string' || rel.includes('..')) return false;
  for (const root of ['.claude', '.agents']) {
    for (const dir of MANAGED_ROOT_DIRS) if (rel.startsWith(`${root}/${dir}/`)) return true;
  }
  if (typeof lessonsInto !== 'string') return false;
  const dir = normLessonsInto(lessonsInto);
  if (!rel.startsWith(`${dir}/`)) return false;
  return dir === DEFAULT_LESSONS_INTO || isLessonName(rel.slice(dir.length + 1));
}

// #423, #426: the entries of a previous lock the installer honours, by path only: generated paths in
// GENERATED_FILES, imported paths under docs/imported-ai-config/, managed paths under the managed
// directories. Each managed and generated entry keeps the hash engsys recorded when it wrote the file
// (generated hashes exist from #426 on). Whether a file still holds that content is decided where the
// file is about to be replaced or deleted (contentVouched).
function trustedLockEntries(into, lock, lessonsInto) {
  const managed = {};
  for (const [rel, hash] of Object.entries((lock && lock.managed) || {})) {
    if (isManagedPath(rel, lessonsInto) && safeManagedPath(into, rel) && typeof hash === 'string') managed[rel] = hash;
  }
  const generated = ((lock && lock.generated) || []).filter((rel) => GENERATED_PATHS.has(rel) || RETIRED_GENERATED_PATHS.has(rel));
  const recorded = (lock && lock.generatedHashes && typeof lock.generatedHashes === 'object') ? lock.generatedHashes : {};
  const generatedHashes = {};
  for (const rel of generated) if (typeof recorded[rel] === 'string') generatedHashes[rel] = recorded[rel];
  const imported = ((lock && lock.imported) || []).filter(isImportedPath);
  // #426 re-review: imported snapshots are vouched for by content too (from this change on).
  const recordedImported = (lock && lock.importedHashes && typeof lock.importedHashes === 'object') ? lock.importedHashes : {};
  const importedHashes = {};
  for (const rel of imported) if (typeof recordedImported[rel] === 'string') importedHashes[rel] = recordedImported[rel];
  // #426 M2 ruling: the hash of each rollback copy an install wrote for a link's landing.
  const snapshotHashes = {};
  const recordedSnaps = (lock && lock.snapshotHashes && typeof lock.snapshotHashes === 'object') ? lock.snapshotHashes : {};
  for (const [rel, h] of Object.entries(recordedSnaps)) if (typeof h === 'string' && safeManagedPath(into, rel)) snapshotHashes[rel] = h;
  // #428 review: the MCP servers engsys enabled, so settings.local.json's own approvals can be told apart.
  const mcpServers = lock && Array.isArray(lock.mcpServers) ? lock.mcpServers.filter((n) => typeof n === 'string') : null;
  return { managed, generated, generatedHashes, imported, importedHashes, snapshotHashes, mcpServers };
}

// #426: the lessons directory the project's config names (managed lessons live there), or the default
// when there is no readable config inside the project.
function lessonsIntoOf(into, explicitConfig) {
  try {
    const configPath = resolveConfigPath(into, explicitConfig);
    projectConfig(into, configPath);
    const cfg = loadConfig(configPath) || {};
    const v = cfg.lessons && cfg.lessons.into;
    return typeof v === 'string' && v ? normLessonsInto(v) : DEFAULT_LESSONS_INTO;
  } catch {
    return DEFAULT_LESSONS_INTO;
  }
}

// #429 review round 5: the crossSessionInbound engsys itself would write for the project's config:
// { configured: false } without messaging, { configured: true, inbound } with it, or null when the config
// cannot be read. With no explicit inbound, engsys's own value is the default.
function messagingInboundOf(into, explicitConfig) {
  try {
    const configPath = resolveConfigPath(into, explicitConfig);
    projectConfig(into, configPath);
    const msg = render.resolveMessagingConfig(loadConfig(configPath) || {});
    return msg ? { configured: true, inbound: msg.inbound } : { configured: false };
  } catch {
    return null;
  }
}

// #426: the hash a trusted lock recorded for `rel`, or null.
const recordedHash = (trusted, rel) => trusted.managed[rel] || trusted.generatedHashes[rel] || trusted.importedHashes[rel] || null;

// #426: does the file at `abs` still hold exactly what engsys recorded writing at `rel`? Only then may
// the installer replace or delete it without keeping its content. A file whose real path leaves the
// project is never vouched for.
function contentVouched(into, trusted, rel, abs) {
  const hash = recordedHash(trusted, rel);
  if (!hash || readRefusal(into, abs)) return false;
  let same = false;
  try { same = fs.statSync(abs).isFile() && sha256(readText(abs)) === hash; } catch { return false; }
  // #428 review (I2): settings.local.json is merged, so the hash engsys recorded can cover the user's
  // keys too. It vouches for the file only while the file holds nothing but engsys's part.
  if (same && rel === GENERATED_FILES.claudeSettingsLocal) {
    const mine = settingsLocalUserPartAt(into, abs, trusted.mcpServers);
    return Boolean(mine) && !Object.keys(mine).length;
  }
  return same;
}

// #428: the user's part of the settings.local.json at `abs` (what is left once engsys's part is taken
// out), or null when it cannot be read as a JSON object. Read only from inside the project.
function settingsLocalUserPartAt(into, abs, engsysServers) {
  if (readRefusal(into, abs)) return null;
  try {
    if (!fs.statSync(abs).isFile()) return null;
    fs.accessSync(abs, fs.constants.R_OK);
  } catch { return null; }
  return render.unmergeSettingsLocal(path.join(__dirname, '..'), safeJson(readText(abs)), engsysServers);
}

// #429 review round 7: enabledMcpjsonServers is a set of approvals. The merge sorts it and Claude Code
// appends in grant order, so a check for "unchanged" compares sorted copies. A restore still writes the
// original back in its own order.
function serversSorted(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Array.isArray(obj.enabledMcpjsonServers)) return obj;
  return { ...obj, enabledMcpjsonServers: [...obj.enabledMcpjsonServers].sort() };
}

// engsys v2.0.1 (M6): a `rel` path read out of `.claude/engsys.lock` or a backup `manifest.json`
// (both are files this installer itself wrote, but either can be hand-edited, restored from a
// stale/foreign checkout, or hit by a bug upstream of here) must never be trusted blindly before
// it's joined onto `into` and deleted/overwritten. Rejects an absolute path, a `..` segment, a
// path that resolves outside `into`, or a path that passes THROUGH a symlink anywhere under
// `into` (which could redirect the write/delete outside the repo even though the nominal path
// looks contained). Returns the safe absolute path, or `null` — callers must skip the entry
// entirely on `null`, never fall back to an unchecked join.
function safeManagedPath(into, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  if (path.isAbsolute(rel)) return null;
  const normalized = path.normalize(rel);
  if (normalized.split(path.sep).includes('..') || normalized === '..') return null;
  // #406 review (M3, N2): the same case-insensitive .git rule as writeDest, so a lock or backup manifest
  // can never make prune, uninstall or restore touch a .git entry at any depth (a nested repo's .git/,
  // or a submodule's .git file).
  if (hasGitSegment(normalized)) return null;
  // Deliberately NOT realpath'd: `into` is kept exactly as the caller passed it (e.g. on macOS a
  // tmp dir under /tmp or /var is itself a symlink to /private/...) so the returned path stays
  // consistent with every OTHER `into`-based string a caller already holds (e.g. `removeAndPrune`'s
  // `stopAt`) — mixing a realpath'd root with a non-realpath'd one here previously made every
  // entry spuriously fail containment, or made pruning stop early. Lexical safety alone (no `..`
  // segment, not absolute) already guarantees `abs` is under `intoAbs`; the symlink walk below
  // uses `fs.lstatSync`, which transparently follows `into`'s own symlinked ancestors regardless of
  // which equivalent spelling of the path is used.
  const intoAbs = path.resolve(into);
  const abs = path.resolve(intoAbs, normalized);
  if (abs !== intoAbs && !abs.startsWith(intoAbs + path.sep)) return null;
  // Walk up from abs's parent to (but NOT including) intoAbs itself, refusing if any EXISTING
  // ancestor STRICTLY BELOW `into` is a symlink. `into` is the caller-supplied, already-trusted
  // root (cr review finding) — if it checked `into` itself too, a workspace whose root happens to
  // be a symlink (common: a home-dir path on another volume) would reject EVERY entry, and
  // `runUninstall` would then delete the lock/backup dirs without restoring or removing anything
  // (silent data loss), instead of just treating `into` as ordinary trusted input.
  let dir = path.dirname(abs);
  while (dir !== intoAbs && dir.startsWith(intoAbs + path.sep)) {
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) return null;
    } catch { /* doesn't exist yet — nothing to escape through */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return abs;
}

// #363: the second line behind buildManifest's config-name check. A destination built from a
// config name (an agent or a command) must sit directly inside its managed directory `dir`, pass
// safeManagedPath, and not itself be a symlink. `leaf` names the file inside a per-name directory
// (an Antigravity command's <stem>/SKILL.md), so that directory is one of the parents
// safeManagedPath lstats. Throws rather than skipping, so a bad name can never be written anywhere.
function configNamedDest(into, dir, name, leaf = null) {
  const base = path.join(dir, String(name));
  const dest = leaf ? path.join(base, leaf) : base;
  const refuse = () => {
    throw new Error(`engsys: refusing to write ${JSON.stringify(name)} outside ${relPath(into, dir)}/. Nothing was installed.`);
  };
  if (path.dirname(base) !== path.join(dir) || !safeManagedPath(into, relPath(into, dest))) refuse();
  let st = null;
  try { st = fs.lstatSync(dest); } catch { /* not there yet */ }
  if (st && st.isSymbolicLink()) refuse();
  return dest;
}

// #406 review (N2): true when any segment of a relative path is `.git`, in any case. `.github` and
// `.gitignore` are other names and pass.
function hasGitSegment(rel) {
  return rel.split(/[\\/]/).some((seg) => seg.toLowerCase() === '.git');
}

// #406: where a write to `p` really lands, following every symlink on the way: the file itself and
// each parent, a dangling link included (a write would create its target). Throws ELOOP past 40 hops.
function landingPath(p, hops = 0) {
  let existing = path.resolve(p);
  const rest = [];
  for (;;) {
    try { fs.lstatSync(existing); break; } catch { /* not there: try its parent */ }
    if (path.dirname(existing) === existing) break;
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  try {
    return path.join(fs.realpathSync(existing), ...rest);
  } catch (err) {
    if (hops >= 40 || !fs.lstatSync(existing).isSymbolicLink()) throw err;
    const parent = fs.realpathSync(path.dirname(existing));
    return landingPath(path.join(path.resolve(parent, fs.readlinkSync(existing)), ...rest), hops + 1);
  }
}

// #406: the one destination check for every install and update write. A write may follow a symlink
// that stays inside the project (`CLAUDE.md -> AGENTS.md` keeps working, and AGENTS.md gets the
// content), but never one that lands outside the project's real root or inside its .git/. Returns
// the real path to write to; throws naming the destination and the symlink that leaves.
// #406, #416: where `file` really lands, and whether the installer may touch it there: never outside the
// project's real root, never in a .git entry. Returns { target, problem }, where problem is null or a
// message naming `file` and the first symlink on the way that lands somewhere it may not.
function landingCheck(into, file) {
  const root = fs.realpathSync(into);
  const outside = (t) => {
    const rel = path.relative(root, t);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return 'outside the project';
    return hasGitSegment(rel) ? 'inside a .git entry' : null;
  };
  const target = landingPath(file);
  const why = outside(target);
  if (!why) return { target, problem: null };
  const abs = path.resolve(file);
  const intoAbs = path.resolve(into);
  let culprit = abs;
  let cur = intoAbs;
  for (const seg of path.relative(intoAbs, abs).split(path.sep)) {
    cur = path.join(cur, seg);
    let st = null;
    try { st = fs.lstatSync(cur); } catch { break; }
    if (st.isSymbolicLink() && outside(landingPath(cur))) { culprit = cur; break; }
  }
  return { target, problem: `${relPath(intoAbs, abs)}: ${relPath(intoAbs, culprit)} is a symlink to ${landingPath(culprit)}, ${why}` };
}

function writeDest(into, destFile) {
  const { target, problem } = landingCheck(into, destFile);
  if (problem) throw new Error(`engsys: refusing to write ${problem}. Nothing was installed.`);
  return target;
}

// #416 review (I1): engsys.config.{yaml,yml,json} found in the project, or named by --config inside it,
// is read and written only where it really lives inside the project. A --config path outside the
// project is the operator's own explicit choice and is used as given. Returns { path, inProject }.
function projectConfig(into, configPath) {
  const rel = path.relative(path.resolve(into), path.resolve(configPath));
  const inProject = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!inProject) return { path: configPath, inProject: false };
  const why = readRefusal(into, configPath);
  if (why) throw new Error(`engsys: refusing to read ${why}. Nothing was changed.`);
  return { path: configPath, inProject: true };
}

// #416: the read side of the same rule. A project file whose content the installer copies, imports,
// merges or restores is read only when it really lives inside the project and outside any .git entry.
// Returns null when the read is allowed, or the reason (naming the symlink) when it is not.
function readRefusal(into, file) {
  return landingCheck(into, file).problem;
}

// #406: the first existing symlink on `rel` below `into` (as a project-relative path), or null.
// Stops at a `..` segment: that path is refused for leaving the project, not for a symlink.
function symlinkOnPath(into, rel) {
  let cur = path.resolve(into);
  for (const seg of path.normalize(rel).split(path.sep)) {
    if (seg === '..') return null;
    if (!seg || seg === '.') continue;
    cur = path.join(cur, seg);
    try { if (fs.lstatSync(cur).isSymbolicLink()) return relPath(into, cur); } catch { return null; }
  }
  return null;
}

// #406: write `content` as a new file at `file` (a path writeDest returned): unlink whatever is
// there, then create exclusively, so a hard link or a raced-in symlink is replaced, never written through.
function writeFresh(file, content) {
  ensureDir(path.dirname(file));
  try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  fs.writeFileSync(file, content, { flag: 'wx' });
}

// engsys v2.0.1 round 2 (Nyx F5): these four directories are the installer's own bookkeeping
// roots — everything `safeManagedPath` guards hangs off one of them. If any is ITSELF a symlink
// (planted by an earlier run, or an attacker with write access to `into`), every containment
// check built on `path.resolve`/`startsWith` against it is working from a false premise. Treat
// that as fatal, not something to route around.
function assertBookkeepingDirsNotSymlinks(into) {
  for (const rel of ['.claude', '.agents', path.join('.claude', '.engsys-backup'), path.join('.agents', '.engsys-backup')]) {
    const abs = path.join(into, rel);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue; // doesn't exist — nothing to check
    }
    if (st.isSymbolicLink()) {
      throw new Error(`engsys: ${rel} in ${into} is a symlink — refusing to install/uninstall through it. Remove or replace it with a real directory first.`);
    }
  }
}

// Remove a file and any now-empty parent directories, stopping at `stopAt`.
function removeAndPrune(absFile, stopAt) {
  try { fs.unlinkSync(absFile); } catch { /* already gone */ }
  let dir = path.dirname(absFile);
  while (dir.startsWith(stopAt) && dir !== stopAt) {
    try {
      if (fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir); dir = path.dirname(dir); }
      else break;
    } catch { break; }
  }
}

// Detect AI config from other tools (Copilot, Cursor, Windsurf) so we can import it.
function detectForeignAiConfig(into) {
  const found = [];
  const files = [
    ['Copilot', '.github/copilot-instructions.md'],
    ['Cursor', '.cursorrules'],
    ['Windsurf', '.windsurfrules'],
    ['Aider', 'CONVENTIONS.md'],
  ];
  for (const [tool, rel] of files) if (exists(path.join(into, rel))) found.push({ tool, rel });
  const dirs = [
    ['Copilot', '.github/instructions', /\.instructions\.md$/],
    ['Copilot', '.github/agents', /\.agent\.md$/],
    ['Copilot', '.github/prompts', /\.prompt\.md$/],
    ['Cursor', '.cursor/rules', /\.mdc$/],
  ];
  for (const [tool, dir, re] of dirs) {
    const abs = path.join(into, dir);
    if (!exists(abs)) continue;
    for (const f of fs.readdirSync(abs)) if (re.test(f)) found.push({ tool, rel: `${dir}/${f}` });
  }
  return found;
}

// Existing .claude / .agents agents/commands/skills that engsys does NOT manage —
// the project's own (sub)agents and tooling. We preserve them, never prune them,
// and surface them so the operator (and /naturalize) can reconcile.
function detectPreexisting(into, managedSet) {
  const out = { agents: [], commands: [], skills: [] };
  for (const root of ['.claude', '.agents']) {
    for (const sub of ['agents', 'commands']) {
      const d = path.join(into, root, sub);
      if (!exists(d)) continue;
      for (const f of fs.readdirSync(d)) {
        if (!f.endsWith('.md')) continue;
        const rel = relPath(into, path.join(d, f));
        if (!managedSet.has(rel)) out[sub].push(rel);
      }
    }
    const sd = path.join(into, root, 'skills');
    if (exists(sd)) for (const dir of fs.readdirSync(sd, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const rel = relPath(into, path.join(sd, dir.name));
      const ours = [...managedSet].some((m) => m.startsWith(rel + '/'));
      if (!ours) out.skills.push(rel + '/');
    }
  }
  return out;
}

function resolveLockPath(into) {
  const claudeLock = path.join(into, '.claude', 'engsys.lock');
  if (exists(claudeLock)) return claudeLock;
  const agyLock = path.join(into, '.agents', 'engsys.lock');
  if (exists(agyLock)) return agyLock;
  return claudeLock;
}

function resolveBackupRel(into, preferClaude) {
  if (typeof preferClaude === 'boolean') {
    return preferClaude ? BACKUP_DIR : '.agents/.engsys-backup';
  }
  const claudeManifest = path.join(into, BACKUP_DIR, 'manifest.json');
  const agyManifest = path.join(into, '.agents', '.engsys-backup', 'manifest.json');
  if (exists(claudeManifest) && exists(agyManifest)) {
    const cm = fs.statSync(claudeManifest).mtimeMs;
    const am = fs.statSync(agyManifest).mtimeMs;
    return am > cm ? '.agents/.engsys-backup' : BACKUP_DIR;
  }
  if (exists(path.join(into, BACKUP_DIR))) return BACKUP_DIR;
  if (exists(path.join(into, '.agents', '.engsys-backup'))) return '.agents/.engsys-backup';
  return BACKUP_DIR;
}

function readBackupManifest(backupAbs) {
  const mp = path.join(backupAbs, 'manifest.json');
  if (!exists(mp)) return null;
  const parsed = safeJson(readText(mp));
  if (!parsed || !Array.isArray(parsed.restore)) {
    throw new Error(`Corrupt rollback manifest at ${mp} — refusing to overwrite backup state.`);
  }
  return parsed;
}

// engsys v2.0.1 round 2 (Nyx F5): `into` is the trusted install root. `activeBackupAbs`/
// `otherBackupAbs` are built from hardcoded constants (BACKUP_DIR / '.agents/.engsys-backup') by
// every caller today, so there's no live path-escape vector — but this function reads from AND
// `rmSync`s one of them, so it asserts containment itself rather than trusting that callers
// always will, defense in depth against a future caller passing something else through.
function mergeBackupDirs(into, activeBackupAbs, otherBackupAbs, dryRun, warn = () => {}) {
  const intoAbs = path.resolve(into);
  const contained = (p) => {
    const abs = path.resolve(p);
    return abs === intoAbs || abs.startsWith(intoAbs + path.sep);
  };
  if (!contained(activeBackupAbs) || !contained(otherBackupAbs)) {
    throw new Error(`mergeBackupDirs: refusing to operate on a backup path outside ${into}`);
  }
  const activeManifest = readBackupManifest(activeBackupAbs);
  const otherManifest = readBackupManifest(otherBackupAbs);
  const restore = [];
  for (const m of [activeManifest, otherManifest]) {
    if (!m) continue;
    for (const rel of m.restore) {
      if (!restore.includes(rel)) restore.push(rel);
    }
  }
  if (exists(otherBackupAbs)) {
    const otherFilesDir = path.join(otherBackupAbs, 'files');
    const activeFilesDir = path.join(activeBackupAbs, 'files');
    if (exists(otherFilesDir)) {
      for (const f of walk(otherFilesDir)) {
        // #416: a backup file is copied only from inside the project (review M1: and the skip is reported).
        const why = readRefusal(into, f);
        if (why) { warn(`did not read ${why}`); continue; }
        const rel = relPath(otherFilesDir, f);
        const dest = writeDest(into, path.join(activeFilesDir, rel)); // #406: checked in a dry run too
        if (!dryRun && !exists(dest)) {
          ensureDir(path.dirname(dest));
          copyToDest(f, dest);
        }
      }
    }
    // #426: kept copies move with the backup, each to a free name.
    const otherKeptDir = path.join(otherBackupAbs, 'kept');
    const activeKeptDir = path.join(activeBackupAbs, 'kept');
    if (exists(otherKeptDir)) {
      const taken = new Set();
      for (const f of walk(otherKeptDir)) {
        const why = readRefusal(into, f);
        if (why) { warn(`did not read ${why}`); continue; }
        const rel = relPath(otherKeptDir, f);
        let dest = path.join(activeKeptDir, rel);
        if (exists(dest) || taken.has(dest)) dest = nextKeptPath(activeKeptDir, rel.replace(/\.\d+$/, ''), taken);
        taken.add(dest);
        const real = writeDest(into, dest);
        if (!dryRun) { ensureDir(path.dirname(real)); copyToDest(f, real); }
      }
    }
    if (!dryRun) fs.rmSync(otherBackupAbs, { recursive: true, force: true });
  }
  const base = activeManifest || otherManifest;
  return {
    hadManifest: Boolean(base),
    snapshot: {
      engsysVersion: (base && base.engsysVersion) || ENGSYS_VERSION,
      createdAt: (base && base.createdAt) || nowIso(),
      restore,
      // #406 review (M1): symlinks an install wrote through, by nominal path -> { target, landing, created }.
      links: { ...manifestLinks(otherManifest), ...manifestLinks(activeManifest) },
      // #426: kept copies of edits engsys replaced, for the record.
      kept: [...manifestKept(activeManifest), ...manifestKept(otherManifest)],
    },
  };
}

// #426 (operator decision): content engsys is about to replace or delete, that it cannot vouch for and
// that no snapshot holds, is first copied to <backup>/kept/<path>.<n>. Returns the first free such path.
function nextKeptPath(keptDir, rel, taken = new Set()) {
  for (let n = 1; ; n++) {
    const p = path.join(keptDir, `${rel}.${n}`);
    let there = false;
    try { fs.lstatSync(p); there = true; } catch { /* free */ } // a dangling link is not free either
    if (!there && !taken.has(p)) return p;
  }
}

// #426 re-review (I1, I2): copy `src` to the next free <keptDir>/<rel>.<n>. Only a regular file whose
// real path is inside the project is copied; anything else (a link that leaves the project, a directory,
// a socket) is reported and skipped, never thrown on. The checks run in a dry run too, so the dry-run
// pass that precedes a real install sees every outcome the real run will. Returns the copy's absolute
// path, or null with the reason passed to `warn`.
function keepFileCopy(into, keptDir, rel, src, taken, dryRun, warn, writeFailures = []) {
  const why = readRefusal(into, src);
  if (why) { warn(`did not keep a copy of ${rel}: did not read ${why}`); return null; }
  let isFile = false;
  try { isFile = fs.statSync(src).isFile(); } catch { /* gone */ }
  if (!isFile) { warn(`did not keep a copy of ${rel}: it is not a regular file`); return null; }
  // #426 round 3 (I2): an unreadable source is found in the dry run too, and a copy that fails anyway is
  // reported, never thrown: a throw here would stop the run after its writes.
  try { fs.accessSync(src, fs.constants.R_OK); } catch { warn(`did not keep a copy of ${rel}: it is not readable`); return null; }
  const dest = nextKeptPath(keptDir, rel, taken);
  taken.add(dest);
  const real = writeDest(into, dest);
  if (!dryRun) {
    try { ensureDir(path.dirname(real)); copyToDest(src, real); }
    catch (err) {
      // #426 round 4: a copy that fails to write is a failure of the run, not just a warning.
      warn(`did not keep a copy of ${rel}: ${err.message}`);
      writeFailures.push(`${rel} (${err.code || err.message})`);
      return null;
    }
  }
  return dest;
}

// #426 round 5 (M2): a regular file, following links. Only such a file can be content engsys wrote or
// snapshotted, so only its failed copy holds a backup back.
function isRegularFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// #426 round 6 (M1): a regular file in its own right, not through a link. Only such a file can be a
// backup or kept copy engsys wrote, so only its failed copy holds a backup back: a symlink, wherever it
// points, is reported and passed, like a directory.
function isPlainFile(p) {
  try { return fs.lstatSync(p).isFile(); } catch { return false; }
}

// #428: a JSON value with object keys in a stable order, for comparing two parsed files.
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
const ENGSYS_ROOT_DIR = path.join(__dirname, '..');

// The path is a symlink itself (removing it removes only the link, never content).
function isSymlinkAt(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

// #426 re-review: the kept areas are written into: each backup's kept/ by install, and those plus
// .engsys-kept/ by uninstall. Before either changes anything, each area it writes must be a real
// directory with no symlink inside it, so no copy is redirected and no run stops halfway.
function assertKeptDirsSafe(into, verb, dryRun = false) {
  const areas = [path.join('.claude', '.engsys-backup', 'kept'), path.join('.agents', '.engsys-backup', 'kept')];
  if (verb === 'uninstall') areas.push('.engsys-kept');
  // #426 round 4: every directory a kept copy can be written into must take a write, so a read-only
  // area stops the run here instead of partway. An area that does not exist yet is probed at the
  // nearest directory it would be created in. (A user's dry run writes nothing, so it skips this.)
  const probe = (dir, rel) => {
    if (dryRun) return;
    const f = path.join(dir, `.engsys-write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try { fs.writeFileSync(f, '', { flag: 'wx' }); fs.unlinkSync(f); }
    catch (err) { throw new Error(`engsys: ${rel} in ${into} is not writable (${err.code || err.message}); refusing to ${verb}, since edited files could not be kept. Make it writable first. Nothing was changed.`); }
  };
  for (const rel of areas) {
    const abs = path.join(into, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch {
      // #426 round 5 (M1): walk up with lstat, so a symlinked parent is found, never followed.
      let dir = path.dirname(abs);
      const there = (d) => { try { fs.lstatSync(d); return true; } catch { return false; } };
      while (dir.startsWith(path.resolve(into)) && dir !== path.resolve(into) && !there(dir)) dir = path.dirname(dir);
      if (dir !== path.resolve(into) && isSymlinkAt(dir)) {
        throw new Error(`engsys: ${relPath(into, dir)} in ${into} is a symlink; refusing to ${verb} through it. Remove or replace it with a real directory first. Nothing was changed.`);
      }
      probe(dir, relPath(into, dir) || '.');
      continue;
    }
    const refuse = (what) => { throw new Error(`engsys: ${what}; refusing to ${verb} through it. Remove or replace it with a real directory first. Nothing was changed.`); };
    if (st.isSymbolicLink()) refuse(`${rel} in ${into} is a symlink`);
    if (!st.isDirectory()) refuse(`${rel} in ${into} is not a directory`);
    const stack = [abs];
    while (stack.length) {
      const dir = stack.pop();
      probe(dir, relPath(into, dir));
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { stack.push(p); continue; }
        // #426 round 3 (M1): engsys writes only regular files and directories here. Any symlink was
        // planted, and a dangling one can still name a directory a later write would follow.
        if (e.isSymbolicLink()) refuse(`${relPath(into, p)} is a symlink`);
      }
    }
  }
}

// #426 re-review (Minor 1): does the landing of links entry `e` at `rel` hold what the lock recorded for rel?
function landingVouched(into, trusted, rel, e) {
  const abs = e && typeof e.landing === 'string' ? safeManagedPath(into, e.landing) : null;
  return Boolean(abs) && contentVouched(into, trusted, rel, abs);
}

// #426 M2 ruling: is the rollback copy of `landing` (in any of `filesDirs`) the one the lock recorded
// an install writing? Then its restore entry is trusted even after the user edited the landing.
function backupVouched(into, trusted, landing, filesDirs) {
  const h = trusted.snapshotHashes[landing];
  if (!h) return false;
  return filesDirs.some((d) => {
    const b = path.join(d, landing);
    if (!exists(b) || readRefusal(into, b)) return false;
    try { return fs.statSync(b).isFile() && sha256(readText(b)) === h; } catch { return false; }
  });
}

// #536 follow-up: before 2.4.2 a later command could snapshot engsys's own CLAUDE.md, GEMINI.md or
// AGENTS.md as the project's original. Such a copy holds the PROJECT-FACTS fence engsys renders. This only
// warns: the entry may be a real original (a repo that had engsys before), so nothing is changed or skipped.
// The copy is read only as a regular file on a symlink-free path inside the project, and only its first
// MiB: the fence sits near the top of anything engsys renders.
const SUSPECT_READ_BYTES = 1 << 20;
const PF_START_FENCE = '<!-- ENGSYS:PROJECT-FACTS:START -->';
// `restoringNow`: a real uninstall, which restores the copy in this run, so the advice is for afterwards.
function suspectSnapshotWarnings(into, restore, backupRels, restoringNow = false) {
  const out = [];
  for (const rel of [GENERATED_FILES.claudeMd, GENERATED_FILES.geminiMd, GENERATED_FILES.agentsMd]) {
    if (!restore.includes(rel)) continue;
    for (const backupRel of backupRels) {
      const copyRel = path.join(backupRel, 'files', rel);
      const abs = safeManagedPath(into, copyRel);
      if (!abs || !isPlainFile(abs) || readRefusal(into, abs)) continue;
      let head = '';
      try {
        const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const buf = Buffer.alloc(SUSPECT_READ_BYTES);
          head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, SUSPECT_READ_BYTES, 0));
        } finally { fs.closeSync(fd); }
      } catch { continue; }
      if (!head.includes(PF_START_FENCE)) continue;
      const seen = `the rollback copy ${copyRel} holds engsys's PROJECT-FACTS fence, so it looks like engsys output ` +
        'snapshotted by a bug before 2.4.2 (#536)';
      out.push(restoringNow
        ? `${seen}. This uninstall is restoring it now. If the repo had no ${rel} before engsys, delete the restored ` +
          `${rel} afterwards. (Next time, run \`uninstall --dry-run\` or \`update\` first to see this before anything changes.)`
        : `${seen}, and uninstall would restore it. If the repo had no ${rel} before engsys, remove "${rel}" from ` +
          `restore in ${path.join(backupRel, 'manifest.json')} and delete ${copyRel}.`);
      break;
    }
  }
  return out;
}

// The manifest's `kept` list ({ path, copy } pairs, for the record; uninstall works from the kept/
// directories themselves, so a planted entry cannot point it anywhere).
function manifestKept(m) {
  const list = m && Array.isArray(m.kept) ? m.kept : [];
  return list.filter((k) => k && typeof k.path === 'string' && typeof k.copy === 'string');
}

// The `links` of a backup manifest, keeping only well-formed entries (the manifest can be hand-edited).
function manifestLinks(m) {
  const out = {};
  const links = m && m.links && typeof m.links === 'object' && !Array.isArray(m.links) ? m.links : {};
  for (const [rel, e] of Object.entries(links)) {
    if (e && typeof e.target === 'string' && e.target && typeof e.landing === 'string' && e.landing) {
      out[rel] = { target: e.target, landing: e.landing, created: e.created === true };
      if (typeof e.hash === 'string') out[rel].hash = e.hash;
    }
  }
  return out;
}

// #406 review round 4 (I2): a links entry describes a live symlink only while its path is a symlink
// whose real landing is the entry's landing. An entry planted in a committed backup manifest, for a
// path that is not such a link, is not engsys's record of anything.
function isLiveLink(into, rel, entry) {
  const abs = safeManagedPath(into, rel);
  const landingAbs = safeManagedPath(into, entry.landing);
  if (!abs || !landingAbs) return false;
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st || !st.isSymbolicLink()) return false;
  try { return landingPath(abs) === landingPath(landingAbs); } catch { return false; }
}

// #406 review (M1, N1): undo a write through a symlink. The landing gets its original back, or is
// removed when this install created it and it still holds exactly what engsys wrote (entry.hash);
// then the nominal path becomes the symlink again. Nothing happens unless the landing is a safe
// project path and the link's target really lands inside the project and outside any .git entry.
// A real directory at the nominal path is never replaced.
function restoreLink(into, rel, entry, backupFilesDirs, dryRun, warn = () => {}, mayReplace = () => true) {
  const abs = safeManagedPath(into, rel);
  const landing = safeManagedPath(into, entry.landing);
  if (!abs || !landing) return false;
  const root = fs.realpathSync(into);
  const targetLands = path.relative(root, landingPath(path.resolve(path.dirname(abs), entry.target)));
  if (!targetLands || targetLands.startsWith('..') || path.isAbsolute(targetLands) || hasGitSegment(targetLands)) return false;
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (st && st.isDirectory()) return false;
  if (!dryRun) {
    const backups = backupFilesDirs.map((d) => path.join(d, entry.landing)).filter((p) => exists(p));
    const bsrc = backups.find((p) => !readRefusal(into, p));
    // #416 review (M1): a refused backup is reported, never skipped silently.
    if (!bsrc && backups.length) warn(`did not restore ${entry.landing}: did not read ${readRefusal(into, backups[0])}`);
    // #426 review (I1): the original goes back only over a missing landing or engsys's own output.
    const alreadyBack = bsrc && exists(landing) && sha256(readText(landing)) === sha256(readText(bsrc));
    if (alreadyBack) { /* the original is already there (uninstall's restore loop put it back) */ } else if (bsrc && exists(landing) && !mayReplace(landing)) {
      warn(`left ${entry.landing} as it is: it holds changes engsys did not write`);
    } else if (bsrc) { ensureDir(path.dirname(landing)); copyToDest(bsrc, landing); }
    else if (entry.created && typeof entry.hash === 'string' && exists(landing) && sha256(readText(landing)) === entry.hash) {
      removeAndPrune(landing, into);
    }
    try { fs.unlinkSync(abs); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    ensureDir(path.dirname(abs));
    fs.symlinkSync(entry.target, abs);
  }
  return true;
}

function pruneEmptyDir(dir) {
  try {
    if (exists(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* ignore */ }
}

// Names of the security-tier personas in this install: nyx plus every agent whose frontmatter sets
// `security: true`. A `models.<name>` key naming one of them is held to the security model.
function securityAgentNames(plan) {
  const names = new Set(['nyx']);
  for (const a of plan.agents || []) {
    if (render.isSecurityPersona(readText(fs.realpathSync(a.src)))) names.add(a.name.replace(/\.md$/, ''));
  }
  return [...names];
}

// Core install/update routine. mode: 'install' | 'update'.
function runInstall(opts) {
  const { engsysRoot, into, dryRun, force } = opts;
  // #426 round 5 (M1): the symlink check comes first, so the kept-area probe never writes through one.
  assertBookkeepingDirsNotSymlinks(into);
  assertKeptDirsSafe(into, opts.mode === 'update' ? 'update' : 'install', dryRun);
  // #406: a real run first plans everything as a dry run. Every write site calls writeDest in both
  // modes, so a destination that would leave the project stops the install before its first write.
  if (!dryRun) runInstall({ ...opts, dryRun: true });
  const configPath = resolveConfigPath(into, opts.config);
  projectConfig(into, configPath); // #416 review (I1): never read the config through a link out of the project
  const config = loadConfig(configPath);
  const harness = render.normalizeHarness(opts.harness || config.harness);
  const harnesses = render.normalizeHarnesses(opts.harness || config.harness);
  render.resolveMessagingConfig(config);
  const useClaude = harnesses.includes('claude') || harnesses.includes('copilot');
  const useCopilot = harnesses.includes('copilot');
  const useAntigravity = harnesses.includes('antigravity');
  const plan = buildManifest(engsysRoot, config);
  // engsys#527: agy loads GEMINI.md and AGENTS.md alike, so an Antigravity install writes the rules into one of
  // them. AGENTS.md holds them when something else reads it (Copilot CLI, or a worker provider whose CLI does),
  // and GEMINI.md then points at it; otherwise GEMINI.md holds them and AGENTS.md is not written.
  const agentsMdReaders = render.agentsMdReaders(harnesses, Object.keys(plan.providers || {}));
  const writeAgentsMd = useCopilot || (useAntigravity && agentsMdReaders.length > 0);
  // models: may tune the judgement/execution/escalation/fast tiers, never the security tier.
  render.validateModelsConfig(config, securityAgentNames(plan));
  // #401: hook_patterns globs become shell; refuse an unsafe one before the first write.
  render.validateHookPatterns(config);

  const claudeDir = path.join(into, '.claude');
  const agentsDir = path.join(into, '.agents');
  const claudeLockPath = path.join(claudeDir, 'engsys.lock');
  const agyLockPath = path.join(agentsDir, 'engsys.lock');
  const existingLockPath = resolveLockPath(into);
  const hadLock = exists(existingLockPath);
  const oldLock = hadLock ? (safeJson(readText(existingLockPath)) || {}) : null;
  const mode = (opts.mode === 'install' && hadLock) ? 'update' : opts.mode;
  const adopting = opts.mode === 'install' && hadLock;

  // Every destination built from a config name is checked before the first write, so a name
  // that got past buildManifest stops the install with nothing written.
  const agentDests = { claude: new Map(), agy: new Map() };
  const commandDests = { claude: new Map(), agy: new Map() };
  for (const a of plan.agents) {
    if (useClaude) agentDests.claude.set(a.name, configNamedDest(into, path.join(claudeDir, 'agents'), a.name));
    if (useAntigravity) agentDests.agy.set(a.name, configNamedDest(into, path.join(agentsDir, 'agents'), a.name));
  }
  for (const c of plan.commands) {
    if (useClaude) commandDests.claude.set(c.name, configNamedDest(into, path.join(claudeDir, 'commands'), c.name));
    if (useAntigravity) commandDests.agy.set(c.name, configNamedDest(into, path.join(agentsDir, 'skills'), c.name.replace(/\.md$/, ''), 'SKILL.md'));
  }
  // lessons.into is a config path too: it must stay inside the project. The check runs on a file
  // inside it, so lessons.into itself is one of the parents safeManagedPath lstats (a committed
  // symlink there would otherwise send every seeded lesson outside).
  const lessonsCfg = config.lessons || {};
  const lessonsIntoRaw = lessonsCfg.into || DEFAULT_LESSONS_INTO;
  const lessonsInto = normLessonsInto(lessonsIntoRaw);
  if (lessonsCfg.seed !== false && (typeof lessonsInto !== 'string' || !safeManagedPath(into, path.join(lessonsInto, 'lesson.md')))) {
    // #406: when the path is fine but runs through a symlink, name the symlink.
    const link = typeof lessonsInto === 'string' && !path.isAbsolute(lessonsInto) ? symlinkOnPath(into, lessonsInto) : null;
    if (link) throw new Error(`engsys.config: lessons.into ${JSON.stringify(lessonsIntoRaw)} runs through the symlink ${link}; engsys does not seed lessons through a symlink. Nothing was installed.`);
    throw new Error(`engsys.config: lessons.into ${JSON.stringify(lessonsIntoRaw)} must be a relative path inside the project. Nothing was installed.`);
  }

  // Resolve and, if harness changed between .claude and .agents, merge the backup dirs.
  const activeBackupRel = resolveBackupRel(into, useClaude);
  const otherBackupRel = useClaude ? '.agents/.engsys-backup' : BACKUP_DIR;
  const activeBackupAbs = path.join(into, activeBackupRel);
  const otherBackupAbs = path.join(into, otherBackupRel);
  const warnings = [];
  const { hadManifest, snapshot } = mergeBackupDirs(into, activeBackupAbs, otherBackupAbs, dryRun, (w) => { if (!warnings.includes(w)) warnings.push(w); });
  // Round 4 (I2): keep only links entries for live symlinks; a planted entry is dropped here. With no
  // lock there was no earlier install, so every entry (and any hash in it) was planted: drop them all.
  for (const [rel, entry] of Object.entries(snapshot.links)) {
    if (!oldLock || !isLiveLink(into, rel, entry)) delete snapshot.links[rel];
  }
  // #423, #426: only the lock entries engsys can vouch for (see trustedLockEntries).
  const trusted = trustedLockEntries(into, oldLock, lessonsInto);
  // #426 review (I1): the backup manifest is trusted no further than the lock. With no lock every
  // restore entry was planted; with one, an entry stands only for a path the lock lists or for the
  // landing of a live link at such a path.
  const lockListed = (rel) => (rel in trusted.managed) || trusted.generated.includes(rel) || trusted.imported.includes(rel);
  // #426 re-review (Minor 1): a link's landing is trusted only while it holds what the lock recorded for
  // the link's path, so a planted links entry cannot bring a planted backup over an untracked file.
  // M2 ruling: or while its rollback copy is the one the lock recorded an install writing, so a landing
  // the user edited after install still gets its original back.
  const linkLandings = new Set(Object.entries(snapshot.links)
    .filter(([rel, e]) => lockListed(rel) &&
      (landingVouched(into, trusted, rel, e) || backupVouched(into, trusted, e.landing, [path.join(activeBackupAbs, 'files')])))
    .map(([, e]) => e.landing));
  const restoreTrusted = (rel) => oldLock && (lockListed(rel) || linkLandings.has(rel) || CONFIG_NAMES.includes(rel));
  const droppedRestore = snapshot.restore.filter((rel) => !restoreTrusted(rel));
  snapshot.restore = snapshot.restore.filter(restoreTrusted);
  // #536 follow-up: name a restore entry that looks like engsys output (warn only).
  for (const w of suspectSnapshotWarnings(into, snapshot.restore, [activeBackupRel, otherBackupRel])) warnings.push(w);

  // Rollback baseline: snapshot every pre-existing file engsys is about to
  // overwrite/merge — both on first install AND on any subsequent update that
  // expands into a new harness, pack, or optional agent for the first time.
  const firstInstall = !hadLock;
  const backupFilesDir = path.join(activeBackupAbs, 'files');
  const snapped = new Set(snapshot.restore);

  const managed = {};
  const generated = [];
  const imported = [];
  // #416: read a project file for copying, importing or merging only when readRefusal allows it; each
  // refusal is reported once.
  const canRead = (file) => {
    const why = readRefusal(into, file);
    if (!why) return true;
    const w = `did not read ${why}`;
    if (!warnings.includes(w)) warnings.push(w);
    return false;
  };
  const actions = [];
  const realPath = (f) => (fs.lstatSync(f).isSymbolicLink() ? fs.realpathSync(f) : f);

  const prevManaged = trusted.managed;
  const prevGenerated = new Set(trusted.generated);
  const prevImported = new Set(trusted.imported);
  const wasOurs = (rel) =>
    (rel in prevManaged) || prevGenerated.has(rel) || prevImported.has(rel) ||
    (rel in managed) || generated.includes(rel) || imported.includes(rel);

  // #406 review: snapshots are keyed by landing path (where the write really lands), and a landing
  // this run already wrote is never snapshotted again (M2), in both modes.
  const rootReal = fs.realpathSync(into);
  const writtenLanding = new Set();
  // #426: the content at a landing is engsys's own when the trusted lock recorded exactly that content
  // for the nominal path, for the landing itself, or for a live link that lands there.
  const vouchedAt = (rel, landRel, landing) =>
    contentVouched(into, trusted, rel, landing) || contentVouched(into, trusted, landRel, landing) ||
    Object.entries(snapshot.links).some(([r, e]) => e.landing === landRel && contentVouched(into, trusted, r, landing));
  // #426: generated paths whose content this run wrote; their hashes are recorded at the end of the run.
  const genWritten = new Set();
  let settingsLocalUnkept = false; // #429 review round 3 (M1)

  // #426 (operator decision): copy content engsys cannot vouch for, and that no snapshot holds, into
  // <backup>/kept/<path>.<n> before it is replaced or deleted. The copy goes through writeDest.
  const keptDir = path.join(activeBackupAbs, 'kept');
  const keptTaken = new Set();
  const warnOnce = (w) => { if (!warnings.includes(w)) warnings.push(w); };
  // engsys#522: agy cuts a rule file past its byte limit. The warning names what the cut drops. A cut that drops
  // only stack-pack sections is the designed outcome for a shared AGENTS.md (agy loads them from .agents/rules/),
  // so it is not warned about: an always-on warning would teach people to ignore the real ones.
  const agyRuleSizeWarning = (name, text) => {
    const over = render.agyRuleFileOverflow(text, plan.claudeFragments);
    if (over && over.kind !== 'stack') {
      warnOnce(`${name} is ${over.bytes} bytes; Antigravity reads only the first ${render.AGY_RULE_FILE_LIMIT}, so it drops ${over.cause}.`);
    }
  };
  // #426 round 3 (I2): the manifest is saved as each snapshot is taken, before the write it protects, so
  // a run that stops partway still names every original it saved (a rerun then keeps any the lock does
  // not vouch for). The final save below writes the same file once more.
  const manifestPath = path.join(activeBackupAbs, 'manifest.json');
  const persistManifest = () => {
    if (dryRun) return;
    writeFresh(writeDest(into, manifestPath), JSON.stringify(snapshot, null, 2) + '\n');
  };
  const keepFailures = []; // #426 round 4: kept copies that failed to write; the run then exits non-zero
  const keepCopy = (landRel, landingAbs, what = `your edited ${landRel}`) => {
    const dest = keepFileCopy(into, keptDir, landRel, landingAbs, keptTaken, dryRun, warnOnce, keepFailures);
    if (!dest) return;
    const copy = relPath(into, dest);
    snapshot.kept.push({ path: landRel, copy });
    warnings.push(`kept ${what} at ${copy}`);
    return dest;
  };
  // #426 re-review (Minor 1): a rollback copy the manifest names but the lock cannot vouch for is never
  // restored; it is kept, since it may be a real original whose landing the user has since edited.
  // #426 round 4: a rollback copy that could not be kept stays where it is, and nothing snapshots over it.
  const heldBackups = new Set();
  for (const rel of droppedRestore) {
    if (!safeManagedPath(into, rel)) continue;
    const b = path.join(backupFilesDir, rel);
    if (exists(b) && !keepCopy(rel, b, `a rollback copy of ${rel} the lock does not vouch for`) && isPlainFile(b)) heldBackups.add(rel);
  }

  // Before a write replaces what is at destFile: returns 'ok' when nothing there needs keeping (missing,
  // engsys's own recorded output, identical to what is about to be written, or already in the snapshot),
  // 'snap' after snapshotting it, or 'kept' after keeping a copy of content the existing snapshot does
  // not have. The write then goes ahead, except after 'unkept': the copy failed, so the caller leaves
  // the file and its lock entry as they were.
  const snapBefore = (destFile, newHash = null, newText = null) => {
    const rel = relPath(into, destFile);
    const landing = writeDest(into, destFile);
    const landRel = relPath(rootReal, landing);
    // M1: a symlink at the nominal path is recorded first, so rollback can put it back even when the
    // landing is already engsys's (N3: an earlier harness generated it) or this run wrote it already.
    // `created`: the landing did not exist before this install (or exists only because this run wrote
    // it and nothing snapshotted it).
    let st = null;
    try { st = fs.lstatSync(destFile); } catch { /* not there */ }
    // Round 3 (R1): a landing an earlier harness generated or managed, with no snapshot of an original,
    // is engsys's too.
    const priorOurs = ((landRel in prevManaged) || prevGenerated.has(landRel)) && !snapped.has(landRel);
    if (st && st.isSymbolicLink() && !(rel in snapshot.links)) {
      const created = !exists(landing) || (writtenLanding.has(landing) && !snapped.has(landRel)) || priorOurs;
      snapshot.links[rel] = { target: fs.readlinkSync(destFile), landing: landRel, created };
      persistManifest();
    }
    if (writtenLanding.has(landing)) return 'ok';
    if (!exists(landing)) return 'ok';
    // #426: engsys's own recorded output, or exactly what is about to be written: nothing to keep. The
    // landing's own recorded hash vouches for it (it is an engsys path). Through a link (#423), the
    // nominal path's hash vouches only once the landing's original is already in the snapshot, so a
    // landing is always snapshotted the first time.
    if (contentVouched(into, trusted, landRel, landing)) return 'ok';
    if ((landRel === rel || snapped.has(landRel)) && vouchedAt(rel, landRel, landing)) return 'ok';
    // #428 review (I1), #429 review rounds 2 and 3: a settings.local.json the earlier lock records as
    // engsys's, with a hash (a lock engsys wrote), is never an original to snapshot: it is the merge
    // engsys last wrote plus what Claude Code and the user added. A merging update that carries all of it
    // over keeps nothing. If the new content drops anything (a different user part, or any owned value),
    // the current file is kept as a copy first. A file met for the first time is the project's original,
    // and is snapshotted as one below.
    if (rel === GENERATED_FILES.claudeSettingsLocal && typeof newText === 'string' && prevGenerated.has(rel) &&
      trusted.generatedHashes[rel]) {
      const servers = uniq([...(trusted.mcpServers || []), ...Object.keys(plan.mcpServers || {})]);
      const now = settingsLocalUserPartAt(into, landing, servers);
      const next = render.unmergeSettingsLocal(path.join(__dirname, '..'), safeJson(newText), servers);
      const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
      const curObj = canRead(landing) ? safeJson(readText(landing)) : null;
      const newObj = safeJson(newText) || {};
      const dropsOwned = !curObj || typeof curObj !== 'object' || Array.isArray(curObj) ||
        render.settingsLocalOwnedKeys(path.join(__dirname, '..')).some((key) => {
          if (!(key in curObj)) return false;
          // An added server is not a drop; a server missing from the new list, or any other change, is.
          if (key === 'enabledMcpjsonServers' && Array.isArray(curObj[key]) && Array.isArray(newObj[key])) {
            const kept = new Set(newObj[key]);
            return curObj[key].some((n) => !kept.has(n));
          }
          return !same(curObj[key], newObj[key]);
        });
      if (now && next && same(serversSorted(now), serversSorted(next)) && !dropsOwned) return 'ok';
      if (!keepCopy(landRel, landing)) {
        warnings.push(`left ${rel} as it is: engsys could not keep a copy of it`);
        return 'unkept';
      }
      persistManifest();
      return 'kept';
    }
    const cur = sha256(readText(landing));
    if (newHash && cur === newHash) return 'ok';
    // R1: a landing an earlier install created through a link, still holding exactly what engsys wrote
    // there, is engsys output and never an original to snapshot.
    const createdHere = Object.entries(snapshot.links)
      .filter(([r, e]) => e.created && e.landing === landRel && typeof e.hash === 'string' && isLiveLink(into, r, e))
      .map(([, e]) => e);
    if (createdHere.some((e) => e.hash === cur)) return 'ok';
    if (heldBackups.has(landRel)) {
      warnings.push(`left ${rel} as it is: its rollback copy could not be kept`);
      return 'unkept';
    }
    // I1: the backup destination is checked before any early return, so the dry run refuses it too.
    const realBdest = writeDest(into, path.join(backupFilesDir, landRel));
    // #426 round 3: when even the copy fails, the write must not go ahead: the caller leaves the file.
    const keepOrHold = () => {
      if (!keepCopy(landRel, landing)) {
        warnings.push(`left ${rel} as it is: engsys could not keep a copy of it`);
        return 'unkept';
      }
      persistManifest();
      return 'kept';
    };
    if (snapped.has(landRel)) {
      // #426 review (M2), operator decision: the snapshot already holds an earlier state. Content it
      // does not have is kept as a copy before the write replaces it. (In a dry run the other backup's
      // copy has not been merged in yet, so it is read where it is.)
      const held = [realBdest, path.join(otherBackupAbs, 'files', landRel)].find((p) => exists(p));
      if (held && canRead(held) && sha256(readText(held)) === cur) return 'ok';
      // #536: a restore entry whose copy is missing is never filled with what is there now, which is
      // later than the original the entry stands for. The first snapshot stays the only one.
      return keepOrHold();
    }
    // #536: a landing the trusted lock records as engsys's (generated or managed), or that a live link
    // entry records engsys creating, is engsys output the project has since edited (naturalize fills
    // PROJECT-FACTS), never a pre-existing original. It is kept as a copy, and no restore entry is
    // added, so uninstall deletes the file instead of restoring engsys output. This needs the install's
    // own rollback manifest beside the lock: every install writes one, and its restore list is where
    // a pre-existing original would be. A lock with no manifest (a fresh clone, or a lock committed by
    // hand) cannot show that engsys created the file, so it is snapshotted as before. A lock entry
    // engsys never wrote can turn a snapshot into a kept copy at most: the content is kept either way.
    const createdByLink = Object.entries(snapshot.links)
      .some(([r, e]) => e.created && e.landing === landRel && lockListed(r) && isLiveLink(into, r, e));
    if (hadManifest && (priorOurs || createdByLink)) return keepOrHold();
    snapped.add(landRel);
    snapshot.restore.push(landRel);
    if (!dryRun) {
      ensureDir(path.dirname(realBdest));
      copyToDest(landing, realBdest);
    }
    persistManifest();
    return 'snap';
  };

  const readBackupJson = (rel) => {
    for (const dir of [activeBackupAbs, otherBackupAbs]) {
      const p = path.join(dir, 'files', rel);
      if (exists(p) && canRead(p)) return safeJson(readText(p));
    }
    return null;
  };

  // #426 review (M1): a managed write outside the managed directories is a bug here.
  const assertManaged = (rel) => {
    if (!isManagedPath(rel, lessonsInto)) throw new Error(`engsys bug: ${rel} is managed but outside the managed directories`);
  };

  const writeManaged = (srcFile, destFile) => {
    const rel = relPath(into, destFile);
    assertManaged(rel);
    const src = realPath(srcFile);
    const hash = sha256(readText(src));
    const realDest = writeDest(into, destFile);
    const verdict = exists(destFile) ? snapBefore(destFile, hash) : 'ok';
    if (verdict === 'unkept') { if (rel in prevManaged) managed[rel] = prevManaged[rel]; return rel; }
    if (verdict === 'snap') warnings.push(`overwrote the project's own ${rel} (original snapshotted for rollback)`);
    if (!dryRun) {
      ensureDir(path.dirname(realDest));
      copyToDest(src, realDest);
    }
    writtenLanding.add(realDest);
    managed[rel] = hash;
    return rel;
  };

  const writeManagedText = (content, destFile) => {
    const rel = relPath(into, destFile);
    assertManaged(rel);
    const hash = sha256(content);
    const realDest = writeDest(into, destFile);
    const verdict = exists(destFile) ? snapBefore(destFile, hash) : 'ok';
    if (verdict === 'unkept') { if (rel in prevManaged) managed[rel] = prevManaged[rel]; return rel; }
    if (verdict === 'snap') warnings.push(`overwrote the project's own ${rel} (original snapshotted for rollback)`);
    if (!dryRun) writeFresh(realDest, content);
    writtenLanding.add(realDest);
    managed[rel] = hash;
    return rel;
  };

  // session-transcript.mjs is not wired as a hook in copy mode; handback-guard.mjs imports it (#404).
  const corePluginHooks = ['handback-guard.mjs', 'subagent-memory-inject.mjs', 'weather-check.mjs', 'fleet-inbox.mjs', 'session-transcript.mjs', 'explore-relay.mjs']
    .map((name) => ({ name, src: path.join(engsysRoot, 'core', '.claude-plugin', name) }))
    .filter((h) => exists(h.src));

  // --- managed copies for Claude / Copilot (.claude/) ---
  if (useClaude) {
    const claudeAgentHarness = (useCopilot && !harnesses.includes('claude')) ? 'copilot' : 'claude';
    for (const a of plan.agents) {
      // Every persona goes through the renderer: it rewrites security-tier agents to the security model
      // even without a models: block, and leaves a byte-identical copy for anything it does not change.
      const source = readText(realPath(a.src));
      const translated = render.renderAgentForHarness(source, claudeAgentHarness, config);
      const dest = agentDests.claude.get(a.name);
      if (translated !== source) writeManagedText(translated, dest);
      else writeManaged(a.src, dest);
    }
    for (const c of plan.commands) {
      const dest = commandDests.claude.get(c.name);
      // A project's own unmanaged spec.md wins: keep it byte-identical and skip engsys's /spec.
      if (c.name === 'spec.md' && exists(dest) && !wasOurs(relPath(into, dest))) {
        warnings.push(SPEC_SHADOW_WARNING);
        continue;
      }
      writeManaged(c.src, dest);
    }
    for (const w of plan.workflows) writeManaged(w.src, path.join(claudeDir, 'workflows', w.name));
    for (const s of plan.scripts) writeManaged(s.src, path.join(claudeDir, 'scripts', s.name));
    for (const l of plan.libs) writeManaged(l.src, path.join(claudeDir, 'lib', l.name));
    for (const f of plan.fleet) writeManaged(f.src, path.join(claudeDir, 'fleet', f.name));
    for (const t of plan.templates) writeManaged(t.src, path.join(claudeDir, 'templates', t.name));
    for (const b of plan.briefAdapters) {
      writeManaged(b.src, path.join(claudeDir, 'workflows', 'briefs', 'adapters', b.name));
    }
    for (const ch of corePluginHooks) {
      writeManaged(ch.src, path.join(claudeDir, 'hooks', ch.name));
    }
    for (const h of plan.packHooks) {
      const rel = writeManaged(h.src, path.join(claudeDir, 'hooks', h.name));
      if (!dryRun) fs.chmodSync(path.join(into, rel), 0o755);
    }
    for (const s of plan.skillDirs) {
      const destDir = path.join(claudeDir, 'skills', s.name);
      // #406: every destination is checked before the first copy; #426: each file is then written like
      // any managed file, so an edited one is snapshotted or left in place.
      for (const f of walk(s.src)) writeDest(into, path.join(destDir, path.relative(s.src, f)));
      for (const f of walk(s.src)) writeManaged(f, path.join(destDir, path.relative(s.src, f)));
    }
  }

  // --- managed copies for Antigravity (.agents/) ---
  if (useAntigravity) {
    for (const a of plan.agents) {
      const translated = render.renderAntigravityAgent(readText(realPath(a.src)), config);
      writeManagedText(translated, agentDests.agy.get(a.name));
    }
    const skillDirNames = new Set(plan.skillDirs.map((s) => s.name));
    for (const c of plan.commands) {
      const cmdStem = c.name.replace(/\.md$/, '');
      if (skillDirNames.has(cmdStem)) continue;
      const cmdSkillMd = render.renderCommandSkillMd(c.name, readText(realPath(c.src)));
      writeManagedText(cmdSkillMd, commandDests.agy.get(c.name));
    }
    // the stack-pack sections as agy workspace rules, so the rule file holds the core rules and the facts (engsys#522)
    for (const r of render.agyStackRuleFiles(plan.claudeFragments)) writeManagedText(r.content, path.join(agentsDir, 'rules', r.name));
    // agy reads the top-level docs as its own workflows, which need frontmatter (engsys#521); briefs/ it does not read.
    for (const w of plan.workflows) {
      const dest = path.join(agentsDir, 'workflows', w.name);
      if (w.name.includes(path.sep) || w.name.includes('/')) writeManaged(w.src, dest);
      else writeManagedText(render.renderAntigravityWorkflow(readText(realPath(w.src))), dest);
    }
    for (const s of plan.scripts) writeManaged(s.src, path.join(agentsDir, 'scripts', s.name));
    for (const l of plan.libs) writeManaged(l.src, path.join(agentsDir, 'lib', l.name));
    for (const f of plan.fleet) writeManaged(f.src, path.join(agentsDir, 'fleet', f.name));
    for (const t of plan.templates) writeManaged(t.src, path.join(agentsDir, 'templates', t.name));
    for (const b of plan.briefAdapters) {
      writeManaged(b.src, path.join(agentsDir, 'workflows', 'briefs', 'adapters', b.name));
    }
    for (const ch of corePluginHooks) {
      if (!render.AGY_HOOK_SCRIPTS.includes(ch.name.replace(/\.mjs$/, ''))) continue; // engsys#527: hooks.json runs only these
      writeManaged(ch.src, path.join(agentsDir, 'hooks', ch.name));
    }
    for (const h of plan.packHooks) {
      if (AGY_RETIRED_PACK_HOOK_RE.test(h.name)) continue; // engsys#527
      const rel = writeManaged(h.src, path.join(agentsDir, 'hooks', h.name));
      if (!dryRun) fs.chmodSync(path.join(into, rel), 0o755);
    }
    for (const s of plan.skillDirs) {
      const destDir = path.join(agentsDir, 'skills', s.name);
      // #406: every destination is checked before the first copy; #426: each file is then written like
      // any managed file, so an edited one is snapshotted or left in place.
      for (const f of walk(s.src)) writeDest(into, path.join(destDir, path.relative(s.src, f)));
      for (const f of walk(s.src)) writeManaged(f, path.join(destDir, path.relative(s.src, f)));
    }
  }

  // --- seed lessons (lessonsInto was checked before the first write) ---
  let lessonsCount = 0;
  if (lessonsCfg.seed !== false) {
    const libDir = path.join(engsysRoot, 'core', 'lessons-library');
    if (exists(libDir)) {
      for (const f of fs.readdirSync(libDir)) {
        if (!f.endsWith('.md') || f === 'README.md') continue;
        if (!lessonAppliesToPacks(readText(path.join(libDir, f)), plan.packs)) continue;
        writeManaged(path.join(libDir, f), path.join(into, lessonsInto, f));
        lessonsCount++;
      }
    }
  }

  // --- scenario 3: import foreign AI config (Copilot/Cursor/…) on first install ---
  const foreign = detectForeignAiConfig(into).filter(({ rel }) => canRead(path.join(into, rel)));
  const importDir = path.join(into, IMPORT_DIR_REL);
  const importedHashes = {}; // #426 re-review: what engsys wrote for each imported snapshot
  let importedNow = false;
  if (foreign.length && !exists(importDir) && opts.mode === 'install') {
    importedNow = true;
    for (const { rel } of foreign) {
      const snapRel = importSnapshotRel(rel);
      const snapDest = writeDest(into, path.join(into, snapRel));
      const snapText = readText(path.join(into, rel));
      if (!dryRun) writeFresh(snapDest, snapText);
      writtenLanding.add(snapDest);
      imported.push(snapRel);
      importedHashes[snapRel] = sha256(snapText);
    }
    const indexText = importIndexText(foreign);
    const indexDest = writeDest(into, path.join(importDir, 'README.md'));
    if (!dryRun) writeFresh(indexDest, indexText);
    writtenLanding.add(indexDest);
    imported.push(IMPORT_INDEX_REL);
    importedHashes[IMPORT_INDEX_REL] = sha256(indexText);
  } else {
    // #426 round 3 (M3): a lock from before importedHashes recorded none. A carried-forward entry gets
    // one when engsys can show its file is what the import wrote: a snapshot equal to its original, which is
    // still in place, or an index equal to the one those originals produce. Anything else stays
    // without a hash, and uninstall keeps a copy of it.
    const fromForeign = foreign.filter(({ rel }) => prevImported.has(importSnapshotRel(rel)));
    const expected = (rel) => {
      if (rel === IMPORT_INDEX_REL) return fromForeign.length ? importIndexText(fromForeign) : null;
      const src = fromForeign.find((f) => importSnapshotRel(f.rel) === rel);
      return src ? readText(path.join(into, src.rel)) : null;
    };
    for (const rel of prevImported) {
      const abs = path.join(into, rel);
      if (!exists(abs) || imported.includes(rel)) continue;
      imported.push(rel);
      if (trusted.importedHashes[rel]) { importedHashes[rel] = trusted.importedHashes[rel]; continue; }
      const want = expected(rel);
      if (want !== null && canRead(abs) && readText(abs) === want) importedHashes[rel] = sha256(want);
    }
  }

  // --- generated files (always merge/preserve; never clobber) ---
  const genPath = (key) => path.join(into, GENERATED_FILES[key]); // #423: every generated path comes from the table
  const claudeMdPath = genPath('claudeMd');
  const agentsMdPath = genPath('agentsMd');
  const geminiMdPath = genPath('geminiMd');
  let existingRegion = null, seedFacts = null, foldedClaude = false;
  const candidateMdPaths = [claudeMdPath, agentsMdPath, geminiMdPath].filter((p) => exists(p) && canRead(p));
  // engsys#527 review: the PROJECT-FACTS to carry forward. A file's facts count as edited when its region differs
  // from the one engsys renders with nothing carried forward (the config's project_facts, or the placeholder), so an
  // edit elsewhere in the file does not make its placeholder facts win. Edited facts win over default ones; among
  // equals, the file that will hold the rules wins (CLAUDE.md, then AGENTS.md, then GEMINI.md). Before 2.4.2 an
  // update took the first file with the marker, so facts filled in GEMINI.md lost to an untouched AGENTS.md. Two
  // edited regions that differ are both kept: the run names them, and the losing file is copied to kept/.
  const factsOf = (t) => {
    const s = t.indexOf(render.PF_START);
    const e = t.indexOf(render.PF_END, s);
    return s < 0 || e < 0 ? null : t.slice(s + render.PF_START.length, e).trim();
  };
  const defaultFacts = factsOf(render.renderClaudeMd(engsysRoot, config, plan, null, null));
  const fenced = [];
  for (const p of candidateMdPaths) {
    const text = readText(p);
    if (!text.includes(PF_MARKER)) continue;
    const land = landingPath(p);
    if (fenced.some((c) => c.land === land)) continue; // CLAUDE.md and AGENTS.md as one file through a link
    const facts = factsOf(text);
    fenced.push({ p, rel: relPath(into, p), land, landRel: relPath(rootReal, land), text, facts, edited: facts !== null && facts !== defaultFacts });
  }
  const holderOrder = [useClaude && claudeMdPath, writeAgentsMd && agentsMdPath, useAntigravity && !writeAgentsMd && geminiMdPath].filter(Boolean);
  const rank = (c) => { const i = holderOrder.indexOf(c.p); return i < 0 ? holderOrder.length + fenced.indexOf(c) : i; };
  const best = (list) => [...list].sort((a, b) => rank(a) - rank(b))[0];
  const editedFacts = fenced.filter((c) => c.edited);
  const factsFrom = editedFacts.length ? best(editedFacts) : best(fenced);
  if (factsFrom) {
    existingRegion = factsFrom.text;
    for (const c of editedFacts) {
      if (c === factsFrom || c.facts === factsFrom.facts) continue;
      warnOnce(oldLock
        ? `the PROJECT-FACTS in ${factsFrom.rel} and ${c.rel} differ, and both were edited; this run carries forward ${factsFrom.rel}'s`
        : `the PROJECT-FACTS in ${factsFrom.rel} and ${c.rel} differ; this run carries forward ${factsFrom.rel}'s`);
      keepCopy(c.landRel, c.land, `${oldLock ? 'your edited ' : ''}${c.rel}, whose PROJECT-FACTS differ from ${factsFrom.rel}'s,`);
    }
  }
  const activeMdTargets = [
    useClaude ? claudeMdPath : null,
    writeAgentsMd ? agentsMdPath : null,
    useAntigravity ? geminiMdPath : null,
  ].filter(Boolean);
  if (!force) {
    const unfencedBlocks = [];
    for (const mdPath of activeMdTargets) {
      if (!exists(mdPath)) continue;
      const rel = relPath(into, mdPath);
      if (wasOurs(rel)) continue;
      if (!canRead(mdPath)) continue;
      const cur = readText(mdPath);
      if (cur.includes(PF_MARKER)) continue;
      foldedClaude = true;
      unfencedBlocks.push(
        `> Imported from this project's prior ${path.basename(mdPath)} (preserved for rollback in \`${activeBackupRel}/\`). Review and trim:\n\n${cur.trim()}`
      );
    }
    if (unfencedBlocks.length) {
      const joined = unfencedBlocks.join('\n\n---\n\n');
      if (existingRegion) {
        const endFence = '<!-- /ENGSYS:PROJECT-FACTS -->';
        const endIdx = existingRegion.indexOf(endFence);
        if (endIdx !== -1) {
          existingRegion = `${existingRegion.slice(0, endIdx).trimEnd()}\n\n${joined}\n${existingRegion.slice(endIdx)}`;
        }
      } else {
        seedFacts = joined;
      }
    }
  }
  if (importedNow && !seedFacts && !existingRegion) {
    seedFacts = '> TODO (naturalize): fold the imported rules in `docs/imported-ai-config/` into these project facts, then delete that folder.';
  }

  const claudeSettingsRel = GENERATED_FILES.claudeSettings;
  const existingSettings = exists(genPath('claudeSettings')) && canRead(genPath('claudeSettings'))
    ? safeJson(readText(genPath('claudeSettings'))) : null;
  const existingMcp = exists(genPath('mcpJson')) && canRead(genPath('mcpJson'))
    ? safeJson(readText(genPath('mcpJson'))) : null;

  const legacyPlan = (oldLock && (!oldLock.engsysPermissions || !Array.isArray(oldLock.mcpServers)))
    // The lock can be hand-edited (see safeManagedPath), so a pack name that would fail the
    // config check is dropped here instead of stopping an install that is already writing.
    ? buildManifest(engsysRoot, { stacks: (oldLock.packs || []).filter((p) => typeof p === 'string' && PACK_REL_RE.test(p.toLowerCase())) })
    : null;
  const oldEngsysPermissions = oldLock
    ? (oldLock.engsysPermissions || render.computeEngsysPermissions(engsysRoot, legacyPlan))
    : null;
  const oldEngsysMcpServers = oldLock
    ? (Array.isArray(oldLock.mcpServers) ? oldLock.mcpServers : Object.keys((legacyPlan && legacyPlan.mcpServers) || {}))
    : null;

  // #423: a path missing from GENERATED_FILES is a bug here, caught by any install.
  const assertGenerated = (destFile) => assertGeneratedPath(relPath(into, destFile));
  const writeGen = (destFile, content, executable = false) => {
    assertGenerated(destFile);
    const rel = relPath(into, destFile);
    const realDest = writeDest(into, destFile);
    // #426 (operator rule): a generated file that is not engsys's own output is snapshotted before it
    // is replaced; one holding changes its snapshot lacks is kept as a copy first.
    if (snapBefore(destFile, sha256(content), content) === 'unkept') {
      generated.push(rel);
      // #429 review round 3 (M1): the file still names the servers engsys enabled before, so the lock
      // keeps their names too.
      if (rel === GENERATED_FILES.claudeSettingsLocal) settingsLocalUnkept = true;
      return;
    }
    if (!dryRun) {
      writeFresh(realDest, content);
      if (executable) fs.chmodSync(realDest, 0o755);
    }
    writtenLanding.add(realDest);
    genWritten.add(rel);
    generated.push(rel);
  };

  // Seed a project-owned overlay file once (preserving edits across updates,
  // while tracking in `generated` when engsys created it so `uninstall` removes it).
  const seedOverlay = (destFile, content) => {
    assertGenerated(destFile);
    const rel = relPath(into, destFile);
    const realDest = writeDest(into, destFile);
    const ours = wasOurs(rel) && relPath(rootReal, realDest) === rel; // #423
    if (!exists(destFile)) {
      if (!dryRun) writeFresh(realDest, content);
      writtenLanding.add(realDest);
      genWritten.add(rel);
      generated.push(rel);
      return true;
    }
    if (!force) {
      if (ours) {
        generated.push(rel);
        // #426: still exactly engsys's seed, so its hash is engsys's to record.
        if (canRead(destFile) && sha256(readText(destFile)) === sha256(content)) genWritten.add(rel);
      }
      return false;
    }
    // --force rewrites it; #426: whatever is there and not engsys's own output is snapshotted first.
    if (snapBefore(destFile, sha256(content)) === 'unkept') { if (ours) generated.push(rel); return false; }
    if (!dryRun) writeFresh(realDest, content);
    writtenLanding.add(realDest);
    genWritten.add(rel);
    generated.push(rel);
    return !ours;
  };

  const renderedClaudeMd = render.renderClaudeMd(engsysRoot, config, plan, existingRegion, seedFacts);
  const renderedHookSh = render.renderHook(engsysRoot, config);
  const compactRegroundSh = readText(path.join(engsysRoot, 'core', 'templates', 'post-compact-reground.sh.tmpl'));
  const clearRegroundSh = readText(path.join(engsysRoot, 'core', 'templates', 'post-clear-reground.sh.tmpl'));
  const overlayTemplateText = readText(path.join(engsysRoot, 'core', 'templates', 'project-brief-overlay.md'));

  // engsys#527: when CLAUDE.md and AGENTS.md are one file through a link, either way round (CLAUDE.md -> AGENTS.md,
  // or AGENTS.md -> CLAUDE.md), agy loads the CLAUDE.md write as AGENTS.md. When AGENTS.md is not otherwise written,
  // that file is then the rule file Claude Code and agy share: it is written as a shared AGENTS.md is (stack-pack
  // sections last, under agy's cut), and GEMINI.md points at it.
  const landingRel = (p) => { const { target, problem } = landingCheck(into, p); return problem ? null : relPath(rootReal, target); };
  const claudeMdViaLink = useClaude && useAntigravity && !writeAgentsMd &&
    landingRel(claudeMdPath) !== null && landingRel(claudeMdPath) === landingRel(agentsMdPath);
  const claudeMdText = claudeMdViaLink
    ? render.renderAgentsMd(renderedClaudeMd, 'claude', config, { agyRules: true, stackFragments: plan.claudeFragments })
    : renderedClaudeMd;

  if (useClaude) {
    writeGen(claudeMdPath, claudeMdText);
    const bkpClaudeSettings = readBackupJson(claudeSettingsRel);
    writeGen(
      genPath('claudeSettings'),
      render.renderSettings(engsysRoot, plan, force ? null : existingSettings, oldEngsysPermissions, bkpClaudeSettings)
    );
    const existingSettingsLocal = exists(genPath('claudeSettingsLocal')) && canRead(genPath('claudeSettingsLocal'))
      ? safeJson(readText(genPath('claudeSettingsLocal'))) : null;
    writeGen(
      genPath('claudeSettingsLocal'),
      render.renderSettingsLocal(engsysRoot, plan, config, force ? null : existingSettingsLocal, {
        oldEngsys: oldEngsysMcpServers || [],
        inMcpJson: Object.keys((existingMcp && existingMcp.mcpServers) || {}),
      })
    );
    const bkpMcp = readBackupJson('.mcp.json');
    if (render.hasActiveMcpServers(plan, force ? null : existingMcp, oldEngsysMcpServers, bkpMcp)) {
      writeGen(genPath('mcpJson'), render.renderMcpJson(plan, force ? null : existingMcp, oldEngsysMcpServers, bkpMcp));
    }
    writeGen(genPath('claudeHookEdit'), renderedHookSh, true);
    writeGen(genPath('claudeHookCompact'), compactRegroundSh, true);
    writeGen(genPath('claudeHookClear'), clearRegroundSh, true);
  }

  if (useCopilot) {
    const copilotSettingsPath = genPath('copilotSettings');
    const copilotSettingsRel = relPath(into, copilotSettingsPath);
    const existingCopilotSettings = exists(copilotSettingsPath)
      ? (canRead(copilotSettingsPath) ? safeJson(readText(copilotSettingsPath)) : null) : existingSettings;
    const bkpCopilotSettings = readBackupJson(copilotSettingsRel);
    writeGen(
      copilotSettingsPath,
      render.renderCopilotSettings(engsysRoot, plan, force ? null : existingCopilotSettings, oldEngsysPermissions, bkpCopilotSettings)
    );
  }

  // AGENTS.md as the harnesses that read it expect it: Copilot CLI's notes, Claude Code's, or Antigravity's alone.
  const agentsMdFlavor = !useClaude ? 'antigravity' : (useCopilot ? 'copilot' : 'claude');
  const geminiReaders = claudeMdViaLink ? ['Claude Code (a link makes `CLAUDE.md` and `AGENTS.md` one file)'] : agentsMdReaders;

  if (useAntigravity) {
    writeGen(genPath('agyHooksJson'), render.renderAntigravityHooksJson(engsysRoot));
    const agyMcpPath = genPath('agyMcp');
    const agyMcpRel = relPath(into, agyMcpPath);
    const existingAgyMcp = exists(agyMcpPath) ? (canRead(agyMcpPath) ? safeJson(readText(agyMcpPath)) : null) : existingMcp;
    const bkpAgyMcp = readBackupJson(agyMcpRel);
    if (render.hasActiveMcpServers(plan, force ? null : existingAgyMcp, oldEngsysMcpServers, bkpAgyMcp)) {
      writeGen(agyMcpPath, render.renderMcpJson(plan, force ? null : existingAgyMcp, oldEngsysMcpServers, bkpAgyMcp));
    }
    if (writeAgentsMd || claudeMdViaLink) {
      writeGen(geminiMdPath, render.renderGeminiPointer(renderedClaudeMd, config, { readers: geminiReaders, agyModels: claudeMdViaLink || agentsMdFlavor !== 'antigravity' }));
      if (claudeMdViaLink) agyRuleSizeWarning('AGENTS.md', claudeMdText);
    } else {
      const geminiMd = render.renderAgentsMd(renderedClaudeMd, 'antigravity', config, { stackFragments: plan.claudeFragments });
      writeGen(geminiMdPath, geminiMd);
      agyRuleSizeWarning('GEMINI.md', geminiMd);
    }
  }

  if (writeAgentsMd) {
    // agy loads AGENTS.md as a rule file too, so it is kept under agy's limit whenever Antigravity is installed.
    // engsys#527: a worker provider that reads AGENTS.md does not read .agents/rules/, so the stack sections stay in
    // it (last, under agy's cut) even when Antigravity is the only harness.
    const agentsMd = render.renderAgentsMd(renderedClaudeMd, agentsMdFlavor, config, { agyRules: useAntigravity, stackFragments: plan.claudeFragments, stackLast: agentsMdReaders.length > 0 });
    writeGen(agentsMdPath, agentsMd);
    if (useAntigravity) agyRuleSizeWarning('AGENTS.md', agentsMd);
  }

  // --- worker providers: machine-readable routing + project brief overlay (docs/memory-spec.md §11) ---
  const hasProviders = Object.keys(plan.providers || {}).length > 0;
  let overlaySeeded = false;
  if (hasProviders) {
    if (useClaude) writeGen(genPath('claudeProviders'), render.renderProvidersJson(config));
    if (useAntigravity) writeGen(genPath('agyProviders'), render.renderProvidersJson(config));
  }
  if (useClaude) {
    if (seedOverlay(genPath('claudeOverlay'), overlayTemplateText)) {
      overlaySeeded = true;
    }
  }
  if (useAntigravity) {
    if (seedOverlay(genPath('agyOverlay'), overlayTemplateText)) {
      overlaySeeded = true;
    }
  }

  // --- scenario 2: prune managed OR generated files orphaned since the last install ---
  const pruned = [];
  // engsys#527: the hook scripts an Antigravity install stopped writing, and an AGENTS.md it stopped writing.
  const retiredHere = (rel) => isRetiredAgyHook(rel) || (rel === GENERATED_FILES.agentsMd && useAntigravity && !writeAgentsMd);
  const linkRestored = new Set(); // landings whose original a link below put back in this run
  if (oldLock) {
    const oldTracked = new Set([
      ...Object.keys(prevManaged),
      ...prevGenerated,
    ]);
    // #426 (operator decision): content prune would delete or restore over, that engsys cannot vouch
    // for, is kept as a copy first.
    // #426 round 4 (I1): when that copy fails, the path stays exactly as it is: its file, its rollback
    // copy, its restore and links entries, and its lock entry, so a later run can finish it.
    const holdTracked = (rel, shown = rel) => {
      if (prevGenerated.has(rel)) generated.push(rel);
      else if (rel in prevManaged) managed[rel] = prevManaged[rel];
      warnings.push(`left ${shown} as it is: engsys could not keep a copy of it`);
    };
    for (const rel of oldTracked) {
      if (rel in managed || generated.includes(rel)) continue;
      const abs = safeManagedPath(into, rel);
      if (!abs) continue; // engsys v2.0.1 (M6): unsafe lock-file path from a prior install — skip
      // #406 review (M1): a path written through a symlink gets the symlink back. Its landing gets its
      // original back too, unless this run wrote the landing through another path, which then still
      // needs that original for rollback.
      const link = snapshot.links[rel];
      if (link) {
        const landingAbs = safeManagedPath(into, link.landing);
        const landingInUse = landingAbs && writtenLanding.has(landingPath(landingAbs));
        // #426 review (I1): the landing's original goes back only over engsys's own output.
        const landingOwn = !landingAbs || !exists(landingAbs) ||
          vouchedAt(rel, link.landing, landingAbs) ||
          (link.created && typeof link.hash === 'string' && sha256(readText(landingAbs)) === link.hash);
        // #426 review (I1): a backup goes back only for a landing with a trusted restore entry; any
        // other file in the backup was not written by this install's snapshot.
        let useBackup = !landingInUse && snapped.has(link.landing);
        const lb = path.join(backupFilesDir, link.landing);
        if (useBackup && !landingOwn && exists(lb) && !keepCopy(link.landing, landingAbs) && !isSymlinkAt(landingAbs)) {
          holdTracked(rel, link.landing);
          continue;
        }
        try {
          restoreLink(into, rel, landingInUse ? { ...link, created: false } : link, useBackup ? [backupFilesDir] : [], dryRun,
            (w) => { if (!warnings.includes(w)) warnings.push(w); });
        } catch (err) {
          warnings.push(`could not restore the symlink ${rel}: ${err.message}`);
        }
        if (!landingInUse) {
          const b = path.join(backupFilesDir, link.landing);
          if (!dryRun && exists(b)) removeAndPrune(b, backupFilesDir);
          snapped.delete(link.landing);
          snapshot.restore = snapshot.restore.filter((r) => r !== link.landing);
          if (useBackup) linkRestored.add(link.landing);
        }
        delete snapshot.links[rel];
        pruned.push(rel);
        continue;
      }
      // N3: this run wrote the file at this path through another path (a symlink to it), so neither
      // restore its original over that write nor delete it. Its snapshot stays for the final rollback.
      if (writtenLanding.has(landingPath(abs))) {
        pruned.push(rel);
        continue;
      }
      // engsys#527: a link above put the project's original back at this path (CLAUDE.md -> AGENTS.md, once AGENTS.md
      // is no longer written), so the file is the project's again: it leaves the lock as it is.
      if (linkRestored.has(rel)) {
        pruned.push(rel);
        continue;
      }
      // engsys#527: a file engsys no longer writes is removed only while it holds what engsys wrote there. One
      // changed since stays where it is, in the lock as before, and the run says so.
      if (retiredHere(rel) && exists(abs) && !isSymlinkAt(abs) && !contentVouched(into, trusted, rel, abs)) {
        if (prevGenerated.has(rel)) generated.push(rel);
        else if (rel in prevManaged) managed[rel] = prevManaged[rel];
        warnOnce(`left ${rel} in place: engsys no longer writes it, and it has changed since engsys wrote it; delete it once you no longer need those changes`);
        continue;
      }
      // #426: what is there now must be engsys's own output before it is replaced or deleted.
      if (exists(abs) && !contentVouched(into, trusted, rel, abs) && !keepCopy(rel, abs) && !isSymlinkAt(abs)) {
        holdTracked(rel);
        continue;
      }
      if (snapped.has(rel)) {
        const bsrc = path.join(backupFilesDir, rel);
        if (exists(bsrc) && canRead(bsrc)) {
          if (!dryRun) {
            ensureDir(path.dirname(abs));
            copyToDest(bsrc, abs);
            removeAndPrune(bsrc, backupFilesDir);
          }
          snapped.delete(rel);
          snapshot.restore = snapshot.restore.filter((r) => r !== rel);
        }
      } else if (!dryRun && exists(abs)) {
        removeAndPrune(abs, into);
      }
      pruned.push(rel);
    }
  }

  // #406 review (N1): a landing this install created is removed on rollback only while it holds what
  // engsys last wrote there, so record that content's hash (real runs only; a dry run writes nothing).
  if (!dryRun) {
    for (const [rel, entry] of Object.entries(snapshot.links)) {
      if (!entry.created || !((rel in managed) || generated.includes(rel))) continue;
      // Round 4 (I2): only a landing this run wrote, through a live link at rel.
      const landingAbs = safeManagedPath(into, entry.landing);
      if (!landingAbs || !exists(landingAbs) || !writtenLanding.has(landingPath(landingAbs)) || !isLiveLink(into, rel, entry)) continue;
      entry.hash = sha256(readText(landingAbs));
    }
  }

  // Persist the rollback manifest across install and update.
  const manifestDest = writeDest(into, manifestPath);
  if (!dryRun) {
    writeFresh(manifestDest, JSON.stringify(snapshot, null, 2) + '\n');
  }

  const preexisting = detectPreexisting(into, new Set(Object.keys(managed)));
  const preexistingCount = preexisting.agents.length + preexisting.commands.length + preexisting.skills.length;

  const prev = (oldLock && oldLock.managed) || {};
  const changes = { added: 0, updated: 0, unchanged: 0, removed: pruned.length };
  for (const [rel, h] of Object.entries(managed)) {
    if (!(rel in prev)) changes.added++;
    else if (prev[rel] !== h) changes.updated++;
    else changes.unchanged++;
  }

  actions.push(`harness:   ${harness} (${harnesses.join(', ')})`);
  actions.push(`agents:    ${plural(plan.agents.length, 'file')}`);
  actions.push(`commands:  ${plural(plan.commands.length, 'file')}`);
  actions.push(`skills:    ${plural(plan.skillDirs.length, 'pack')}`);
  actions.push(`lessons:   ${plural(lessonsCount, 'file')} seeded`);
  actions.push(`workflows: ${plural(plan.workflows.length, 'file')}`);
  actions.push(`stack:     ${plan.packs.length ? plan.packs.join(', ') : 'none'}`);
  if (hasProviders) {
    actions.push(`providers: ${Object.keys(plan.providers).join(', ')}${overlaySeeded ? ' (brief overlay seeded — fill via /naturalize)' : ''}`);
  }

  // #426: the hash of each generated file's content. For a file this run wrote it is read back from
  // disk, so a file written through a link records what ended up there. A generated file this run left
  // as it was keeps the hash recorded before, so it stays not engsys's own.
  const generatedHashes = {};
  for (const rel of new Set(generated)) {
    if (genWritten.has(rel)) {
      const abs = safeManagedPath(into, rel);
      if (!dryRun && abs && exists(abs) && !readRefusal(into, abs)) generatedHashes[rel] = sha256(readText(abs));
    } else if (trusted.generatedHashes[rel]) {
      generatedHashes[rel] = trusted.generatedHashes[rel];
    }
  }

  // #426 M2 ruling: the hash of the rollback copy of each link landing still in the snapshot. Every such
  // entry passed the trust filter above, so its copy is one an install wrote.
  const snapshotHashes = {};
  if (!dryRun) {
    const landings = new Set(Object.values(snapshot.links).map((e) => e.landing));
    for (const rel of snapshot.restore) {
      if (!landings.has(rel)) continue;
      const b = path.join(backupFilesDir, rel);
      if (exists(b) && !readRefusal(into, b) && fs.statSync(b).isFile()) snapshotHashes[rel] = sha256(readText(b));
    }
  }

  const lock = {
    engsysVersion: ENGSYS_VERSION,
    engsysRef: (config.engsys && config.engsys.version) || null,
    configHash: sha256(readText(configPath)),
    harness,
    mode, packs: plan.packs,
    engsysPermissions: render.computeEngsysPermissions(engsysRoot, plan),
    mcpServers: settingsLocalUnkept
      ? uniq([...(trusted.mcpServers || []), ...Object.keys(plan.mcpServers || {})])
      : Object.keys(plan.mcpServers || {}),
    managed, generated, generatedHashes,
    imported: imported.length ? imported : undefined,
    importedHashes: imported.length ? importedHashes : undefined,
    snapshotHashes: Object.keys(snapshotHashes).length ? snapshotHashes : undefined,
  };
  const lockJson = JSON.stringify(lock, null, 2) + '\n';
  const claudeLockDest = useClaude ? writeDest(into, claudeLockPath) : null;
  const agyLockDest = useAntigravity ? writeDest(into, agyLockPath) : null;
  if (!dryRun) {
    if (useClaude) {
      writeFresh(claudeLockDest, lockJson);
    } else if (exists(claudeLockPath)) {
      removeAndPrune(claudeLockPath, into);
      pruneEmptyDir(claudeDir);
    }
    if (useAntigravity) {
      writeFresh(agyLockDest, lockJson);
    } else if (exists(agyLockPath)) {
      removeAndPrune(agyLockPath, into);
      pruneEmptyDir(agentsDir);
    }
  }

  // #426 round 4 (I1): a kept copy that failed to write left its path as it was (see holdTracked and
  // 'unkept'); everything else is done and recorded. The run still fails, so the cause gets fixed.
  if (!dryRun && keepFailures.length) {
    throw new Error(`engsys: ${mode} finished, except that it could not keep a copy of ${keepFailures.join(', ')}. Those paths were left as they were, with their rollback copies. Fix the cause (for example a read-only or full disk) and run ${mode} again.`);
  }

  return {
    plan, actions, into, configPath, dryRun, mode, adopting, force, firstInstall,
    harness, harnesses,
    managedCount: Object.keys(managed).length, generated,
    snapshotted: snapshot.restore, foldedClaude,
    pruned, imported, importedNow, foreign, warnings, changes,
    preexisting, preexistingCount,
    versionFrom: oldLock ? oldLock.engsysVersion : null, versionTo: ENGSYS_VERSION,
  };
}

// uninstall: remove everything engsys added and restore the pre-install originals.
// The project's own agents/files (never in the lock) are left untouched.
function runUninstall(opts) {
  const { into, dryRun } = opts;
  assertBookkeepingDirsNotSymlinks(into);
  // #426 re-review: the kept areas are checked before anything is deleted.
  assertKeptDirsSafe(into, 'uninstall', dryRun);
  const lockPath = resolveLockPath(into);
  if (!exists(lockPath)) throw new Error(`No engsys install found in ${into} (.claude/engsys.lock missing).`);
  const lock = JSON.parse(readText(lockPath));

  // #423, #426: delete or restore only what the lock can vouch for (see trustedLockEntries).
  const trusted = trustedLockEntries(into, lock, lessonsIntoOf(into, opts.config));
  // #426: rollback replaces or deletes a generated file only when it still holds the content engsys
  // recorded. A lock from before generated hashes cannot say that for any of them; one update records
  // them. (Within a current lock, a generated file without a hash is simply not vouched for.)
  if (trusted.generated.length && !(lock.generatedHashes && typeof lock.generatedHashes === 'object')) {
    throw new Error(`engsys: ${relPath(into, lockPath)} records no content hashes for its ${trusted.generated.length} generated file(s) (an install from before engsys recorded them, or a lock engsys did not write). Run \`engsys update --into ${into}\` first, then uninstall. Nothing was changed.`);
  }

  const backupRel = resolveBackupRel(into);
  const otherBackupRel = backupRel === BACKUP_DIR ? '.agents/.engsys-backup' : BACKUP_DIR;
  const activeBackupAbs = path.join(into, backupRel);
  const otherBackupAbs = path.join(into, otherBackupRel);
  const warnings = [];
  const warn = (w) => { if (!warnings.includes(w)) warnings.push(w); };
  const { hadManifest, snapshot: manifest } = mergeBackupDirs(into, activeBackupAbs, otherBackupAbs, dryRun, warn);

  const engsysFiles = [...Object.keys(trusted.managed), ...trusted.generated, ...trusted.imported];
  // #423: a links entry is honoured only for a trusted path that is still a live link, decided before
  // anything is deleted (the deletes below remove the link itself).
  const lockRels = new Set([...Object.keys(trusted.managed), ...trusted.generated]);
  const liveLinks = Object.entries(manifest.links || {}).filter(([rel, entry]) => lockRels.has(rel) && isLiveLink(into, rel, entry));
  // #426 review (I1): a restore entry stands only for a path the lock lists or the landing of a live
  // link that still holds what the lock recorded for the link's path (re-review Minor 1).
  const backupFilesDirs = [path.join(activeBackupAbs, 'files'), path.join(otherBackupAbs, 'files')];
  const restoreTrusted = (rel) => lockRels.has(rel) || trusted.imported.includes(rel) || CONFIG_NAMES.includes(rel) ||
    liveLinks.some(([r, e]) => e.landing === rel &&
      (landingVouched(into, trusted, r, e) || backupVouched(into, trusted, rel, backupFilesDirs)));
  const restoreSet = new Set((manifest.restore || []).filter(restoreTrusted));
  const droppedRestore = (manifest.restore || []).filter((rel) => !restoreTrusted(rel));
  // #536 follow-up: a restore entry that looks like engsys output is named before anything is deleted or
  // restored. With opts.onWarning (the CLI) it is reported at once; otherwise with the other warnings.
  for (const w of suspectSnapshotWarnings(into, [...restoreSet], [backupRel, otherBackupRel], !dryRun)) {
    if (typeof opts.onWarning === 'function') opts.onWarning(w); else warn(w);
  }
  // #426: the content at rel is engsys's own when the lock recorded it there or through a live link.
  const own = (rel, abs) => contentVouched(into, trusted, rel, abs) ||
    liveLinks.some(([r, e]) => e.landing === rel && contentVouched(into, trusted, r, abs));
  // #426 (operator decision): content uninstall replaces or deletes, that engsys cannot vouch for, is
  // kept as a copy first, in .engsys-kept/ at the project root, which outlives the backup.
  const finalKeptDir = path.join(into, '.engsys-kept');
  const keptTaken = new Set();
  const kept = [];
  // #426 round 4 (I1): paths whose rollback copy must survive because their keep failed. Uninstall then
  // keeps the lock and the backup, finishes the rest, and fails.
  const blocked = [];
  const writeFailures = [];
  const keepTo = (rel, src, what = `your edited ${rel}`) => {
    const dest = keepFileCopy(into, finalKeptDir, rel, src, keptTaken, dryRun, warn, writeFailures);
    if (!dest) return null;
    kept.push(relPath(into, dest));
    warn(`kept ${what} at ${relPath(into, dest)}`);
    return dest;
  };
  // #426 round 3 (M3): an imported file with no recorded hash may simply predate importedHashes.
  const editedOr = (rel) => (trusted.imported.includes(rel) && !recordedHash(trusted, rel)
    ? `${rel} (engsys could not confirm it unchanged)` : `your edited ${rel}`);
  const removed = [], restored = [];
  // #426 re-review (Minor 1): a rollback copy the lock cannot vouch for is kept, never restored.
  for (const rel of droppedRestore) {
    if (!safeManagedPath(into, rel)) continue;
    for (const dir of [activeBackupAbs, otherBackupAbs]) {
      const b = path.join(dir, 'files', rel);
      // #426 round 5 (M2): only a regular file can be an original; anything else is reported and passed.
      if (exists(b) && !keepTo(rel, b, `a rollback copy of ${rel} the lock does not vouch for`) && isPlainFile(b)) blocked.push(rel);
    }
  }

  // #428 (option D): settings.local.json is shared with Claude Code. Without a pre-install original,
  // uninstall takes out only what engsys owns and leaves the rest in place, rewriting the file (never
  // through a symlink) or removing it when nothing else is left. A file it cannot read, parse or rewrite
  // safely is left as it is, with a warning. A symlink at the path keeps the general handling below.
  const settingsLocalRel = GENERATED_FILES.claudeSettingsLocal;
  const settingsLocalUserPart = (abs) => {
    if (readRefusal(into, abs) || !isPlainFile(abs)) return null;
    try { fs.accessSync(abs, fs.constants.R_OK); } catch { return null; }
    return render.unmergeSettingsLocal(ENGSYS_ROOT_DIR, safeJson(readText(abs)), trusted.mcpServers);
  };
  const unmergeSettingsLocal = (abs) => {
    const rel = settingsLocalRel;
    if (!isPlainFile(abs)) {
      warn(`left ${rel} as it is: it is not a regular file`);
      return;
    }
    const mine = settingsLocalUserPart(abs);
    if (!mine) {
      warn(`left ${rel} as it is: it is not a readable JSON object, so engsys could not take out its own keys`);
      return;
    }
    // #429 review round 4: the lock's claim is not proof that an owned value is engsys's (a user can set
    // crossSessionInbound, and a lock can name the user's servers). Before the un-merge takes out a
    // non-empty owned value, the file as it is is kept as a copy; if that fails, it is left and held.
    const cur = safeJson(readText(abs));
    const isEmpty = (v) => v === null || v === '' || (Array.isArray(v) ? !v.length : (typeof v === 'object' && !Object.keys(v).length));
    const takesOut = render.settingsLocalOwnedKeys(ENGSYS_ROOT_DIR).some((key) =>
      key in cur && !isEmpty(cur[key]) && JSON.stringify(sortKeys(cur[key])) !== JSON.stringify(sortKeys(mine[key] === undefined ? null : mine[key])));
    if (takesOut && !keepTo(rel, abs, `${rel} as it was before engsys took out its own keys`)) {
      warn(`left ${rel} as it is: engsys could not keep a copy of it`);
      blocked.push(rel);
      return;
    }
    if (!Object.keys(mine).length) {
      if (!dryRun) removeAndPrune(abs, into);
      removed.push(rel);
      return;
    }
    const text = JSON.stringify(mine, null, 2) + '\n';
    if (text !== readText(abs) && !dryRun) writeFresh(writeDest(into, abs), text);
    warn(`left your own keys in ${rel} and took out engsys's`);
  };

  // Delete engsys-created files (anything in the lock that wasn't a pre-existing original).
  for (const rel of engsysFiles) {
    if (restoreSet.has(rel)) continue;
    const abs = safeManagedPath(into, rel);
    if (!abs) continue; // engsys v2.0.1 (M6): unsafe lock-file path — skip, never force-join it
    if (rel === settingsLocalRel && exists(abs) && !isSymlinkAt(abs)) { unmergeSettingsLocal(abs); continue; }
    // #426: a managed or generated file that no longer holds engsys's output is kept as a copy first.
    // (re-review: imported snapshots too, by their recorded hash.)
    // M2 ruling: a live link whose landing gets its original back is just unlinked here; the restore
    // below keeps the landing's edited content under the landing's own name.
    const restoredLanding = isSymlinkAt(abs) && liveLinks.some(([r, e]) => r === rel && restoreSet.has(e.landing));
    if (exists(abs) && !restoredLanding && !own(rel, abs) && !keepTo(rel, abs, editedOr(rel)) && !isSymlinkAt(abs)) {
      warn(`left ${rel} as it is: engsys could not keep a copy of it`);
      continue;
    }
    if (!dryRun && exists(abs)) removeAndPrune(abs, into);
    removed.push(rel);
  }
  // Restore originals engsys overwrote/merged.
  for (const rel of restoreSet) {
    const dest = safeManagedPath(into, rel);
    if (!dest) continue; // engsys v2.0.1 (M6): unsafe manifest `restore` path — skip
    const candidates = [path.join(activeBackupAbs, 'files', rel), path.join(otherBackupAbs, 'files', rel)].filter((p) => exists(p));
    // #416: a backup file is restored only from inside the project.
    const bsrc = candidates.find((p) => !readRefusal(into, p));
    if (!bsrc) {
      if (candidates.length) warn(`did not restore ${rel}: did not read ${readRefusal(into, candidates[0])}`);
      continue;
    }
    // #426 round 5 (M2): a rollback copy that is not a regular file was never written by engsys.
    if (!isRegularFile(bsrc)) { warn(`did not restore ${rel}: its rollback copy is not a regular file`); continue; }
    // A destination that is not a regular file (a directory, say) holds no file to put back over: the
    // original is kept as a copy instead, and only a failure to keep that holds the backup back.
    if (exists(dest) && !isSymlinkAt(dest) && !isRegularFile(dest)) {
      warn(`left ${rel} as it is: it is not a regular file`);
      if (!keepTo(rel, bsrc, `the pre-install original of ${rel}`)) blocked.push(rel);
      continue;
    }
    // #426: whatever is there and not engsys's own output is kept as a copy before the original goes back
    // (round 4: unless it already is the original, as after an earlier uninstall that stopped).
    const isOriginal = (() => { try { return sha256(readText(dest)) === sha256(readText(bsrc)); } catch { return false; } })();
    // #428: a merged settings.local.json can be engsys's output and still hold keys added after install.
    // It counts as engsys's own only while its user part is the original's.
    // #429 review round 5: it is engsys's own only when its user part is the original's and every owned
    // value is either the original's or one engsys chose on its own in the content it last wrote (the raw
    // hash is the lock's). A merge adopts a crossSessionInbound the user set when the config has no
    // explicit inbound, and the lock's hash then covers it, so the hash alone does not vouch. Anything else
    // (a changed owned value, or a key added after install) is the user's, and is kept as a copy first.
    const ownHere = rel === settingsLocalRel
      ? (() => {
        const same = (a, b) => JSON.stringify(sortKeys(a === undefined ? null : a)) === JSON.stringify(sortKeys(b === undefined ? null : b));
        const now = settingsLocalUserPart(dest);
        const was = settingsLocalUserPart(bsrc);
        if (!now || !was || !same(serversSorted(now), serversSorted(was))) return false;
        const curObj = safeJson(readText(dest)) || {};
        const bakObj = safeJson(readText(bsrc)) || {};
        const curSorted = serversSorted(curObj);
        const bakSorted = serversSorted(bakObj);
        if (render.settingsLocalOwnedKeys(ENGSYS_ROOT_DIR).every((key) => same(curSorted[key], bakSorted[key]))) return true;
        const recorded = trusted.generatedHashes[rel];
        if (!recorded || sha256(readText(dest)) !== recorded) return false;
        const msg = messagingInboundOf(into, opts.config);
        // #429 review round 6: or the original's own value, which the restore brings back anyway.
        const inboundOk = !('crossSessionInbound' in curObj) ||
          Boolean(msg && msg.configured && curObj.crossSessionInbound === msg.inbound) ||
          ('crossSessionInbound' in bakObj && same(curObj.crossSessionInbound, bakObj.crossSessionInbound));
        const allowedServers = new Set([...(trusted.mcpServers || []),
          ...(Array.isArray(bakObj.enabledMcpjsonServers) ? bakObj.enabledMcpjsonServers : [])]);
        const serversOk = !('enabledMcpjsonServers' in curObj) ||
          (Array.isArray(curObj.enabledMcpjsonServers) && curObj.enabledMcpjsonServers.every((n) => allowedServers.has(n)));
        return inboundOk && serversOk;
      })()
      : own(rel, dest);
    if (exists(dest) && !ownHere && !isOriginal && !keepTo(rel, dest) && !isSymlinkAt(dest)) {
      // #426 round 4: what is there could not be kept, so it stays, and so does its original's backup.
      warn(`left ${rel} as it is: engsys could not keep a copy of it`);
      blocked.push(rel);
      continue;
    }
    if (!dryRun) { ensureDir(path.dirname(dest)); copyToDest(bsrc, dest); }
    restored.push(rel);
  }
  // #406 review (M1): put back each symlink the install wrote through (the landing is restored above,
  // or removed here when the install created it).
  // N1: only for a path this install wrote (in the lock); one bad entry never stops the rest (F6).
  for (const [rel, entry] of liveLinks) {
    try {
      const mayReplace = (landingAbs) => {
        if (!own(entry.landing, landingAbs) && !contentVouched(into, trusted, rel, landingAbs) &&
          !keepTo(entry.landing, landingAbs) && !isSymlinkAt(landingAbs)) {
          // round 4: the landing stays, and (round 5) when it is a regular file so does its original's backup
          if (isPlainFile(landingAbs)) blocked.push(entry.landing);
          return false;
        }
        return true;
      };
      // #426 review (I1): a backup goes back only for a landing with a trusted restore entry.
      const dirs = restoreSet.has(entry.landing) ? [path.join(activeBackupAbs, 'files'), path.join(otherBackupAbs, 'files')] : [];
      if (restoreLink(into, rel, entry, dirs, dryRun, warn, mayReplace)) restored.push(rel);
    } catch { /* leave this path as it is; the rest of the rollback goes on */ }
  }
  // #426: copies the install kept of edited files outlive the backup: they move to .engsys-kept/.
  if (!dryRun) {
    for (const backup of [activeBackupAbs, otherBackupAbs]) {
      const kd = path.join(backup, 'kept');
      if (!exists(kd)) continue;
      for (const f of walk(kd)) {
        const rel = relPath(kd, f).replace(/\.\d+$/, '');
        if (!keepTo(rel, f) && isPlainFile(f)) blocked.push(relPath(into, f));
      }
    }
  }
  // #426 round 4 (I1): a backup is deleted only once every copy meant to replace it succeeded. Otherwise
  // the lock and the backup stay, and the run fails, naming what it left.
  // Each path once: a write failure already names its path (with the cause), so a blocked entry for the
  // same path is not listed again.
  const failedRels = new Set(writeFailures.map((w) => w.replace(/ \([^)]*\)$/, '')));
  const held = [...new Set([...writeFailures, ...blocked.filter((r) => !failedRels.has(r))])];
  if (held.length) {
    throw new Error(`engsys: uninstall could not keep a copy of ${held.join(', ')}, so it left them as they were and kept the lock and the rollback backup. Fix the cause (for example a read-only or full disk, or an unreadable file) and run uninstall again; it picks up where it stopped.`);
  }
  // Remove engsys bookkeeping (locks + backup dirs + empty harness roots).
  if (!dryRun) {
    const claudeLockPath = path.join(into, '.claude', 'engsys.lock');
    const agyLockPath = path.join(into, '.agents', 'engsys.lock');
    if (exists(claudeLockPath)) removeAndPrune(claudeLockPath, into);
    if (exists(agyLockPath)) removeAndPrune(agyLockPath, into);
    fs.rmSync(path.join(into, BACKUP_DIR), { recursive: true, force: true });
    fs.rmSync(path.join(into, '.agents', '.engsys-backup'), { recursive: true, force: true });
    pruneEmptyDir(path.join(into, '.claude'));
    pruneEmptyDir(path.join(into, '.agents'));
    pruneEmptyDir(path.join(into, '.github', 'copilot'));
    pruneEmptyDir(path.join(into, '.github'));
    pruneEmptyDir(path.join(into, 'docs', 'agent-lessons', 'library'));
    pruneEmptyDir(path.join(into, 'docs', 'agent-lessons'));
    pruneEmptyDir(path.join(into, 'docs'));
  }
  return { into, dryRun, removed, restored, hadManifest, warnings, kept,
    preexisting: detectPreexisting(into, new Set(Object.keys(lock.managed || {}))) };
}

// verify: compare on-disk managed files against the lock's hashes, then run
// the provider doctor (readiness matrix) when a worker layer is installed.
function runVerify(opts) {
  const { into } = opts;
  const lockPath = resolveLockPath(into);
  if (!exists(lockPath)) throw new Error(`No engsys.lock in ${into}/.claude — run install first.`);
  const lock = JSON.parse(readText(lockPath));
  const missing = [], modified = [];
  for (const [rel, hash] of Object.entries(lock.managed || {})) {
    const abs = path.join(into, rel);
    if (!exists(abs)) { missing.push(rel); continue; }
    if (sha256(readText(abs)) !== hash) modified.push(rel);
  }
  return {
    lock, missing, modified, ok: !missing.length && !modified.length,
    doctor: opts.skipDoctor ? null : runDoctor(into),
  };
}

// Provider doctor: each enabled adapter's --check, as a readiness matrix.
// Informational — readiness is environmental (a missing binary on CI is not
// drift), so it never changes verify's exit code; it changes what the operator
// knows before the next dispatch degrades into a loud exit 2.
function runDoctor(into) {
  const claudeProviders = path.join(into, '.claude', 'scripts', 'providers.json');
  const agyProviders = path.join(into, '.agents', 'scripts', 'providers.json');
  const providersPath = exists(claudeProviders) ? claudeProviders : (exists(agyProviders) ? agyProviders : null);
  if (!providersPath) return null;
  const providers = safeJson(readText(providersPath));
  if (!providers || !providers.workers) return null;
  const { spawnSync } = require('child_process');
  const scriptsRoot = path.dirname(providersPath);
  const runner = path.join(scriptsRoot, 'worker-run.mjs');
  const matrix = [];
  for (const name of Object.keys(providers.workers)) {
    const r = spawnSync('node', [runner, '--check', '--provider', name], {
      // 90s outer budget: must exceed the slowest adapter probe (grok's 60s
      // cold-start allowance) or the doctor kills a check its adapter would
      // have passed and misreports the environment.
      cwd: into, encoding: 'utf8', timeout: 90000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    const detail = (out.match(/(?:READY|NOT READY) — (.*)$/m) || [])[1] || out.split('\n')[0] || '(no output)';
    matrix.push({ provider: name, ready: r.status === 0, detail });
  }
  return matrix;
}

// enable-providers: append a providers: block to the project config, then
// re-render. The one-command path onto the worker layer for existing installs —
// the alternative (hand-edit yaml, remember the block shape, run update, find
// the naturalize step) is exactly the plumbing-by-prose this installer exists
// to remove.
function runEnableProviders(opts) {
  const { engsysRoot, into, dryRun, providers } = opts;
  // #416 review (I1): the same guards as install, on the read side and the write side.
  assertBookkeepingDirsNotSymlinks(into);
  const configPath = resolveConfigPath(into, opts.config);
  const cfg = projectConfig(into, configPath);
  const text = readText(configPath);
  // Never merge into an existing block: a deterministic append is verifiable,
  // a yaml surgery on user-owned formatting is not. Editing is the user's.
  if (/^providers\s*:/m.test(text)) {
    throw new Error(`${relPath(into, configPath)} already has a providers: block — edit it directly, then run update.`);
  }
  const block = render.providersBlock(providers);
  if (!dryRun) {
    const configDest = cfg.inProject ? writeDest(into, configPath) : configPath;
    const lockPath = resolveLockPath(into);
    // A config outside the project is not a project file, so it is not snapshotted for rollback.
    // #536: nor is one engsys made (see configFromTemplate), and an existing restore entry for the
    // config, in either backup, is never refilled or replaced: the first snapshot stays the only one.
    // The backup destinations are checked either way, so a refusal comes before the config is touched.
    if (cfg.inProject && exists(lockPath)) {
      const backupRel = resolveBackupRel(into);
      const backupAbs = path.join(into, backupRel);
      const otherAbs = path.join(into, backupRel === BACKUP_DIR ? '.agents/.engsys-backup' : BACKUP_DIR);
      const manifestDest = writeDest(into, path.join(backupAbs, 'manifest.json'));
      const manifest = readBackupManifest(backupAbs) || { engsysVersion: ENGSYS_VERSION, createdAt: nowIso(), restore: [] };
      // #536 review: the other manifest is read only from inside the project, as the active one is.
      const otherManifestPath = path.join(otherAbs, 'manifest.json');
      const otherWhy = exists(otherManifestPath) ? readRefusal(into, otherManifestPath) : null;
      if (otherWhy) throw new Error(`engsys: refusing to read ${otherWhy}. Nothing was changed.`);
      const other = readBackupManifest(otherAbs);
      const relCfg = relPath(into, configPath);
      const bdest = writeDest(into, path.join(backupAbs, 'files', relCfg));
      if (!configFromTemplate(text) && !manifest.restore.includes(relCfg) && !(other && other.restore.includes(relCfg))) {
        ensureDir(path.dirname(bdest));
        copyToDest(configDest, bdest);
        manifest.restore.push(relCfg);
        writeFresh(manifestDest, JSON.stringify(manifest, null, 2) + '\n');
      }
    }
    if (cfg.inProject) writeFresh(configDest, text.replace(/\n*$/, '\n') + block);
    else writeText(configPath, text.replace(/\n*$/, '\n') + block);
  }
  const result = dryRun
    ? null
    : runInstall({ engsysRoot, into, config: opts.config, dryRun: false, mode: 'update' });
  return { configPath, block, providers, result };
}

// ---------------------------------------------------------------------------
// fleet init — scaffold a new fleet instance repo from core/fleet/scaffold/.
//
// Templates use {{NAME}} tokens (the fleet kit's own __NAME__ tokens pass through
// untouched: they are rendered on the fleet host at launch time) and line-level
// conditionals — a line holding only {{#if flag}} / {{#unless flag}} opens a block,
// {{/if}} closes it. Flags: github_app, azure, marketplace, resource_broker, fleet.
// ---------------------------------------------------------------------------
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
// Same rule as core/fleet/lib/federation.mjs and fleet-env.sh.
const FLEET_ID_RE = /^[a-z][a-z0-9-]{1,20}$/;

function scaffoldRender(text, vars, flags, name) {
  const out = [];
  const stack = []; // one boolean per open block: is this block emitting?
  for (const line of text.split('\n')) {
    const open = line.match(/^\s*\{\{#(if|unless) (\w+)\}\}\s*$/);
    if (open) {
      if (!(open[2] in flags)) throw new Error(`${name}: unknown flag '${open[2]}'`);
      stack.push(open[1] === 'if' ? flags[open[2]] : !flags[open[2]]);
      continue;
    }
    if (/^\s*\{\{\/(if|unless)\}\}\s*$/.test(line)) {
      if (!stack.length) throw new Error(`${name}: unbalanced {{/if}}`);
      stack.pop();
      continue;
    }
    if (stack.every(Boolean)) out.push(line);
  }
  if (stack.length) throw new Error(`${name}: unclosed {{#if}} block`);
  const rendered = out.join('\n').replace(/\{\{([A-Z][A-Z0-9_]*)\}\}/g, (_, key) => {
    if (!(key in vars)) throw new Error(`${name}: unknown placeholder {{${key}}}`);
    return vars[key];
  });
  if (rendered.includes('{{')) throw new Error(`${name}: unrendered {{…}} token left over`);
  return rendered;
}

function fleetInitVars(opts) {
  const need = (v, flag) => { if (!v) throw new Error(`${flag} is required`); return v; };
  const org = need(opts.org, '--org');
  const namespace = need(opts.namespace, '--namespace');
  const pinRepo = need(opts.pinRepo, '--pin-repo');
  const pinDir = need(opts.pinDir, '--pin-dir');
  const marketplace = opts.instanceMarketplace || '';
  const identity = opts.identity || 'none';
  const cloud = opts.cloud || 'none';
  const rawHarness = opts.harness ? String(opts.harness).trim().toLowerCase() : 'claude';
  const harness = rawHarness === 'agy' ? 'antigravity' : rawHarness;
  if (!['claude', 'copilot', 'antigravity'].includes(harness)) {
    throw new Error(`--harness must be claude, copilot, or antigravity: ${opts.harness}`);
  }
  if (!SLUG_RE.test(org)) throw new Error(`--org must be a lowercase slug (letters, digits, hyphens): ${org}`);
  if (!SLUG_RE.test(namespace)) throw new Error(`--namespace must be a lowercase slug (letters, digits, hyphens): ${namespace}`);
  if (!REPO_RE.test(pinRepo)) throw new Error(`--pin-repo must be owner/name: ${pinRepo}`);
  if (marketplace && !SLUG_RE.test(marketplace)) throw new Error(`--instance-marketplace must be a lowercase slug: ${marketplace}`);
  if (!['github-app', 'none'].includes(identity)) throw new Error(`--identity must be github-app or none: ${identity}`);
  if (!['azure', 'none'].includes(cloud)) throw new Error(`--cloud must be azure or none: ${cloud}`);
  if (opts.fleet !== undefined && !FLEET_ID_RE.test(opts.fleet || '')) {
    throw new Error(`--fleet must be 2-21 characters: a lowercase letter, then lowercase letters, digits or hyphens: ${opts.fleet}`);
  }
  const fleetId = opts.fleet || '';
  const engsysDir = opts.engsysDir || '~/git/engsys';
  const paths = { '--pin-dir': pinDir, '--engsys-dir': engsysDir };
  if (opts.worktreesDir) paths['--worktrees-dir'] = opts.worktreesDir;
  for (const [flag, p] of Object.entries(paths)) {
    if (!/^(\/|~)/.test(p)) throw new Error(`${flag} must be an absolute path or start with ~: ${p}`);
    if (/[\s|#]/.test(p)) throw new Error(`${flag} must not contain whitespace, '|' or '#' (the fleet kit splits commands on them): ${p}`);
  }
  const parent = path.posix.dirname(pinDir);
  const worktreesDir = opts.worktreesDir || `${['.', '~'].includes(parent) ? '~' : parent}/worktrees`;
  const [owner, repo] = pinRepo.split('/');
  const configDirRel = `${marketplace ? 'plugin' : 'fleet'}/repos/${owner}/${repo}`;
  const vars = {
    ORG: org,
    NAMESPACE: namespace,
    PIN_REPO: pinRepo,
    PIN_DIR: pinDir,
    ENGSYS_DIR: engsysDir,
    WORKTREES_DIR: worktreesDir,
    INSTANCE_MARKETPLACE: marketplace,
    HARNESS: harness,
    GH_APP_ENV: identity === 'github-app' ? `~/.config/${org}/gh-app.env` : '',
    AZURE_SP_ENV: cloud === 'azure' ? `~/.config/${org}/azure-sp.env` : '',
    // With an instance plugin the SessionStart hook injects the config dir; without one the
    // roster passes it to the monsters in their prompt.
    CONFIG_DIR_ARG: marketplace ? '' : ` fleet config dir: __FLEET_REPO__/${configDirRel}`,
    TODAY: new Date().toISOString().slice(0, 10),
    FLEET_ID: fleetId,
    PIN_OWNER: pinRepo.split('/')[0],
    // fleet.conf's Antigravity model ids, from the one tier map (engsys#486).
    AGY_JUDGEMENT_MODEL: render.ANTIGRAVITY_MODELS.judgement,
    AGY_EXECUTION_MODEL: render.ANTIGRAVITY_MODELS.execution,
    AGY_ESCALATION_MODEL: render.ANTIGRAVITY_MODELS.escalation,
    AGY_FAST_MODEL: render.ANTIGRAVITY_MODELS.fast,
  };
  const resourceBroker = !!opts.resourceBroker;
  const flags = {
    github_app: identity === 'github-app',
    azure: cloud === 'azure',
    marketplace: !!marketplace,
    resource_broker: resourceBroker,
    fleet: !!fleetId,
    harness_claude: harness === 'claude',
    harness_copilot: harness === 'copilot',
    harness_antigravity: harness === 'antigravity',
  };
  return { vars, flags, org, namespace, pinRepo, marketplace, identity, cloud, harness, engsysDir, configDirRel, resourceBroker, fleetId };
}

// The monster configs start life as the skills' own config.example.yml, with this instance's repo
// and session namespace filled in.
function monsterConfig(engsysRoot, skill, v) {
  const src = path.join(engsysRoot, 'core', 'skills', skill, 'config.example.yml');
  if (!exists(src)) throw new Error(`monster config example not found: ${src}`);
  return readText(src)
    .replace(/^repo: owner\/name/m, () => `repo: ${v.pinRepo}`)
    .replace(/<ns>/g, () => v.namespace);
}

// The optional resource broker: its config example names the pool file acme-pool.json; the scaffold
// writes the example pool file under this instance's namespace, with a name and bookkeeper owner that
// satisfy the owner fence the config sets (`^<ns>-...$`). The slot table is the example's; the
// operator edits it to describe the host's real resources.
function brokerPoolFile(v) { return `${v.namespace}-pool.json`; }

function brokerFiles(engsysRoot, v) {
  const cfg = monsterConfig(engsysRoot, 'resource-broker', v).replace(/^(\s*pool_file:\s*)acme-pool\.json/m, (_, k) => `${k}${brokerPoolFile(v)}`);
  const poolSrc = path.join(engsysRoot, 'core', 'skills', 'resource-broker', 'acme-pool.json');
  if (!exists(poolSrc)) throw new Error(`example pool file not found: ${poolSrc}`);
  const pool = readText(poolSrc)
    .replace('"name": "acme-pool"', () => `"name": "${v.namespace}-pool"`)
    .replace('"bookkeeper": "acme-broker"', () => `"bookkeeper": "${v.namespace}-broker"`);
  return [['resource-broker.yml', cfg], [brokerPoolFile(v), pool]];
}

function runFleetInit(opts) {
  const { engsysRoot, into } = opts;
  const v = fleetInitVars(opts);
  const scaffold = path.join(engsysRoot, 'core', 'fleet', 'scaffold');
  if (!exists(scaffold)) throw new Error(`scaffold not found: ${scaffold}`);
  const read = (rel) => readText(path.join(scaffold, rel));

  // [dest, content, executable]
  const files = [];
  const add = (dest, rel, exec) => files.push([dest, scaffoldRender(read(rel), v.vars, v.flags, rel), !!exec]);
  add('fleet/fleet.conf', 'fleet/fleet.conf');
  add('fleet/roster.tmpl', 'fleet/roster.tmpl');
  add('fleet/env/session.env.tmpl', 'fleet/env/session.env.tmpl');
  add('fleet/env/security.env.tmpl', 'fleet/env/security.env.tmpl');
  add('fleet/supervisor.conf.tmpl', 'fleet/supervisor.conf.tmpl');
  add('scripts/fleet', 'scripts/fleet', true);
  add('.gitignore', '_gitignore');
  add('README.md', 'README.md');
  add('docs/TRANSITION.md', 'docs/TRANSITION.md');
  if (v.fleetId) add('federation.yml', 'federation.yml');
  if (v.cloud === 'azure') add('jobs/launchd/az-sp-login.plist.tmpl', 'jobs/launchd/az-sp-login.plist.tmpl');
  const cfgDir = v.configDirRel;
  if (v.marketplace) {
    add('.claude-plugin/marketplace.json', '.claude-plugin/marketplace.json');
    add('plugin/.claude-plugin/plugin.json', 'plugin/.claude-plugin/plugin.json');
    add('plugin/hooks/hooks.json', 'plugin/hooks/hooks.json');
    add('plugin/hooks/fleet-context.sh', 'plugin/hooks/fleet-context.sh', true);
    add('plugin/context/org.md', 'plugin/context/org.md');
    add(`${cfgDir}/context.md`, 'repo/context.md');
  }
  files.push([`${cfgDir}/merge-monster.yml`, monsterConfig(engsysRoot, 'merge-monster', v), false]);
  files.push([`${cfgDir}/maintenance-monster.yml`, monsterConfig(engsysRoot, 'maintenance-monster', v), false]);
  if (v.resourceBroker) {
    for (const [name, content] of brokerFiles(engsysRoot, v)) files.push([`${cfgDir}/${name}`, content, false]);
  }

  const existing = files.map(([rel]) => rel).filter((rel) => exists(path.join(into, rel)));
  if (existing.length && !opts.force) {
    throw new Error(`refusing to overwrite ${existing.length} existing file(s) (use --force):\n  ${existing.join('\n  ')}`);
  }
  if (!opts.dryRun) {
    for (const [rel, content, exec] of files) {
      const abs = path.join(into, rel);
      writeText(abs, content);
      if (exec) fs.chmodSync(abs, 0o755);
    }
  }
  return { into, files: files.map(([rel]) => rel), overwritten: existing, vars: v.vars, ...v };
}

function fleetInitReport(r, args) {
  const V = r.vars;
  const lines = [];
  lines.push(...r.files.map((f) => `  ${r.overwritten.includes(f) ? 'overwrote' : 'wrote    '} ${f}`));
  const engsys = V.ENGSYS_DIR;
  const mkt = r.marketplace;
  lines.push('', 'Next steps:');
  lines.push('  1. Put the instance under version control and push it (the host checks it out at a pinned tag):');
  lines.push(`       cd ${args.into} && git init && git add -A && git commit -m "Initial fleet instance"`);
  lines.push('       git remote add origin <url> && git push -u origin main');
  lines.push('  2. Create the ledgers (labels + a pinned ledger issue per monster; the scripts are idempotent):');
  lines.push(`       ${engsys}/core/skills/merge-monster/scripts/mm-setup.sh --repo ${r.pinRepo}`);
  lines.push(`       ${engsys}/core/skills/maintenance-monster/scripts/mnt-setup.sh --repo ${r.pinRepo}`);
  if (r.resourceBroker) {
    lines.push(`       ${engsys}/core/skills/resource-broker/scripts/broker-setup.sh --repo ${r.pinRepo}`);
  }
  lines.push('     Each prints its ledger issue number. Put it in fleet/supervisor.conf.tmpl (replace the 0 on that');
  lines.push(`     session's line) and in ledger_issue of ${r.configDirRel}/merge-monster.yml, maintenance-monster.yml${r.resourceBroker ? ' and resource-broker.yml' : ''}.`);
  if (r.resourceBroker) {
    lines.push(`     Resource broker: edit ${r.configDirRel}/${brokerPoolFile(r)} (the slot table and the provision / health commands`);
    lines.push(`     that describe the host's real resources; see ${engsys}/core/skills/durable-lease/SKILL.md) and the lease.* and host.*`);
    lines.push('     keys of resource-broker.yml. Every session that takes slots must use that pool file, its store and an owner the fence accepts.');
  }
  if (r.fleetId) {
    lines.push(`     Multi-fleet: put the ledger numbers in federation.yml too (repos.${r.pinRepo}.merge / .maintain ledger:), fill in`);
    lines.push(`     the fleet's TODO fields and operators_team, then check it: scripts/fleet federation validate`);
  }
  lines.push('  3. Set up identity:');
  if (r.identity === 'github-app') {
    lines.push(`       GitHub App: create it and write ${V.GH_APP_ENV} following ${engsys}/core/fleet/identity/README.md`);
    lines.push(`       check it with: bash ${engsys}/core/fleet/identity/gh-app-login.sh ${V.GH_APP_ENV}`);
  } else {
    lines.push('       none: the fleet runs as the host\'s own gh and git login. Set GH_APP_ENV in fleet/fleet.conf later to');
    lines.push(`       adopt a GitHub App (${engsys}/core/fleet/identity/README.md).`);
  }
  if (r.cloud === 'azure') {
    lines.push(`       Azure: write ${V.AZURE_SP_ENV} following ${engsys}/stacks/cloud/azure/fleet/README.md`);
  }
  lines.push(`  4. Pin the plugins in ${r.pinRepo}'s .claude/settings.json (the pins are the single source of truth):`);
  const pins = { engsys: { source: { source: 'github', repo: 'eric-sabe/engsys', ref: `v${ENGSYS_VERSION}` } } };
  const enabled = { 'engsys@engsys': true };
  if (mkt) {
    pins[mkt] = { source: { source: 'github', repo: `${r.org}/<instance-repo>`, ref: 'v0.1.0' } };
    enabled[`${mkt}@${mkt}`] = true;
  }
  const snippet = JSON.stringify({ extraKnownMarketplaces: pins, enabledPlugins: enabled }, null, 2);
  lines.push(...snippet.split('\n').map((l) => `       ${l}`));
  lines.push('     Add the engsys stack plugins your repo uses (engsys-<stack>@engsys) to enabledPlugins too.');
  if (mkt) lines.push('     Tag this repo v0.1.0 and push the tag first; `scripts/fleet pin` cuts later instance releases.');
  lines.push('  5. On the fleet host:');
  lines.push(`       git clone https://github.com/eric-sabe/engsys.git ${engsys}   # if it is not there yet`);
  lines.push(`       cd ${args.into}`);
  lines.push('       scripts/fleet sync           # checkouts and plugins to the pins');
  lines.push('       scripts/fleet launch         # start the sessions in tmux');
  lines.push('       scripts/fleet install-jobs   # the launchd jobs (supervisor' + (r.identity === 'github-app' ? ', identity check' : '') + (r.cloud === 'azure' ? ', Azure login' : '') + ')');
  lines.push('     Then fill in docs/TRANSITION.md while you still remember who owns what.');
  return lines.join('\n');
}

module.exports = {
  runInstall, runUninstall, runVerify, runEnableProviders, runFleetInit, fleetInitReport, lessonAppliesToPacks, ENGSYS_VERSION,
  configNamedDest, // #363: exported for direct unit testing of the second-line check
  assertGeneratedPath, isManagedPath, // #426: exported for direct unit testing of the path tables
  safeManagedPath, // engsys v2.0.1 (M6): exported for direct unit testing of the path-containment check
  assertBookkeepingDirsNotSymlinks, // engsys v2.0.1 round 2 (Nyx F5): exported for direct unit testing
  configFromTemplate, // #536: exported so the selftest can hold the template's first line to it
};
