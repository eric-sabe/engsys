#!/usr/bin/env node
// worker-run.mjs — dispatch ONE worker run under the engsys worker contract.
//
// docs/multi-provider-spec.md § 3. The conductor (Claude session) builds a work
// package with worker-package.mjs, then calls this runner. The runner validates
// the package, spawns the provider adapter, and validates the protocol footer.
// It never runs gates as the merge authority and never commits — the conductor
// owns both.
//
// Usage:
//   node .claude/scripts/worker-run.mjs --package tmp/worker-package/<run-id> \
//        [--provider <name>] [--model <id>] [--effort <level>] [--force-provider] [--allow-unsandboxed]
//   node .claude/scripts/worker-run.mjs --check --provider <name>
//
// Exit contract — one grammar for every role (spec § 3.2):
//   0  protocol complete + positive outcome (STATUS: IMPLEMENTED/COMPLETE, VERDICT: CLEAN)
//   1  protocol complete + negative outcome (VERDICT: FINDINGS, STATUS: REFUSED/BLOCKED)
//      — a refusal with premise evidence is a SUCCESSFUL communication, not a failure
//   2  did not run, could not be attributed, or protocol violated (no receipt,
//      malformed footer, tree drift, missing binary, package tamper)
//   A caller must never read 2 as 1, and must never read either as a pass.
//
// The guards in this file are lifted from campos27's codex-review.mjs, where
// every one of them is annotated with the false green that motivated it. The
// annotations travel with the code — they are the reason the code is shaped
// this way, and deleting them invites re-learning each lesson at review cost.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
	chmodSync, closeSync, constants as fsc, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
	readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SCRIPT_DIR = import.meta.dirname;
const args = process.argv.slice(2);

/** Exit 2 == "did not run / protocol violated". EVERY failure routes here,
 *  including argument and setup errors. An earlier campos27 cut let those exit
 *  1, which the contract defines as "ran, found things" — so a typo'd flag
 *  routed phantom findings to the implementer instead of invoking the fallback. */
function unavailable(what, remedy) {
	console.error(`\nworker-run: DID NOT RUN — ${what}`);
	console.error(`worker-run: ${remedy}`);
	console.error(
		'worker-run: this is NOT a completed run. Fall back to the next provider in the\n' +
			'            review_fallback_chain (minus the author family) — the work still\n' +
			'            needs its gate before anything merges.',
	);
	process.exit(2);
}

process.on('uncaughtException', (err) => {
	unavailable(`unexpected error: ${err?.stack || err}`, 'This is a bug in worker-run.mjs.');
});

// A value-taking flag in the LAST argv slot must not fall back silently — in
// campos27 a dropped `--brief` value ran the default correctness brief and
// exited 0: an intended design pass silently counted as the correctness gate.
const flag = (name) => args.includes(`--${name}`);
const arg = (name, fallback = null) => {
	const i = args.indexOf(`--${name}`);
	if (i === -1) return fallback;
	if (i === args.length - 1 || args[i + 1].startsWith('--')) {
		unavailable(
			`--${name} was passed with no value.`,
			`Give it one: --${name} <value>. A flag that silently falls back to its default does something other than what was asked.`,
		);
	}
	return args[i + 1];
};

// Provider credentials come from gitignored .env files (project, main
// checkout when in a worktree, or ~/.config/engsys/env) — never required to
// live in shell profiles; real environment variables always win. Loaded
// DYNAMICALLY, after the exit-2 handler exists: a static import of a missing
// sibling crashes node with exit 1, which this contract reserves for
// FINDINGS — a botched install must never read as review findings.
try {
	const { loadWorkerEnv } = await import('./_env.mjs');
	loadWorkerEnv();
} catch (e) {
	unavailable(`could not load _env.mjs beside worker-run.mjs: ${e?.message || e}`, 'The installer ships it; re-run install.');
}

// The OS sandbox (workers/_sandbox.mjs) and the scrubbed git environment (lib/git-env.mjs), engsys#367. Both are
// required: a run that cannot load them must not fall back to running the worker unwrapped or git unscrubbed.
let sandboxLib;
let scrubbedGitEnv;
let isListedWorktree; // the worktree check (review of #433, M8): never by existence; see git-env.mjs
let movedWorktrees;
try {
	sandboxLib = await import(pathToFileURL(join(SCRIPT_DIR, 'workers', '_sandbox.mjs')).href);
	({ scrubbedGitEnv, isListedWorktree, movedWorktrees } = await import(pathToFileURL(join(SCRIPT_DIR, '..', 'lib', 'git-env.mjs')).href));
} catch (e) {
	unavailable(`could not load workers/_sandbox.mjs or ../lib/git-env.mjs beside worker-run.mjs: ${e?.message || e}`, 'The installer ships both; re-run install.');
}
// Every git call of worker-run's own runs with these (see gitRaw below).
const GIT_HARDEN = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
const gitEnv = scrubbedGitEnv(process.env);


// ---------------------------------------------------------------------------
// Adapter + config loading. Adapters live beside this script; providers.json
// is generated by the installer from engsys.config.yaml's providers: block.
// ---------------------------------------------------------------------------

let adapterPath = null; // the adapter module loadAdapter chose, for the contained run below

async function loadAdapter(provider) {
	if (!/^[a-z0-9-]+$/.test(provider || '')) {
		unavailable(`provider "${provider}" is not a valid adapter name.`, 'Pass --provider codex|deepseek|grok|anthropic|copilot|agy|antigravity.');
	}
	const candidates = [
		join(SCRIPT_DIR, 'workers', `${provider}.mjs`),
		join(SCRIPT_DIR, 'workers', `_${provider}-cli.mjs`),
		join(SCRIPT_DIR, 'providers', `_${provider}-cli.mjs`),
	];
	const path = candidates.find((p) => existsSync(p));
	adapterPath = path;
	if (!path) {
		unavailable(
			`no adapter installed for provider "${provider}" (${candidates[0]}).`,
			'Enable the provider pack in engsys.config.yaml and re-run the installer.',
		);
	}
	return import(pathToFileURL(path).href);
}

function loadProviders({ optional = false } = {}) {
	const path = join(SCRIPT_DIR, 'providers.json');
	if (!existsSync(path)) {
		if (optional) return { workers: {} };
		unavailable(
			'providers.json is missing beside worker-run.mjs.',
			'The installer generates it from the providers: block in engsys.config.yaml.',
		);
	}
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch (e) {
		unavailable(`providers.json is unparseable: ${e.message}`, 'Re-run the installer.');
	}
}

// --check: readiness probe only. Used by `engsys verify`'s provider doctor.
// Adapter check()/run() may be sync or async (API-backed adapters like grok
// are async); await handles both. The provider's config block is passed so
// multi-route adapters (grok: subscription CLI vs API key) probe the route
// the config actually selects.
if (flag('check')) {
	const provider = arg('provider');
	if (!provider) unavailable('--check requires --provider.', 'e.g. --check --provider codex');
	const adapter = await loadAdapter(provider);
	const conf = (loadProviders({ optional: true }).workers || {})[provider] || {};
	const r = await adapter.check(conf);
	console.log(`worker-run: ${provider} ${r.ready ? 'READY' : 'NOT READY'} — ${r.detail}`);
	process.exit(r.ready ? 0 : 2);
}

// ---------------------------------------------------------------------------
// Package validation. The package is the whole envelope: if it is not intact,
// nothing downstream means anything.
// ---------------------------------------------------------------------------

