// _sandbox.mjs — the OS sandbox worker-run wraps a worker in (engsys#367).
//
// Four adapters run a harness CLI with no sandbox of its own: `anthropic` and `deepseek` (the `claude` CLI through
// _claude-cli.mjs), `copilot` and `agy`/`antigravity`. A prefix deny-list in a CLI's tool policy is not a boundary
// (`/usr/bin/git push`, `env git push`, `sh -c '…'` all pass it), so worker-run runs the whole adapter process, and
// everything it starts, inside an OS wrapper:
//   - macOS: /usr/bin/sandbox-exec with the profile sandboxExecProfile() builds;
//   - Linux: bwrap (from a fixed list of system paths, never PATH) with the arguments bwrapArgs() builds.
// Inside it, writes are allowed only to the worktree, a private per-run TMPDIR, the run's own output files and the
// adapter's harness state paths (STATE_PATHS, fixed here and pinned by worker-run.test.sh). `<worktree>/.git`, the
// gitdir it names and the common dir are read-only even though the worktree holds `.git`. The network stays open:
// the model APIs need it.
//
// WORKER_SANDBOX is the built-in table providers.json records (lib/render.js keeps the same table, and
// worker-run.test.sh checks the two agree). No config can change the marking of a provider it names. `provider` means
// the CLI brings its own sandbox (codex's workspace-write, grok's read-only route) and worker-run does not wrap it;
// `none` means worker-run must.

import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export const WORKER_SANDBOX = Object.freeze({
	codex: 'provider',
	grok: 'provider',
	anthropic: 'none',
	deepseek: 'none',
	copilot: 'none',
	agy: 'none',
	antigravity: 'none',
});

/**
 * How a worker is sandboxed: the built-in table for every provider it names, whatever providers.json says; for any
 * other adapter, providers.json's own `sandbox` value when it is `provider`, else `none` (fail toward wrapping).
 */
export function sandboxOf(name, recorded) {
	if (Object.hasOwn(WORKER_SANDBOX, name)) return WORKER_SANDBOX[name];
	return recorded === 'provider' ? 'provider' : 'none';
}

/** The harness CLI each wrapped adapter runs. */
const HARNESS = Object.freeze({ anthropic: 'claude', deepseek: 'claude', copilot: 'copilot', agy: 'agy', antigravity: 'agy' });

/**
 * The harness state paths an adapter may write, besides the worktree and the private TMPDIR. Fixed per harness, never
 * taken from config. Each entry is { kind: 'dir' | 'file-prefix', path }. A 'file-prefix' entry covers a file and its
 * siblings that extend its name (an atomic rewrite's temporary file, a backup).
 *   claude:  $CLAUDE_CONFIG_DIR when set, ~/.claude, and ~/.claude.json*
 *   copilot: $COPILOT_HOME when set, and ~/.copilot
 *   agy:     ~/.gemini (where the Antigravity CLI keeps its config, history and tmp)
 */
export function statePaths(name, env = process.env) {
	const home = env.HOME;
	const harness = HARNESS[name];
	if (!harness || !home) return [];
	const abs = (p) => resolve(p);
	if (harness === 'claude') {
		return [
			...(env.CLAUDE_CONFIG_DIR ? [{ kind: 'dir', path: abs(env.CLAUDE_CONFIG_DIR) }] : []),
			{ kind: 'dir', path: join(home, '.claude') },
			{ kind: 'file-prefix', path: join(home, '.claude.json') },
		];
	}
	if (harness === 'copilot') {
		return [...(env.COPILOT_HOME ? [{ kind: 'dir', path: abs(env.COPILOT_HOME) }] : []), { kind: 'dir', path: join(home, '.copilot') }];
	}
	return [{ kind: 'dir', path: join(home, '.gemini') }];
}

const BWRAP_PATHS = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'];

/**
 * The wrapper this host has: { kind: 'sandbox-exec' | 'bwrap', bin } or null. Fixed system paths only, so PATH cannot
 * substitute a wrapper. ENGSYS_SANDBOX_ASSUME_MISSING=1 makes a host with a wrapper behave as one without (tests of the
 * refusal); it can only make a run stricter, since a missing wrapper refuses unless the run opts in.
 */
