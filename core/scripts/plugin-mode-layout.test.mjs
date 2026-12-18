// plugin-mode-layout.test.mjs — regression test for engsys#140 review finding C1: in plugin
// mode, Claude Code's marketplace installs ONLY the core plugin's `source` directory (`./core`)
// into the plugin cache — nothing outside `core/` exists there. A static `import` that escapes
// `core/` (e.g. the repo-root `lib/yaml.js`) crashes with `ERR_MODULE_NOT_FOUND` while Node is
// still resolving the module graph, which happens BEFORE any try/catch inside the importing
// file's own code runs — so the hook's fail-open contract (always print `{}`, always exit 0)
// does not save it; the process dies before main() is ever called.
//
// This test copies `core/` to a temp dir laid out the way the real plugin cache is
// (`<cache>/engsys/engsys/<version>/`, mirroring `claude plugin list --json`'s `installPath`
// convention from core/fleet/lib/verify-wrappers.mjs) and runs each entry point from there,
// asserting it starts and behaves correctly — no `ERR_MODULE_NOT_FOUND`, no `Cannot find module`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const CORE_DIR = fileURLToPath(new URL('..', import.meta.url)); // core/scripts/.. = core/

function makePluginRoot() {
	// realpathSync: on macOS, os.tmpdir() is under /tmp, which is itself a symlink to /private/tmp.
	// Node's ESM loader resolves symlinks for module identity, so a script's `import.meta.url`
	// comes back realpath'd even when it was invoked via the symlinked path — using the symlinked
	// path here would make every entry point's `process.argv[1] === fileURLToPath(import.meta.url)`
	// self-check fail, silently skipping main() (exit 0, empty output) with nothing to indicate why.
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'engsys-plugin-sim-')));
	const pluginRoot = join(base, 'engsys', 'engsys', '9.9.9');
	mkdirSync(pluginRoot, { recursive: true });
	cpSync(CORE_DIR, pluginRoot, { recursive: true });
	return { base, pluginRoot };
}

function run(cmd, args, opts = {}) {
	try {
		const stdout = execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, env: { ...process.env, NODE_NO_WARNINGS: '1' }, ...opts });
		return { code: 0, stdout, stderr: '' };
	} catch (e) {
		return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? String(e.message ?? e) };
	}
}

function assertNoModuleResolutionCrash(result, label) {
	assert.ok(!result.stderr.includes('ERR_MODULE_NOT_FOUND'), `${label}: must not crash on module resolution — stderr: ${result.stderr}`);
	assert.ok(!result.stderr.includes('Cannot find module'), `${label}: must not crash on module resolution — stderr: ${result.stderr}`);
}

