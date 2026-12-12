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
	];
	for (const c of CLIS) {
		test(`${c.file} ${c.args.join(' ')}`.trim(), () => {
			const dir = mkdtempSync(join(tmpdir(), 'ismain-412-'));
			try {
				symlinkSync(join(CORE, '..'), join(dir, 'repo'));
				const args = c.args.map((a) => (a === '<none>' ? join(dir, 'none') : a));
				const env = { ...process.env };
				delete env.FLEET_STATE;
				const r = spawnSync(process.execPath, [join(dir, 'repo', 'core', c.file), ...args], { encoding: 'utf8', env, cwd: dir, timeout: 30000 });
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

	test('every line that reads process.argv[1] is a known non-guard use; entry points call isMainEntry', () => {
		const unexpected = [];
		for (const file of ROOTS.flatMap(walk)) {
			const rel = relative(CORE, file);
			const allowed = OTHER_USES.get(rel) ?? [];
			readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
				if (line.includes('process.argv[1]') && !allowed.some((a) => line.includes(a))) unexpected.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
			});
		}
		assert.deepEqual(unexpected, [], 'use isMainEntry(import.meta.url) from core/lib/is-main.mjs');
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