export function detectWrapper({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
	if (env.ENGSYS_SANDBOX_ASSUME_MISSING === '1') return null;
	if (platform === 'darwin') return exists('/usr/bin/sandbox-exec') ? { kind: 'sandbox-exec', bin: '/usr/bin/sandbox-exec' } : null;
	if (platform === 'linux') {
		const bin = BWRAP_PATHS.find((p) => exists(p));
		return bin ? { kind: 'bwrap', bin } : null;
	}
	return null;
}

/** The real path of p, or of its nearest existing ancestor with the rest appended (a path that does not exist yet). */
export function realish(p) {
	const parts = [];
	let cur = resolve(p);
	for (;;) {
		try {
			return join(realpathSync(cur), ...parts.reverse());
		} catch {
			const parent = resolve(cur, '..');
			if (parent === cur) return resolve(p);
			parts.push(cur.slice(parent.length).replace(/^[/\\]+/, ''));
			cur = parent;
		}
	}
}

const within = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The plan for one wrapped run: { writable: [{kind, path}], readOnly: [path] }, every path real. Throws when a
 * writable path other than the worktree overlaps a git dir, so no git dir can be reached through a state path.
 */
export function sandboxPlan({ name, worktree, gitDirs, tmpDir, outputs = [], env = process.env }) {
	const wt = realish(worktree);
	const readOnly = [...new Set([join(wt, '.git'), ...gitDirs.map(realish)])];
	const extra = [
		{ kind: 'dir', path: realish(tmpDir) },
		...statePaths(name, env).map((e) => ({ kind: e.kind, path: realish(e.path) })),
		...outputs.map((o) => ({ kind: 'file', path: realish(o) })),
	].filter((e) => !within(e.path, wt));
	for (const e of extra) {
		for (const g of readOnly) {
			if (within(e.path, g) || within(g, e.path)) throw new Error(`the writable path ${e.path} overlaps the git dir ${g}`);
		}
	}
	return { writable: [{ kind: 'dir', path: wt }, ...extra], readOnly };
}

const sbString = (s) => {
	if (/[\0\n\r]/.test(s)) throw new Error(`a sandbox path holds a control character: ${JSON.stringify(s)}`);
	return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
};
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** The sandbox-exec profile: writes denied everywhere but the plan's writable paths and /dev; the git dirs last. */
export function sandboxExecProfile(plan) {
	const allow = plan.writable.map((e) => {
		if (e.kind === 'dir') return `(subpath ${sbString(e.path)})`;
		if (e.kind === 'file') return `(literal ${sbString(e.path)})`;
		return `(regex ${sbString(`^${reEscape(e.path)}`)})`;
	});
	return [
		'(version 1)',
		'(allow default)',
		'(deny file-write*)',
		`(allow file-write* (subpath "/dev") ${allow.join(' ')})`,
		// Later rules win: the git dirs stay read-only though the worktree around `.git` is writable.
		`(deny file-write* ${plan.readOnly.map((p) => `(subpath ${sbString(p)})`).join(' ')})`,
	].join('\n');
}

/**
 * bwrap arguments: the root bound read-only (with /proc under it), /dev fresh, each writable path bound read-write (a
 * 'file-prefix' entry only as the existing file: bwrap binds paths, not prefixes), then each git dir bound read-only
 * over it. No --proc: a fresh procfs needs a pid namespace, and worker-run must still reach the group from outside.
 */
export function bwrapArgs(plan, { exists = existsSync } = {}) {
	const a = ['--ro-bind', '/', '/', '--dev', '/dev'];
	for (const e of plan.writable) if (exists(e.path)) a.push('--bind', e.path, e.path);
	for (const p of plan.readOnly) if (exists(p)) a.push('--ro-bind', p, p);
	a.push('--die-with-parent', '--');
	return a;
}

/** The command that runs `cmd` (argv) inside the wrapper. */
export function wrapCommand(wrapper, plan, cmd) {
	if (wrapper.kind === 'sandbox-exec') return [wrapper.bin, '-p', sandboxExecProfile(plan), ...cmd];
	if (wrapper.kind === 'bwrap') return [wrapper.bin, ...bwrapArgs(plan), ...cmd];
	throw new Error(`unknown sandbox wrapper ${wrapper.kind}`);
}
