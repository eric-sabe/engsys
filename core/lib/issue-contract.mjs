#!/usr/bin/env node
// issue-contract.mjs — decides whether text on a GitHub issue may steer an implementing agent (NA-IG-7).
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Architecture § 7
// and Security § 1. The issue-meta block (and, from P6, the bug spec) decides `touches`, `track` and the fix,
// so it is instruction-bearing text: only an operator or a registered fleet App may write it, and only such
// identities may have edited it. `authorAssociation` is recorded and never grants trust.
//
// CLI:
//   node issue-contract.mjs fetch <n> [--repo owner/name]
//     Under the fleet `gh` identity ($FLEET_GH, else the identity shim when GH_APP_ENV_FILE is set, else `gh`),
//     reads the issue body, every comment (all pages), each author's login, databaseId and __typename, the full
//     userContentEdits history and the operator team membership, and writes <repo root>/tmp/issue-<n>.json.
//     A failed read marks the affected text unreadable; nothing is dropped silently. Exit 0 when the file is
//     written, 1 when the issue itself could not be read or the file could not be written, 2 on bad arguments.
//
// Public API:
//   fetchIssue({ number, repo?, cwd?, env?, gh? })  -> the document written to tmp/issue-<n>.json
//   loadOperatorConfig({ repo, root, env, api })    -> the operator source (below)
//   authorTrust(author, config, membership)         -> { trusted, reason?, detail? }
//   ISSUE_NUMBER_RE, REPO_RE, APP_SLUG_RE, NEVER_TRUSTED_BOTS
//
// Operator source, in this order (Architecture § 7):
//   1. `operators`, `operators_team`, `trusted_apps` from the repo's Merge Monster config, found the way
//      mm-preflight.sh finds it ($ENGSYS_MM_CONFIG, .claude/merge-monster.yml, the fleet-config-dir copy);
//   2. else .claude/engsys-operators.yml with the same keys;
//   3. else the authenticated `gh` user, by numeric id, is the sole operator (warning `operator_source_default`);
//   4. else fail closed: status `operator_source_unreadable`, and every text is unreadable.
// The operators / operators_team semantics are gate-check's `operatorSource` (team wins; the allowlist matches
// on numeric id). Fleet App slugs come from the federation registry ($FEDERATION_FILE), loaded lazily because
// federation.mjs is not in the copy-mode lib list.
//
// NA-IG-10: every `gh` and `git` spawn is execFile with an argument array; git gets scrubbedGitEnv(). The issue
// number and repo are validated before any spawn, and nothing from an issue, branch name or config reaches a
// shell string.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ghApiClient, operatorSource, LOGIN_RE } from './gate-check.mjs';
import { scrubbedGitEnv } from './git-env.mjs';
import { isMainEntry } from './is-main.mjs';

const require = createRequire(import.meta.url);
const { parseYaml } = require('./yaml.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The document format written by `fetch`. */
export const DOC_SCHEMA = 'engsys-issue-contract/1';
/** An issue number: digits only, no sign, no leading zero. Checked before any spawn. */
export const ISSUE_NUMBER_RE = /^[1-9][0-9]{0,9}$/;
/** owner/name. */
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** A GitHub App slug (the bot login without `[bot]`). */
export const APP_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62})$/;
/** Bots that are never trusted, whatever the config lists: anything in a repo's workflows can act as them. */
export const NEVER_TRUSTED_BOTS = Object.freeze(new Set(['github-actions', 'dependabot', 'dependabot-preview']));
/** userContentEdits page size. A history longer than one page is never trusted (CT-IG-19). */
export const EDIT_PAGE = 100;
/** Comment pages read before giving up (100 comments each). More is unreadable, never truncated. */
const MAX_COMMENT_PAGES = 50;
const CURSOR_RE = /^[A-Za-z0-9+/=_:.-]{1,300}$/;
/** The tokens that make a text a candidate for carrying a contract. Found case-insensitively. */
export const CONTRACT_TOKENS = Object.freeze(['engsys:issue-meta', 'engsys:bug-spec']);

