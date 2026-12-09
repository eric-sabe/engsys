#!/usr/bin/env node
// contract-check.mjs — pre-PR and pre-merge contract verification gate.
// Validates `<!-- engsys:issue-meta -->`, enforces `touches` globs (with `### Co-commit justification`
// override), resolves `spec_refs` via `spec-slice.mjs`, and verifies `CT-*` Testing Strategy case IDs.
// Design: docs/specs/engsys-sdd-upgrade.md (NA-SDD-4, CT-SDD-03..CT-SDD-07, #147).

import { hermeticGit } from './git-env.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainEntry } from './is-main.mjs';
// The one sensitive-path list (Architecture § 6): bug escalation reads it here and keeps no copy of its own.
import { TRIPWIRE_PROBES, matchTripwires } from './tripwire-paths.mjs';
import {
  isOutcomeFilled,
  parseSpecFrontmatter,
  parseSpecRef,
  sliceSpecText,
  validateSpecFrontmatter,
  validateSpecPath,
} from './spec-slice.mjs';

/**
 * GitHub's own limit on an issue or comment body. `parseIssueMeta` reads no further than this (Architecture § 8, P2
 * review L1): its patterns scan the whole text, and a body of any length would make that cost grow with it.
 */
export const MAX_META_INPUT = 65536;

/**
 * Parse `<!-- engsys:issue-meta ... -->` from an issue body. The input is cut at MAX_META_INPUT characters first, so a
 * block that does not close within them is `unclosed` and a marker beyond them is not seen.
 * Returns `{ present: boolean, valid: boolean, meta: object | null, error: string | null }`.
 */