let packageDir = resolve(arg('package') ?? unavailable('--package is required.', 'Build one with worker-package.mjs first.'));
const manifestPath = join(packageDir, 'manifest.json');
if (!existsSync(manifestPath)) {
	unavailable(`no manifest.json in ${packageDir}.`, 'Build the package with worker-package.mjs.');
}
let manifest;
try {
	manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch (e) {
	unavailable(`manifest.json is unparseable: ${e.message}`, 'Rebuild the package.');
}

const role = manifest.role;
if (!['implement', 'review', 'critique', 'investigate'].includes(role)) {
	unavailable(`manifest role "${role}" is not a known role.`, 'Rebuild the package with a valid --role.');
}
const provider = arg('provider', manifest.provider);
let worktree = resolve(manifest.worktree); // moved after a wrapped run (relocate())
// A wrapped run moves the worktree to <worktree>.run-<random> and records where in the package's worktree.json
// (relocate()). A later run of the same package follows that record whenever git lists its `to` as a worktree, whether
// or not something exists at the old path (review of #433, round 4, M8). The profile now denies the worktree path
// itself, so a process the worker left behind cannot recreate the old path; these checks are the second line. A `to` that is not a sibling of the old path is not one relocate() wrote. Without such a `to`, the old
// path is used only if it is itself a worktree git lists (the operator recreated it there); otherwise the run is refused.
{
	const recordPath = join(packageDir, 'worktree.json');
	let record = null;
	try {
		record = JSON.parse(readFileSync(recordPath, 'utf8'));
	} catch {
		/* no record: this package never ran in the sandbox */
	}
	const to = typeof record?.to === 'string' ? resolve(record.to) : null;
	if (to && to.startsWith(`${worktree}.run-`) && isListedWorktree(to)) {
		console.error(`worker-run: the package's worktree ${worktree} was moved by an earlier run; using ${to} (from ${recordPath}).`);
		worktree = to;
	} else {
		// Not following a record: a path with a `<path>.run-*` sibling git lists is one worker-run moved away, so it is an
		// old path by construction, whatever is at it now (review of #433, round 6). Then it must be a listed worktree.
		const moved = movedWorktrees(worktree);
		if (moved.length && isListedWorktree(worktree)) {
			unavailable(
				`the package's worktree ${worktree} is an old path: worker-run moved it after a sandboxed run to ${moved.join(', ')}, which git lists beside it, whatever is at ${worktree} now.`,
				`Build a new package with --worktree ${moved[0]}. If you recreated ${worktree} on purpose, remove the moved worktree first (git worktree remove).`,
			);
		}
		if (!isListedWorktree(worktree)) {
			unavailable(
				`the package's worktree ${worktree} is not a worktree git lists${existsSync(worktree) ? ' (something exists at that path, but git does not list it)' : ''}.${moved.length ? ` worker-run moved it after a sandboxed run: ${moved.join(', ')}.` : ''}${record ? ` ${recordPath} names ${to ?? 'no path'}, which is not a worktree git lists beside it.` : ''}`,
				moved.length ? 'Build a new package with --worktree set to the path on worker-run\'s "Next:" line.' : 'Check the package worktree.',
			);
		}
	}
}
// A path under a worktree worker-run moved is inside the subpath rule of the profile of the run that moved it. Before
// that profile denied the worktree path itself, a process the run left behind could recreate the old path and a package
// in it (a verbatim copy passes --expect-package-hash), then rewrite whatever a later run wrote beside it (review of
// #433, round 6, I9b). The root literal now stops that; as a second line, a package or --out under the manifest's
// worktree when this run follows worktree.json, or under any path that has a `<path>.run-*` sibling git lists, is
// refused, naming where it is now.
const manifestWorktree = resolve(manifest.worktree);
/** `p` with its nearest existing ancestor resolved by the OS (symlinks, and the case the volume stores), the rest kept. */
function canon(p) {
	const rest = [];
	for (let cur = resolve(p); ; cur = dirname(cur)) {
		try {
			return join(realpathSync.native(cur), ...rest.reverse());
		} catch {
			if (dirname(cur) === cur) return resolve(p);
			rest.push(basename(cur));
		}
	}
}
function underMovedPath(p) {
	const within = (q, root) => q === root || q.startsWith(root + '/');
	for (const abs of new Set([resolve(p), canon(p)])) {
		for (const old of new Set([manifestWorktree, canon(manifestWorktree)])) {
			if (worktree !== manifestWorktree && within(abs, old)) return { at: old, to: worktree, now: join(worktree, relative(old, abs)) };
		}
		for (let a = abs; ; a = dirname(a)) {
			const moved = movedWorktrees(a);
			if (moved.length) return { at: a, to: moved[0], now: join(moved[0], relative(a, abs)) };
			if (dirname(a) === a) break;
		}
	}
	return null;
}
{
	const m = underMovedPath(packageDir);
	if (m) {
		unavailable(
			`the package ${packageDir} is under ${m.at}, which worker-run moved after a sandboxed run (to ${m.to}). A process that run left behind can still write there, so the package may be its copy, and this run's outputs would land where it can reach them.`,
			`Pass --package ${m.now} (the package moved with the worktree), or build a new package with --worktree ${m.to}.`,
		);
	}
}
const readOnly = role !== 'implement';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// Per-file integrity, then the package hash the worker must echo. A package
// edited after build (a "clarified" contract, a softened constraint) would
// otherwise leave no trace of what the worker actually saw.
const fileEntries = Object.entries(manifest.files || {}).sort(([a], [b]) => (a < b ? -1 : 1));
if (!fileEntries.length) unavailable('manifest lists no files.', 'Rebuild the package.');
/**
 * The canonical form of a JSON value: object keys sorted, no whitespace. worker-package and worker-run hash the
 * manifest's own fields (every field except package_hash) in this form, so the hash the conductor keeps covers the
 * role, issues, fix_round, provider, base and the rest, not only the files (review round 3 N6/M1).
 */
function canonicalJson(v) {
	if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
	if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
	return JSON.stringify(v ?? null);
}

// Each file is read ONCE, here; its hash is checked on that buffer, and everything after uses the buffer, never the
// file again, so a write between the check and a later read cannot slip in (review round 3 N7).
const pkgBuffers = new Map();
const hasher = createHash('sha256');
for (const [rel, expected] of fileEntries) {
	const abs = join(packageDir, rel);
	if (!existsSync(abs)) unavailable(`package file missing: ${rel}`, 'Rebuild the package.');
	const buf = readFileSync(abs);
	pkgBuffers.set(rel, buf);
	const actual = sha256(buf);
	if (actual !== expected) {
		unavailable(
			`package file was modified after build: ${rel}`,
			'The envelope is no longer what the manifest describes. Rebuild the package.',
		);
	}
	hasher.update(rel).update('\0').update(expected).update('\n');
}
{
	const { package_hash: _omit, ...fields } = manifest;
	hasher.update('manifest\0').update(canonicalJson(fields));
}
const packageHash = hasher.digest('hex');
if (packageHash !== manifest.package_hash) {
	unavailable('manifest.package_hash does not match the manifest and the files it lists.', 'Rebuild the package.');
}
const hash8 = packageHash.slice(0, 8);

// The package lives where the worker can write (<worktree>/tmp/worker-package), so its self-consistency above proves
// nothing against a worker that rewrote a file AND re-hashed the manifest for a retry (review round 2, N2/W1). The
// conductor passes back the full hash worker-package printed; it is not read from the package. Required for an
// implement run under enforcement; checked whenever given.
const ENFORCE = process.env.ENGSYS_ENFORCE_CONTRACT_CHECK === '1';
const expectHash = arg('expect-package-hash');
if (expectHash !== null && !/^[0-9a-f]{64}$/.test(expectHash)) {
	unavailable('--expect-package-hash must be the full 64-hex package hash worker-package printed.', 'Pass the EXPECT_PACKAGE_HASH value from worker-package\'s output.');
}
if (expectHash !== null && expectHash !== packageHash) {
	unavailable(
		`the package hash ${hash8} is not the one the conductor recorded at build (${expectHash.slice(0, 8)}): the package was rewritten after it was built.`,
		'Treat it as tampering: delete the package, rebuild it with worker-package, and dispatch the new one.',
	);
}
if (expectHash === null && ENFORCE && role === 'implement') {
	unavailable(
		'an enforced implement run needs --expect-package-hash <hash>: without it the package can vouch only for itself.',
		'Pass the EXPECT_PACKAGE_HASH value worker-package printed when it built this package.',
	);
}

const issues = (manifest.issues || []).map(Number);
const contractFiles = fileEntries.map(([r]) => r).filter((r) => r.startsWith('contract/'));
if ((role === 'implement' || role === 'review') && !contractFiles.length) {
	unavailable(`a ${role} package has no contract/ files.`, 'Materialize the issue bodies — the contract is not optional.');
}

const readPkg = (rel) => pkgBuffers.get(rel).toString('utf8');

// A brief with no letters is the degrade-to-green shape: the run would still
// produce a verdict, but the worker was never told what to look for. `.trim()`
// is not this check — a brief of U+200B zero-width spaces sails through trim.
// Text carrying no letter in any script carries no instruction.
if (!manifest.files['brief.md'] || !/\p{L}/u.test(readPkg('brief.md'))) {
	unavailable('brief.md is missing or carries no instruction (no letters found).', 'A worker with no priors is not a worker. Rebuild the package.');
}
if ((role === 'implement' || role === 'review') && (!manifest.files['verify.md'] || !/\p{L}/u.test(readPkg('verify.md')))) {
	unavailable('verify.md is missing or empty.', 'The worker must see the gates the conductor will run. Rebuild the package.');
}

// Fix rounds: prior findings are binding, and each Critical/Warning needs an id
// the worker can ACK. "The finding did not land" stops being a vibe (§ 3.3).
let findingIds = [];
if (manifest.fix_round) {
	if (!manifest.files['prior-findings.md']) {
		unavailable('manifest says fix_round but prior-findings.md is absent.', 'Rebuild the package with --findings.');
	}
	const pf = readPkg('prior-findings.md');
	findingIds = [...pf.matchAll(/\[(F\d+)\]\s*(Critical|Warning)/g)].map((m) => m[1]);
	if (!findingIds.length) {
		unavailable(
			'prior-findings.md has no [Fn] Critical/Warning ids to acknowledge.',
			'Write findings as `- [F1] Critical file:line — …` so ACKs are checkable.',
		);
	}
}

// ---------------------------------------------------------------------------
// Provider + model resolution against the generated routing config.
// ---------------------------------------------------------------------------

const providers = loadProviders();
const pconf = (providers.workers || {})[provider];
if (!pconf || pconf.enabled === false) {
	unavailable(`provider "${provider}" is not enabled in providers.json.`, 'Enable it in engsys.config.yaml and re-install, or pick another.');
}
if (pconf.roles && !pconf.roles.includes(role)) {
	unavailable(
		`provider "${provider}" is not configured for role "${role}" (roles: ${pconf.roles.join(', ')}).`,
		'Route this role to a provider that carries it.',
	);
}
const model = arg('model', (pconf.models || {})[role] || manifest.model);
if (!model) {
	unavailable(`no model configured for ${provider}/${role}.`, 'Set providers.workers.' + provider + '.models.' + role + ' or pass --model.');
}
// The default stays high. Measured 2026-12-18 for the anthropic provider (docs/evals/effort-sweep-2026-12.md): the
// implement worker on claude-sonnet-5-5 and the review worker on claude-opus-5-5 each did better work at high than at
// low or medium, and cost more per completed task. Other providers were not measured. worker-package.mjs writes its
// own default (also high) into the manifest, so a change here alone reaches only packages built without one.
const effort = arg('effort', manifest.effort || 'high');

// no_external is decided when the package is built, for the provider it was built for. The provider (and so the
// family) can change at run time (--provider, or a manifest edited before the hash check existed), so it is checked
// again against the family that will actually run (review round 3 N6). First-party families only.
{
	const family = pconf.family || provider;
	const bound = Object.entries(manifest.issue_contract || {}).filter(([, c]) => c?.no_external?.required === true);
	if (bound.length && family !== 'anthropic' && family !== 'openai') {
		unavailable(
			`issue(s) ${bound.map(([n]) => `#${n}`).join(', ')} must stay with first-party providers, and provider "${provider}" (family ${family}) is outside that boundary.`,
			'Route this package to codex or anthropic, or rebuild it for one.',
		);
	}
}
const timeoutSec = Number(manifest.timeout_sec || (providers.timeouts || {})[role] || 3600);
// A limit that is not a number would show the worker "about NaN minutes", and one past about 2,147,424 s overflows
// Node's timers, which then fire after 1 ms (engsys#458 review).
if (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 2_000_000) {
	unavailable(
		`the time limit ${JSON.stringify(manifest.timeout_sec ?? (providers.timeouts || {})[role])} is not a number of seconds from 1 to 2,000,000.`,
		'Rebuild the package with a valid timeout_sec, or fix providers.timeouts in engsys.config.yaml and re-install.',
	);
}

// ---------------------------------------------------------------------------
// The OS sandbox (engsys#367). anthropic, deepseek, copilot and agy/antigravity run a harness CLI with no sandbox of
// its own (its tool deny-list is a prefix list, not a boundary), so worker-run wraps the adapter process in
// sandbox-exec (macOS) or bwrap (Linux): writes only to the worktree, a private TMPDIR and the harness's own state
// paths, and `<worktree>/.git`, the gitdir it names and the common dir read-only. codex and grok bring their own
// sandbox and run as before. The marking comes from the built-in table for every provider it names, never from
// config. A host with no wrapper refuses a worker that needs one, unless this run passes --allow-unsandboxed; such a
// run is recorded as unsandboxed in the receipt and on stderr.
// ---------------------------------------------------------------------------

const sandboxKind = sandboxLib.sandboxOf(provider, pconf.sandbox);
let wrapper = null;
let runSandbox = 'provider';
if (sandboxKind !== 'provider') {
	wrapper = sandboxLib.detectWrapper();
	if (wrapper) runSandbox = wrapper.kind;
	else if (flag('allow-unsandboxed')) runSandbox = 'unsandboxed';
	else {
		const missing = process.platform === 'darwin'
			? '/usr/bin/sandbox-exec'
			: process.platform === 'linux'
				? `accepted sandbox wrapper (${sandboxLib.bwrapNote('linux')})`
				: `sandbox wrapper (there is none for ${process.platform})`;
		unavailable(
			`provider "${provider}" runs no sandbox of its own, and this host has no ${missing} to run it in.`,
			'Route the run to codex or grok, or pass --allow-unsandboxed to run it without one; that run is recorded as unsandboxed.',
		);
	}
}

// ---------------------------------------------------------------------------
// Git guards — the diff must be attributable and the contract must match the
// tree, or the run cannot mean what its verdict says.
// ---------------------------------------------------------------------------

const git = (...a) => gitRaw(...a).trim();
/** `git` without the trim, for output whose leading whitespace means something (porcelain status). */
// Every git call of worker-run's own runs with fsmonitor and hooks off and the scrubbed git environment (engsys#367): a
// worker that sets core.fsmonitor or core.hooksPath in the repo config must get no command run by these calls, which
// run as the operator, outside the worker's sandbox and its process group.
function gitRaw(...a) {
	try {
		return execFileSync('git', [...GIT_HARDEN, '-C', worktree, ...a], {
			encoding: 'utf8',
			env: gitEnv,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch (err) {
		unavailable(
			`\`git ${a.join(' ')}\` failed in ${worktree}: ${(err.stderr || err.message || '').toString().trim()}`,
			'Check the package worktree.',
		);
	}
}

// `repo` must actually be the repo in the worktree. In campos27 a mistyped
// owner produced a perfectly clean review against someone else's acceptance
// criteria. And an unparseable origin must refuse rather than skip — a check
// that silently does nothing when it cannot evaluate its input is not a check.
const originUrl = git('remote', 'get-url', 'origin');
const originSlug = originUrl.replace(/\.git$/, '').match(/[:/]([^/:]+\/[^/]+)$/)?.[1];
if (!originSlug) {
	unavailable(`could not parse an owner/name pair from origin "${originUrl}".`, 'The contract cannot be confirmed to match the diff. Fix the remote.');
}
if (originSlug.toLowerCase() !== String(manifest.repo || '').toLowerCase()) {
	unavailable(
		`package repo "${manifest.repo}" is not the worktree's origin ("${originSlug}").`,
		'The contract would come from a different repository than the diff. Rebuild the package.',
	);
}

// A package built against one commit and run against another is the stale-base
// poison: a competent implementation of the wrong premise, nothing looks wrong.
const head = git('rev-parse', 'HEAD');
if (manifest.head && head !== manifest.head) {
	unavailable(
		`worktree HEAD ${head.slice(0, 7)} is not the package's head ${String(manifest.head).slice(0, 7)}.`,
		'Rebuild the package against the current tree (or reset the tree).',
	);
}

const dirtyBefore = git('status', '--porcelain', '--untracked-files=no');
if (dirtyBefore) {
	unavailable(
		`the worktree has uncommitted tracked changes:\n${dirtyBefore}`,
		role === 'implement'
			? 'Commit or stash first — otherwise the produced diff cannot be attributed.'
			: 'Commit or stash first — a review of an unfrozen tree does not describe the merge candidate.',
	);
}

/** A fingerprint of what is ACTUALLY on disk, not what the index believes.
 *  `git status` is bypassable three demonstrated ways: `update-index
 *  --assume-unchanged` makes an edited tracked file report clean; untracked
 *  files never appear; a submodule with `ignore=all` hides its own changes.
 *  `ls-files` + content hashing asks the filesystem instead. The runner's own
 *  artifacts (packages, transcripts) live under tmp/worker-package/ and are
 *  excluded by path so they never read as worker mutation. */
function treeFingerprint() {
	const tracked = git('ls-files', '-z', '--recurse-submodules').split('\0').filter(Boolean);
	const untracked = git('ls-files', '-z', '--others', '--exclude-standard').split('\0').filter(Boolean);
	const h = createHash('sha256');
	const mine = 'tmp/worker-package/';
	for (const rel of [...tracked, ...untracked].filter((r) => !r.startsWith(mine)).sort()) {
		h.update(rel).update('\0');
		try {
			h.update(readFileSync(join(worktree, rel)));
		} catch {
			h.update('<unreadable>');
		}
		h.update('\0');
	}
	return h.digest('hex');
}
const fingerprintBefore = readOnly ? treeFingerprint() : null;

// ---------------------------------------------------------------------------
// The issue contract, frozen BEFORE dispatch (Architecture § 6 "Inputs"; P3
// review G#2, G#4, F2). The worker is the party under check, so it must not
// supply the contract it is checked against. The contract comes from the
// hash-checked package (contract/issue-<n>.contract.json, written by
// worker-package from its own trust resolution), else from the start gate's
// tmp/issue-<n>.json in the MAIN checkout, never the worktree's copy. Either is
// read and checked against the manifest's repo and issue number here, before
// the worker runs; every tmp/issue-*.json the worker could reach is hashed now
// and again after the run, and any change is tampering (exit 2), whether or
// not git status can see it (a gitignored tmp/ hides it from git).
// worker-run never fetches the contract itself.
// ---------------------------------------------------------------------------

/** The main checkout of the worktree (where start-gate.mjs writes tmp/issue-<n>.json), or null for a bare layout. */
function mainCheckout() {
	const common = resolve(worktree, git('rev-parse', '--git-common-dir'));
	return basename(common) === '.git' ? dirname(common) : null;
}
const mainRoot = mainCheckout();

/**
 * The tmp/issue-<n>.json files the tamper check watches → Map(abs path → sha256): every one in a linked worktree,
 * but in the main checkout only this package's own issues. The main checkout is where any session runs the start
 * gate, so another issue's gate there during the run is not the worker's doing (review round 2, G2-N2).
 */
function issueJsonHashes() {
	const out = new Map();
	const own = new Set(issues.map((n) => `issue-${n}.json`));
	for (const root of new Set([worktree, mainRoot].filter(Boolean))) {
		let names = [];
		try {
			names = readdirSync(join(root, 'tmp'));
		} catch {
			continue;
		}
		const mine = (x) => (root === mainRoot ? own.has(x) : /^issue-\d+\.json$/.test(x));
		for (const name of names.filter(mine).sort()) {
			const abs = join(root, 'tmp', name);
			try {
				out.set(abs, sha256(readFileSync(abs)));
			} catch {
				out.set(abs, '<unreadable>');
			}
		}
	}
	return out;
}
let issueJsonBefore = issueJsonHashes();

const contractCheckPath = join(SCRIPT_DIR, '..', 'lib', 'contract-check.mjs');
let checker = null;
let checkerError = null;
if (role === 'implement' && existsSync(contractCheckPath)) {
	try {
		checker = await import(pathToFileURL(contractCheckPath).href);
	} catch (err) {
		checkerError = err;
	}
}
// Under enforcement an implement run never proceeds without its checker: a layout that does not ship lib/ beside
// scripts/, or a worker-run started from a worktree path, must not turn the check into a silent pass (review round 3
// N8). Run worker-run from the engsys root.
if (ENFORCE && role === 'implement' && !checker) {
	unavailable(
		`contract-check.mjs could not be loaded from ${contractCheckPath}${checkerError ? ` (${String(checkerError?.message || checkerError).split('\n')[0]})` : ' (absent)'}, and enforcement is on.`,
		'Run worker-run.mjs from the engsys root (<engsys-root>/scripts/worker-run.mjs), whose lib/ holds contract-check.mjs; never from a worktree path.',
	);
}
// The issues the contract check runs on. Under enforcement: every issue of the manifest, each of which must have its
// frozen contract in the package; a marker in the .md decides nothing (a .md that lost its marker would otherwise
// drop the issue from the check; review round 3 N7). Unenforced: the issues whose body carries a meta block.
const bodyIssues = ENFORCE
	? issues.map((n) => ({ n }))
	: contractFiles
			.map((r) => /^contract\/issue-(\d+)\.md$/.exec(r))
			.filter(Boolean)
			.map((m) => ({ n: Number(m[1]), body: readPkg(m[0]) }))
			.filter(({ body }) => /<!--\s*engsys:issue-meta\b/.test(body));
const issueContracts = [];
const issueNumbers = []; // each contract's issue number, so contract-check can check a cited spec's issues: (#496)
const issueJsonErrors = [];
if (checker) {
	for (const { n } of bodyIssues) {
		const pkgRel = `contract/issue-${n}.contract.json`;
		// Under enforcement the package's frozen contract only (worker-package always writes it): a tmp/issue-<n>.json
		// can be written after the post-run hash by a process the worker left behind (review round 2, N2/W2).
		const inPkg = Boolean(manifest.files[pkgRel]);
		const found = inPkg ? join(packageDir, pkgRel) : !ENFORCE && mainRoot ? join(mainRoot, 'tmp', `issue-${n}.json`) : null;
		const rerun = `re-run \`node <engsys-root>/scripts/start-gate.mjs ${n} --repo ${manifest.repo}\` (or rebuild the package with worker-package)`;
		if (!found || (!inPkg && !existsSync(found))) {
			issueJsonErrors.push(ENFORCE
				? `issue_json_missing: the package carries no ${pkgRel}, and under enforcement nothing else is read; rebuild the package with worker-package (it freezes the contract), after \`node <engsys-root>/scripts/start-gate.mjs ${n} --repo ${manifest.repo}\``
				: `issue_json_missing: tmp/issue-${n}.json not found in the main checkout${mainRoot ? ` (${mainRoot})` : ''} and the package carries no ${pkgRel}; run \`node <engsys-root>/scripts/start-gate.mjs ${n} --repo ${manifest.repo}\` before dispatching the worker (worker-run never fetches it)`);
			continue;
		}
		try {
			const doc = JSON.parse(inPkg ? readPkg(pkgRel) : readFileSync(found, 'utf8'));
			// A file recorded for another repository or issue is not this issue's contract (review G#4, R4-S1).
			if (doc?.number !== n || String(doc?.repo ?? '').toLowerCase() !== String(manifest.repo ?? '').toLowerCase()) {
				issueJsonErrors.push(`invalid_issue_json: ${found} records ${JSON.stringify(String(doc?.repo ?? '?').slice(0, 120))}#${JSON.stringify(doc?.number ?? null)}, not ${manifest.repo}#${n}; ${rerun}`);
				continue;
			}
			const parsed = checker.readIssueContract(doc);
			if (parsed.error) issueJsonErrors.push(`invalid_issue_json: ${found}: ${parsed.error}; ${rerun}`);
			else {
				issueContracts.push(parsed.contract);
				issueNumbers.push(n);
			}
		} catch (e) {
			issueJsonErrors.push(`invalid_issue_json: ${found}: unreadable (${e?.message || e}); ${rerun}`);
		}
	}
}

// ---------------------------------------------------------------------------
// Anti-thrash: after two consecutive did-not-run results from one channel,
// stop dispatching it — change who runs the step, not the volume.
// ---------------------------------------------------------------------------

// The dispatch log is in the worktree, where the worker writes, and worker-run reads and appends to it outside the
// sandbox. A worker that replaces it (or tmp/) with a symlink, or hard-links it to a file of the operator's, must not
// get worker-run to write a row there (a row holding `$(...)` appended to ~/.zshrc runs as the operator; review of
// #433, I2). So tmp/ must be a real directory, and the log is opened with O_NOFOLLOW (and O_NONBLOCK, so a FIFO
// there cannot hang worker-run) and used only when it is a regular file with one link. Anything else: the row is not
// written and the log is not read.
let logPath = join(worktree, 'tmp', 'worker-dispatch.log.jsonl');
/** An fd for the dispatch log, or null when it is not safe to use. */
function openLog(flags) {
	try {
		const dir = lstatSync(join(worktree, 'tmp'));
		if (!dir.isDirectory()) return null;
		const fd = openSync(logPath, flags | fsc.O_NOFOLLOW | fsc.O_NONBLOCK, 0o600);
		const st = fstatSync(fd);
		if (!st.isFile() || st.nlink !== 1) {
			closeSync(fd);
			return null;
		}
		return fd;
	} catch {
		return null;
	}
}
function readLog() {
	const fd = openLog(fsc.O_RDONLY);
	if (fd === null) return '';
	try {
		return readFileSync(fd, 'utf8');
	} finally {
		closeSync(fd);
	}
}
if (!flag('force-provider')) {
	const rows = readLog()
		.split('\n')
		.filter(Boolean)
		.map((l) => {
			try { return JSON.parse(l); } catch { return null; }
		})
		.filter((r) => r && r.provider === provider && r.role === role)
		.slice(-2);
	if (rows.length === 2 && rows.every((r) => r.exit === 2)) {
		unavailable(
			`provider "${provider}" has failed to run ${role} twice in a row (see ${logPath}).`,
			'Dispatch the next provider in the chain. Override with --force-provider only after fixing the cause.',
		);
	}
}

// ---------------------------------------------------------------------------
// Every run writes its transcript and final message into a directory of its own, <package>/run-<random>/, created
// here with a name no earlier run used (review of #433, round 5, I9). A wrapped run's sandbox allows writes to its
// two output files by path, so a process an earlier run left behind can still write the paths that run's profile
// named. With fixed paths per package, a later run of the same package wrote its outputs to those same paths, and
// such a process rewrote them before the later run read them. No run writes to a path an earlier run's profile named.
// `--out <path>` gets a copy of the transcript once the run's outputs are out of the sandbox's reach (copyOut()); it
// is never named in a profile. It is invalidated here, BEFORE anything else can fail: a re-run that dies early (bad
// auth, no quota) must not leave an earlier run's transcript there, or whoever posts "the transcript" posts a verdict
// about a run that did not happen.
// ---------------------------------------------------------------------------

const outCopy = arg('out') === null ? null : resolve(arg('out'));
if (outCopy) {
	const real = sandboxLib.realish(outCopy);
	const inside = (dir) => real === sandboxLib.realish(dir) || real.startsWith(sandboxLib.realish(dir) + '/');
	if (inside(worktree) || inside(packageDir)) {
		unavailable(
			`--out ${outCopy} is inside the worktree or the package, which the worker (or a process an earlier run left behind) can write.`,
			'Pass an --out path outside both, or leave --out off and read the transcript at the path worker-run prints.',
		);
	}
	const m = underMovedPath(outCopy);
	if (m) {
		unavailable(
			`--out ${outCopy} is under ${m.at}, which worker-run moved after a sandboxed run (to ${m.to}); a process that run left behind can still write there.`,
			'Pass an --out path outside every worktree, or leave --out off and read the transcript at the path worker-run prints.',
		);
	}
	rmSync(outCopy, { force: true });
}
let runDir = join(packageDir, `run-${randomBytes(8).toString('hex')}`);
mkdirSync(runDir, { mode: 0o700 }); // fails if it exists: never an earlier run's directory
let transcriptPath = join(runDir, 'transcript.txt');
let lastMessagePath = join(runDir, 'last-message.txt');
console.log(`worker-run: this run's outputs → ${runDir}/`);

const adapter = await loadAdapter(provider);
const probe = await adapter.check(pconf);
if (!probe.ready) {
	unavailable(`provider "${provider}" is not ready: ${probe.detail}`, 'Fix the install/auth, or dispatch the next provider in the chain.');
}

// ---------------------------------------------------------------------------
// The stdin frame — a table of contents, not the library (spec § 4). Long
// priors live on disk; the frame orders the reading and demands the footer
// last, where recency works for us instead of against us.
// ---------------------------------------------------------------------------

const stat = role === 'review' || role === 'critique' ? git('diff', '--shortstat', `${manifest.base}...HEAD`) : '';
const binding = ['contract/', 'verify.md'].concat(manifest.fix_round ? ['prior-findings.md'] : []);
const hasFocus = 'focus.md' in manifest.files;

const roleRules = {
	implement:
		'Leave your changes in the working tree. Do NOT commit, push, or open a PR — the conductor commits per issue with attribution. In your final message, list the files you changed PER ISSUE so the conductor can split the commits.',
	review:
		'You may run tests and apply mutations, but revert everything — the tree is fingerprinted and a changed tree voids your verdict. Findings need severity (Critical/Warning/Info), a file:line anchor, and a concrete failure scenario.',
	critique:
		'Read-only. Rank findings by severity. Your output informs judgment; it is not the merge gate.',
	investigate:
		'Observe first. You may run commands; no writes may survive. Report what you verified, what you refuted, and what remains unknown.',
};

const footer =
	role === 'review'
		? 'VERDICT: CLEAN   (or: VERDICT: FINDINGS)'
		: role === 'implement'
			? 'STATUS: IMPLEMENTED   (or: STATUS: REFUSED / STATUS: BLOCKED)'
			: 'STATUS: COMPLETE   (or: STATUS: REFUSED / STATUS: BLOCKED)';

// The time limit, shown to the worker (engsys#458): the adapter kills the run at timeoutSec, and a killed run leaves
// nothing the conductor can use. A worker that sees the limit can stop early with what remains.
const limitMinutes = Math.max(1, Math.floor(timeoutSec / 60));
const timeLimitLine =
	`Time limit: about ${limitMinutes} minute${limitMinutes === 1 ? '' : 's'}. At that point the run is killed and nothing you did counts. ` +
	(role === 'review'
		? 'If the review will not fit, stop before then with VERDICT: FINDINGS and say what remains unreviewed.'
		: 'If the work will not fit, stop before then with the BLOCKED status and say what remains.');

const frame = [
	`You are the ${role} worker (${provider}/${model}) under the engsys worker contract.`,
	'',
	`Package root: ${packageDir}`,
	'Everything you need is in the package. Disk files are authoritative if anything conflicts with this message.',
	'',
	`Force levels — BINDING: ${binding.join(', ')} · PRIORS: brief.md${hasFocus ? ' · HYPOTHESIS: focus.md' : ''}`,
	'',
	'Read in order:',
	'  1. manifest.json',
	`  2. contract/  — binding acceptance criteria for issue(s) ${issues.map((n) => `#${n}`).join(', ')}`,
	'  3. brief.md   — your priors',
	'  4. verify.md  — the gates the conductor will run after you. You MAY run them for your own feedback; your numbers are not the gate.',
	...(manifest.fix_round
		? ['  5. prior-findings.md — BINDING. Every [Fn] Critical/Warning needs a FINDING-ACK line in your final message.']
		: []),
	...(hasFocus
		? [`  ${manifest.fix_round ? 6 : 5}. focus.md — UNVERIFIED hypotheses. Verify each premise against the code before building on it; if one is false, say so and stop rather than implementing a faithful version of a wrong instruction.`]
		: []),
	'',
	role === 'review' || role === 'critique'
		? `Scope: the diff \`${manifest.base}...HEAD\` at head \`${head.slice(0, 7)}\`${stat ? ` (${stat})` : ''}.`
		: `Worktree: \`${worktree}\` at \`${head.slice(0, 7)}\`. Implement the issues in the order listed — later ones may depend on earlier ones.`,
	'',
	roleRules[role],
	'',
	timeLimitLine,
	'',
	'Your final message MUST end with exactly these lines (nothing after them):',
	...(manifest.fix_round
		? ['  FINDING-ACK: <id> -> fixed | disputed | deferred — <evidence>     (one line per [Fn] finding, before the receipt)']
		: []),
	`  RECEIPT: package=${hash8} issues=${issues.map((n) => `#${n}`).join(',')}${hasFocus ? ' hypotheses=<n>-confirmed,<m>-refuted' : ''}${manifest.fix_round ? ` findings-acked=<a>/${findingIds.length}` : ''}`,
	`  ${footer}`,
	'',
	'A missing or wrong receipt voids the run. Do not quote these lines mid-message; state them once, at the very end, as your own conclusion.',
].join('\n');

console.log(`worker-run: role=${role} provider=${provider} model=${model} effort=${effort} package=${hash8}`);
console.log(`worker-run: worktree=${worktree} head=${head.slice(0, 7)}${manifest.base ? ` base=${manifest.base}` : ''} issues=${issues.join(',')}`);
console.log(`worker-run: sandbox=${runSandbox}`);
if (runSandbox === 'unsandboxed') {
	console.error(`worker-run: WARNING — provider "${provider}" runs UNSANDBOXED (--allow-unsandboxed, no wrapper on this host): the worker can write anything the operator can, its git dirs included.`);
}
// Written to a new file and renamed over frame.txt: a symlink or hard link a worker left there (an unwrapped worker can
// reach the package directory) is replaced, never written through.
{
	const fresh = join(packageDir, `.frame.${process.pid}.${Date.now()}.tmp`);
	writeFileSync(fresh, frame, { flag: 'wx' });
	renameSync(fresh, join(packageDir, 'frame.txt'));
}

/**
 * Every file under this package and the worktree's other packages → Map(abs path → sha256), minus this run's own
 * outputs. A worker that rewrites a package (its own, for a retry, or another one) is tampering (review round 2, N2).
 */
let packageAreaRoots = [...new Set([packageDir, join(worktree, 'tmp', 'worker-package')])];
const runOutputs = new Set([transcriptPath, lastMessagePath, join(packageDir, 'frame.txt')]);
function packageAreaHashes() {
	const out = new Map();
	const walk = (dir) => {
		let ents = [];
		try {
			ents = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents) {
			const abs = join(dir, e.name);
			if (e.isDirectory()) walk(abs);
			else if (!runOutputs.has(abs) && !out.has(abs)) {
				try {
					out.set(abs, lstatSync(abs).isSymbolicLink() ? '<symlink>' : sha256(readFileSync(abs)));
				} catch {
					out.set(abs, '<unreadable>');
				}
			}
		}
	};
	for (const r of packageAreaRoots) walk(r);
	return out;
}
let packageAreaBefore = packageAreaHashes();

// ---------------------------------------------------------------------------
// Run the adapter.
// ---------------------------------------------------------------------------

// Best-effort containment of the worker's processes (review round 3 N5 (c), round 4 F1, F2, N13). The adapter runs
// in a child process that leads its own process group; what is contained is that group: the adapter, its CLI and
// every process they start that stays in it. A process that leaves the group on purpose (setsid, setpgid, a
// `detached` spawn, a double fork into a new session) is not in the group, and worker-run never signals a process it
// cannot tie to itself for certain:
//   - Under worker-run's own sandbox (the anthropic, deepseek, copilot and agy adapters), such a process stays in the
//     sandbox, which lets it write only by path. After the run, before any check reads them, worker-run moves the
//     worktree, the transcript and the final message to fresh paths the sandbox does not allow, and every later check
//     and step uses the new paths (relocate(); review of #433, round 3, I6). It can still read, and use the network,
//     until it exits.
//   - codex and grok run in their own sandbox; such a process there is that sandbox's to end.
//   - A run with --allow-unsandboxed has no sandbox, and nothing stops such a process.
// (worker-dispatch.md says so.)
//   - When the adapter host exits, the group gets a grace period (ENGSYS_WORKER_GRACE_SEC, default 5 s) to empty on
//     its own, as an honest CLI's children do when it shuts them down. Only a process still alive after the grace
//     period is "left behind": the group is then sent SIGTERM, then SIGKILL, and the run is refused (exit 2). An
//     empty group is never signalled (no stray kill on a reused process group id).
//   - The timeout, and SIGHUP, SIGINT or SIGTERM to worker-run, kill the group.
//   - A watchdog in its own session holds a pipe from worker-run and kills the group if that pipe closes before
//     worker-run says the run is over, so a worker-run that is SIGKILLed (alone or with its whole group) does not
//     leave the worker running headless.
// The adapter API is unchanged: the host imports the module and calls run() with the same arguments, which travel
// over stdin; the result comes back on fd 3, which no grandchild inherits. Windows has no process groups: there the
// adapter runs in this process, as before.
const ADAPTER_HOST = `
import { writeSync } from 'node:fs';
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const args = JSON.parse(Buffer.concat(chunks).toString('utf8'));
let r;
try { r = await (await import(process.argv[1])).run(args); } catch (e) { r = { ok: false, detail: 'the adapter threw: ' + String(e && e.stack || e).slice(0, 2000) }; }
writeSync(3, JSON.stringify(r ?? { ok: false, detail: 'the adapter returned nothing' }));
`;
/** Is any process left in process group `pgid`? */
function groupAlive(pgid) {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (e) {
		return e?.code === 'EPERM';
	}
}
// Kills the worker's group when the pipe from worker-run closes without a `done` line first (worker-run died).
const WATCHDOG = `
let done = false;
const kill = () => { if (!done) { try { process.kill(-Number(process.argv[1]), 'SIGKILL'); } catch {} } process.exit(0); };
process.stdin.on('data', (d) => { if (String(d).includes('done')) done = true; });
process.stdin.on('end', kill);
process.stdin.on('error', kill);
`;
const GRACE_MS = Math.max(0, Math.min(600, Number(process.env.ENGSYS_WORKER_GRACE_SEC ?? 5) || 0)) * 1000;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function runContained(args) {
	if (process.platform === 'win32') return { result: await adapter.run(args), leftover: false, timedOut: false };
	// Under a wrapper the adapter host itself starts inside it, so the CLI and every process it starts are confined.
	const hostCmd = [process.execPath, '--input-type=module', '-e', ADAPTER_HOST, pathToFileURL(adapterPath).href];
	let cmd = hostCmd;
	let env = process.env;
	if (wrapper) {
		privateTmp = mkdtempSync(join(sandboxLib.realish(tmpdir()), 'engsys-worker-'));
		let plan;
		try {
			plan = sandboxLib.sandboxPlan({ worktree, gitDirs, tmpDir: privateTmp, outputs: [transcriptPath, lastMessagePath] });
		} catch (e) {
			removePrivateTmp();
			unavailable(`the sandbox for provider "${provider}" could not be built: ${e?.message || e}`, 'Fix the path it names (neither the private TMPDIR nor an output file may overlap a git dir), then re-run.');
		}
		// bwrap binds files, so an output outside the worktree must exist before the run to be writable inside it.
		if (wrapper.kind === 'bwrap') {
			for (const o of [transcriptPath, lastMessagePath]) if (!existsSync(o)) writeFileSync(o, '');
		}
		// The harness gets a private config home inside privateTmp, seeded with credential files only, so the operator's
		// live config is never writable from inside (review of #433, I1).
		const homes = sandboxLib.privateHomes(provider, privateTmp, process.env);
		for (const d of homes.dirs) mkdirSync(d, { recursive: true, mode: 0o700 });
		for (const { from, to } of homes.seed) {
			try {
				if (lstatSync(from).isFile()) {
					copyFileSync(from, to);
					seeded.push(to);
				}
			} catch {
				/* not there: the CLI logs in another way (the keychain, an env token) or not at all */
			}
		}
		// The Keychain is closed inside the sandbox, so a wrapped CLI logs in only from the environment (or, for claude, a
		// copied .credentials.json). Without one it cannot run: refuse before starting it (operator decisions on the review
		// of #433). Only the variable names are printed, never a value; a blank value counts as missing.
		const missingLogin = sandboxLib.credentialProblem(provider, process.env, seeded.length);
		if (missingLogin) {
			removePrivateTmp();
			const names = missingLogin.vars.join(' or ');
			unavailable(
				`provider "${provider}" runs in the sandbox, where the Keychain is closed, and it has no login: ${names} is not set (or is blank)${missingLogin.fileCounts ? ', and no .credentials.json was found to copy' : ''}.`,
				`Export ${names}${provider === 'anthropic' ? ' (`claude setup-token` makes an OAuth token)' : ''}, then re-run; or route the work to another provider.`,
			);
		}
		cmd = sandboxLib.wrapCommand(wrapper, plan, hostCmd);
		env = { ...process.env, TMPDIR: privateTmp, ...homes.env };
	}
	const child = spawn(cmd[0], cmd.slice(1), {
		detached: true, // its own process group
		env,
		stdio: ['pipe', 'inherit', 'inherit', 'pipe'],
	});
	const watchdog = spawn(process.execPath, ['-e', WATCHDOG, String(child.pid)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
	watchdog.on('error', () => {});
	watchdog.stdin.on('error', () => {});
	watchdog.unref();
	const killGroup = (sig = 'SIGKILL') => {
		try {
			process.kill(-child.pid, sig);
		} catch {
			/* already gone */
		}
	};
	const onSignal = () => {
		killGroup();
		process.exit(2);
	};
	process.once('SIGHUP', onSignal);
	process.once('SIGINT', onSignal);
	process.once('SIGTERM', onSignal);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		killGroup();
	}, (timeoutSec + 60) * 1000);
	let raw = '';
	child.stdio[3].on('data', (d) => {
		raw += d;
	});
	const { code, signal } = await new Promise((done) => {
		child.on('error', (e) => done({ code: null, signal: null, error: e }));
		child.on('close', (c, sig) => done({ code: c, signal: sig }));
		child.stdin.end(JSON.stringify(args));
	});
	clearTimeout(timer);
	// The grace period: an honest CLI's children may still be shutting down when the host exits.
	for (let waited = 0; waited < GRACE_MS && groupAlive(child.pid); waited += 100) await sleepMs(100);
	const leftover = groupAlive(child.pid);
	if (leftover) {
		killGroup('SIGTERM');
		for (let i = 0; i < 20 && groupAlive(child.pid); i++) await sleepMs(50);
		if (groupAlive(child.pid)) killGroup('SIGKILL');
		for (let i = 0; i < 40 && groupAlive(child.pid); i++) await sleepMs(50);
	}
	process.removeListener('SIGHUP', onSignal);
	process.removeListener('SIGINT', onSignal);
	process.removeListener('SIGTERM', onSignal);
	try {
		watchdog.stdin.end('done\n'); // the run is over: the watchdog stands down
	} catch {
		/* the watchdog is gone */
	}
	let result;
	try {
		result = JSON.parse(raw);
	} catch {
		result = { ok: false, detail: timedOut ? `the worker did not finish within ${timeoutSec + 60}s and was killed` : `the adapter host gave no result (exit ${code ?? signal})` };
	}
	return { result, leftover, stuck: groupAlive(child.pid), timedOut };
}

// The git layout before the run (engsys#367): `<worktree>/.git` (its type, inode, mode and content) and where git
// says the gitdir and the common dir are. A worker that rewrites the `.git` file to point at a gitdir of its own (the
// redirect probe) changes one of them, and the run is refused before worker-run runs any git again.
let dotGit = join(worktree, '.git');
function dotGitState() {
	let st;
	try {
		st = lstatSync(dotGit);
	} catch {
		return 'missing';
	}
	const kind = st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
	let content = '';
	try {
		content = kind === 'file' ? sha256(readFileSync(dotGit)) : kind === 'symlink' ? readlinkSync(dotGit) : '';
	} catch {
		content = '<unreadable>';
	}
	return JSON.stringify({ kind, dev: st.dev, ino: st.ino, mode: st.mode, content });
}
const gitDirsLine = () => git('rev-parse', '--git-dir', '--git-common-dir');
// Ignored session config never shows in the diff, yet a session (or direnv) that later opens this worktree, or a
// directory under it, would load it: a settings.local.json hook runs as the operator (review of #433). The patterns
// match at any depth and in any letter case (macOS file systems ignore case, so `.CLAUDE/` is `.claude/`). A worker
// that creates, changes or removes such a file is refused.
// The project-level harness config engsys itself installs counts too (.agents hooks, copilot's and gemini's settings).
const SESSION_CONFIG = [
	'**/.claude/**', '**/.envrc', '**/CLAUDE.local.md', '**/.mcp.json',
	'**/.agents/hooks.json', '**/.agents/hooks/**', '**/.github/copilot/settings.json', '**/.gemini/settings.json',
].map((g) => `:(icase,glob)${g}`);
function sessionConfigHashes() {
	const out = new Map();
	for (const rel of gitRaw('ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...SESSION_CONFIG).split('\0').filter(Boolean)) {
		const abs = join(worktree, rel);
		try {
			out.set(rel, lstatSync(abs).isSymbolicLink() ? `<symlink ${readlinkSync(abs)}>` : sha256(readFileSync(abs)));
		} catch {
			out.set(rel, '<unreadable>');
		}
	}
	return out;
}
const dotGitBefore = dotGitState();
// A wrapped run's worktree is moved after the run (relocate()), which `git worktree move` does for a linked worktree.
// A main checkout cannot be moved without breaking every worktree linked to it.
if (wrapper && JSON.parse(dotGitBefore === 'missing' ? '{}' : dotGitBefore).kind !== 'file') {
	unavailable(
		`provider "${provider}" runs in worker-run's sandbox, which moves the worktree after the run, and ${worktree} is not a linked worktree (its .git is not a file).`,
		'Give the package a linked worktree (git worktree add), or route the work to codex or grok.',
	);
}
const gitDirsBefore = gitDirsLine();
const sessionConfigBefore = sessionConfigHashes();
const gitDirs = gitDirsBefore.split('\n').map((d) => resolve(worktree, d.trim())).filter(Boolean);
let privateTmp = null;
let relocated = null; // where relocate() moved the worktree and the outputs
const seeded = [];
// Remove the private TMPDIR, copied credentials and all (review of #433, round 6, I10). A process the worker left behind
// may still be running in the sandbox, which lets it rename anything inside the TMPDIR, so it can keep swapping a folder
// there with a symlink to a folder outside (renamex_np RENAME_SWAP). Any cleanup by path inside the live TMPDIR, an rm
// or a chmod, can then land on that outside folder: a stray that swapped its private config home with a symlink to
// another home made worker-run delete that home's .credentials.json. So the TMPDIR is first renamed to a fresh name in
// its parent, the system TMPDIR, which no profile allows. After that no path the stray can name reaches it, and an *at()
// call on a descriptor it holds is checked against the new path and denied, so the tree is frozen. Only then is it
// removed, whole, never a path inside it by name (a symlink frozen in place would still redirect such a path).
// A worker can `chflags uchg` a file, `chmod` a directory or add a deny ACL so that a plain rm fails; those are undone
// inside the renamed tree first, with nothing that follows a symlink. Anything left is named on stderr.
function removePrivateTmp() {
	if (!privateTmp) return;
	const live = privateTmp;
	privateTmp = null;
	seeded.length = 0; // never removed by path: they go with the whole renamed tree
	const darwin = process.platform === 'darwin';
	const gone = join(dirname(live), `.${basename(live)}.gone-${randomBytes(6).toString('hex')}`);
	const moveAway = () => {
		try {
			renameSync(live, gone);
			return true;
		} catch {
			return false;
		}
	};
	let away = moveAway();
	if (!away && darwin) {
		// The profile denies writes to the TMPDIR folder's own path (sandboxExecProfile), so no worker process can have put
		// a flag or ACL on it, renamed or swapped it, or planted a symlink there; this is a second line only. Even so, both
		// calls take -h, so they never act through a symlink.
		spawnSync('/usr/bin/chflags', ['-h', 'nouchg,nouappnd', live], { stdio: 'ignore' });
		spawnSync('/bin/chmod', ['-h', '-N', live], { stdio: 'ignore' });
		away = moveAway();
	}
	if (!away) {
		console.error(`worker-run: WARNING: could not move the private TMPDIR ${live} out of the sandbox's reach, so it was not removed (a copied credential may still be there). Remove it by hand once no process of the run is left.`);
		return;
	}
	// Inside the renamed tree: flags and ACLs off every directory and regular file, whatever its link count (a hard-linked
	// immutable credential copy must go too). Mode u+rwx only on directories and single-link files: a file the worker
	// hard-linked in from the worktree shares its inode, and a mode change would carry over to the worktree's file.
	// find never follows a symlink, -execdir runs each command beside its file, and chmod and chflags take -h, so nothing
	// here follows one either. Directories are fixed as find reaches them, before it reads them.
	const run = (sel, cmd, end) => spawnSync('/usr/bin/find', [gone, ...sel, '-execdir', ...cmd, '{}', end], { stdio: 'ignore' });
	const h = darwin ? ['-h'] : [];
	const unlock = () => {
		// Twice: a flag inside a directory the worker made unreadable is reached only once its mode is back.
		for (let i = 0; i < 2; i++) {
			if (darwin) {
				run(['-type', 'd'], ['/usr/bin/chflags', '-h', 'nouchg,nouappnd'], ';');
				run(['-type', 'd'], ['/bin/chmod', '-h', '-N'], ';');
				run(['-type', 'f'], ['/usr/bin/chflags', '-h', 'nouchg,nouappnd'], '+');
				run(['-type', 'f'], ['/bin/chmod', '-h', '-N'], '+');
			}
			run(['-type', 'd'], ['/bin/chmod', ...h, 'u+rwx'], ';');
			run(['-type', 'f', '-links', '1'], ['/bin/chmod', ...h, 'u+rwx'], '+');
		}
	};
	const rm = () => {
		try {
			rmSync(gone, { recursive: true, force: true });
		} catch {
			/* checked below */
		}
		return !existsSync(gone);
	};
	if (!rm()) {
		unlock();
		rm();
	}
	if (existsSync(gone)) {
		console.error(`worker-run: WARNING: could not remove ${gone} (the private TMPDIR, moved out of the sandbox's reach; a copied credential may still be there). Remove it by hand.`);
	}
}
process.on('exit', removePrivateTmp);

let contained;
const runStarted = performance.now();
try {
	contained = await runContained({
		frame,
		worktree,
		packageDir,
		model,
		effort,
		role,
		timeoutSec,
		transcriptPath,
		lastMessagePath,
		providerConfig: pconf,
	});
} finally {
	removePrivateTmp();
}
const run = contained.result;
const runMs = performance.now() - runStarted;

// A timeout is its own outcome in the dispatch log (engsys#458), so timeouts can be counted. Each adapter kills its CLI
// at timeoutSec and says so in its result (timedOut: spawnSync's ETIMEDOUT, or the API call's TimeoutError), and
// worker-run kills the adapter host 60 s later. An adapter that says nothing either way (one written before this field)
// is judged by the clock: a failed run (no result, a non-zero exit or a signal) after timeoutSec had passed. The clock
// alone would misjudge an adapter that spends time before its timer starts (grok probes its route first), so an
// adapter's own answer wins. A run that succeeded is never a timeout, however long it took.
const runFailed = !run || run.ok !== true || run.status !== 0 || Boolean(run.signal);
const timedOut =
	contained.timedOut === true ||
	(typeof run?.timedOut === 'boolean' ? run.timedOut : runFailed && runMs >= timeoutSec * 1000);

// Token usage by billing class (engsys#450), when the adapter reports it. Only the six known fields are kept, so an
// adapter's result cannot put other keys or large values into the log row: token counts and turns as non-negative
// integers, cost_usd as a non-negative number, anything else null. cost_usd is the claude CLI's price for the model
// from Anthropic's API price table: on a subscription (OAuth) login it is the equivalent API price, not a charge, and
// for a provider that remaps the CLI to another vendor's model (deepseek) it prices the wrong model. So it is kept for
// the anthropic provider only, and logged as null for every other.
const USAGE_COUNTS = ['input', 'cache_write', 'cache_read', 'output', 'turns'];
const PRICES_OWN_MODEL = new Set(['anthropic']);
const usage =
	run && typeof run.usage === 'object' && run.usage !== null
		? {
				...Object.fromEntries(USAGE_COUNTS.map((k) => [k, Number.isSafeInteger(run.usage[k]) && run.usage[k] >= 0 ? run.usage[k] : null])),
				cost_usd:
					PRICES_OWN_MODEL.has(provider) && typeof run.usage.cost_usd === 'number' && Number.isFinite(run.usage.cost_usd) && run.usage.cost_usd >= 0
						? run.usage.cost_usd
						: null,
			}
		: null;

function logRun(exit, extra = {}) {
	try {
		const row = {
			ts: new Date().toISOString(),
			run_id: manifest.run_id,
			provider,
			role,
			model,
			sandbox: runSandbox,
			exit,
			...(timedOut ? { outcome: 'timed_out', timeout_sec: timeoutSec } : {}),
			...extra,
			...(usage ? { usage } : {}),
		};
		const fd = openLog(fsc.O_WRONLY | fsc.O_APPEND | fsc.O_CREAT);
		if (fd === null) {
			console.error(`worker-run: the dispatch log ${logPath} is not a regular file with one link (or tmp/ is not a directory); this run's row was not written.`);
			return;
		}
		try {
			writeSync(fd, JSON.stringify(row) + '\n');
		} finally {
			closeSync(fd);
		}
	} catch {
		/* the log is advisory; never let it change the exit path */
	}
}

// unavailable() that also records the attempt, for everything after spawn.
function unavailableLogged(what, remedy) {
	logRun(2, { reason: what.slice(0, 160) });
	if (relocated) console.error(`\nNext: the worktree is now ${relocated.to} (moved out of the sandbox's reach); reset or remove it there. ${relocated.from} is not read again.`);
	unavailable(what, remedy);
}

// ---------------------------------------------------------------------------
// After a wrapped run: move what worker-run reads out of the sandbox's reach (review of #433, round 3, I6).
// A process the worker left behind outside its process group is still in the sandbox, which allows writes by path
// only. Moving the worktree (`git worktree move`, run against the common dir the worker cannot write, hardened) and
// the transcript and final message to fresh paths with a random suffix, which the profile does not name, leaves it
// nothing it can write that worker-run or the conductor reads: a write by path to the new place is denied, and one to
// the old place lands in a path nothing reads. An inode it reached before the move (a descriptor or mmap it holds, a
// hard link it made elsewhere) moves with the tree, so every regular file under the new paths is then replaced with
// an APFS clone: each old inode is left reachable only through what the stray holds, which nothing reads (review of
// #433, round 4, I7 and I8; no lsof, whose escaped names misled an earlier pass). Clones share blocks,
// so this is cheap and a sparse file stays sparse (M6). Where cloning fails (not APFS), the run is refused. Afterwards
// every file must have one link. No process is signalled. The process can still read, and use the network, until it
// exits.
// ---------------------------------------------------------------------------
function relocate() {
	const rand = randomBytes(8).toString('hex');
	const oldWt = worktree;
	const newWt = `${oldWt}.run-${rand}`;
	const common = gitDirs[1] || gitDirs[0];
	try {
		execFileSync('git', [...GIT_HARDEN, '--git-dir', common, 'worktree', 'move', oldWt, newWt], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
	} catch (e) {
		unavailableLogged(
			`the worktree could not be moved out of the sandbox's reach after the run: ${String(e?.stderr || e?.message || e).trim().slice(0, 300)}`,
			'A process the worker left behind could still write it. Remove the worktree (git worktree remove --force), recreate it, and re-run.',
		);
	}
	relocated = { from: oldWt, to: newWt }; // so that a refusal from here on names where the worktree is now
	const rebase = (p) => (p === oldWt || p.startsWith(oldWt + '/') ? newWt + p.slice(oldWt.length) : p);
	const rebaseKeys = (m) => new Map([...m].map(([k, v]) => [rebase(k), v]));
	worktree = newWt;
	dotGit = rebase(dotGit);
	logPath = rebase(logPath);
	packageDir = rebase(packageDir);
	packageAreaRoots = packageAreaRoots.map(rebase);
	packageAreaBefore = rebaseKeys(packageAreaBefore);
	issueJsonBefore = rebaseKeys(issueJsonBefore);
	// The run's own output directory moves with the worktree when the package is inside it, else to a fresh name
	// beside itself.
	const outRoots = [];
	if (rebase(runDir) !== runDir) runDir = rebase(runDir);
	else {
		const to = join(dirname(runDir), `run-${rand}`);
		renameSync(runDir, to);
		runDir = to;
		outRoots.push(to);
	}
	transcriptPath = join(runDir, basename(transcriptPath));
	lastMessagePath = join(runDir, basename(lastMessagePath));
	for (const p of [transcriptPath, lastMessagePath]) runOutputs.add(p);
	runOutputs.add(join(packageDir, 'frame.txt'));
	// Each root is cloned whole beside itself with `cp -c -R -p` (clonefile per file; symlinks copied as symlinks, not
	// followed; hard links inside the tree become separate files; sockets are not copied), then swapped in by two
	// renames. `cp -c` falls back to a full copy, without a word, off APFS and for any file it cannot clone on APFS.
	// A copy is a fresh inode too, so the swap holds either way; only the cost changes (a sparse file is copied in full).
	// The volume is checked first, so a whole tree off APFS is refused rather than copied. Node's own clone flag does
	// not clone on macOS.
	const roots = [newWt, ...outRoots];
	const notApfs = roots.filter((r) => sandboxLib.volumeType(r) !== 'apfs');
	if (notApfs.length) {
		unavailableLogged(
			`the moved worktree is not on APFS (${notApfs.join(', ')}), so its files cannot be replaced with clones, and a process the worker left behind could still write one through an inode it reached before the move.`,
			'Keep worktrees for wrapped runs on an APFS volume, recreate this one, and re-run.',
		);
	}
	for (const r of roots) {
		const clone = `${r}.clone-${rand}`;
		const old = `${r}.old-${rand}`;
		// User flags a worker set (uchg, uappnd) would be copied onto the clones; it owns nothing else here.
		spawnSync('/usr/bin/chflags', ['-R', 'nouchg,nouappnd', r], { stdio: 'ignore' });
		const cp = spawnSync('/bin/cp', ['-c', '-R', '-p', r, clone], { encoding: 'utf8' });
		if (cp.status !== 0) {
			// The partial clone is worker-run's own; remove it, or name it.
			spawnSync('/bin/chmod', ['-R', 'u+rwx', clone], { stdio: 'ignore' });
			try {
				rmSync(clone, { recursive: true, force: true });
			} catch {
				/* named below */
			}
			unavailableLogged(
				`${r} could not be replaced with a clone (cp -c: ${String(cp.stderr || cp.error?.message || cp.status).trim().slice(0, 300)}); a process the worker left behind could still write a file there through an inode it reached before the move.${existsSync(clone) ? ` The partial clone ${clone} could not be removed; remove it by hand.` : ''}`,
				'Remove the worktree, recreate it, and re-run.',
			);
		}
		renameSync(r, old);
		renameSync(clone, r);
		spawnSync('/bin/chmod', ['-R', 'u+rwx', old], { stdio: 'ignore' });
		try {
			rmSync(old, { recursive: true, force: true });
		} catch {
			console.error(`worker-run: WARNING: could not remove ${old} (the tree as it was before the clone pass; nothing reads it). Remove it by hand.`);
		}
	}
	const files = [];
	const walk = (dir) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, e.name);
			if (e.isDirectory()) walk(abs);
			else if (e.isFile()) files.push(abs);
		}
	};
	for (const r of roots) walk(r);
	const linked = files.filter((f) => {
		try {
			return lstatSync(f).nlink !== 1;
		} catch {
			return true;
		}
	});
	if (linked.length) {
		unavailableLogged(
			`after the clone pass, ${linked.length} file(s) under the moved paths still have another link or are gone: ${linked.slice(0, 3).map((f) => JSON.stringify(f)).join(', ')}.`,
			'Remove the worktree, recreate it, and re-run.',
		);
	}
	relocated = { from: oldWt, to: newWt, transcript: transcriptPath, last_message: lastMessagePath, cloned: files.length };
	console.log(`worker-run: moved out of the sandbox's reach: worktree → ${newWt}`);
	console.log(`worker-run: moved out of the sandbox's reach: transcript → ${transcriptPath}`);
	console.log(`worker-run: moved out of the sandbox's reach: final msg → ${lastMessagePath}`);
	console.log(`worker-run: every file under the moved paths was replaced with a clone (${files.length} file(s)), so no inode reached before the move is read.`);
	// The package points at the new place too: a later run of this package, and the conductor, read it.
	writeFileSync(join(packageDir, 'worktree.json'), JSON.stringify(relocated, null, 2) + '\n');
	runOutputs.add(join(packageDir, 'worktree.json'));
	packageAreaBefore.delete(join(packageDir, 'worktree.json')); // an earlier run's record, now rewritten by this one
}

/**
 * `--out`: a copy of the transcript, made once the run's outputs are out of the sandbox's reach (after relocate() for
 * a wrapped run). Written to a fresh file and renamed into place, so a link or symlink left at the path is replaced,
 * never written through.
 */
function copyOut() {
	if (!outCopy) return;
	try {
		const fresh = `${outCopy}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
		writeFileSync(fresh, existsSync(transcriptPath) ? readFileSync(transcriptPath) : '', { flag: 'wx' });
		renameSync(fresh, outCopy);
		console.log(`worker-run: transcript copied to --out ${outCopy}`);
	} catch (e) {
		console.error(`worker-run: WARNING: could not copy the transcript to --out ${outCopy}: ${e?.message || e}. It is at ${transcriptPath}.`);
	}
}

// First, before any other check runs git: is the git layout the one the run started with?
{
	const dotGitAfter = dotGitState();
	if (dotGitAfter !== dotGitBefore) {
		unavailableLogged(
			`the ${role} worker changed ${dotGit} during the run (before: ${dotGitBefore}, after: ${dotGitAfter}).`,
			'A worker never writes the git layout: a rewritten .git can point every later git call at a gitdir the worker built. Remove the worktree, recreate it from the package head, and route the work elsewhere.',
		);
	}
	const gitDirsAfter = gitDirsLine();
	if (gitDirsAfter !== gitDirsBefore) {
		unavailableLogged(
			`the ${role} worker changed where git finds the repository (git-dir and common dir were ${JSON.stringify(gitDirsBefore)}, now ${JSON.stringify(gitDirsAfter)}).`,
			'Remove the worktree, recreate it from the package head, and route the work elsewhere.',
		);
	}
	if (wrapper) relocate();
	copyOut();
	const sessionConfigAfter = sessionConfigHashes();
	const touched = [...new Set([...sessionConfigBefore.keys(), ...sessionConfigAfter.keys()])]
		.filter((r) => sessionConfigBefore.get(r) !== sessionConfigAfter.get(r))
		.sort();
	if (touched.length) {
		unavailableLogged(
			`the ${role} worker created, changed or removed ignored session config the diff does not show: ${touched.slice(0, 5).join(', ')}${touched.length > 5 ? ` and ${touched.length - 5} more` : ''}.`,
			'A session or direnv opened in this worktree would load it. Delete it (or reset the worktree), and never open a worker\'s worktree as a session.',
		);
	}
}

if (contained.leftover || contained.stuck) {
	unavailableLogged(
		`the ${role} worker left process(es) running after it finished${contained.stuck ? ', and they could not be killed' : '; they were killed'}.`,
		'A worker must end every process it starts: one that outlives the run can rewrite files after every check. Reset the worktree, rebuild the package, and re-run (or route to another provider).',
	);
}

// A file of a package that existed before the run and is now changed or gone, or a new file in this package, is
// the worker writing its own envelope. A new package directory elsewhere is not (worker-package builds them, and
// --expect-package-hash anchors each one).
{
	const after = packageAreaHashes();
	const touched = [
		...[...packageAreaBefore].filter(([p, h]) => after.get(p) !== h).map(([p]) => p),
		...[...after.keys()].filter((p) => !packageAreaBefore.has(p) && p.startsWith(packageDir + '/')),
	].sort();
	if (touched.length) {
		unavailableLogged(
			`the ${role} worker changed a work package during the run: ${touched.slice(0, 5).join(', ')}${touched.length > 5 ? ` and ${touched.length - 5} more` : ''}.`,
			'A package is the conductor\'s, never the worker\'s. Delete it, rebuild it with worker-package, and dispatch the new one with --expect-package-hash.',
		);
	}
}

if (timedOut) {
	unavailableLogged(
		`the worker ran past its time limit (${timeoutSec}s) and was killed${typeof run?.status === 'number' && run.status !== 0 ? ` (it exited ${run.status}${run.signal ? `, signal ${run.signal}` : ''})` : run?.signal ? ` (signal ${run.signal})` : ''}${run?.detail ? `: ${run.detail}` : ''}.`,
		`Read ${transcriptPath}, then split the work, raise timeout_sec, or fall back.`,
	);
}
if (!run.ok) {
	unavailableLogged(`adapter failed: ${run.detail || '(no detail)'}`, `Read the transcript at ${transcriptPath}, then re-run or fall back.`);
}
// A non-zero exit or a signal means the worker did not finish, whatever it
// printed on the way. A stub that printed CLEAN and then exited 9 — or died on
// SIGTERM/timeout — must never count.
if (run.status !== 0) {
	unavailableLogged(
		`the worker process exited ${run.status}${run.signal ? ` (signal ${run.signal})` : ''}.`,
		`Read ${transcriptPath}, then re-run or fall back.`,
	);
}

// ---------------------------------------------------------------------------
// Parse the protocol footer — from the FINAL MESSAGE only, never the
// transcript. The transcript contains the prompt echoed back, including the
// frame's own worked example of the footer; any transcript grep can be
// satisfied by a run that merely repeated its instructions.
// ---------------------------------------------------------------------------

const finalMessage = existsSync(lastMessagePath) ? readFileSync(lastMessagePath, 'utf8') : '';
const lines = finalMessage.split(/\r?\n/);
while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();

const footerRe =
	role === 'review'
		? /^VERDICT:[ \t]*(CLEAN|FINDINGS)[ \t]*$/
		: /^STATUS:[ \t]*(IMPLEMENTED|COMPLETE|REFUSED|BLOCKED)[ \t]*$/;
const lastLine = lines.length ? lines[lines.length - 1] : '';
const concluded = footerRe.exec(lastLine);
if (!concluded) {
	unavailableLogged(
		`the worker did not END with the required ${role === 'review' ? 'VERDICT' : 'STATUS'} line` +
			(lastLine ? ` — its last line was: ${JSON.stringify(lastLine.slice(0, 120))}` : ' (empty final message)') +
			'.\n            A footer quoted mid-message is not a conclusion; auth expiry, quota\n' +
			'            exhaustion, idle-without-report and truncation also land here.',
		`Read ${lastMessagePath} and ${transcriptPath}, then re-run or fall back.`,
	);
}
const outcome = concluded[1];

// Ambiguity is not a pass: a CLEAN conclusion after a FINDINGS statement (or
// the reverse) means we do not know what it meant, and the safe reading of
// "I am not sure" is never "merge it".
if (role === 'review') {
	const allStated = [...new Set([...finalMessage.matchAll(/^VERDICT:[ \t]*(CLEAN|FINDINGS)[ \t]*\r?$/gm)].map((m) => m[1]))];
	if (allStated.length > 1) {
		unavailableLogged(
			`the reviewer emitted contradictory verdicts (${allStated.join(' and ')}); it ended with ${outcome}.`,
			`Read ${lastMessagePath} and adjudicate by hand, or re-run.`,
		);
	}
}

// The RECEIPT is the line immediately above the footer. It proves enumeration:
// the worker saw THIS envelope and accepted THESE issues as binding. It does
// not prove obedience — the conductor's independent gate run proves that.
const receiptLine = lines.length >= 2 ? lines[lines.length - 2] : '';
const receipt = /^RECEIPT:[ \t]*(.+)$/.exec(receiptLine);
if (!receipt) {
	unavailableLogged(
		`no RECEIPT line directly above the footer — got: ${JSON.stringify(receiptLine.slice(0, 120))}`,
		'The worker did not confirm what it read. Re-run once with a smaller package, then fall back.',
	);
}
const fields = {};
for (const m of receipt[1].matchAll(/([a-z-]+)=([^\s]+)/g)) fields[m[1]] = m[2];

if (fields.package !== hash8) {
	unavailableLogged(
		`receipt echoes package=${fields.package || '(missing)'} but this envelope is ${hash8}.`,
		'The worker did not read this package (or answered for a different run).',
	);
}
const ackedIssues = (fields.issues || '')
	.split(',')
	.map((s) => s.replace(/^#/, '').trim())
	.filter(Boolean)
	.map(Number)
	.sort((a, b) => a - b);
const wantIssues = [...issues].sort((a, b) => a - b);
if (ackedIssues.join(',') !== wantIssues.join(',')) {
	unavailableLogged(
		`receipt enumerates issues [${ackedIssues.join(',')}] but the contract is [${wantIssues.join(',')}].`,
		'The binding set was not fully acknowledged. Re-run or fall back.',
	);
}
if (hasFocus && !fields.hypotheses) {
	unavailableLogged(
		'focus.md carried hypotheses but the receipt has no hypotheses= field.',
		'The premise check was not confirmed. Re-run or fall back.',
	);
}

// Fix round: every Critical/Warning finding id needs an explicit ACK. An
// unacked finding is a finding that did not land, regardless of diff vibes.
if (manifest.fix_round) {
	const acks = new Map(
		[...finalMessage.matchAll(/^FINDING-ACK:[ \t]*(F\d+)[ \t]*(?:→|->)[ \t]*(fixed|disputed|deferred)\b.*$/gm)].map((m) => [m[1], m[2]]),
	);
	const missing = findingIds.filter((id) => !acks.has(id));
	if (missing.length) {
		unavailableLogged(
			`fix round is missing FINDING-ACK for: ${missing.join(', ')}.`,
			'Every Critical/Warning finding must be acked fixed | disputed | deferred with evidence.',
		);
	}
	const summary = [...acks.entries()].map(([id, s]) => `${id}:${s}`).join(' ');
	console.log(`worker-run: acks — ${summary}`);
}

// ---------------------------------------------------------------------------
// Post-run tree checks. Read-only roles must leave the tree byte-identical;
// implement must have changed it iff it claims to have implemented.
// ---------------------------------------------------------------------------

const headAfter = git('rev-parse', 'HEAD');
// The issue contract is not the worker's to write: any tmp/issue-*.json created, changed or removed during the
// run is tampering, whatever the role and whether or not git can see the file.
{
	const after = issueJsonHashes();
	const touched = [...new Set([...issueJsonBefore.keys(), ...after.keys()])].filter((p) => issueJsonBefore.get(p) !== after.get(p)).sort();
	if (touched.length) {
		unavailableLogged(
			`the ${role} worker wrote the issue contract: ${touched.join(', ')} ${touched.length === 1 ? 'was' : 'were'} created, changed or removed during the run.`,
			'The contract is frozen before dispatch and is never the worker\'s to write. Re-run start-gate.mjs for the issue, reset the worktree, and re-run.',
		);
	}
}
if (readOnly) {
	const fingerprintAfter = treeFingerprint();
	if (headAfter !== head || fingerprintAfter !== fingerprintBefore) {
		unavailableLogged(
			`the ${role} worker left the worktree changed — HEAD ${head.slice(0, 7)} → ${headAfter.slice(0, 7)}` +
				(fingerprintAfter !== fingerprintBefore ? ', and file contents differ' : '') +
				`\n            (its outcome was ${outcome}, and it describes a tree that is no longer here)`,
			'Reset the worktree to the frozen commit and re-run.',
		);
	}
} else {
	if (headAfter !== head) {
		unavailableLogged(
			`the implement worker moved HEAD ${head.slice(0, 7)} → ${headAfter.slice(0, 7)} — workers do not commit.`,
			'Reset to the package head, keep the tree changes if attributable, and re-run the protocol.',
		);
	}
	// The runner's own artifacts (packages, transcripts, frames) live under
	// tmp/worker-package/ and must not read as worker output — without this
	// filter a clean REFUSED run "mutated the tree" by containing its own
	// envelope, and an unchanged IMPLEMENTED run looked changed. `-uall` is
	// load-bearing: the default compacts untracked dirs to `?? tmp/`, which the
	// path filter cannot see through — per-file listing makes it exact.
	// `-z` records, never trimmed: git()'s `.trim()` ate the leading space of " M path" on the first line, and
	// `slice(3)` then cut the first letter of the path (review F4). A rename or copy is "XY new\0old\0".
	const records = gitRaw('status', '--porcelain=v1', '-z', '-uall').split('\0');
	const entries = [];
	for (let i = 0; i < records.length; i++) {
		if (!records[i]) continue;
		const xy = records[i].slice(0, 2);
		entries.push({ xy, path: records[i].slice(3), orig: /[RC]/.test(xy) ? (records[++i] ?? null) : null });
	}
	const changedEntries = entries
		.filter((e) => !e.path.startsWith('tmp/worker-package/'))
		// ...nor does a start-gate tmp/issue-<n>.json that was already there before dispatch: it is byte-identical
		// (any change was refused above as tampering), so it is not worker output. Nothing else is filtered.
		.filter((e) => !(/^tmp\/issue-\d+\.json$/.test(e.path) && issueJsonBefore.has(join(worktree, e.path))));
	const changed = changedEntries.map((e) => `${e.xy} ${e.orig ? `${e.orig} -> ` : ''}${e.path}`);
	const changedPaths = changedEntries.flatMap((e) => (e.orig ? [e.path, e.orig] : [e.path]));
	if (outcome === 'IMPLEMENTED' && !changed.length) {
		unavailableLogged(
			'STATUS: IMPLEMENTED with an unchanged tree.',
			`Nothing was produced, whatever the transcript says. Read ${transcriptPath}.`,
		);
	}
	if ((outcome === 'REFUSED' || outcome === 'BLOCKED') && changed.length) {
		unavailableLogged(
			`STATUS: ${outcome} but the tree was mutated (${changed.length} path(s)) — the state is unattributable.`,
			'Reset the worktree; read the final message for the refusal evidence.',
		);
	}
	if (changed.length) {
		console.log(`worker-run: tree changes (uncommitted, conductor commits per issue):`);
		for (const c of changed.slice(0, 40)) console.log(`  ${c}`);
		if (changed.length > 40) console.log(`  … and ${changed.length - 40} more`);
	}
	if (outcome === 'IMPLEMENTED' && changed.length) {
		// A contract that existed but was ignored or unreadable (manifest
		// issue_contract: no meta source, ignored blocks) leaves no meta line in
		// the package. That is missing_issue_meta, never a reason to skip the check
		// (SPEC-2026-INTENT-GRADIENT Architecture § 7), even where contract-check.mjs
		// is absent. worker-package refuses to build such a package; this covers one
		// built some other way.
		const blocked = Object.entries(manifest.issue_contract || {})
			.filter(([, c]) => c && !c.metaSource && Array.isArray(c.ignored) && c.ignored.length)
			.map(([n, c]) => `missing_issue_meta: issue #${n}'s contract could not be trusted or read (${c.ignored.map((x) => `${x.where}: ${x.reason}`).join('; ')})`);
		if (checker || checkerError || blocked.length) {
			try {
				if (checkerError) throw checkerError;
				const verifyContract = checker ? checker.verifyContract : null;
				// Trust cannot be decided from a bare body (Architecture § 6 "Inputs"): the check takes the contract
				// frozen before dispatch (above), never a body and never a fetch. An absent, unreadable or mismatched
				// contract fails closed, so `spec_not_shipped` cannot be skipped on this path.
				if ((verifyContract && bodyIssues.length) || blocked.length) {
					const checked = verifyContract && bodyIssues.length
						? issueJsonErrors.length
							? { ok: false, status: issueJsonErrors.every((e) => e.startsWith('issue_json_missing')) ? 'issue_json_missing' : 'invalid_issue_json', errors: issueJsonErrors }
							: verifyContract({
									repoRoot: worktree,
									issueContracts,
									issueNumbers,
									changedFiles: changedPaths,
									// The base side (tier, CT-* ids, presence) is the package's frozen head commit, read from
									// git: the worker cannot move HEAD (checked above) and its edits are uncommitted, so its own
									// rewrite of a cited spec cannot change what it is checked against. The head side (the
									// shipped status and Outcome) is the worker's working tree.
									specSource: { kind: 'git', root: worktree, ref: head },
									headSource: { kind: 'fs', root: worktree },
								})
						: { ok: true, status: 'ok', errors: [] };
					const cc = blocked.length ? { ...checked, ok: false, status: 'missing_issue_meta', errors: [...blocked, ...checked.errors] } : checked;
					// A warning such as spec_issues_unchecked is shown whether or not the check passed (#496).
					if (Array.isArray(cc.warnings) && cc.warnings.length) console.error(`worker-run: contract-check warnings: ${cc.warnings.join(', ')}`);
					if (!cc.ok) {
						console.error(`worker-run: contract-check warnings/errors: ${cc.errors.join('; ')}`);
						if (process.env.ENGSYS_ENFORCE_CONTRACT_CHECK === '1') {
							unavailableLogged(
								`contract-check failed: ${cc.errors.join('; ')}`,
								cc.status === 'missing_issue_meta'
									? 'An operator posts the contract (meta block first) as a comment on the issue, then rebuild the package with worker-package.'
									: cc.status === 'issue_json_missing'
										? 'No contract to check against: run start-gate.mjs <n> --repo <owner/name>, rebuild the package with worker-package (it freezes the contract), and dispatch the new package.'
										: cc.status === 'invalid_issue_json'
											? 'The contract on hand is malformed or for another issue: run start-gate.mjs <n> --repo <owner/name> from the main checkout, rebuild the package with worker-package, and dispatch it.'
										: 'Fix undeclared touches, missing CT-* test cases or an unshipped Tier S spec, or add ### Co-commit justification.',
							);
						}
					} else {
						console.log(`worker-run: contract-check OK (${cc.status})`);
					}
				}
			} catch (err) {
				if (process.env.ENGSYS_ENFORCE_CONTRACT_CHECK === '1') {
					unavailableLogged(
						`contract-check threw an error under enforcement: ${err?.message || err}`,
						'Inspect core/lib/contract-check.mjs and the package contract files.',
					);
				}
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Verdict → exit. 0 only for an unambiguous positive on an intact protocol.
// ---------------------------------------------------------------------------

const tokens = run.tokens ?? null;
const positive = outcome === 'CLEAN' || outcome === 'IMPLEMENTED' || outcome === 'COMPLETE';
const exit = positive ? 0 : 1;
logRun(exit, { outcome, tokens });

console.log(`\nworker-run: ${role === 'review' ? 'VERDICT' : 'STATUS'}: ${outcome}${tokens ? `  (tokens=${tokens})` : ''}`);
console.log(`worker-run: receipt   → package=${hash8} issues=${wantIssues.map((n) => `#${n}`).join(',')}${fields.hypotheses ? ` hypotheses=${fields.hypotheses}` : ''} sandbox=${runSandbox}`);
console.log(`worker-run: final msg → ${lastMessagePath}`);
console.log(`worker-run: transcript → ${transcriptPath}`);
if (role === 'implement' && exit === 0) {
	console.log('\nworker-run: NOT verified. Run verify.md yourself, commit per issue with a');
	console.log(`worker-run: \`Worker: ${provider}/${model}\` trailer, then review on ANOTHER family.`);
}
if (relocated) {
	console.log(
		`\nNext: work in ${relocated.to} (the worktree moved out of the sandbox's reach; ${relocated.from} is not read again): verify and commit there, and build the next package with --worktree ${relocated.to}.`,
	);
}
process.exit(exit);
