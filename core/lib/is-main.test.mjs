// Tests for is-main.mjs — run by `node --test core/lib/is-main.test.mjs`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainEntry } from './is-main.mjs';

describe('isMainEntry', () => {
	test('true when argv[1] names the same file as metaUrl', () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ismain-')));
		try {
			const file = join(dir, 'x.mjs');
			writeFileSync(file, '');
			assert.ok(isMainEntry(pathToFileURL(file).href, [process.execPath, file]));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('false when argv[1] names a different file', () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ismain-')));
		try {
			const a = join(dir, 'a.mjs');
			const b = join(dir, 'b.mjs');
			writeFileSync(a, '');
			writeFileSync(b, '');
			assert.ok(!isMainEntry(pathToFileURL(a).href, [process.execPath, b]));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('true when argv[1] is a SYMLINK to the file metaUrl resolves to (the realpath mismatch this exists to fix)', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ismain-'));
		try {
			const real = join(dir, 'real.mjs');
			const link = join(dir, 'link.mjs');
			writeFileSync(real, '');
			symlinkSync(real, link);
			// Simulate Node's ESM loader behavior: import.meta.url for a module loaded via `link`
			// comes back pointing at the REALPATH, while argv[1] (what was typed on the command
			// line) stays the symlinked path.
			assert.ok(isMainEntry(pathToFileURL(realpathSync(real)).href, [process.execPath, link]));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('true when metaUrl keeps the symlinked path, as under --preserve-symlinks-main (engsys#412 review I1)', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ismain-'));
		try {
			const real = join(dir, 'real.mjs');
			const link = join(dir, 'link.mjs');
			writeFileSync(real, '');
			symlinkSync(real, link);
			assert.ok(isMainEntry(pathToFileURL(link).href, [process.execPath, link]));
			assert.ok(isMainEntry(pathToFileURL(link).href, [process.execPath, real]));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('false when there is no argv[1] (e.g. a REPL), never throws', () => {
		assert.equal(isMainEntry('file:///whatever.mjs', [process.execPath]), false);
	});

	test('a nonexistent argv[1] falls back to the plain comparison instead of throwing', () => {
		assert.equal(isMainEntry('file:///a.mjs', [process.execPath, '/definitely/does/not/exist.mjs']), false);
	});
});

// engsys#412: CLIs that had a hand-written `argv[1]` guard exited 0 silently when run through a symlinked path (macOS
// /tmp and /var are symlinks, and so can be a plugin cache). Each one below runs through a symlink to the repo and must do
// its work: its normal output and exit code, never a silent exit 0.
describe('engsys#412: CLIs run through a symlinked path do their work', () => {
	const CORE = join(dirname(fileURLToPath(import.meta.url)), '..');
	const CLIS = [
		{ file: 'lib/security-sensitive.mjs', args: ['policy'], code: 0, out: /"signedVerdict":false/ },
		{ file: 'lib/mm-config.mjs', args: ['resolve', '--repo', 'a/b', '--config-dir', '<none>'], code: 0, out: /"slug":"a\/b"/ },
		{ file: 'lib/host-toolchain.mjs', args: ['context-line'], code: 0, out: /^Host toolchain: / },
		{ file: 'fleet/lib/plugin-list-from-files.mjs', args: [], code: 2, err: /^usage: plugin-list-from-files\.mjs/ },
		{ file: 'scripts/review-bakeoff.mjs', args: ['--help'], code: 0, out: /^usage:/ },
		{ file: 'fleet/notify.mjs', args: [], code: 2, err: /--level is required/ },
		{ file: '../scripts/run-tests.mjs', args: ['--list', 'is-main'], code: 0, out: /core\/lib\/is-main\.test\.mjs/ },
		// Review I1: an operator-approval gate must never answer 0 because its main() did not run. A malformed operator
		// token is an error verdict (exit 1) before any network read.
		{ file: 'lib/gate-check.mjs', args: ['check', '--repo', 'a/b', '--pr', '1', '--gate', 'g1', '--operators', 'not a login!', '--requester', 'r', '--target', 't', '--kind', 'k'], code: 1, out: /"status": "error"/ },
	];
	// Each case runs three ways (review I1): plainly, with --preserve-symlinks-main (import.meta.url then keeps the
	// symlinked path), and with that flag in NODE_OPTIONS.
	const WAYS = [
		{ name: '', flags: [], nodeOptions: undefined },
		{ name: ' (--preserve-symlinks-main)', flags: ['--preserve-symlinks-main'], nodeOptions: undefined },
		{ name: ' (NODE_OPTIONS=--preserve-symlinks-main)', flags: [], nodeOptions: '--preserve-symlinks-main' },
	];
	for (const c of CLIS) for (const way of WAYS) {
		test(`${c.file} ${c.args.join(' ')}`.trim() + way.name, () => {
			const dir = mkdtempSync(join(tmpdir(), 'ismain-412-'));
			try {
				symlinkSync(join(CORE, '..'), join(dir, 'repo'));
				const args = c.args.map((a) => (a === '<none>' ? join(dir, 'none') : a));
				const env = { ...process.env };
				delete env.FLEET_STATE;
				if (way.nodeOptions) env.NODE_OPTIONS = way.nodeOptions; else delete env.NODE_OPTIONS;
				const r = spawnSync(process.execPath, [...way.flags, join(dir, 'repo', 'core', c.file), ...args], { encoding: 'utf8', env, cwd: dir, timeout: 30000 });
				assert.equal(r.status, c.code, `exit ${r.status}; stdout ${JSON.stringify(r.stdout.slice(0, 200))}; stderr ${JSON.stringify(r.stderr.slice(0, 200))}`);
				if (c.out) assert.match(r.stdout, c.out);
				if (c.err) assert.match(r.stderr, c.err);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

describe('engsys#412: no hand-written argv[1] main guard remains in core/ or scripts/', () => {
	const CORE = join(dirname(fileURLToPath(import.meta.url)), '..');
	const ROOTS = [CORE, join(CORE, '..', 'scripts')];
	/** Lines that read process.argv[1] for another reason than "am I the entry point". */
	const OTHER_USES = new Map([
		['lib/is-main.mjs', ['The common `path.resolve(process.argv[1])', 'names the script actually invoked (`process.argv[1]`)']],
		['scripts/worker-run.mjs', ['await import(process.argv[1])', 'process.kill(-Number(process.argv[1])']],
		['lib/harness-io.mjs', ["path.basename(process.argv[1] || 'unknown', '.mjs')"]],
		// Self-contained on purpose: the identity setup copies it alone next to the gh shim (gh-shim.test.sh), where
		// core/lib is not there to import. Its guard realpaths both sides, so a symlinked path still runs main().
		['fleet/identity/gh-app-token.mjs', ['fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))']],
		// Inside the shell text of generated hooks (`node -e '...'`), not this file's own entry point.
		['../scripts/build-plugins.mjs', ['readFileSync(process.argv[1],"utf8")', 'const m=process.argv[1];']],
	]);
	const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => {
		const p = join(d, e.name);
		if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(p);
		return /\.(mjs|cjs|js)$/.test(e.name) && !/\.test\.(mjs|cjs|js)$/.test(e.name) ? [p] : [];
	});

	/** The ways a file can read its own entry path (review M1): argv[1] by index or .at(1), a destructuring that skips argv[0], and import.meta.main. */
	const GUARD_RES = [/process\.argv\s*\[\s*1\s*\]/, /process\.argv\s*\.\s*at\s*\(\s*1\s*\)/, /\[\s*,[^\]]*\]\s*=\s*process\.argv\b/, /import\.meta\.main\b/];
	const hits = (text, allowed = []) => text.split('\n').flatMap((line, i) => (GUARD_RES.some((re) => re.test(line)) && !allowed.some((a) => line.includes(a)) ? [`${i + 1}: ${line.trim().slice(0, 120)}`] : []));

	test('every line that reads the entry path is a known non-guard use; entry points call isMainEntry', () => {
		const unexpected = [];
		for (const file of ROOTS.flatMap(walk)) {
			const rel = relative(CORE, file);
			for (const h of hits(readFileSync(file, 'utf8'), OTHER_USES.get(rel) ?? [])) unexpected.push(`${rel}:${h}`);
		}
		assert.deepEqual(unexpected, [], 'use isMainEntry(import.meta.url) from core/lib/is-main.mjs');
	});

	test('the audit catches each form of a hand-written guard (a mutant file)', () => {
		const forms = [
			"if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();",
			"if (process.argv [ 1 ] === fileURLToPath(import.meta.url)) main();",
			"if (process.argv.at(1) === fileURLToPath(import.meta.url)) main();",
			"const [, entry] = process.argv; if (entry === fileURLToPath(import.meta.url)) main();",
			"const [ , entry, ...rest ] = process.argv;",
			"if (import.meta.main) main();",
		];
		for (const f of forms) assert.equal(hits(`// a CLI\n${f}\n`).length, 1, f);
		assert.deepEqual(hits("if (isMainEntry(import.meta.url)) main(process.argv.slice(2));\nconst [cmd, ...rest] = argv;\n"), [], 'the right form and an unrelated destructuring are not flagged');
	});

	test('every file that calls isMainEntry imports it from core/lib/is-main.mjs', () => {
		const missing = [];
		for (const file of ROOTS.flatMap(walk)) {
			const text = readFileSync(file, 'utf8');
			if (!/isMainEntry\(import\.meta\.url\)/.test(text) || file.endsWith('is-main.mjs')) continue;
			const m = /import \{[^}]*\bisMainEntry\b[^}]*\} from (['"])([^'"]+is-main\.mjs)\1/.exec(text);
			if (!m || realpathSync(join(dirname(file), m[2])) !== realpathSync(join(CORE, 'lib', 'is-main.mjs'))) missing.push(relative(CORE, file));
		}
		assert.deepEqual(missing, []);
	});
});