const ACTOR = '__typename login ...on User{databaseId} ...on Bot{databaseId}';
const EDITS = `userContentEdits(first:${EDIT_PAGE}){totalCount nodes{editedAt editor{${ACTOR}}}}`;
const ISSUE_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){number title url state createdAt body authorAssociation lastEditedAt author{${ACTOR}} ${EDITS}}}}`;
const COMMENTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){comments(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{id databaseId url createdAt body authorAssociation lastEditedAt author{${ACTOR}} ${EDITS}}}}}}`;

const hasOwn = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const errMsg = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 300);

/** True when `text` holds a contract token anywhere (case-insensitive, a plain substring scan). */
export function mayCarryContract(text) {
  const t = typeof text === 'string' ? text.toLowerCase() : '';
  return CONTRACT_TOKENS.some((k) => t.includes(k));
}

// ---------------------------------------------------------------------------------------------
// Spawning (argv only)
// ---------------------------------------------------------------------------------------------

/** The `gh` a kit script must use (fleet-gh.sh fleet_gh_resolve): $FLEET_GH, else the identity shim, else gh. */
export function resolveGh(env = process.env) {
  if (env.FLEET_GH) return env.FLEET_GH;
  if (env.GH_APP_ENV_FILE) {
    for (const c of [env.ENGSYS_DIR && path.join(env.ENGSYS_DIR, 'core', 'fleet', 'identity', 'bin', 'gh'), path.join(HERE, '..', 'fleet', 'identity', 'bin', 'gh')]) {
      try { if (c) { fs.accessSync(c, fs.constants.X_OK); return c; } } catch { /* next */ }
    }
  }
  return 'gh';
}