export function parseIssueMeta(body) {
  const text = String(body ?? '').slice(0, MAX_META_INPUT);
  if (!/<!--\s*engsys:issue-meta\b/.test(text)) {
    return { present: false, valid: true, meta: null, error: null };
  }
  const m = text.match(/<!--\s*engsys:issue-meta\s*\r?\n([\s\S]*?)-->/);
  if (!m) {
    return {
      present: true,
      valid: false,
      meta: null,
      error: 'unclosed <!-- engsys:issue-meta --> comment block',
    };
  }

  const block = m[1];
  const meta = {};
  let activeListKey = null;
  for (const rawLine of block.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (activeListKey && /^\s*-\s+/.test(rawLine)) {
      const item = rawLine
        .replace(/^\s*-\s+/, '')
        .trim()
        .replace(/^["']|["']$/g, '');
      if (item) meta[activeListKey].push(item);
      continue;
    }
    activeListKey = null;
    const kv = trimmed.match(/^([A-Za-z0-9_ -]+?)\s*:\s*(.*)$/);
    if (!kv) {
      return {
        present: true,
        valid: false,
        meta: null,
        error: `malformed line in engsys:issue-meta: "${trimmed}"`,
      };
    }
    const [, rawKey, rawVal] = kv;
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (val === '') {
      meta[key] = [];
      activeListKey = key;
    } else if (val.startsWith('[') || val.endsWith(']')) {
      if (!val.startsWith('[') || !val.endsWith(']')) {
        return {
          present: true,
          valid: false,
          meta: null,
          error: `unbalanced array brackets for key "${key}" in engsys:issue-meta`,
        };
      }
      const inner = val.slice(1, -1).trim();
      meta[key] =
        inner === ''
          ? []
          : inner
              .split(',')
              .map((s) => s.trim().replace(/^["']|["']$/g, ''))
              .filter(Boolean);
    } else if (val === 'true' || val === 'false') {
      meta[key] = val === 'true';
    } else {
      meta[key] = val.replace(/^["']|["']$/g, '');
    }
  }

  if (meta.touches !== undefined && (!Array.isArray(meta.touches) || meta.touches.length === 0)) {
    return {
      present: true,
      valid: false,
      meta: null,
      error: 'engsys:issue-meta `touches` must be a non-empty array of globs',
    };
  }

  return { present: true, valid: true, meta, error: null };
}

/**
 * Check whether a PR body contains a non-empty `### Co-commit justification` section (NA-SDD-4).
 */
export function hasCoCommitJustification(prBody) {
  const text = String(prBody ?? '');
  const m = text.match(/^#{2,4}\s+Co-commit\s+justification\s*$/im);
  if (!m) return false;
  const after = text.slice(m.index + m[0].length);
  const nextHeading = after.search(/^#{1,4}\s+/m);
  const sectionBody = (nextHeading === -1 ? after : after.slice(0, nextHeading)).trim();
  return sectionBody.length > 0;
}

/**
 * Match a repo-relative file path against a list of `touches` globs.
 */
export function matchesTouchesGlobs(filePath, globs = []) {
  const normFile = String(filePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  for (const rawGlob of globs) {
    const g = String(rawGlob ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!g) continue;
    if (g === normFile) return true;
    if (typeof path.matchesGlob === 'function' && path.matchesGlob(normFile, g)) {
      return true;
    }
    if (g.endsWith('/**')) {
      const prefix = g.slice(0, -3);
      if (normFile === prefix || normFile.startsWith(prefix + '/')) return true;
    }
    if (g.endsWith('/*')) {
      const prefix = g.slice(0, -2);
      if (normFile.startsWith(prefix + '/') && !normFile.slice(prefix.length + 1).includes('/')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extract `CT-*` Case IDs from markdown tables in a sliced spec section.
 */
export function extractTestingStrategyCaseIds(sectionText) {
  const ids = new Set();
  const text = String(sectionText ?? '');
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    for (const m of line.matchAll(/\b(CT-[A-Z0-9-]+)\b/g)) {
      ids.add(m[1]);
    }
  }
  return [...ids];
}

function collectRepoTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'worktrees') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectRepoTestFiles(full, out);
    } else if (
      /\.(test|spec)\.(mjs|js|cjs|ts|tsx|sh)$/.test(ent.name) ||
      full.includes(`${path.sep}tests${path.sep}`)
    ) {
      out.push(full);
    }
  }
  return out;
}

const MAX_SPEC_BYTES = 4 * 1024 * 1024;

/**
 * What spec an issue needs (Architecture § 6). `none_legacy` is a trusted `schema: 1` issue.
 * In this phase a `schema: 2` bug without refs still answers `none_legacy`; P6 adds the `bug_spec` branch.
 */
export function requiredSpec(meta) {
  if (String(meta?.schema ?? '1') === '1') return 'none_legacy';
  if (meta?.track === 'bug' && !(meta.spec_refs?.length)) return 'none_legacy'; // P6: 'bug_spec'
  return 'spec_refs';
}

/** Exit code of each status that is not a plain failure (Architecture § 6). Everything else is 1. */
export const STATUS_EXIT = Object.freeze({ spec_not_on_base: 5, spec_missing: 7, missing_issue_meta: 9 });

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Lexical checks on a spec path that need no file system: `docs/specs/**.md`, no `.` or `..` segment, no absolute or
 * backslash path. They accept what spec-slice's validateSpecPath accepted before P3, so a schema 1 ref behaves as it
 * did (Architecture § 6 "Versioning"): an empty segment after the `docs/specs/` prefix (`docs/specs//x.md`) is
 * allowed, as there, and the path is returned with repeated slashes collapsed, so the git source, the fs source
 * and the implicit-touch match all see the one file it names.
 */
function lexicalSpecPath(specPath) {
  const raw = String(specPath ?? '').trim();
  if (!raw) throw coded('invalid_spec_path', 'spec path must not be empty');
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) throw coded('invalid_spec_path', `absolute or backslash path rejected: ${raw}`);
  if (raw.split('/').some((s) => s === '..' || s === '.')) throw coded('invalid_spec_path', `path traversal rejected: ${raw}`);
  if (!raw.startsWith('docs/specs/') || !raw.endsWith('.md')) throw coded('invalid_spec_path', `spec path must reside under docs/specs/*.md: ${raw}`);
  return raw.replace(/\/{2,}/g, '/');
}

/**
 * A default-branch name safe to put in a ref: no leading `-`, no `..`, no `//`, no `@{`, no trailing `/` or `.`, and
 * no `HEAD` segment (refs/remotes/origin/HEAD is the clone's own symref). start-gate.mjs uses the same rule.
 */
export const DEFAULT_BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*[/.]$)(?!(?:.*\/)?HEAD(?:\/|$))[A-Za-z0-9._/-]{1,200}$/;

/**
 * Why a `base` record from an --issue-json file cannot be used in `root`, or null when it can (review round 3, N5).
 * The record is a file anyone with the worktree can write, so it must name what the clone itself says: a safe branch
 * name, a plain (not symbolic) refs/remotes/origin/<branch> whose commit is `sha`, and, at the pr phase, not the
 * checked-out HEAD (a base equal to HEAD empties the diff and reads the specs from the PR's own edit).
 */
export function recordedBaseProblem(root, { default_branch: branch, sha }, { phase = 'pr' } = {}) {
  if (!DEFAULT_BRANCH_RE.test(String(branch ?? ''))) return `its default_branch ${JSON.stringify(String(branch ?? '').slice(0, 80))} is not a usable branch name`;
  const ref = `refs/remotes/origin/${branch}`;
  try {
    hermeticGit(root, ['symbolic-ref', '-q', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE });
    return `${ref} is a symbolic ref`;
  } catch {
    // not symbolic: as it must be
  }
  let tip;
  let head;
  try {
    tip = hermeticGit(root, ['show-ref', '--verify', '--hash', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
    head = hermeticGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
  } catch {
    return `${ref} or HEAD cannot be read in ${root}`;
  }
  if (tip !== sha) return `its sha ${sha.slice(0, 12)} is not ${ref} (${tip.slice(0, 12)})`;
  // At the start phase HEAD is the default branch's tip by design; at the pr phase it would empty the diff.
  if (phase === 'pr' && head === sha) return `its sha ${sha.slice(0, 12)} is the checked-out HEAD`;
  return null;
}

/** A full commit SHA (SHA-1 or SHA-256). */
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** git reads that must never follow `refs/replace/*` (a replace ref would swap the object a SHA names). */
const NO_REPLACE = Object.freeze({ GIT_NO_REPLACE_OBJECTS: '1' });

/**
 * Why `ref` is not acceptable as a base, or null when it is. A base is a full commit SHA or a fully qualified
 * `refs/...` name, never a short name: `origin/main` resolves through git's DWIM order, so a tag, a local branch,
 * a `$GIT_DIR/origin/main` file or `refs/origin/main` named the same would stand in for the remote-tracking ref.
 * Checked before any git call. Pure.
 */
export function baseRefProblem(ref) {
  const r = String(ref ?? '');
  if (!r) return 'it is empty';
  if (r.startsWith('-')) return 'it starts with "-"';
  if (/[\s\u0000-\u001f\u007f]/.test(r)) return 'it contains whitespace or a control character';
  if (r.includes('..')) return 'it contains ".."';
  if (r.includes(':')) return 'it contains ":"';
  if (FULL_SHA_RE.test(r)) return null;
  if (/^refs\/[A-Za-z0-9._/-]+$/.test(r) && !r.includes('//') && !/[/.]$/.test(r) && !/(^|\/)\./.test(r) && !/\.lock(\/|$)/.test(r)) return null;
  return 'it is not a full commit SHA or a fully qualified refs/... name (pass refs/remotes/origin/<default>, not origin/<default>)';
}

/** Resolve an accepted base (or `HEAD`) to the tree it names, ignoring replace refs. Throws spec_source_error. */
function resolveTree(root, ref) {
  try {
    let commitish = ref;
    // A full ref name is looked up exactly (show-ref --verify does no DWIM), never through rev-parse's search order.
    if (ref.startsWith('refs/')) commitish = hermeticGit(root, ['show-ref', '--verify', '--hash', ref], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
    const tree = hermeticGit(root, ['rev-parse', '--verify', '--quiet', `${commitish}^{tree}`], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE }).trim();
    if (!FULL_SHA_RE.test(tree)) throw new Error(`no tree for ${ref}`);
    return tree;
  } catch (e) {
    throw coded('spec_source_error', `cannot read ${ref} in ${root}: ${String(e?.stderr || e?.message || e).trim().split('\n')[0]}`);
  }
}

/**
 * Read a spec's text from a SpecSource: `{kind:'fs',root}`, `{kind:'git',root,ref}` or `{kind:'snapshot',files}`.
 * A git `ref` is a full commit SHA, a fully qualified `refs/...` name or `HEAD`; it is resolved once to a tree SHA
 * with replace refs off, and the blob is read by its own SHA.
 * Throws an error whose `code` is `invalid_spec_path`, `spec_not_on_base` or `spec_source_error`.
 */
export function readSpec(source, specPath) {
  const p = lexicalSpecPath(specPath);
  if (source.kind === 'snapshot') {
    const files = source.files ?? {};
    if (!Object.hasOwn(files, p) || typeof files[p] !== 'string') throw coded('spec_not_on_base', `spec is not in the snapshot: ${p}`);
    return files[p];
  }
  if (source.kind === 'git') {
    const { root, ref } = source;
    const problem = ref === 'HEAD' ? null : baseRefProblem(ref);
    if (typeof ref !== 'string' || problem) throw coded('spec_source_error', `invalid base ref ${JSON.stringify(ref)}: ${problem ?? 'not a string'}`);
    const tree = resolveTree(root, ref);
    let entry;
    try {
      entry = hermeticGit(root, ['ls-tree', '-z', tree, '--', p], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE });
    } catch (e) {
      throw coded('spec_source_error', `cannot read ${ref} in ${root}: ${String(e?.stderr || e?.message || e).trim().split('\n')[0]}`);
    }
    const rec = entry.split('\0').filter(Boolean).find((r) => r.slice(r.indexOf('\t') + 1) === p);
    if (!rec) throw coded('spec_not_on_base', `spec is not at ${ref}: ${p}`);
    const [mode, type, blob] = rec.slice(0, rec.indexOf('\t')).split(' ');
    if (mode !== '100644' || type !== 'blob') throw coded('invalid_spec_path', `${p} at ${ref} has mode ${mode}, not a regular file (100644)`);
    try {
      const text = hermeticGit(root, ['cat-file', 'blob', blob], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_SPEC_BYTES * 2, env: NO_REPLACE });
      if (Buffer.byteLength(text) > MAX_SPEC_BYTES) throw coded('spec_source_error', `${p} at ${ref} is larger than ${MAX_SPEC_BYTES} bytes`);
      return text;
    } catch (e) {
      if (e?.code === 'spec_source_error') throw e;
      throw coded('spec_source_error', `cannot read ${ref}:${p}: ${String(e?.message || e).split('\n')[0]}`);
    }
  }
  // fs: the working tree, with the symlink-escape checks of spec-slice.
  const abs = validateSpecPath(p, source.root);
  if (!fs.existsSync(abs)) throw coded('spec_not_on_base', `spec file does not exist: ${p}`);
  return fs.readFileSync(abs, 'utf8');
}

/**
 * Check one `--issue-json` document's `contract` object. → { contract } | { error }.
 * contract-check never resolves trust itself; a file without a well-formed `contract` is unusable.
 */
export function readIssueContract(doc) {
  const c = doc?.contract;
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!plain(c)) return { error: 'no `contract` object (run issue-contract.mjs fetch)' };
  if (c.meta !== null && !plain(c.meta)) return { error: '`contract.meta` must be an object or null' };
  if (!Array.isArray(c.ignored)) return { error: '`contract.ignored` must be an array' };
  if (!plain(c.restrict)) return { error: '`contract.restrict` must be an object' };
  if (c.metaSource !== null && c.metaSource !== 'body' && c.metaSource !== 'comment') return { error: '`contract.metaSource` must be body, comment or null' };
  if (c.meta) {
    for (const k of ['spec_refs', 'touches']) {
      if (c.meta[k] !== undefined && (!Array.isArray(c.meta[k]) || c.meta[k].some((x) => typeof x !== 'string'))) {
        return { error: `\`contract.meta.${k}\` must be an array of strings` };
      }
    }
  }
  return { contract: c };
}

const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const COMMENT_OPEN_LINE_RE = /^ {0,3}<!--/;

/**
 * A spec's text with what a closeout may change taken out: the frontmatter keys `status` and `updated`, and the body of
 * the `## Outcome` section (Architecture § 8, "Implicit touches"). Two versions of a spec that give the same view differ
 * only in that closeout. The view compares what consumers parse as well as the lines (engsys#331 review, Nyx F2, F4):
 * - a `status` or `updated` line is dropped only when it is a plain one-line value: the only line of its key, with a
 *   value, and not followed by an indented line or a list item (otherwise it changes how the next lines parse: it ends a
 *   block list, or takes its items), so any other such line stays and is compared;
 * - the parsed frontmatter (spec-slice's `parseSpecFrontmatter`, `status` and `updated` deleted) and its warnings are
 *   part of the view, so a line that makes an anchor or an owner disappear from the parse is a difference;
 * - the Outcome section is found as `isOutcomeFilled` finds it (the first `## Outcome` that is real Markdown structure:
 *   not in a fenced block, not in an HTML comment) and ends at the next heading of level 1 or 2 as spec-slice reads one
 *   (any whitespace after the `#`s, fences not skipped, so a heading cannot hide from the view and still be sliced).
 *   Headings inside it stay in the view, so a new subsection is a difference; everything after it is compared, and so a
 *   second `## Outcome` is a difference too. The heading itself stays, so a moved Outcome section is a difference.
 * Pure.
 */
export function specEditView(text) {
  const src = String(text ?? '');
  const lines = src.split('\n');
  const out = [];
  let i = 0;
  if (/^---\r?$/.test(lines[0] ?? '')) {
    let close = -1;
    for (let k = 1; k < lines.length; k++) if (lines[k].startsWith('---')) { close = k; break; }
    if (close > 0) {
      out.push(lines[0]);
      const closeoutKey = (l) => /^(status|updated)\s*:/.exec(l)?.[1] ?? null;
      const count = { status: 0, updated: 0 };
      for (let k = 1; k < close; k++) { const key = closeoutKey(lines[k]); if (key) count[key]++; }
      for (let k = 1; k < close; k++) {
        const l = lines[k];
        const key = closeoutKey(l);
        const droppable = key !== null && count[key] === 1
          && l.slice(l.indexOf(':') + 1).replace(/\s#.*$/, '').trim() !== ''
          && !(k + 1 < close && /^(?:\s|-(?:\s|$))/.test(lines[k + 1]));
        if (!droppable) out.push(l);
      }
      i = close;
    }
  }
  const { frontmatter, warnings } = parseSpecFrontmatter(src);
  const fm = { ...frontmatter };
  delete fm.status;
  delete fm.updated;
  out.push(`<parsed frontmatter ${JSON.stringify(fm)} ${JSON.stringify(warnings.filter((w) => !/^(?:status|updated):/.test(w)))}>`);
  let fence = null;
  let comment = false;
  let done = false;
  const opensFence = (f) => f && !(f[1][0] === '`' && f[2].includes('`'));
  const closesFence = (f, open) => f && f[1][0] === open[0] && f[1].length >= open.length && !f[2].trim();
  for (; i < lines.length; i++) {
    const l = lines[i];
    out.push(l);
    if (done) continue;
    const f = FENCE_LINE_RE.exec(l);
    if (fence) {
      if (closesFence(f, fence)) fence = null;
    } else if (comment) {
      if (l.includes('-->')) comment = false;
    } else if (opensFence(f)) {
      fence = f[1];
    } else if (/^##[ \t]+Outcome[ \t]*\r?$/.test(l)) {
      // the body is dropped up to the next heading of level 1 or 2; headings inside it are kept. A heading is what spec-slice
      // takes for one (`#` to `######` then any JS whitespace, NBSP included), and fences are not skipped here: a heading-looking
      // line inside a fence ends the region early or stays in the view, which can only gate more (engsys#331 verification, N2).
      out.push('<outcome section omitted>');
      let j = i + 1;
      for (; j < lines.length; j++) {
        const h = /^\s{0,3}(#{1,6})(?:\s|$)/.exec(lines[j]);
        if (!h) continue;
        if (h[1].length <= 2) break;
        out.push(lines[j]);
      }
      i = j - 1;
      done = true;
    } else if (COMMENT_OPEN_LINE_RE.test(l)) {
      comment = !l.slice(l.indexOf('<!--') + 4).includes('-->');
    }
  }
  return out.join('\n');
}

/**
 * Verify issue metadata contracts (`touches`, `spec_refs`, and `CT-*` test obligations) against a worktree/PR.
 *
 * Inputs: `issueBodies` (bodies, `schema: 1` trust-blind) and/or `issueContracts` (the `contract` objects of
 * `tmp/issue-<n>.json`; `meta: null` is `missing_issue_meta`). `phase: 'start'` checks spec presence only.
 * `specSource` is the base: spec presence, each cited spec's tier and its `CT-*` ids are read there. It defaults to
 * the working tree under `repoRoot`, where base and head are the same file, so a pr-phase caller that lets the diff
 * edit a cited spec (an implicit touch) must pass a git or snapshot base. `headSource` is where the PR's own
 * version of a spec is read for `spec_not_shipped`: by default `HEAD` of `repoRoot` for a git base, else the working tree.
 * `exitCode` is the CLI exit: the lowest code above 1
 * among the failures that apply, else 1 for any other failure, else 0.
 */
export function verifyContract({
  repoRoot = process.cwd(),
  issueBodies = [],
  issueContracts = [],
  changedFiles = null,
  baseRef = null,
  prBody = '',
  checkTestIds = true,
  phase = 'pr',
  specSource = null,
  headSource = null,
} = {}) {
  const errors = [];
  const warnings = [];
  const codes = new Map(); // status -> exit code, for the failures that carry their own
  const metas = [];
  const source = specSource ?? { kind: 'fs', root: repoRoot };
  const start = phase === 'start';

  const result = (status, extra = {}) => {
    const ok = errors.length === 0;
    const own = [...codes.entries()].sort((a, b) => a[1] - b[1])[0];
    return {
      ok,
      status: ok ? 'ok' : own ? own[0] : status,
      exitCode: ok ? 0 : own ? own[1] : 1,
      phase,
      undeclaredTouches: [],
      implicitTouches: [],
      specEdits: [],
      missingCaseIds: [],
      resolvedSpecSlices: [],
      errors,
      warnings,
      ...extra,
    };
  };
  const fail = (status, message) => {
    errors.push(message);
    if (STATUS_EXIT[status]) codes.set(status, STATUS_EXIT[status]);
  };

  let bodiesWithMeta = 0;
  for (const [idx, body] of issueBodies.entries()) {
    const parsed = parseIssueMeta(body);
    if (!parsed.present) continue;
    if (!parsed.valid) {
      errors.push(`Issue[${idx + 1}]: ${parsed.error}`);
      return result('malformed_issue_meta');
    }
    if (String(parsed.meta.schema ?? '1') !== '1') {
      // Trust cannot be decided from a bare body (Architecture § 6 "Inputs"): only `schema: 1` may use --issue-file.
      errors.push(`Issue[${idx + 1}]: a schema ${String(parsed.meta.schema)} body cannot be checked from --issue-file; pass --issue-json tmp/issue-<n>.json (written by start-gate.mjs / issue-contract.mjs fetch) instead.`);
      return result('issue_json_required');
    }
    bodiesWithMeta += 1;
    metas.push({ label: `Issue[${idx + 1}]`, meta: parsed.meta });
  }
  for (const [idx, c] of issueContracts.entries()) {
    if (c.meta === null) {
      const why = (c.ignored ?? []).map((x) => x?.reason).filter(Boolean);
      fail('missing_issue_meta', `Issue-json[${idx + 1}]: no trusted <!-- engsys:issue-meta --> block${why.length ? ` (ignored: ${why.join(', ')})` : ''}.`);
    } else {
      metas.push({ label: `Issue-json[${idx + 1}]`, meta: c.meta });
    }
  }
  if (bodiesWithMeta === 0 && issueContracts.length === 0) {
    fail('missing_issue_meta', 'Missing <!-- engsys:issue-meta --> block on work item.');
  }

  // What each issue needs.
  const strictRefs = new Set(); // refs a schema-2 issue requires
  const implicitTouches = []; // exact spec paths cited by schema-2 issues (Architecture § 6)
  const allRefs = new Set();
  for (const { label, meta } of metas) {
    const req = requiredSpec(meta);
    const refs = Array.isArray(meta.spec_refs) ? meta.spec_refs : [];
    if (req === 'none_legacy') {
      if (String(meta.schema ?? '1') === '1' && !warnings.includes('legacy_meta')) warnings.push('legacy_meta');
      // A trusted schema 2 bug with no spec_refs needs no spec until P6 adds the bug-spec rule; say so (review F5).
      else if (String(meta.schema) !== '1' && !warnings.includes('bug_spec_deferred')) warnings.push('bug_spec_deferred');
    } else if (req === 'spec_refs') {
      if (refs.length === 0) fail('spec_missing', `${label}: schema 2 issue declares no spec_refs.`);
      for (const r of refs) {
        strictRefs.add(r);
        try {
          const sp = lexicalSpecPath(parseSpecRef(r).specPath);
          if (!implicitTouches.includes(sp)) implicitTouches.push(sp);
        } catch {
          // a bad path is reported as invalid_spec_path when the ref is resolved below
        }
      }
    }
    if (!start) for (const r of refs) allRefs.add(r);
    else if (req === 'spec_refs') for (const r of refs) allRefs.add(r);
  }

  const allTouches = [...new Set(metas.flatMap(({ meta }) => (Array.isArray(meta.touches) ? meta.touches : [])))];

  let files = [];
  let undeclaredTouches = [];
  let coCommitAllowed = false;
  if (!start) {
    files = changedFiles;
    if (!Array.isArray(files) && baseRefProblem(baseRef)) {
      // Never hand git an option-like or short ref: `--output=<path>` would write a file, a short name can be shadowed.
      errors.push(`invalid base ref ${JSON.stringify(String(baseRef).slice(0, 120))}: ${baseRefProblem(baseRef)}`);
      files = [];
    } else if (!Array.isArray(files)) {
      try {
        const raw = hermeticGit(repoRoot, ['diff', '--name-only', `${baseRef}...HEAD`], { stdio: ['ignore', 'pipe', 'pipe'], env: NO_REPLACE });
        files = raw
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
      } catch (e) {
        errors.push(`could not diff ${baseRef}...HEAD in ${repoRoot}: ${e?.message || e}`);
        files = [];
      }
    }
    if (allTouches.length > 0) {
      for (const f of files) {
        const norm = String(f).replace(/\\/g, '/').replace(/^\.\//, '');
        if (!matchesTouchesGlobs(f, allTouches) && !implicitTouches.includes(norm)) undeclaredTouches.push(f);
      }
    }
    coCommitAllowed = hasCoCommitJustification(prBody);
    if (undeclaredTouches.length > 0 && !coCommitAllowed) {
      errors.push(
        `Undeclared file touches outside engsys:issue-meta \`touches\` globs: ${undeclaredTouches.join(', ')} (add a ### Co-commit justification section in the PR body if intentional)`,
      );
    } else if (undeclaredTouches.length > 0 && coCommitAllowed) {
      warnings.push(
        `Undeclared file touches permitted via ### Co-commit justification: ${undeclaredTouches.join(', ')}`,
      );
    }
  }

  const resolvedSpecSlices = [];
  const requiredCaseIds = new Set();
  let invalidPath = false;
  // The PR's own side: HEAD for a git base, else the working tree.
  const head = headSource ?? (source.kind === 'git' ? { kind: 'git', root: source.root, ref: 'HEAD' } : { kind: 'fs', root: repoRoot });

  for (const ref of allRefs) {
    try {
      const { specPath, heading } = parseSpecRef(ref);
      // A schema 2 ref is read at the base (its tier and CT-* ids must not come from the PR's own edit). A schema 1
      // ref is resolved from the PR's side, as before P3 (Architecture § 6 "Versioning": a trusted schema 1 issue
      // behaves exactly as before), so a legacy issue citing a spec its own branch adds still passes (review round 2,
      // G2-N1).
      const text = readSpec(start || strictRefs.has(ref) ? source : head, specPath);
      if (start) continue; // presence only
      const sliced = sliceSpecText(text, heading, { specPath });
      resolvedSpecSlices.push(sliced);
      for (const cid of extractTestingStrategyCaseIds(sliced.section)) requiredCaseIds.add(cid);
    } catch (e) {
      if (e?.code === 'spec_not_on_base' && strictRefs.has(ref)) {
        fail('spec_not_on_base', `spec_ref "${ref}": ${e.message}`);
      } else if (e?.code === 'invalid_spec_path') {
        invalidPath = true;
        errors.push(`spec_ref "${ref}" failed validation: ${e.message}`);
      } else {
        errors.push(`spec_ref "${ref}" failed validation: ${e?.message || e}`);
      }
    }
  }

  let specNotShipped = false;
  if (!start) {
    const changed = new Set(files.map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')));
    for (const sp of implicitTouches) {
      let tier;
      try {
        // The tier comes from `source`, the base side. With a git or snapshot source that is the base version, so a
        // diff cannot dodge the rule by editing `tier:` itself; with the fs source base and head are the same working
        // tree, which is why every pr-phase caller passes --spec-source git (or, in worker-run, a git base).
        tier = parseSpecFrontmatter(readSpec(source, sp)).frontmatter.tier;
      } catch {
        continue; // absent or unreadable: reported by the ref loop above
      }
      if (tier !== 'S') continue;
      let why = null;
      if (!changed.has(sp)) {
        why = 'the diff does not change it';
      } else {
        try {
          const { frontmatter, body } = parseSpecFrontmatter(readSpec(head, sp));
          const v = validateSpecFrontmatter(frontmatter);
          if (!v.ok) why = `its frontmatter is invalid (${v.errors[0]})`;
          else if (frontmatter.status !== 'shipped') why = `its status is ${JSON.stringify(frontmatter.status)}, not "shipped"`;
          else if (!isOutcomeFilled(body)) why = 'its ## Outcome section is empty or still the template placeholder';
        } catch (e) {
          why = `its head version cannot be read (${e?.message || e})`;
        }
      }
      if (why) {
        specNotShipped = true;
        errors.push(`spec_not_shipped: ${sp} is tier S, so this PR must set it to status: shipped with a filled ## Outcome; ${why}.`);
      }
    }
  }

  // Spec edits (Architecture § 8, "Implicit touches"): an implicit touch covers a cited spec's closeout only. Any other
  // difference between a cited spec's base and head, and every changed existing spec no issue cites (whatever `touches`
  // says), is listed here, and mm-preflight gates the PR on it. So is a spec the PR adds (engsys#331 review, Nyx F6: merging a spec
  // is approving it, and once on the base a later issue could cite it as approved).
  const specEdits = [];
  if (!start) {
    const citedPaths = new Set();
    for (const r of allRefs) {
      try { citedPaths.add(lexicalSpecPath(parseSpecRef(r).specPath)); } catch { /* reported as invalid_spec_path above */ }
    }
    const seen = new Set();
    for (const f of files) {
      let sp;
      try { sp = lexicalSpecPath(String(f).replace(/\\/g, '/').replace(/^\.\//, '')); } catch { continue; }
      if (seen.has(sp)) continue;
      seen.add(sp);
      let before;
      try {
        before = readSpec(source, sp);
      } catch (e) {
        before = null; // new in this PR (spec_not_on_base), or unreadable: an edit either way
      }
      if (!citedPaths.has(sp) || before === null) { specEdits.push(sp); continue; }
      let after;
      try { after = readSpec(head, sp); } catch { specEdits.push(sp); continue; } // deleted or unreadable
      if (specEditView(before) !== specEditView(after)) specEdits.push(sp);
    }
    specEdits.sort();
  }

  const missingCaseIds = [];
  if (!start && checkTestIds && requiredCaseIds.size > 0) {
    const testFiles = collectRepoTestFiles(repoRoot);
    const combinedTestCorpus = testFiles
      .map((tf) => {
        try {
          return fs.readFileSync(tf, 'utf8');
        } catch {
          return '';
        }
      })
      .join('\n');

    for (const cid of requiredCaseIds) {
      if (!combinedTestCorpus.includes(cid)) missingCaseIds.push(cid);
    }
    if (missingCaseIds.length > 0) {
      errors.push(`Missing Testing Strategy Case IDs in test suite: ${missingCaseIds.join(', ')}`);
    }
  }

  const status =
    undeclaredTouches.length > 0 && !coCommitAllowed
      ? 'undeclared_touches'
      : invalidPath
        ? 'invalid_spec_path'
        : specNotShipped
          ? 'spec_not_shipped'
          : missingCaseIds.length > 0
            ? 'missing_test_case_ids'
            : 'contract_error';

  return result(status, {
    undeclaredTouches,
    implicitTouches: start ? [] : implicitTouches,
    specEdits,
    missingCaseIds,
    resolvedSpecSlices: resolvedSpecSlices.map((s) => ({
      specPath: s.specPath,
      heading: s.heading,
      headingTitle: s.headingTitle,
    })),
  });
}

function usageFail(err, message) {
  err.write(`contract-check: ${message}\n`);
  return 2;
}

export function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr } = {}) {
  let values;
  try {
    // Strict: a mistyped flag (`--spec-sorce git`) must be a usage error, never a silent fall-back to the defaults.
    let tokens;
    ({ values, tokens } = parseArgs({
      args: argv,
      options: {
        'repo-root': { type: 'string', default: '' },
        root: { type: 'string', default: '' },
        'issue-file': { type: 'string', multiple: true, default: [] },
        'issue-json': { type: 'string', multiple: true, default: [] },
        'pr-body-file': { type: 'string', default: '' },
        'changed-files': { type: 'string', default: '' },
        base: { type: 'string' },
        phase: { type: 'string', default: 'pr' },
        'spec-source': { type: 'string', default: '' },
        'spec-snapshot': { type: 'string', default: '' },
        'head-snapshot': { type: 'string', default: '' },
        'changed-files-file': { type: 'string', default: '' },
        'no-test-id-check': { type: 'boolean', default: false },
        // Removed (Architecture § 6): still accepted so an old caller's `--tier S` is ignored (CT-IG-23), never a bypass.
        tier: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
      tokens: true,
    }));
    if (tokens.filter((t) => t.kind === 'option' && t.name === 'phase').length > 1) throw new Error('--phase given more than once');
  } catch (e) {
    return usageFail(err, String(e?.message || e).split('\n')[0]);
  }

  const repoRoot = path.resolve(String(values['repo-root'] || values.root || process.cwd()));
  const phase = String(values.phase);
  if (phase !== 'start' && phase !== 'pr') return usageFail(err, `--phase must be start or pr, got ${JSON.stringify(phase)}`);
  if (values['spec-source'] && !['fs', 'git'].includes(values['spec-source'])) return usageFail(err, `--spec-source must be fs or git, got ${JSON.stringify(values['spec-source'])}`);
  if (values['spec-source'] && values['spec-snapshot']) return usageFail(err, `--spec-snapshot and --spec-source ${values['spec-source']} name two spec sources; pass one`);
  const kind = values['spec-snapshot'] ? 'snapshot' : values['spec-source'] || 'fs';

  // A snapshot file: { "<path>": "<text>", ... } or { "files": { ... } }.
  const readSnapshot = (flag) => {
    const snap = JSON.parse(fs.readFileSync(path.resolve(String(values[flag])), 'utf8'));
    const files = snap && typeof snap.files === 'object' && !Array.isArray(snap.files) ? snap.files : snap;
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('not an object of path -> text');
    return { kind: 'snapshot', files };
  };
  // The PR's own side. A snapshot base has no git or working tree behind it, so at the pr phase the head must be named
  // too: falling back to the working tree would read whatever the caller's cwd holds (Architecture § 8, P3 review).
  let headSnapshot = null;
  if (values['head-snapshot']) {
    if (kind !== 'snapshot') return usageFail(err, '--head-snapshot goes with --spec-snapshot only');
    try { headSnapshot = readSnapshot('head-snapshot'); } catch (e) { return usageFail(err, `--head-snapshot unreadable: ${e?.message || e}`); }
  } else if (kind === 'snapshot' && phase === 'pr') {
    return usageFail(err, '--phase pr with --spec-snapshot needs --head-snapshot: the head is never read from the working tree');
  }
  if (values['changed-files'] && values['changed-files-file']) return usageFail(err, '--changed-files and --changed-files-file name two file lists; pass one');

  let specSource;
  if (kind === 'snapshot') {
    try {
      specSource = readSnapshot('spec-snapshot');
    } catch (e) {
      return usageFail(err, `--spec-snapshot unreadable: ${e?.message || e}`);
    }
  } else if (kind === 'fs') {
    specSource = { kind: 'fs', root: repoRoot };
  }

  const issueBodies = (values['issue-file'] || []).map((f) => fs.readFileSync(path.resolve(f), 'utf8'));
  const issueContracts = [];
  const recordedBases = new Map(); // sha -> the record
  let unrecorded = 0; // --issue-json files that record no base
  for (const f of values['issue-json'] || []) {
    let parsed;
    try {
      const doc = JSON.parse(fs.readFileSync(path.resolve(f), 'utf8'));
      parsed = readIssueContract(doc);
      // The base start-gate resolved (the default branch's commit), recorded beside the contract.
      if (!parsed.error && doc.base !== undefined) {
        const b = doc.base;
        if (!b || typeof b !== 'object' || typeof b.default_branch !== 'string' || !FULL_SHA_RE.test(String(b.sha ?? ''))) parsed = { error: '`base` must be { default_branch, sha } with a full commit SHA (re-run start-gate.mjs)' };
        else recordedBases.set(b.sha, b);
      } else if (!parsed.error) {
        unrecorded += 1;
      }
    } catch (e) {
      parsed = { error: `unreadable: ${e?.message || e}` };
    }
    if (parsed.error) {
      const res = {
        ok: false, status: 'invalid_issue_json', exitCode: 1, phase, undeclaredTouches: [], implicitTouches: [], missingCaseIds: [],
        resolvedSpecSlices: [], errors: [`--issue-json ${f}: ${parsed.error}`], warnings: [],
      };
      out.write(JSON.stringify(res, null, 2) + '\n');
      err.write(`contract-check: ${res.errors[0]}\n`);
      return 1;
    }
    issueContracts.push(parsed.contract);
  }
  // The base: --base, else the one start-gate recorded in the --issue-json files. Never an assumed branch name: the
  // default branch is not always `main` (review round 2, N1). Needed only to read specs from git or to diff.
  const contractError = (message) => {
    const res = {
      ok: false, status: 'contract_error', exitCode: 1, phase, undeclaredTouches: [], implicitTouches: [], missingCaseIds: [],
      resolvedSpecSlices: [], errors: [message], warnings: [],
    };
    out.write(JSON.stringify(res, null, 2) + '\n');
    err.write(`contract-check: ${message}\n`);
    return 1;
  };
  let base = values.base;
  if (base !== undefined) {
    // A full SHA or refs/... name only, checked before any git call.
    const baseProblem = baseRefProblem(base);
    if (baseProblem) return contractError(`--base ${JSON.stringify(String(base).slice(0, 120))} refused: ${baseProblem}`);
  } else if (recordedBases.size && unrecorded) {
    // § 6: every file must record the same base; one that records none is not "the same" (review round 4 F6).
    return contractError(`${unrecorded} of the --issue-json files record no base while the others do; re-run start-gate.mjs for every issue, or pass --base`);
  } else if (recordedBases.size > 1) {
    // The default branch moved between the start-gate runs (review round 3, n1).
    return contractError(`the --issue-json files record ${recordedBases.size} different bases: the default branch moved between the start-gate runs; re-run start-gate.mjs for every issue (or run start-gate.mjs <n>... --repo <owner/name> --phase pr, which checks them in one run)`);
  } else if (recordedBases.size === 1) {
    const [[sha, record]] = [...recordedBases];
    // A base read from a file is checked against the clone before it is used; an explicit --base stays the caller's.
    const problem = recordedBaseProblem(repoRoot, record, { phase });
    if (problem) return contractError(`the base recorded in the --issue-json file cannot be used: ${problem}; re-run start-gate.mjs <n> --repo <owner/name> in this checkout`);
    base = sha;
  }
  const needBase = kind === 'git' || (phase === 'pr' && !values['changed-files'] && !values['changed-files-file']);
  if (needBase && !base) return usageFail(err, 'no base: pass --base <full SHA or refs/remotes/origin/<default>>, or an --issue-json that start-gate.mjs wrote (it records the default branch\'s commit)');
  if (kind === 'git') specSource = { kind: 'git', root: repoRoot, ref: base };

  const prBody = values['pr-body-file']
    ? fs.readFileSync(path.resolve(String(values['pr-body-file'])), 'utf8')
    : '';
  // --changed-files-file: one path per line, read whole. A caller with a long list passes it this way (a single
  // argument is capped, and a comma-joined list cannot carry a path that holds a comma).
  let changedFiles = values['changed-files']
    ? String(values['changed-files'])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
  if (values['changed-files-file']) {
    try {
      changedFiles = fs.readFileSync(path.resolve(String(values['changed-files-file'])), 'utf8').split('\n').filter(Boolean);
    } catch (e) {
      return usageFail(err, `--changed-files-file unreadable: ${e?.message || e}`);
    }
  }

  const res = verifyContract({
    repoRoot,
    issueBodies,
    issueContracts,
    changedFiles,
    baseRef: base ?? null,
    prBody,
    checkTestIds: !values['no-test-id-check'],
    phase,
    specSource,
    headSource: kind === 'git' ? { kind: 'git', root: repoRoot, ref: 'HEAD' } : headSnapshot,
  });

  out.write(JSON.stringify(res, null, 2) + '\n');
  for (const w of res.warnings) err.write(`contract-check: warning: ${w}\n`);
  if (!res.ok) {
    for (const e of res.errors) err.write(`contract-check: ${e}\n`);
  }
  return res.exitCode;
}

if (isMainEntry(import.meta.url)) {
  process.exit(main());
}
