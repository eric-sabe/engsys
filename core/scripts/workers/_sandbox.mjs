// _sandbox.mjs — the OS sandbox worker-run wraps a worker in (engsys#367).
//
// Four adapters run a harness CLI with no sandbox of its own: `anthropic` and `deepseek` (the `claude` CLI through
// _claude-cli.mjs), `copilot` and `agy`/`antigravity`. A prefix deny-list in a CLI's tool policy is not a boundary
// (`/usr/bin/git push`, `env git push`, `sh -c '…'` all pass it), so worker-run runs the whole adapter process, and
// everything it starts, inside an OS wrapper:
//   - macOS: /usr/bin/sandbox-exec with the profile sandboxExecProfile() builds;
//   - Linux: bwrap (from a fixed list of system paths, never PATH) with the arguments bwrapArgs() builds, once
//     BWRAP_ACCEPTED is set; until a real Linux run passes the escape tests, Linux has no accepted wrapper.
// Inside it, writes are allowed only to the worktree, a private per-run TMPDIR and the run's own output files.
// `<worktree>/.git`, the gitdir it names and the common dir are read-only even though the worktree holds `.git`. The
// harness CLI gets a private config home inside that TMPDIR (privateHomes(), pinned by worker-run.test.sh), seeded with
// credentials only, so the operator's live ~/.claude, ~/.claude.json, ~/.copilot and ~/.gemini are never writable: a
// worker that could write them could plant a hook, an MCP server or a memory file that runs as the operator, outside
// the sandbox, the next time that CLI starts (review of #433, I1). The network stays open (the model APIs need it),
// but on macOS neither loopback TCP nor a local unix socket other than mDNSResponder's is reachable (a same-user server
// outside, such as tmux, would run commands for the worker; review I3). Apple events, preference writes and the
// services in SERVICES_DENIED (launching, login items, the pasteboard, the window server) are denied too.
//
// WORKER_SANDBOX is the built-in table providers.json records (lib/render.js keeps the same table, and
// worker-run.test.sh checks the two agree). No config can change the marking of a provider it names. `provider` means
// the CLI brings its own sandbox (codex's workspace-write, grok's read-only route) and worker-run does not wrap it;
// `none` means worker-run must.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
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
 * The private config home a wrapped adapter's harness gets, inside the run's private TMPDIR `tmp`, and the credential
 * files copied into it. → { env: {VAR: path}, dirs: [path], seed: [{ from, to }] }. Fixed per harness, never from config:
 *   claude:  CLAUDE_CONFIG_DIR=<tmp>/claude (it holds .claude.json too); seeded with .credentials.json from the
 *            operator's config dir ($CLAUDE_CONFIG_DIR, else ~/.claude) when there is one
 *   copilot: COPILOT_HOME=<tmp>/copilot; nothing is copied
 *   agy:     HOME=<tmp>/home (the Antigravity CLI keeps ~/.gemini); nothing is copied (the CLI keeps its login in the
 *            Keychain and never reads gemini-cli's oauth_creds.json)
 * The Keychain is closed inside the sandbox, so every other login comes from the environment (TOKEN_VARS). Nothing
 * else of the operator's config is copied: no settings, hooks, MCP servers, skills or memory.
 */
export function privateHomes(name, tmp, env = process.env) {
	const harness = HARNESS[name];
	const home = env.HOME;
	if (harness === 'claude') {
		const dir = join(tmp, 'claude');
		const from = env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : null);
		return { env: { CLAUDE_CONFIG_DIR: dir }, dirs: [dir], seed: from ? [{ from: join(from, '.credentials.json'), to: join(dir, '.credentials.json') }] : [] };
	}
	if (harness === 'copilot') {
		const dir = join(tmp, 'copilot');
		return { env: { COPILOT_HOME: dir }, dirs: [dir], seed: [] };
	}
	if (harness === 'agy') {
		const dir = join(tmp, 'home');
		return { env: { HOME: dir }, dirs: [dir, join(dir, '.gemini')], seed: [] };
	}
	return { env: {}, dirs: [], seed: [] };
}

/**
 * The environment variables that carry each wrapped adapter's login, since the Keychain is closed inside the sandbox
 * (operator decision on the review of #433). Any one, non-blank, will do; for anthropic a copied .credentials.json
 * counts too. deepseek is not listed: its adapter requires DEEPSEEK_API_KEY and passes it as ANTHROPIC_AUTH_TOKEN.
 *   anthropic: the claude CLI's OAuth token (`claude setup-token`) or an API key
 *   copilot:   the three the copilot CLI documents, in its order of precedence (`copilot help environment`)
 *   agy:       the Gemini API keys the Antigravity CLI reads. Not AGY_ADC_AUTH: Application Default Credentials read a
 *              credentials file outside the private home, and the sandbox opens no path for it (operator decision).
 */