/** A gh runner for gate-check's ghApiClient: argv only, resolves stdout even on a non-zero exit when there is any. */
export function ghRunner({ bin = 'gh', env = process.env } = {}) {
  return (args, input) => new Promise((resolve, reject) => {
    const child = execFile(bin, args, { env, maxBuffer: 64 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => {
      if (err && !stdout) reject(new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${String(stderr || err.message).trim().split('\n')[0]}`));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

function git(cwd, args, env) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { env: scrubbedGitEnv(env), encoding: 'utf8', timeout: 10000 }, (err, stdout) => {
      if (err) reject(err); else resolve(String(stdout).trim());
    });
  });
}

/** owner/name from a remote URL, or ''. */
export function slugFromRemote(url) {
  const m = /[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  const s = m ? `${m[1]}/${m[2]}` : '';
  return REPO_RE.test(s) ? s : '';
}

// ---------------------------------------------------------------------------------------------
// Operator source
// ---------------------------------------------------------------------------------------------

function unreadableSource(detail, extra = {}) {
  return { status: 'operator_source_unreadable', source: null, files: [], operators: [], operatorsTeam: null, trustedApps: [], fleetApps: [], warnings: [], detail, ...extra };
}

/** The operator keys of one config text: { operators: ['login:id'], operatorsTeam, trustedApps }. Throws on malformed keys. */
export function operatorKeys(text, source) {
  const cfg = parseYaml(String(text ?? ''));
  if (cfg !== null && cfg !== undefined && (typeof cfg !== 'object' || Array.isArray(cfg))) throw new Error(`${source}: not a mapping`);
  const get = (k) => (hasOwn(cfg, k) ? cfg[k] : undefined);
  const team = get('operators_team');
  if (team !== undefined && team !== null && typeof team !== 'string') throw new Error(`${source}: operators_team must be org/team-slug`);
  const ops = get('operators');
  if (ops !== undefined && ops !== null && !Array.isArray(ops) && typeof ops !== 'string') throw new Error(`${source}: operators must be a list of login:id`);
  const apps = get('trusted_apps');
  if (apps !== undefined && apps !== null && !Array.isArray(apps)) throw new Error(`${source}: trusted_apps must be a list of App slugs`);
  const operators = (Array.isArray(ops) ? ops : typeof ops === 'string' ? ops.split(',') : []).map((x) => String(x).trim()).filter(Boolean);
  const operatorsTeam = typeof team === 'string' && team.trim() ? team.trim() : null;
  // gate-check's own validation: a malformed team or entry throws, so a typo never widens or empties the source.
  try { operatorSource({ operatorsTeam, operators }); } catch (e) { throw new Error(`${source}: ${e.message}`); }
  const trustedApps = (apps ?? []).map((a) => String(a ?? '').trim().toLowerCase());
  for (const a of trustedApps) if (!APP_SLUG_RE.test(a)) throw new Error(`${source}: trusted_apps entry ${JSON.stringify(a)} is not an App slug (give it without [bot])`);
  return { operators, operatorsTeam, trustedApps };
}

const sameList = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/** Merge the keys of several configs: a key set (non-empty) in more than one must agree, else throw. */
function mergeKeys(list) {
  const out = { operators: [], operatorsTeam: null, trustedApps: [] };
  const from = {};
  for (const { source, keys } of list) {
    for (const k of ['operators', 'trustedApps']) {
      if (!keys[k].length) continue;
      if (from[k] && !sameList(out[k], keys[k])) throw new Error(`${from[k]} and ${source} set different ${k === 'operators' ? 'operators' : 'trusted_apps'}`);
      if (!from[k]) { out[k] = keys[k]; from[k] = source; }
    }
    if (keys.operatorsTeam) {
      if (from.team && out.operatorsTeam.toLowerCase() !== keys.operatorsTeam.toLowerCase()) throw new Error(`${from.team} and ${source} set different operators_team`);
      if (!from.team) { out.operatorsTeam = keys.operatorsTeam; from.team = source; }
    }
  }
  return out;
}

/**
 * The merge configs mm-preflight.sh reads, in its order: $ENGSYS_MM_CONFIG, <root>/.claude/merge-monster.yml, and
 * the fleet-config-dir copy (mm-config.mjs). mm-config.mjs is not in the copy-mode lib list, so it is imported
 * lazily; without it only the first two are read, exactly as preflight does there. A fleet-managed repo with no
 * readable merge config fails closed, as in preflight. → { configs: [{ source, text }] }; throws when unreadable.
 */
export async function discoverMergeConfigs({ repo, root, env = process.env, importer = (p) => import(p) }) {
  const paths = [];
  if (env.ENGSYS_MM_CONFIG) paths.push(env.ENGSYS_MM_CONFIG);
  const inRepo = path.join(root, '.claude', 'merge-monster.yml');
  if (fs.existsSync(inRepo)) paths.push(inRepo);
  let mc = null;
  try { mc = await importer('./mm-config.mjs'); } catch { mc = null; }
  if (mc && repo) {
    const r = mc.resolve({ slug: repo, configDirs: mc.defaultConfigDirs(env) });
    if (r.missing && !paths.length) throw new Error(`${repo} is fleet-managed (${r.fleetDirs[0]}) but no readable merge-monster.yml was found there or in the repo`);
    paths.push(...r.configs);
  }
  return paths.map((p) => {
    try { return { source: p, text: fs.readFileSync(p, 'utf8') }; } catch (e) { throw new Error(`${p}: ${e.message}`); }
  });
}

/** Enabled fleet App slugs from the federation registry, [] in single-fleet mode, null when it cannot be read. */
async function fleetAppSlugs(env, importer) {
  if (!env.FEDERATION_FILE) return { fleetApps: [] };
  try {
    const fed = await importer('../fleet/lib/federation.mjs');
    const reg = fed.loadFederation(fed.resolveFederationFile(env));
    if (!reg) return { fleetApps: [] };
    const slugs = Object.values(reg.fleets ?? {}).filter((f) => f && f.enabled !== false && typeof f.github_app === 'string').map((f) => f.github_app.toLowerCase());
    return { fleetApps: slugs.filter((s) => APP_SLUG_RE.test(s)) };
  } catch (e) {
    return { fleetApps: null, registryError: `cannot read the fleet registry: ${errMsg(e)}` };
  }
}

/**
 * Resolve who counts as an operator (see the header). `api` is gate-check's ghApiClient shape. Never throws:
 * a source that cannot be read comes back with status `operator_source_unreadable`.
 */
export async function loadOperatorConfig({ repo, root, env = process.env, api, importer = (p) => import(p) }) {
  let configs;
  try { configs = await discoverMergeConfigs({ repo, root, env, importer }); } catch (e) { return unreadableSource(`merge config: ${errMsg(e)}`); }
  let source = null;
  let keys = null;
  const warnings = [];
  try {
    if (configs.length) {
      source = 'merge_monster';
      keys = mergeKeys(configs.map((c) => ({ source: c.source, keys: operatorKeys(c.text, c.source) })));
    } else {
      const ops = path.join(root, '.claude', 'engsys-operators.yml');
      if (fs.existsSync(ops)) {
        source = 'engsys_operators';
        configs = [{ source: ops, text: fs.readFileSync(ops, 'utf8') }];
        keys = operatorKeys(configs[0].text, ops);
      }
    }
  } catch (e) {
    return unreadableSource(`operator config: ${errMsg(e)}`, { files: configs.map((c) => c.source) });
  }
  if (!keys) {
    // Neither file: the authenticated gh user (by numeric id) is the sole operator.
    let user = null;
    try {
      const { status, json } = await api.request('GET', '/user');
      if (status === 200 && json?.type === 'User' && Number.isSafeInteger(json.id) && json.id > 0 && LOGIN_RE.test(String(json.login)) && String(json.login).toLowerCase() !== 'ghost') user = json;
      else return unreadableSource(`no operator config, and GET /user gave HTTP ${status}${json?.type && json.type !== 'User' ? ` (${json.type})` : ''}`);
    } catch (e) {
      return unreadableSource(`no operator config, and the gh user cannot be read: ${errMsg(e)}`);
    }
    source = 'gh_user';
    keys = { operators: [`${user.login}:${user.id}`], operatorsTeam: null, trustedApps: [] };
    warnings.push('operator_source_default');
  }
  if (!keys.operatorsTeam && !keys.operators.length) warnings.push('operator_source_empty');
  for (const a of keys.trustedApps) if (NEVER_TRUSTED_BOTS.has(a)) warnings.push(`trusted_apps_never_trusted:${a}`);
  const apps = await fleetAppSlugs(env, importer);
  return {
    status: 'ok', source, files: configs.map((c) => c.source),
    operators: keys.operators, operatorsTeam: keys.operatorsTeam, trustedApps: keys.trustedApps,
    fleetApps: apps.fleetApps, ...(apps.registryError ? { registryError: apps.registryError } : {}),
    warnings, detail: null,
  };
}

// ---------------------------------------------------------------------------------------------
// Author check (rule 1). The full trust rule builds on it.
// ---------------------------------------------------------------------------------------------

/** gate-check's operatorSource for a config, or null. Throws on a malformed config (the caller fails closed). */
function sourceOf(config) {
  return operatorSource({ operatorsTeam: config?.operatorsTeam ?? null, operators: Array.isArray(config?.operators) ? config.operators : [] });
}

/**
 * Rule 1 (Architecture § 7): may `author` ({ type, login, id }) write instruction-bearing text?
 *   - a User that is an operator under gate-check's source: on the `operators` allowlist by numeric id, or an
 *     active member of `operators_team` (membership read live by `fetch`: login → 'active'|'pending'|'none'|'unreadable');
 *   - a Bot whose login is an enabled fleet App slug in the registry, or listed in `trusted_apps`.
 * github-actions, dependabot, every other bot, deleted (null) authors, `ghost` and any other actor type are not.
 * `authorAssociation` is never consulted. → { trusted: true } | { trusted: false, reason: 'untrusted_author' |
 * 'unreadable', detail }.
 */
export function authorTrust(author, config, membership = {}) {
  const no = (detail) => ({ trusted: false, reason: 'untrusted_author', detail });
  const unread = (detail) => ({ trusted: false, reason: 'unreadable', detail });
  if (!config || config.status !== 'ok') return unread(`operator source unreadable${config?.detail ? `: ${config.detail}` : ''}`);
  if (!author || typeof author !== 'object') return no('deleted or unknown author');
  const login = typeof author.login === 'string' ? author.login : '';
  if (author.type === 'User') {
    if (!LOGIN_RE.test(login) || login.toLowerCase() === 'ghost') return no(`not a usable User login (${JSON.stringify(login.slice(0, 60))})`);
    let source;
    try { source = sourceOf(config); } catch (e) { return unread(`operator source malformed: ${errMsg(e)}`); }
    if (!source) return no('no operators are configured');
    if (source.type === 'list') {
      return Number.isSafeInteger(author.id) && source.ids.includes(author.id) ? { trusted: true } : no(`${login} (id ${author.id ?? 'none'}) is not on the operators allowlist (matched by id)`);
    }
    if (config.team && config.team.readable === false) return unread(`team ${source.team} could not be read${config.team.detail ? `: ${config.team.detail}` : ''}`);
    const key = login.toLowerCase();
    const state = hasOwn(membership, key) ? membership[key] : undefined;
    if (state === 'active') return { trusted: true };
    if (state === undefined || state === 'unreadable') return unread(`membership of ${login} in ${source.team} was not read`);
    return no(`${login} is ${state === 'pending' ? 'a pending, not active, member of' : 'not a member of'} ${source.team}`);
  }
  if (author.type === 'Bot') {
    const slug = login.replace(/\[bot\]$/i, '').toLowerCase();
    if (NEVER_TRUSTED_BOTS.has(slug)) return no(`${slug} is never trusted`);
    if (!APP_SLUG_RE.test(slug)) return no(`not a usable App slug (${JSON.stringify(login.slice(0, 60))})`);
    if (Array.isArray(config.trustedApps) && config.trustedApps.includes(slug)) return { trusted: true };
    if (config.fleetApps === null) return unread(`bot ${slug}: ${config.registryError ?? 'the fleet registry could not be read'}`);
    if (Array.isArray(config.fleetApps) && config.fleetApps.includes(slug)) return { trusted: true };
    return no(`bot ${slug} is neither an enabled fleet App nor in trusted_apps`);
  }
  return no(`actor type ${JSON.stringify(String(author.type ?? 'unknown').slice(0, 40))} is never trusted`);
}

// ---------------------------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------------------------

/** A GraphQL actor → { type, login, id } (null stays null: a deleted account). */
function actorOf(a) {
  if (!a || typeof a !== 'object') return null;
  return { type: typeof a.__typename === 'string' ? a.__typename : null, login: typeof a.login === 'string' ? a.login : null, id: Number.isSafeInteger(a.databaseId) ? a.databaseId : null };
}

/** userContentEdits → { totalCount, nodes: [{ editedAt, editor }] }, or throws when the shape is unusable. */
function editsOf(e) {
  if (!e || typeof e !== 'object' || !Number.isSafeInteger(e.totalCount) || !Array.isArray(e.nodes)) throw new Error('no usable userContentEdits');
  return { totalCount: e.totalCount, nodes: e.nodes.map((n) => ({ editedAt: typeof n?.editedAt === 'string' ? n.editedAt : null, editor: actorOf(n?.editor) })) };
}

/** One text (issue body or comment) of the document. A missing edit history marks it unreadable, never drops it. */
function textOf(node, extra) {
  const t = {
    ...extra,
    url: typeof node.url === 'string' ? node.url : null,
    createdAt: typeof node.createdAt === 'string' ? node.createdAt : null,
    body: typeof node.body === 'string' ? node.body : '',
    author: actorOf(node.author),
    authorAssociation: typeof node.authorAssociation === 'string' ? node.authorAssociation : null,
    lastEditedAt: typeof node.lastEditedAt === 'string' ? node.lastEditedAt : null,
    edits: null,
    unreadable: null,
  };
  if (typeof node.body !== 'string') t.unreadable = 'the body was not returned';
  try { t.edits = editsOf(node.userContentEdits); } catch (e) { t.unreadable = t.unreadable ?? `edit history: ${errMsg(e)}`; }
  return t;
}

async function readIssue(api, { owner, name, number }) {
  const data = await api.graphql(ISSUE_QUERY, { owner, name, number });
  const node = data?.repository?.issue;
  if (!node || typeof node !== 'object') throw new Error(`issue #${number} was not returned`);
  return node;
}

/**
 * Every comment, all pages, cross-checked against totalCount. → { nodes, error }: `error` is null only for a
 * complete, consistent read; otherwise `nodes` holds the pages that were read (kept, never dropped) and the
 * list as a whole is unreadable.
 */
async function readComments(api, { owner, name, number }) {
  const nodes = [];
  let after;
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    let data;
    try {
      data = await api.graphql(COMMENTS_QUERY, after === undefined ? { owner, name, number } : { owner, name, number, after });
    } catch (e) {
      return { nodes, error: `comments page ${page}: ${errMsg(e)}` };
    }
    const c = data?.repository?.issue?.comments;
    if (!c || !Array.isArray(c.nodes) || !Number.isSafeInteger(c.totalCount) || typeof c.pageInfo?.hasNextPage !== 'boolean') return { nodes, error: `comments page ${page}: unusable response` };
    nodes.push(...c.nodes.filter((x) => x && typeof x === 'object'));
    if (!c.pageInfo.hasNextPage) {
      if (nodes.length !== c.totalCount) return { nodes, error: `read ${nodes.length} comments but the issue has ${c.totalCount}` };
      return { nodes, error: null };
    }
    if (typeof c.pageInfo.endCursor !== 'string' || !CURSOR_RE.test(c.pageInfo.endCursor)) return { nodes, error: `comments page ${page}: unusable cursor` };
    after = c.pageInfo.endCursor;
  }
  return { nodes, error: `more than ${MAX_COMMENT_PAGES} pages of comments; refusing to decide on a partial read` };
}

/** Live team membership: 'active' | 'pending' | 'none' | 'unreadable' (gate-check's membership semantics). */
async function readMembership(api, team, login) {
  const [org, slug] = team.split('/');
  try {
    const { status, json } = await api.request('GET', `/orgs/${org}/teams/${slug}/memberships/${encodeURIComponent(login)}`);
    if (status === 404) return 'none';
    if (status !== 200) return 'unreadable';
    return json?.state === 'active' ? 'active' : json?.state === 'pending' ? 'pending' : 'none';
  } catch {
    return 'unreadable';
  }
}

/**
 * Read everything the trust decision needs. Never throws on a GitHub read: failures land in the document as
 * `unreadable` (per text, or for the whole comment list), so the decision fails closed.
 */
export async function fetchIssue({ number, repo, cwd = process.cwd(), env = process.env, gh, importer } = {}) {
  const n = String(number ?? '');
  if (!ISSUE_NUMBER_RE.test(n)) throw new TypeError(`issue number must be digits, got ${JSON.stringify(n)}`);
  let root = cwd;
  try { root = await git(cwd, ['rev-parse', '--show-toplevel'], env); } catch { root = cwd; }
  let slug = repo;
  if (slug === undefined || slug === null || slug === '') {
    try { slug = slugFromRemote(await git(root, ['remote', 'get-url', '--', 'origin'], env)); } catch { slug = ''; }
  }
  if (!REPO_RE.test(String(slug)) || /\/\.\.?$/.test(slug)) throw new TypeError(`--repo must be owner/name, got ${JSON.stringify(slug)}`);
  const [owner, name] = slug.split('/');
  const api = ghApiClient({ gh: gh ?? ghRunner({ bin: resolveGh(env), env }) });
  const operatorConfig = await loadOperatorConfig({ repo: slug, root, env, api, ...(importer ? { importer } : {}) });

  const doc = {
    schema: DOC_SCHEMA, repo: slug, number: Number(n), fetchedAt: new Date().toISOString(),
    status: operatorConfig.status, warnings: [...operatorConfig.warnings],
    operatorSource: operatorConfig, membership: {}, issue: null, comments: [], commentsComplete: false, unreadable: [],
  };
  try {
    const node = await readIssue(api, { owner, name, number: Number(n) });
    doc.issue = { title: typeof node.title === 'string' ? node.title : '', state: typeof node.state === 'string' ? node.state : null, ...textOf(node, { where: 'body' }) };
  } catch (e) {
    doc.issue = { title: '', state: null, where: 'body', url: null, createdAt: null, body: null, author: null, authorAssociation: null, lastEditedAt: null, edits: null, unreadable: `issue: ${errMsg(e)}` };
    doc.unreadable.push({ where: 'issue', detail: doc.issue.unreadable });
  }
  if (doc.issue.body !== null) {
    const { nodes, error } = await readComments(api, { owner, name, number: Number(n) });
    doc.comments = nodes.map((c, i) => textOf(c, {
      where: `comment:${Number.isSafeInteger(c.databaseId) ? c.databaseId : `#${i + 1}`}`,
      id: typeof c.id === 'string' ? c.id : null,
      databaseId: Number.isSafeInteger(c.databaseId) ? c.databaseId : null,
    }));
    doc.commentsComplete = error === null;
    if (error) doc.unreadable.push({ where: 'comments', detail: error });
    if (doc.issue.unreadable) doc.unreadable.push({ where: 'body', detail: doc.issue.unreadable });
  }
  for (const t of doc.comments) if (t.unreadable) doc.unreadable.push({ where: t.where, detail: t.unreadable });

  // Team membership, read live for every User who wrote or edited a text that may carry a contract.
  if (operatorConfig.status === 'ok' && operatorConfig.operatorsTeam) {
    const team = operatorConfig.operatorsTeam;
    const [org, teamSlug] = team.split('/');
    let readable = true;
    let detail = null;
    try {
      const { status } = await api.request('GET', `/orgs/${org}/teams/${teamSlug}`);
      if (status !== 200) { readable = false; detail = `HTTP ${status} reading team ${team} (the token needs org Members: read)`; }
    } catch (e) { readable = false; detail = errMsg(e); }
    operatorConfig.team = { name: team, readable, detail };
    if (!readable) doc.unreadable.push({ where: 'team', detail });
    else {
      const logins = new Set();
      for (const t of [doc.issue, ...doc.comments]) {
        if (!mayCarryContract(t.body)) continue;
        for (const a of [t.author, ...(t.edits?.nodes ?? []).map((e) => e.editor)]) {
          if (a?.type === 'User' && typeof a.login === 'string' && LOGIN_RE.test(a.login)) logins.add(a.login.toLowerCase());
        }
      }
      for (const login of logins) {
        const state = await readMembership(api, team, login);
        doc.membership[login] = state;
        if (state === 'unreadable') doc.unreadable.push({ where: `membership:${login}`, detail: `could not read ${login}'s membership of ${team}` });
      }
    }
  }
  return doc;
}

/** Write `doc` to <root>/tmp/issue-<n>.json: temp file plus rename, never through a symlinked tmp/. */
export function writeIssueDoc(root, doc) {
  const dir = path.join(root, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory (a symlinked tmp/ is refused)`);
  const dest = path.join(dir, `issue-${doc.number}.json`);
  const tmp = path.join(dir, `.issue-${doc.number}.json.${process.pid}.${randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, dest);
  return dest;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

const USAGE = `usage:
  issue-contract.mjs fetch <n> [--repo owner/name]
      Read issue <n> (body, every comment, authors, edit history, operator team membership) under the fleet
      gh identity and write tmp/issue-<n>.json at the repo root. Exit 0 written, 1 issue unreadable or write
      failed, 2 bad arguments.
  issue-contract.mjs --help
`;

export async function main(argv, { out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd(), gh } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { repo: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) {
    err.write(`issue-contract: ${e.message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) { out.write(USAGE); return 0; }
  const [cmd, n, ...rest] = positionals;
  if (cmd !== 'fetch' || rest.length) { err.write(USAGE); return 2; }
  if (!ISSUE_NUMBER_RE.test(String(n ?? ''))) { err.write(`issue-contract: the issue number must be digits, got ${JSON.stringify(String(n ?? '').slice(0, 40))}\n`); return 2; }
  if (values.repo !== undefined && (!REPO_RE.test(values.repo) || /\/\.\.?$/.test(values.repo))) { err.write(`issue-contract: --repo must be owner/name, got ${JSON.stringify(values.repo.slice(0, 120))}\n`); return 2; }
  let doc;
  try {
    doc = await fetchIssue({ number: n, repo: values.repo, cwd, env, gh });
  } catch (e) {
    err.write(`issue-contract: ${errMsg(e)}\n`);
    return 2;
  }
  let root = cwd;
  try { root = await git(cwd, ['rev-parse', '--show-toplevel'], env); } catch { root = cwd; }
  let dest;
  try { dest = writeIssueDoc(root, doc); } catch (e) { err.write(`issue-contract: cannot write tmp/issue-${doc.number}.json: ${errMsg(e)}\n`); return 1; }
  for (const w of doc.warnings) err.write(`issue-contract: warning: ${w}\n`);
  if (doc.status !== 'ok') err.write(`issue-contract: ${doc.status}: ${doc.operatorSource.detail}; every text is unreadable\n`);
  for (const u of doc.unreadable) err.write(`issue-contract: unreadable ${u.where}: ${u.detail}\n`);
  out.write(`${JSON.stringify({ file: dest, status: doc.status, comments: doc.comments.length, commentsComplete: doc.commentsComplete, unreadable: doc.unreadable.length })}\n`);
  return doc.issue.body === null ? 1 : 0;
}

if (isMainEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