describe('plugin-mode module resolution (engsys#140 C1)', () => {
	test('the SubagentStart hook runs from a plugin-cache-shaped layout without a module-resolution crash', () => {
		const { base, pluginRoot } = makePluginRoot();
		try {
			// `cwd: base` (an isolated, non-git temp dir), not this test process's own cwd: empty
			// stdin makes the hook fall back to `defaultCwd = process.cwd()`, and defaulting to
			// THIS repo checkout would pick up this branch's real diff against origin/main via
			// resolveTouchedPaths' merge-base fallback — nonempty on any PR with real changes,
			// surfacing a real lesson instead of the expected empty brief.
			const result = run('node', [join(pluginRoot, '.claude-plugin', 'subagent-memory-inject.mjs')], { input: '{}', cwd: base });
			assertNoModuleResolutionCrash(result, 'subagent-memory-inject.mjs');
			assert.equal(result.code, 0, 'the hook must always exit 0');
			assert.equal(result.stdout.trim(), '{}', 'empty input yields the empty brief, not a crash');
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('memory-brief.mjs runs from a plugin-cache-shaped layout without a module-resolution crash', () => {
		const { base, pluginRoot } = makePluginRoot();
		try {
			const result = run('node', [join(pluginRoot, 'scripts', 'memory-brief.mjs'), '--repo-root', pluginRoot, '--agent-type', 'isabelle']);
			assertNoModuleResolutionCrash(result, 'memory-brief.mjs');
			assert.equal(result.code, 0);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('harvest-findings.mjs runs from a plugin-cache-shaped layout without a module-resolution crash', () => {
		const { base, pluginRoot } = makePluginRoot();
		try {
			// No real `gh`/network call: an empty invocation exercises module loading + the CLI's
			// own "unknown command" path, which is enough to prove the module graph resolved.
			const result = run('node', [join(pluginRoot, 'scripts', 'harvest-findings.mjs')]);
			assertNoModuleResolutionCrash(result, 'harvest-findings.mjs');
			assert.equal(result.code, 1); // "unknown command" — reached its own logic, not a crash
			assert.match(result.stderr, /unknown command/);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('validate-lessons.mjs runs from a plugin-cache-shaped layout without a module-resolution crash', () => {
		const { base, pluginRoot } = makePluginRoot();
		try {
			const result = run('node', [join(pluginRoot, 'scripts', 'validate-lessons.mjs'), join(pluginRoot, 'lessons-library')]);
			assertNoModuleResolutionCrash(result, 'validate-lessons.mjs');
			assert.equal(result.code, 0);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('memory-sync.mjs runs from a plugin-cache-shaped layout without a module-resolution crash', () => {
		const { base, pluginRoot } = makePluginRoot();
		try {
			const result = run('node', [join(pluginRoot, 'scripts', 'memory-sync.mjs'), '--delta', '--repo-root', pluginRoot]);
			assertNoModuleResolutionCrash(result, 'memory-sync.mjs');
			assert.equal(result.code, 0);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	// #373: core/ has no package.json, so Node takes a `.js` file's module type from the nearest one above
	// the plugin cache. A "type": "module" there made the CommonJS yaml helper load as ESM and crash.
	test('#373: the yaml-loading entry points start under a "type": "module" package.json above the plugin cache', () => {
		const { base, pluginRoot } = makePluginRoot();
		try {
			// A plain .js name takes its module type from that package.json, so nothing under core/ may use one.
			assert.deepEqual(readdirSync(pluginRoot, { recursive: true }).map(String).filter((f) => f.endsWith('.js')), []);
			writeFileSync(join(base, 'package.json'), '{ "type": "module" }\n');
			const checks = [
				[join('lib', 'issue-contract.mjs'), ['--help']],
				[join('scripts', 'start-gate.mjs'), ['--help']],
				[join('scripts', 'memory-brief.mjs'), ['--repo-root', pluginRoot, '--agent-type', 'isabelle']],
				[join('scripts', 'validate-lessons.mjs'), [join(pluginRoot, 'lessons-library')]],
			];
			for (const [rel, args] of checks) {
				const result = run('node', [join(pluginRoot, rel), ...args], { cwd: base });
				assert.ok(!result.stderr.includes('module is not defined in ES module scope'), `${rel}: ${result.stderr}`);
				assertNoModuleResolutionCrash(result, rel);
				assert.equal(result.code, 0, `${rel}: ${result.stderr}`);
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	// CT-IG-09 (SPEC-2026-INTENT-GRADIENT): what each phase adds works in the plugin layout. A growing
	// table; a source not in core/ yet is skipped. The copy-layout half of this case is in lib/selftest.js.
	// Template presence alone is not checked here: the plugin root is core/ copied verbatim, so that
	// could not fail. What can fail, and is checked: every template the copy installer ships lives
	// under core/ (so plugin mode has it at the same path), and every `<engsys-root>/templates/...`
	// reference in the shipped prose resolves in the plugin layout.
	test('CT-IG-09: spec templates and each phase\'s scripts work from the plugin-cache-shaped layout', () => {
		const scripts = [
			{ phase: 'P2', rel: join('lib', 'issue-contract.mjs') },
			{ phase: 'P3', rel: join('scripts', 'start-gate.mjs') },
			{ phase: 'P5', rel: join('scripts', 'land-spec.mjs') },
			{ phase: 'P9', rel: join('scripts', 'git-prune-contained-branches.sh') },
			{ phase: 'P10', rel: join('scripts', 'explore-start.mjs') },
			{ phase: 'P10', rel: join('scripts', 'explore-checkpoint.mjs') },
			{ phase: 'P10', rel: join('scripts', 'proto-ledger.mjs') },
			{ phase: 'P10', rel: join('scripts', 'promote-report.mjs') },
		];
		const { base, pluginRoot } = makePluginRoot();
		try {
			const { buildManifest } = createRequire(import.meta.url)('../../lib/manifest.js');
			const templates = buildManifest(join(CORE_DIR, '..'), {}).templates;
			for (const f of ['spec-spike.md.tmpl', 'spec-proto.md.tmpl', 'spec-small.md.tmpl', 'spec-mini.md.tmpl', 'spec-full.md.tmpl']) {
				assert.ok(templates.some((t) => t.name === f), `the copy installer ships ${f}`);
			}
			for (const t of templates) {
				const rel = relative(CORE_DIR, t.src);
				assert.ok(!rel.startsWith('..') && !isAbsolute(rel), `${t.src} is outside core/, so plugin mode would not have it`);
				assert.equal(rel, join('templates', t.name), `${t.name} sits at the same path in both layouts`);
				assert.ok(existsSync(join(pluginRoot, rel)), `plugin layout is missing ${rel}`);
			}
			const cited = new Set();
			for (const dir of ['agents', 'commands', 'workflows', 'skills']) {
				for (const f of readdirSync(join(pluginRoot, dir), { recursive: true }).map(String).filter((x) => x.endsWith('.md'))) {
					for (const m of readFileSync(join(pluginRoot, dir, f), 'utf8').matchAll(/<engsys-root>\/templates\/([A-Za-z0-9_.\/-]+[A-Za-z0-9_])/g)) cited.add(m[1]);
				}
			}
			assert.ok(cited.has('spec-full.md.tmpl'), [...cited].join(', '));
			for (const c of cited) assert.ok(existsSync(join(pluginRoot, 'templates', c)), `<engsys-root>/templates/${c} does not resolve in the plugin layout`);
			// A landed phase is mandatory: its script may no longer be skipped for being absent (P5: land-spec.mjs; P10: the
			// three explore scripts).
			for (const r of scripts.filter((x) => ['P2', 'P3', 'P5', 'P9', 'P10'].includes(x.phase))) {
				assert.ok(existsSync(join(CORE_DIR, r.rel)), `${r.phase}: core/${r.rel} is missing`);
			}
			for (const r of scripts.filter((x) => existsSync(join(CORE_DIR, x.rel)))) {
				const result = run(r.rel.endsWith('.sh') ? 'bash' : 'node', [join(pluginRoot, r.rel), '--help'], { cwd: base });
				assertNoModuleResolutionCrash(result, r.rel);
				assert.equal(result.code, 0, `${r.rel} --help: ${result.stderr}`);
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