export const TOKEN_VARS = Object.freeze({
	anthropic: Object.freeze(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']),
	copilot: Object.freeze(['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']),
	agy: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
	antigravity: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
});

/**
 * Why a wrapped adapter has no login to run with, or null. `seededFiles` is how many credential files were copied into
 * its private home. Names only the variables, never a value. An empty or whitespace-only value counts as missing.
 */
export function credentialProblem(name, env, seededFiles = 0) {
	const vars = TOKEN_VARS[name];
	if (!vars) return null;
	if (name === 'anthropic' && seededFiles > 0) return null;
	if (vars.some((v) => String(env[v] ?? '').trim() !== '')) return null;
	return { vars: [...vars], fileCounts: name === 'anthropic' };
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
	// Operator decision (review of #433, I4): bwrap counts as no wrapper until a real Linux run passes the escape tests
	// (BWRAP_ACCEPTED). Until then a Linux run of these adapters needs --allow-unsandboxed. bwrapArgs() stays, tested.
	if (platform === 'linux' && BWRAP_ACCEPTED) {
		const bin = BWRAP_PATHS.find((p) => exists(p));
		return bin ? { kind: 'bwrap', bin } : null;
	}
	return null;
}
/** Whether bwrap is accepted as a wrapper. False until a real Linux run passes worker-run.test.sh's escape rows. */
export const BWRAP_ACCEPTED = false;
/** Why a Linux host has no accepted wrapper, for worker-run's refusal. */
export function bwrapNote(platform = process.platform) {
	return platform === 'linux' && !BWRAP_ACCEPTED
		? 'bwrap is not accepted as a sandbox until a real Linux run passes the escape tests (engsys#367)'
		: '';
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

/**
 * The file system type of the volume holding `p` ('apfs', 'msdos', …), or '' when it cannot be told (review of #433,
 * rounds 5 and 6, M10). `df -P <p>` gives the device and the mount point: the mount point is the text after the
 * capacity column, which keeps one with spaces whole and resolves a firmlinked path such as /Users/… to
 * /System/Volumes/Data. The type is read from the one `mount` line that starts with exactly
 * `<device> on <mount point> (`, so no other line that happens to contain that text can answer. `df` and `mount`
 * output can be injected for tests.
 */
export function volumeType(p, { dfOut, mountOut } = {}) {
	const df = dfOut ?? String(spawnSync('/bin/df', ['-P', realish(p)], { encoding: 'utf8' }).stdout || '');
	const line = df.split('\n').slice(1).find((l) => l.trim());
	const m = line && /^(.+?)\s+\d+\s+\d+\s+\d+\s+\d+%\s+(\/.*)$/.exec(line);
	if (!m) return '';
	const head = `${m[1]} on ${m[2]} (`;
	const mount = mountOut ?? String(spawnSync('/sbin/mount', [], { encoding: 'utf8' }).stdout || '');
	const hit = mount.split('\n').find((l) => l.startsWith(head));
	return hit ? (/^([^,)]+)/.exec(hit.slice(head.length))?.[1] ?? '').trim() : '';
}

const within = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The plan for one wrapped run: { writable: [{kind, path}], readOnly: [path], root }, every path real. The writable
 * paths are the worktree, the private TMPDIR (which holds the harness's private config home) and the run's output
 * files. `root` is the worktree path itself and `tmpRoot` the private TMPDIR's, both denied as literals
 * (sandboxExecProfile). Throws when a writable path other than the worktree overlaps a git dir.
 */
export function sandboxPlan({ worktree, gitDirs, tmpDir, outputs = [], keychains = join(userInfo().homedir, 'Library', 'Keychains') }) {
	const wt = realish(worktree);
	const readOnly = [...new Set([join(wt, '.git'), ...gitDirs.map(realish)])];
	const extra = [
		{ kind: 'dir', path: realish(tmpDir) },
		...outputs.map((o) => ({ kind: 'file', path: realish(o) })),
	].filter((e) => !within(e.path, wt));
	for (const e of extra) {
		for (const g of readOnly) {
			if (within(e.path, g) || within(g, e.path)) throw new Error(`the writable path ${e.path} overlaps the git dir ${g}`);
		}
	}
	return { writable: [{ kind: 'dir', path: wt }, ...extra], readOnly, root: wt, tmpRoot: realish(tmpDir), keychains: realish(keychains) };
}

const sbString = (s) => {
	if (/[\0\n\r]/.test(s)) throw new Error(`a sandbox path holds a control character: ${JSON.stringify(s)}`);
	return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
};
/**
 * macOS services a wrapped worker may not look up. None is needed to start the claude, copilot or agy CLI (each ran
 * `--version` and `--help` under the profile with all of them denied). Left open: trustd (TLS), cfprefsd reads, DNS
 * (mDNSResponder), notifications, and the rest of the system services.
 */
export const SERVICES_DENIED = Object.freeze([
	'com.apple.coreservices.launchservicesd', // `open`: start any app or URL handler outside the sandbox
	'com.apple.lsd.open', // the same, through lsd
	'com.apple.lsd.openurl',
	'com.apple.lsd.modifydb', // register an app or a URL handler in LaunchServices
	'com.apple.backgroundtaskmanagement.agent', // add a login item or background task
	'com.apple.backgroundtaskmanagementagent',
	'com.apple.coreservices.sharedfilelistd', // the legacy login-items list
	'com.apple.coreservices.sharedfilelistd.xpc',
	'com.apple.pasteboard.1', // the operator's clipboard: the next paste into a terminal runs it (review M5)
	'com.apple.coreservices.uasharedpasteboardmanager.xpc', // Universal Clipboard
	'com.apple.dock.server', // the Dock
	'com.apple.windowserver.active', // the window server: synthetic key and mouse events if the terminal is trusted
	// The Keychain (operator decision on the review of #433): read or add the operator's items. Logins come from the
	// environment instead (TOKEN_VARS). trustd stays open: TLS certificate checks need it.
	'com.apple.SecurityServer', // the file-based login keychain
	'com.apple.securityd',
	'com.apple.securityd.xpc', // the data-protection keychain (secd)
	'com.apple.securityd.general',
	'com.apple.securityd.system',
	'com.apple.securityd.systemkeychain',
	'com.apple.securityd.ckks',
	'com.apple.securityd.sos',
	'com.apple.security.KeychainStasher',
	'com.apple.security.kcsharing',
	'com.apple.security.octagon',
	'com.apple.security.cloudkeychainproxy3',
	'com.apple.keychainsharingmessagingd',
	// Authorization: with the Keychain closed, a keychain write falls back to asking for authorization, which puts a
	// dialog on the operator's screen (a worker could use one to ask for their password).
	'com.apple.authd',
	'com.apple.security.agent',
	'com.apple.security.authhost',
]);

/**
 * The sandbox-exec profile. Writes: only the plan's writable paths and /dev/null, /dev/zero and /dev/fd, then the git
 * dirs denied last (later rules win, so they stay read-only though the worktree around `.git` is writable). IPC: no
 * local unix socket but mDNSResponder's (DNS), no Apple events, no LaunchServices lookup.
 *
 * The worktree path itself is denied too, as a literal (review of #433, round 6). The profile checks only the paths a
 * call names, so with the root writable a process could rename the worktree away during the run, or, after worker-run
 * moved it, mkdir, symlink or rename a folder into the old path: one built in the private TMPDIR, `.git` and all
 * (TMPDIR has no `.git` rule). With the literal denied, everything inside the worktree can still be created, renamed
 * and removed, but the root cannot be renamed, removed, recreated or replaced, so nothing a worker leaves can put a
 * worktree, a package or an --out file back at the old path. The one loss is utime on the root folder.
 *
 * The private TMPDIR's own path is denied as a literal for the same reason (review of #433, round 6, M13): inside it
 * everything stays writable, but a process the worker left behind cannot rename, swap, remove or replace the TMPDIR
 * folder itself, or plant a symlink at its path, while worker-run moves it away and removes it.
 */
export function sandboxExecProfile(plan) {
	const allow = plan.writable.map((e) => (e.kind === 'dir' ? `(subpath ${sbString(e.path)})` : `(literal ${sbString(e.path)})`));
	return [
		'(version 1)',
		'(allow default)',
		'(deny file-write*)',
		`(allow file-write* (literal "/dev/null") (literal "/dev/zero") (subpath "/dev/fd") ${allow.join(' ')})`,
		`(deny file-write* ${[plan.root, plan.tmpRoot].filter(Boolean).map((p) => `(literal ${sbString(p)}) `).join('')}${plan.readOnly.map((p) => `(subpath ${sbString(p)})`).join(' ')})`,
		// The operator's keychain files, read or written directly rather than through securityd.
		...(plan.keychains ? [`(deny file-read* file-write* (subpath ${sbString(plan.keychains)}))`] : []),
		'(deny network-outbound (remote unix-socket))',
		'(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
		'(deny appleevent-send)',
		// Preferences go through cfprefsd, which writes the operator's real ~/Library/Preferences (a Terminal or iTerm
		// profile's startup command among them; review I5).
		'(deny user-preference-write)',
		// Services that launch, register or persist something for the operator, or reach their screen and clipboard.
		// SERVICES_DENIED says why each is here; worker-dispatch.md lists them and the ones left open.
		`(deny mach-lookup ${SERVICES_DENIED.map((n) => `(global-name ${sbString(n)})`).join(' ')})`,
		// Loopback TCP: a local server of the operator's (an IDE bridge, a debugger port, a dev server) would act for
		// the worker. The model APIs are remote.
		'(deny network-outbound (remote ip "localhost:*"))',
	].join('\n');
}

/**
 * bwrap arguments (not used until BWRAP_ACCEPTED; review of #433, I4): a new pid namespace with its own /proc (the
 * host's /proc/<pid>/root would reach around the read-only binds), a new session and IPC namespace, the root bound
 * read-only, /dev fresh, the user's runtime dir (the D-Bus session socket) hidden under an empty tmpfs, each writable
 * path bound read-write, then each git dir bound read-only over it.
 */
export function bwrapArgs(plan, { exists = existsSync, uid = process.getuid?.() } = {}) {
	const a = ['--unshare-pid', '--unshare-ipc', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
	if (uid !== undefined && exists(`/run/user/${uid}`)) a.push('--tmpfs', `/run/user/${uid}`);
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

