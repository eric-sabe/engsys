// explore-checkpoint.test.mjs — SPEC-2026-INTENT-GRADIENT Architecture § 4 (the explore-checkpoint row), § 5 (control
// paths, credential files), Product § 5 step 3, § 6 step 4 and "Timebox expiry"; CT-IG-65 (#350), CT-IG-75 (#355).
// Test titles carry their CT-IG id. Hermetic: a bare origin whose default branch is `trunk`, an operator clone, and a
// spike worktree ../worktrees/spike-a on spike/a (or a prototype worktree ../worktrees/proto-a on proto/a) whose first
// commit holds only the spec (as explore-start makes it). No network, no gh, no sleeps; started_at is set relative to now.
// Marker literals are built from fragments (MK), so no line of this file matches the marker pattern.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticGit } from '../lib/git-env.mjs';
import { EXIT, addedLines, containmentFindings, logLines } from './explore-checkpoint.mjs';
import { main as protoLedger } from './proto-ledger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'explore-checkpoint.mjs');
const STUB_LEDGER = path.resolve(HERE, '..', '..', 'tests', 'fixtures', 'explore-checkpoint', 'proto-ledger-stub.mjs');
const MK = ['PRO', 'TO'].join('');
const G = { isolateConfig: true };
const gitC = (cwd, args, opts = {}) => hermeticGit(cwd, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { ...G, ...opts });
const T1 = 'Timebox (90m) reached. Reply: conclude, narrow "<new question>", or extend <N>m (once).';

const instant = (msAgo) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A started spike spec (started_at `minutesAgo` before now, timebox 90m). */
function spec({ slug = 'a', minutesAgo = 10, tier = 'X' } = {}) {
  const prefix = tier === 'X' ? 'spike' : 'proto';
  return [
    '---', 'spec_id: SPEC-2026-A', 'status: active', `tier: ${tier}`, 'owners: [eric]', 'generated: 2026-12-10',
    `branch: ${prefix}/${slug}`, 'timebox: 90m', `started_at: ${instant(minutesAgo * 60000)}`, 'containment: convention', '---', '',
    '# Spike: a', '', '## Question', '', 'Can it work?', '',
    ...(tier === 'P' ? ['## Shortcut ledger (generated)', '', '<!-- proto-ledger:begin -->', '<!-- proto-ledger:end -->', ''] : []),
    '## Log', '', '## Next step', '', 'try it', '', '## Outcome', '', 'Not yet concluded.', '',
  ].join('\n');
}

function sandbox({ minutesAgo = 10, tier = 'X', script = SCRIPT } = {}) {
  const prefix = tier === 'X' ? 'spike' : 'proto';
  const branch = `${prefix}/a`;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'explore-checkpoint-')));
  const bare = path.join(dir, 'acme', 'widget.git');
  const repo = path.join(dir, 'clone');
  const wt = path.join(dir, 'worktrees', `${prefix}-a`);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  hermeticGit(dir, ['init', '-q', '--bare', '-b', 'trunk', bare], G);
  hermeticGit(dir, ['clone', '-q', bare, repo], G);
  gitC(repo, ['checkout', '-q', '-b', 'trunk']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme\n');
  fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  fs.writeFileSync(path.join(repo, '.env'), 'COMMITTED_BY_MISTAKE=1\n'); // a credential file already on trunk: deleting it is fine
  gitC(repo, ['add', '-A']);
  gitC(repo, ['commit', '-q', '-m', 'base']);
  gitC(repo, ['push', '-q', 'origin', 'trunk']);
  // What explore-start leaves: spike/a, one commit holding only the spec, pushed, checked out in ../worktrees/spike-a.
  gitC(repo, ['worktree', 'add', '-q', '-b', branch, wt, 'trunk']);
  fs.mkdirSync(path.join(wt, 'docs', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'docs', 'specs', 'a.md'), spec({ minutesAgo, tier }));
  gitC(wt, ['add', 'docs/specs/a.md']);
  gitC(wt, ['commit', '-q', '-m', `spec(a): open ${tier === 'X' ? 'spike' : 'prototype'} spec`]);
  gitC(wt, ['push', '-q', 'origin', branch]);
  const env = { PATH: process.env.PATH, HOME: path.join(dir, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
  let logs = 0;
  const sb = {
    dir, bare, repo, wt, env,
    bareGit: (args) => hermeticGit(dir, ['--git-dir', bare, ...args], G).trim(),
    branch,
    remote: () => sb.bareGit(['rev-parse', `refs/heads/${branch}`]),
    brief: () => fs.readFileSync(path.join(wt, 'docs', 'specs', 'a.md'), 'utf8'),
    local: () => gitC(wt, ['rev-parse', 'HEAD']).trim(),
    write(rel, text) { fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true }); fs.writeFileSync(path.join(wt, rel), text); },
    rm(rel) { fs.rmSync(path.join(wt, rel), { recursive: true, force: true }); },
    /** Append one line to the worktree spec's `## Log`, as the checkpoint rule asks before every checkpoint (#495). */
    log(line = `${String(++logs).padStart(2, '0')}:00Z tried step ${logs} -> ok -> next`) {
      const p = path.join(wt, 'docs', 'specs', 'a.md');
      const text = fs.readFileSync(p, 'utf8');
      assert.ok(text.includes('\n## Next step'), 'the spec has ## Next step after ## Log');
      fs.writeFileSync(p, text.replace('\n## Next step', `\n${line}\n\n## Next step`));
    },
    /** Run the checkpoint; with `log` (the default) a Log line is appended first. */
    run(args = ['a'], { cwd = wt, extraEnv = {}, log = true } = {}) {
      if (log) sb.log();
      const r = spawnSync(process.execPath, [script, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 60000 });
      return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    done() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
  return sb;
}

function withSandbox(fn, opts) {
  const sb = sandbox(opts);
  try { return fn(sb); } finally { sb.done(); }
}

describe('CT-IG-65: checkpoint order is commit, check, push, timebox (#350)', () => {
  test('CT-IG-65: a source file is committed and pushed, exit 0 with the timebox line; a decoy GIT_DIR has no effect', () => {
    withSandbox((sb) => {
      sb.write('src/a.ts', 'export const a = 1;\n');
      const decoy = path.join(sb.dir, 'decoy.git');
      hermeticGit(sb.dir, ['init', '-q', '--bare', decoy], G);
      const decoyConfig = fs.readFileSync(path.join(decoy, 'config'), 'utf8');
      const r = sb.run(['a'], { extraEnv: { GIT_DIR: decoy, GIT_WORK_TREE: path.join(sb.dir, 'decoy-wt'), GIT_INDEX_FILE: path.join(sb.dir, 'decoy-index') } });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(sb.remote(), sb.local(), 'pushed');
      assert.equal(gitC(sb.wt, ['log', '-1', '--format=%s']).trim(), 'spike(a): checkpoint');
      assert.equal(gitC(sb.wt, ['show', '--name-only', '--format=', 'HEAD']).trim(), 'docs/specs/a.md\nsrc/a.ts', 'the work and its Log line');
      assert.match(r.stdout, /^elapsed=1\dm remaining=\d+m$/m, 'the timebox line');
      assert.equal(gitC(sb.wt, ['status', '--porcelain']).trim(), '', 'nothing left uncommitted');
      assert.equal(fs.readFileSync(path.join(decoy, 'config'), 'utf8'), decoyConfig);
      assert.equal(fs.existsSync(path.join(sb.dir, 'decoy-index')), false);
    });
  });

  test('CT-IG-65: -m sets the message, and the checkpoint works from the main checkout too', () => {
    withSandbox((sb) => {
      sb.write('src/b.ts', 'b\n');
      const r = sb.run(['a', '-m', 'spike(a): final state'], { cwd: sb.repo });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(sb.bareGit(['log', '-1', '--format=%s', 'refs/heads/spike/a']), 'spike(a): final state');
    });
  });

  test('CT-IG-65: each control path and credential file exits non-zero naming it, the commit stays local and origin is unchanged; removing it and re-running passes', () => {
    withSandbox((sb) => {
      for (const p of ['.github/workflows/x.yml', '.husky/pre-commit', '.env', 'k.pem', 'id_rsa', 'credentials.json', 'x-service-account.json']) {
        const before = sb.remote();
        sb.write(p, 'x\n');
        const r = sb.run();
        assert.equal(r.code, 6, `${p}: ${r.stdout}\n${r.stderr}`);
        assert.ok(r.stderr.includes(JSON.stringify(p)), `${p} is named: ${r.stderr}`);
        assert.match(r.stderr, /Nothing was pushed; the commit [0-9a-f]{12} stays local/);
        assert.notEqual(sb.local(), before, `${p}: the commit was made`);
        assert.ok(gitC(sb.wt, ['show', '--name-only', '--format=', 'HEAD']).split('\n').includes(p), `${p} is in the local commit`);
        assert.equal(sb.remote(), before, `${p}: origin is unchanged`);
        assert.doesNotMatch(r.stdout, /elapsed=/, 'no timebox line before a push');
        // Recovery needs no hand-run git: remove (or restore) it and re-run.
        if (p === '.env') fs.writeFileSync(path.join(sb.wt, '.env'), 'COMMITTED_BY_MISTAKE=1\n'); else sb.rm(p);
        const again = sb.run();
        assert.equal(again.code, 0, `${p} recovery: ${again.stdout}\n${again.stderr}`);
        assert.equal(sb.remote(), sb.local(), `${p}: the follow-up commit was pushed`);
        // The refused commit never reaches origin in history (local review, finding 1): no pushed commit touches the path.
        assert.equal(sb.bareGit(['log', '--format=%H', 'refs/heads/trunk..refs/heads/spike/a', '--', p]), '', `${p} is in no pushed commit`);
      }
    });
  });

  test('CT-IG-65 (#395): each new control path and credential file exits 6 naming it, the commit stays local and origin is unchanged; removing it and re-running passes', () => {
    withSandbox((sb) => {
      for (const p of ['.pre-commit-config.yaml', 'lefthook.yml', '.lefthook.yml', 'lefthook-local.yml', '.lefthook/pre-commit/x.sh', 'src/CLAUDE.md', 'docs/AGENTS.md', 'CLAUDE.local.md',
        '.vscode/tasks.json', 'lefthook.yaml', '.lefthook.yaml', 'lefthook.json', 'lefthook.toml', '.config/lefthook.yml',
        'lefthook.jsonc', 'lefthook-local.json', '.config/lefthook.yaml', '.config/lefthook-local.toml',
        '.envrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'keys/id_ecdsa_sk', 'keys/id_ed25519_sk', '.npmrc', '.aws/credentials', 'config/.env/prod']) {
        const before = sb.remote();
        sb.write(p, 'x\n');
        const r = sb.run();
        assert.equal(r.code, 6, `${p}: ${r.stdout}\n${r.stderr}`);
        assert.ok(r.stderr.includes(JSON.stringify(p)), `${p} is named: ${r.stderr}`);
        assert.match(r.stderr, /^(control_path|credential_file): /m, p);
        assert.match(r.stderr, /Nothing was pushed; the commit [0-9a-f]{12} stays local/);
        assert.ok(gitC(sb.wt, ['show', '--name-only', '--format=', 'HEAD']).split('\n').includes(p), `${p} is in the local commit`);
        assert.equal(sb.remote(), before, `${p}: origin is unchanged`);
        sb.rm(p);
        const again = sb.run();
        assert.equal(again.code, 0, `${p} recovery: ${again.stdout}\n${again.stderr}`);
        assert.equal(sb.bareGit(['log', '--format=%H', 'refs/heads/trunk..refs/heads/spike/a', '--', p]), '', `${p} is in no pushed commit`);
      }
    });
  });

  test('CT-IG-65 (#395): the public half id_ed25519.pub and source files named id_* pass, beside .env.example', () => {
    withSandbox((sb) => {
      sb.write('keys/id_ed25519.pub', 'ssh-ed25519 AAAA test\n');
      sb.write('src/id_map.ts', 'export const idMap = new Map();\n');
      sb.write('.env.example', 'API_KEY=fake\n');
      const r = sb.run();
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(sb.remote(), sb.local());
    });
  });

  test('CT-IG-65 (#395): a symlink to an absolute path, or one that climbs out of the worktree, exits 6 under any name; one inside passes', () => {
    withSandbox((sb) => {
      const real = path.join(sb.repo, '.env');
      for (const [p, target] of [['fixtures/settings.txt', real], ['fixtures/settings.txt', '../../../clone/.env'], ['mainrepo', '../../clone']]) {
        const before = sb.remote();
        fs.mkdirSync(path.dirname(path.join(sb.wt, p)), { recursive: true });
        fs.symlinkSync(target, path.join(sb.wt, p));
        const r = sb.run();
        assert.equal(r.code, 6, `${p} -> ${target}: ${r.stdout}\n${r.stderr}`);
        assert.match(r.stderr, new RegExp(`^outward_symlink: spike/a adds symlinks whose target is absolute or leaves the worktree \\(NA-IG-4\\): ${JSON.stringify(p).replace(/[.]/g, '\\.')}$`, 'm'));
        assert.equal(sb.remote(), before, 'origin unchanged');
        sb.rm(p);
        assert.equal(sb.run().code, 0, `${p}: removing it and re-running passes`);
      }
      // The control: a symlink that stays inside the worktree is committed and pushed.
      sb.write('src/real.ts', 'export const r = 1;\n');
      fs.symlinkSync('real.ts', path.join(sb.wt, 'src', 'alias.ts'));
      const ok = sb.run();
      assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
      assert.equal(sb.bareGit(['cat-file', '-p', 'refs/heads/spike/a:src/alias.ts']), 'real.ts');
    });
  });

  test('CT-IG-65 (#395): an outward symlink committed and then removed is folded away; only the work is pushed', () => {
    withSandbox((sb) => {
      sb.write('src/work.ts', 'export const work = 1;\n');
      fs.symlinkSync('/etc/hosts', path.join(sb.wt, 'hosts.txt'));
      assert.equal(sb.run().code, 6);
      const refused = sb.local();
      sb.rm('hosts.txt');
      const again = sb.run();
      assert.equal(again.code, 0, `${again.stdout}\n${again.stderr}`);
      assert.match(again.stdout, /folded 2 unpushed commit\(s\) into [0-9a-f]{12}: 1 of them held a refused path/);
      assert.throws(() => sb.bareGit(['cat-file', '-e', `${refused}^{commit}`]), 'the refused commit is not on origin');
      assert.equal(sb.bareGit(['show', '--name-only', '--format=', 'refs/heads/spike/a']), 'docs/specs/a.md\nsrc/work.ts');
    });
  });

  test('CT-IG-65 (#395): an absolute core.hooksPath inside the worktree makes that directory a control path', () => {
    withSandbox((sb) => {
      gitC(sb.repo, ['config', 'core.hooksPath', path.join(sb.wt, 'tools', 'hooks')]);
      sb.write('tools/hooks/pre-commit', '#!/bin/sh\nexit 0\n');
      fs.chmodSync(path.join(sb.wt, 'tools/hooks/pre-commit'), 0o755);
      const before = sb.remote();
      const r = sb.run();
      assert.equal(r.code, 6, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes('"tools/hooks/pre-commit"'), r.stderr);
      assert.equal(sb.remote(), before);
    });
  });

  test('CT-IG-65 (#398 review I1): control paths and credential files spelled with a long s or a Kelvin sign exit 6; so does an NFC file under an NFD hooks directory', () => {
    withSandbox((sb) => {
      for (const p of ['.hu\u017Fky/pre-commit', 'docs/AGENT\u017F.md', '.vscode/ta\u017Fk\u017F.json', '.hus\u212Ay/pre-push', 'credential\u017F.json', 'keys/id_r\u017Fa']) {
        const before = sb.remote();
        sb.write(p, 'x\n');
        const r = sb.run();
        assert.equal(r.code, 6, `${JSON.stringify(p)}: ${r.stdout}\n${r.stderr}`);
        assert.ok(r.stderr.includes(JSON.stringify(p)), `${JSON.stringify(p)} is named: ${r.stderr}`);
        assert.equal(sb.remote(), before, 'origin unchanged');
        sb.rm(p.split('/')[0] === 'docs' || p.split('/')[0] === 'keys' ? p : p.split('/')[0]);
        assert.equal(sb.run().code, 0, `${JSON.stringify(p)}: removing it and re-running passes`);
      }
      // precomposeUnicode off for this one command, so the NFD bytes reach the config (git would precompose its argv).
      gitC(sb.repo, ['-c', 'core.precomposeunicode=false', 'config', 'core.hooksPath', 'outils/croche\u0301s']);
      assert.notEqual(gitC(sb.repo, ['-c', 'core.precomposeunicode=false', 'config', '--get', 'core.hooksPath']).trim(), 'outils/croch\u00e9s', 'the setup: the config holds NFD');
      sb.write('outils/croch\u00e9s/pre-commit', '#!/bin/sh\nexit 0\n');
      const r = sb.run();
      assert.equal(r.code, 6, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /^control_path: /m);
    });
  });

  test('CT-IG-65 (#398 review I2): symlinks that leave through a folded or non-ASCII name (u1, u2, u3) exit 6', () => {
    withSandbox((sb) => {
      for (const [label, links, named] of [
        ['u1', [['a/s', '.'], ['a/e', '\u017F/../..']], 'a/e'],
        ['u2', [['a/\u00e9', '.'], ['a/e', 'e\u0301/../..']], 'a/e'],
        ['u3', [['a/s', '.'], ['fixtures/settings.txt', '../a/\u017F/\u017F/../../../clone/.env']], 'fixtures/settings.txt'],
        ['u4', [['a/\u017F', '.'], ['a/e', 's/../..']], 'a/e'],
        ['u5', [['a/\u1E9E', '.'], ['fixtures/settings.txt', '../a/ss/ss/../../../clone/.env']], 'fixtures/settings.txt'],
      ]) {
        const before = sb.remote();
        for (const [p, t] of links) {
          fs.mkdirSync(path.dirname(path.join(sb.wt, p)), { recursive: true });
          fs.symlinkSync(t, path.join(sb.wt, p));
        }
        const r = sb.run();
        assert.equal(r.code, 6, `${label}: ${r.stdout}\n${r.stderr}`);
        assert.match(r.stderr, /^outward_symlink: /m, label);
        assert.ok(r.stderr.includes(JSON.stringify(named)), `${label}: ${r.stderr}`);
        assert.equal(sb.remote(), before, `${label}: origin unchanged`);
        for (const d of ['a', 'fixtures']) sb.rm(d);
        assert.equal(sb.run().code, 0, `${label}: removing them and re-running passes`);
      }
    });
  });

  test('CT-IG-65: .env.example passes, and deleting a credential file the default branch holds is not refused', () => {
    withSandbox((sb) => {
      sb.write('.env.example', 'API_KEY=fake\n');
      sb.rm('.env');
      const r = sb.run();
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(sb.remote(), sb.local());
    });
  });

  test('CT-IG-65: deleting a control path is refused too', () => {
    withSandbox((sb) => {
      sb.rm('.github/workflows/ci.yml');
      const r = sb.run();
      assert.equal(r.code, 6, r.stderr);
      assert.ok(r.stderr.includes('".github/workflows/ci.yml"'));
    });
  });

  test('CT-IG-65: a clean checkpoint while over the timebox pushes, then prints T1 and exits 3', () => {
    withSandbox((sb) => {
      // A local commit not yet pushed; the worktree itself is clean.
      sb.write('src/c.ts', 'c\n');
      gitC(sb.wt, ['add', '-A']);
      gitC(sb.wt, ['commit', '-q', '-m', 'local']);
      const r = sb.run(['a'], { log: false });
      assert.equal(r.code, 3, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /nothing to commit/);
      assert.equal(sb.remote(), sb.local(), 'pushed before the timebox report');
      const lines = r.stdout.trim().split('\n');
      assert.match(lines.at(-2), /^elapsed=10\dm remaining=0m$/);
      assert.equal(lines.at(-1), T1);
      assert.ok(r.stdout.indexOf('pushed spike/a') < r.stdout.indexOf('elapsed='), 'push, then timebox');
    }, { minutesAgo: 100 });
  });

  test('CT-IG-65: refusals before anything is committed: a bad slug, no worktree for the slug, a spec naming another branch', () => {
    withSandbox((sb) => {
      sb.write('src/d.ts', 'd\n');
      const before = sb.local();
      for (const [args, token] of [[['$(touch p)'], 'invalid_slug'], [['A_b'], 'invalid_slug'], [['zz'], 'no_worktree']]) {
        const r = sb.run(args);
        assert.equal(r.code, 1, `${args}: ${r.stderr}`);
        assert.ok(r.stderr.startsWith(`${token}:`), r.stderr);
      }
      fs.writeFileSync(path.join(sb.wt, 'docs/specs/a.md'), spec().replace('branch: spike/a', 'branch: spike/b'));
      const r = sb.run();
      assert.equal(r.code, 1, r.stderr);
      assert.ok(r.stderr.startsWith('spec_mismatch:'), r.stderr);
      assert.equal(sb.local(), before, 'nothing was committed');
      assert.equal(fs.existsSync(path.join(sb.wt, 'p')), false);
      assert.equal(sb.run(['a', '-m', 'x\u0007y']).code, 1, 'a control character in -m is refused');
    });
  });

  test('CT-IG-65 (local review, finding 1): a credential file committed with other work and then removed is folded away; only the work is pushed', () => {
    withSandbox((sb) => {
      sb.write('src/work.ts', 'export const work = 1;\n');
      sb.write('k.pem', '-----BEGIN PRIVATE KEY-----\nnot a real key\n');
      const r = sb.run();
      assert.equal(r.code, 6, r.stderr);
      const refused = sb.local();
      sb.rm('k.pem');
      const again = sb.run();
      assert.equal(again.code, 0, `${again.stdout}\n${again.stderr}`);
      assert.match(again.stdout, /folded 2 unpushed commit\(s\) into [0-9a-f]{12}: 1 of them held a refused path/);
      assert.equal(sb.remote(), sb.local());
      assert.throws(() => sb.bareGit(['cat-file', '-e', `${refused}^{commit}`]), 'the refused commit is not on origin');
      assert.equal(sb.bareGit(['log', '--format=%H', 'refs/heads/trunk..refs/heads/spike/a', '--', 'k.pem']), '', 'no pushed commit touches k.pem');
      assert.equal(sb.bareGit(['show', '--name-only', '--format=', 'refs/heads/spike/a']), 'docs/specs/a.md\nsrc/work.ts', 'the work itself was pushed');
    });
  });

  test('CT-IG-65 (local review, finding 1): a credential file added and removed with nothing else pushes nothing', () => {
    withSandbox((sb) => {
      const before = sb.remote();
      // By hand, since every checkpoint that commits adds a Log line (#495): a commit adding the file, then one removing it.
      sb.write('credentials.json', '{"token":"x"}\n');
      gitC(sb.wt, ['add', '-A']);
      gitC(sb.wt, ['commit', '-q', '-m', 'add']);
      sb.rm('credentials.json');
      gitC(sb.wt, ['add', '-A']);
      gitC(sb.wt, ['commit', '-q', '-m', 'remove']);
      const r = sb.run(['a'], { log: false });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /together they change nothing, so nothing is pushed/);
      assert.equal(sb.remote(), before, 'origin unchanged');
      assert.equal(sb.local(), before, 'the local branch is back on origin\'s tip');
    });
  });

  test('CT-IG-65 (local review, finding 4): a grafts file cannot move the merge base past a control path', () => {
    withSandbox((sb) => {
      const before = sb.remote();
      sb.write('.github/workflows/x.yml', 'on: push\n');
      assert.equal(sb.run().code, 6);
      const tip = sb.local();
      const trunk = gitC(sb.repo, ['rev-parse', 'trunk']).trim();
      // A parentless commit with the tip's tree, grafted in as the parent of both tips: a "merge base" that hides the change.
      const fake = gitC(sb.repo, ['commit-tree', `${tip}^{tree}`, '-m', 'fake base']).trim();
      fs.mkdirSync(path.join(sb.repo, '.git', 'info'), { recursive: true });
      fs.writeFileSync(path.join(sb.repo, '.git', 'info', 'grafts'), `${tip} ${fake}\n${trunk} ${fake}\n`);
      const r = sb.run();
      assert.equal(r.code, 6, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes('".github/workflows/x.yml"'));
      assert.equal(sb.remote(), before, 'origin unchanged');
    });
  });

  test('CT-IG-65 (local review, finding 3): the repository\'s own core.hooksPath directory is a control path too', () => {
    withSandbox((sb) => {
      gitC(sb.repo, ['config', 'core.hooksPath', 'scripts/hooks']);
      sb.write('scripts/hooks/post-merge', '#!/bin/sh\nexit 0\n');
      const r = sb.run();
      assert.equal(r.code, 6, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes('"scripts/hooks/post-merge"'), r.stderr);
    });
  });

  test('CT-IG-65 (review round 1, M24): a rename into .github/ is refused, origin unchanged', () => {
    withSandbox((sb) => {
      const before = sb.remote();
      gitC(sb.wt, ['mv', 'README.md', '.github/README.md']);
      const r = sb.run();
      assert.equal(r.code, 6, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes('".github/README.md"'), r.stderr);
      assert.equal(sb.remote(), before);
    });
  });

  test('CT-IG-65 (review round 1, M13): a submodule at .github/sub is refused even with diff.ignoreSubmodules=all in the repository config', () => {
    withSandbox((sb) => {
      gitC(sb.repo, ['config', 'diff.ignoreSubmodules', 'all']);
      const nested = path.join(sb.wt, '.github', 'sub');
      fs.mkdirSync(nested, { recursive: true });
      hermeticGit(nested, ['init', '-q'], G);
      fs.writeFileSync(path.join(nested, 'pre-commit'), '#!/bin/sh\n');
      gitC(nested, ['add', '-A']);
      gitC(nested, ['commit', '-q', '-m', 'nested']);
      const before = sb.remote();
      const r = sb.run();
      assert.equal(r.code, 6, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes('".github/sub"'), r.stderr);
      assert.equal(sb.remote(), before);
    });
  });

  test('CT-IG-65 (review round 2, M13c): with diff.ignoreSubmodules=all, a gitlink that is all the fold leaves is committed, checked and pushed', () => {
    withSandbox((sb) => {
      gitC(sb.repo, ['config', 'diff.ignoreSubmodules', 'all']);
      // An unpushed commit holds a credential file; the next one deletes it and adds a submodule at vendor/sub.
      sb.write('k.pem', 'SECRET=never-on-origin\n');
      gitC(sb.wt, ['add', '-f', 'k.pem']);
      gitC(sb.wt, ['commit', '-q', '-m', 'oops']);
      sb.rm('k.pem');
      const nested = path.join(sb.wt, 'vendor', 'sub');
      fs.mkdirSync(nested, { recursive: true });
      hermeticGit(nested, ['init', '-q'], G);
      fs.writeFileSync(path.join(nested, 'lib.ts'), 'x\n');
      gitC(nested, ['add', '-A']);
      gitC(nested, ['commit', '-q', '-m', 'nested']);
      const sub = gitC(nested, ['rev-parse', 'HEAD']).trim();
      const r = sb.run();
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.doesNotMatch(r.stdout, /together they change nothing/);
      assert.match(r.stdout, /^folded 2 unpushed commit\(s\) into [0-9a-f]{12}/m);
      assert.equal(sb.remote(), sb.local(), 'the fold commit is pushed');
      assert.equal(sb.bareGit(['rev-parse', 'refs/heads/spike/a:vendor/sub']), sub, 'origin holds the gitlink');
      assert.equal(sb.bareGit(['log', '--all', '--format=', '--name-only']).split('\n').includes('k.pem'), false, 'the credential file is not in origin\'s history');
    });
  });

  test('CT-IG-65 (review round 2, Info 4): config that sends ls-remote and push to different places cannot push history the check never saw', () => {
    withSandbox((sb) => {
      // The reviewer's input: a credential file committed and removed, then fetch-side reads redirected to a copy
      // whose spike/a already equals the local tip (so no unpushed commit is seen), while pushes go to the real origin.
      sb.write('k.pem', 'SECRET=never-on-origin-r2\n');
      gitC(sb.wt, ['add', '-f', 'k.pem']);
      gitC(sb.wt, ['commit', '-q', '-m', 'A']);
      gitC(sb.wt, ['rm', '-q', 'k.pem']);
      sb.write('src/z.ts', 'z\n');
      gitC(sb.wt, ['add', '-A']);
      gitC(sb.wt, ['commit', '-q', '-m', 'B']);
      const tip = sb.local();
      const before = sb.remote();
      const fake = path.join(sb.dir, 'fake.git');
      hermeticGit(sb.dir, ['init', '-q', '--bare', fake], G);
      gitC(sb.wt, ['push', '-q', fake, `${tip}:refs/heads/spike/a`, `${sb.bareGit(['rev-parse', 'refs/heads/trunk'])}:refs/heads/trunk`]);
      hermeticGit(sb.dir, ['--git-dir', fake, 'symbolic-ref', 'HEAD', 'refs/heads/trunk'], G);
      const extraEnv = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${fake}.insteadOf`, GIT_CONFIG_VALUE_0: sb.bare, GIT_CONFIG_KEY_1: `url.${sb.bare}.pushInsteadOf`, GIT_CONFIG_VALUE_1: sb.bare };
      const r = sb.run(['a'], { extraEnv });
      assert.equal(r.code, 4, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.startsWith('lease_failed:'), r.stderr);
      assert.equal(sb.remote(), before, 'origin unchanged');
      assert.equal(sb.bareGit(['log', '--all', '--format=', '--name-only']).split('\n').includes('k.pem'), false, 'the credential file never reached origin');
    });
  });

  test('CT-IG-65 (review round 1, I5): a .env.example committed as a symlink is a credential finding', () => {
    withSandbox((sb) => {
      const before = sb.remote();
      fs.symlinkSync('../../clone/.env', path.join(sb.wt, '.env.example'));
      const r = sb.run();
      assert.equal(r.code, 6, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.startsWith('credential_file:') && r.stderr.includes('".env.example"'), r.stderr);
      assert.equal(sb.remote(), before);
    });
  });

  test('CT-IG-65 (review round 1, I10): a GIT_NAMESPACE in the environment does not move the push into a namespace', () => {
    withSandbox((sb) => {
      sb.write('src/n.ts', 'n\n');
      const r = sb.run(['a'], { extraEnv: { GIT_NAMESPACE: 'decoy' } });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(sb.remote(), sb.local(), 'pushed to refs/heads/spike/a');
      assert.equal(sb.bareGit(['for-each-ref', 'refs/namespaces/']), '');
    });
  });

  test('CT-IG-65: the findings rule: control paths on any change, credential files only when added or changed', () => {
    const f = containmentFindings([
      { status: 'A', path: 'src/a.ts' }, { status: 'D', path: '.github/x.yml' }, { status: 'D', path: 'k.pem' },
      { status: 'M', path: 'config/.env.local' }, { status: 'A', path: '.env.example' }, { status: 'T', path: 'CLAUDE.md' },
    ]);
    assert.deepEqual(f, { control: ['.github/x.yml', 'CLAUDE.md'], credential: ['config/.env.local'] });
    assert.deepEqual(containmentFindings([{ status: 'A', path: '.env.example', mode: '120000' }, { status: 'A', path: 'x/.env.sample', mode: '120000' }, { status: 'A', path: '.env.example', mode: '100644' }]).credential, ['.env.example', 'x/.env.sample']);
    assert.deepEqual(containmentFindings([{ status: 'M', path: 'tools/hooks/pre-push' }, { status: 'M', path: 'tools/hooksx' }], 'tools/hooks').control, ['tools/hooks/pre-push']);
  });
});

// ---------------------------------------------------------------------------------------------
// CT-IG-75 (#355): a prototype checkpoint regenerates the shortcut ledger first, into the same commit.

/** The scripts copied beside each other, with the logging stub as proto-ledger.mjs: → the copied explore-checkpoint.mjs. */
// --- #495 -----------------------------------------------------------------------------------------
describe('#495: a checkpoint that commits work adds a ## Log line, or exits 7 before committing', () => {
  const LOG_ONLY = /log_not_appended: docs\/specs\/a\.md in .* has no ## Log line that the branch's last commit \([0-9a-f]{12}\) lacks\. Append one line to ## Log, `<UTC time> tried X -> result -> next`/;

  test('#495: work with no new ## Log line exits 7 naming ## Log; nothing is committed or pushed, the work stays staged; a Log line and a re-run pass', () => {
    withSandbox((sb) => {
      const local = sb.local();
      const remote = sb.remote();
      sb.write('src/a.ts', 'export const a = 1;\n');
      const r = sb.run(['a'], { log: false });
      assert.equal(r.code, 7, `${r.stdout}\n${r.stderr}`);
      assert.equal(EXIT.LOG_UNCHANGED, 7);
      assert.match(r.stderr, LOG_ONLY);
      assert.match(r.stderr, /Nothing was committed or pushed; the work stays staged\./);
      assert.equal(sb.local(), local, 'nothing committed');
      assert.equal(sb.remote(), remote, 'nothing pushed');
      assert.equal(gitC(sb.wt, ['diff', '--cached', '--name-only']).trim(), 'src/a.ts', 'the work stays staged');
      assert.doesNotMatch(r.stdout, /committed |pushed |elapsed=/);
      sb.log('09:41Z tried a.ts -> it builds -> wire it in');
      const again = sb.run(['a'], { log: false });
      assert.equal(again.code, 0, `${again.stdout}\n${again.stderr}`);
      assert.equal(sb.remote(), sb.local());
      assert.deepEqual(logLines(gitC(sb.wt, ['show', `${sb.remote()}:docs/specs/a.md`])), ['09:41Z tried a.ts -> it builds -> wire it in']);
    });
  });

  test('#495 (W5 step 3): a new ## Next step, or a line in another section, with the Log as it was, exits 7', () => {
    withSandbox((sb) => {
      assert.equal(sb.run().code, 0, 'a first checkpoint with one Log line');
      const local = sb.local();
      const p = path.join(sb.wt, 'docs', 'specs', 'a.md');
      const base = fs.readFileSync(p, 'utf8');
      for (const edit of [
        (t) => t.replace('try it', 'patch-id remap, then push the notes ref'),
        (t) => t.replace('Not yet concluded.', '10:02Z tried ci.yml -> exit 6 -> drop it'),
        (t) => t.replace('## Question\n', '## Question\n\n10:02Z tried ci.yml -> exit 6 -> drop it\n'),
      ]) {
        fs.writeFileSync(p, edit(base));
        sb.write('src/n.ts', 'n\n');
        const r = sb.run(['a'], { log: false });
        assert.equal(r.code, 7, `${r.stdout}\n${r.stderr}`);
        assert.match(r.stderr, LOG_ONLY);
        assert.equal(sb.local(), local, 'nothing committed');
        fs.writeFileSync(p, base);
      }
    });
  });

  test('#495: a Log line removed, or a Log that only lost lines, exits 7; the same text as an earlier line counts once more', () => {
    withSandbox((sb) => {
      sb.log('09:00Z tried x -> ok -> y');
      sb.log('09:05Z tried y -> ok -> z');
      assert.equal(sb.run(['a'], { log: false }).code, 0);
      const p = path.join(sb.wt, 'docs', 'specs', 'a.md');
      const base = fs.readFileSync(p, 'utf8');
      fs.writeFileSync(p, base.replace('09:05Z tried y -> ok -> z\n', ''));
      assert.equal(sb.run(['a'], { log: false }).code, 7, 'one line fewer');
      fs.writeFileSync(p, base);
      sb.log('09:00Z tried x -> ok -> y');
      assert.equal(sb.run(['a'], { log: false }).code, 0, 'a repeated line is a new line');
    });
  });

  test('#495: nothing to commit needs no Log line (a final-state checkpoint on a clean worktree), and extend\'s `extended:` line counts', () => {
    withSandbox((sb) => {
      const r = sb.run(['a', '-m', 'spike(a): final state'], { log: false });
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /nothing to commit/);
      sb.log('extended: 30m');
      assert.equal(sb.run(['a'], { log: false }).code, 0);
    });
  });

  test('#495: a prototype whose only change is a new marker, with no Log line, exits 7 before the ledger row is committed', () => {
    withSandbox((sb) => {
      const local = sb.local();
      sb.write('src/a.ts', `// ${MK}(a): fake auth -> real OAuth\n`);
      const r = sb.run(['a'], { log: false });
      assert.equal(r.code, 7, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, LOG_ONLY);
      assert.equal(sb.local(), local, 'nothing committed');
      assert.equal(gitC(sb.wt, ['show', 'HEAD:docs/specs/a.md']).includes('src/a.ts'), false, 'no ledger row committed');
      sb.log();
      assert.equal(sb.run(['a'], { log: false }).code, 0);
      assert.equal(ledgerRows(sb.brief()).length, 1);
    }, { tier: 'P' });
  });

  test('#511 review: a prototype\'s last checkpoint on a clean worktree passes with no Log line: the ledger\'s rewrite of a removed row is not work', () => {
    withSandbox((sb) => {
      sb.write('src/a.ts', `// ${MK}(a): fake auth -> real OAuth\n`);
      assert.equal(sb.run().code, 0, 'marker added, logged');
      sb.write('src/a.ts', 'export const a = 1;\n');
      assert.equal(sb.run().code, 0, 'marker removed, logged');
      assert.match(sb.brief(), /removed \(this checkpoint\)/);
      assert.equal(gitC(sb.wt, ['status', '--porcelain']).trim(), '', 'the worktree is clean');
      const r = sb.run(['a', '-m', `${'pro'}to(a): final state`], { log: false }); // built from parts: a literal is a marker line (CT-IG-51)
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.doesNotMatch(sb.brief(), /removed \(this checkpoint\)/, 'the ledger names the commit that removed the marker');
      assert.equal(gitC(sb.wt, ['status', '--porcelain']).trim(), '', 'nothing left staged');
      assert.equal(sb.remote(), sb.local(), 'pushed');
    }, { tier: 'P' });
  });

  test('#511 review: a spec whose ## Log heading is gone exits 7 saying so', () => {
    withSandbox((sb) => {
      const p = path.join(sb.wt, 'docs', 'specs', 'a.md');
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('## Log\n', '## Notes\n\n09:00Z tried x -> ok -> y\n'));
      sb.write('src/a.ts', 'a\n');
      const r = sb.run(['a'], { log: false });
      assert.equal(r.code, 7, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /has no ## Log section \(a "## Log" heading outside a code fence\)\. Restore it and append one line to it,/);
    });
  });

  test('#495: logLines reads only ## Log, past frontmatter, to the next level-1 or level-2 heading outside a fence', () => {
    const text = [
      '---', '## Log', 'title: x', '---', '# Spike', '## Logs', 'not this', '## Log', '', '09:00Z a', '### detail', '  indented  ',
      '```text', '## Next step', '```', '~~~', '# inside', '~~~', '09:10Z b', '## Next step', 'not this', '# Log', 'nor this', '## Log', 'second section',
    ].join('\n');
    assert.deepEqual(logLines(text), ['09:00Z a', '### detail', '  indented', '```text', '## Next step', '```', '~~~', '# inside', '~~~', '09:10Z b']);
    assert.deepEqual(logLines('## Log \r\n\r\nx\r\n## Next step\r\n'), ['x']);
    assert.equal(logLines('## Next step\nx\n'), null, 'no ## Log section');
    assert.equal(logLines(''), null);
    assert.deepEqual(logLines('## Log\n'), [], 'an empty section');
    // #511 review: a fence closes only on the same character, at least as long, with nothing after it.
    const fenced = (open, inner, close) => ['# T', open, inner, close, '## Log', 'x', '## Next step', 'y'].join('\n');
    assert.deepEqual(logLines(fenced('````md', '```', '````')), ['x'], 'a ```` fence holding a ``` line');
    assert.deepEqual(logLines(fenced('~~~', '```', '~~~')), ['x'], 'a ~~~ fence holding a ``` line');
    assert.deepEqual(logLines(fenced('```', '~~~', '```')), ['x'], 'a ``` fence holding a ~~~ line');
    assert.equal(logLines(fenced('```', 'a', '```js')), null, 'a ``` line with an info string does not close: the Log heading is still inside');
    assert.equal(logLines(fenced('````', 'a', '```')), null, 'a shorter run does not close');
    assert.deepEqual(logLines(fenced('``` a`b', 'plain', '')), ['x'], 'a backtick info string holding a backtick opens no fence');
    assert.deepEqual(addedLines(null, ['c']), ['c']);
    assert.deepEqual(addedLines(['c'], null), []);
    assert.deepEqual(addedLines(['a', 'b'], ['a', 'b']), []);
    assert.deepEqual(addedLines(['a', 'b'], ['b', 'a']), [], 'order alone adds nothing');
    assert.deepEqual(addedLines(['a'], ['a', 'a']), ['a']);
    assert.deepEqual(addedLines(['a', 'b'], ['a']), []);
    assert.deepEqual(addedLines([], ['c']), ['c']);
  });
});

function stubLayout(dir) {
  const root = path.join(dir, 'layout');
  fs.cpSync(path.resolve(HERE, '..', 'lib'), path.join(root, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const f of ['explore-checkpoint.mjs', 'explore-start.mjs', 'land-spec.mjs', 'start-gate.mjs']) fs.copyFileSync(path.join(HERE, f), path.join(root, 'scripts', f));
  fs.copyFileSync(STUB_LEDGER, path.join(root, 'scripts', 'proto-ledger.mjs'));
  return path.join(root, 'scripts', 'explore-checkpoint.mjs');
}

/** The ledger rows of a brief: the table lines between the begin and end lines. */
const ledgerRows = (brief) => brief.slice(brief.indexOf('<!-- proto-ledger:begin -->'), brief.indexOf('<!-- proto-ledger:end -->'))
  .split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Shortcut') && !l.startsWith('| :'));

describe('CT-IG-75: a prototype checkpoint regenerates the ledger before it commits (#355)', () => {
  test('CT-IG-75: a new marker in the worktree gets its ledger row in the same checkpoint commit, which is pushed', () => {
    withSandbox((sb) => {
      const before = sb.local();
      sb.write('src/a.ts', `// ${MK}(a): fake auth -> real OAuth\nexport const a = 1;\n`);
      const r = sb.run();
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.equal(gitC(sb.wt, ['rev-parse', 'HEAD^']).trim(), before, 'one checkpoint commit');
      assert.deepEqual(gitC(sb.wt, ['show', '--name-only', '--format=', 'HEAD']).trim().split('\n'), ['docs/specs/a.md', 'src/a.ts'], 'the code and the brief in one commit');
      assert.deepEqual(ledgerRows(gitC(sb.wt, ['show', 'HEAD:docs/specs/a.md'])), ['| fake auth -&gt; real OAuth | src/a.ts | present |']);
      assert.equal(sb.remote(), sb.local(), 'pushed');
      assert.equal(gitC(sb.wt, ['status', '--porcelain']).trim(), '', 'nothing left uncommitted');
    }, { tier: 'P' });
  });

  test('CT-IG-75: a marker removed by a checkpoint reads "removed (this checkpoint)", and the next checkpoint names that commit, which is on origin', () => {
    withSandbox((sb) => {
      sb.write('src/a.ts', `// ${MK}(a): fake auth -> real OAuth\nexport const a = 1;\n`);
      assert.equal(sb.run().code, 0);
      sb.write('src/a.ts', 'export const a = 1;\n');
      const r = sb.run();
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      const removal = sb.local();
      assert.deepEqual(ledgerRows(sb.brief()), ['| fake auth -&gt; real OAuth | src/a.ts | removed (this checkpoint) |']);
      const again = sb.run();
      assert.equal(again.code, 0, `${again.stdout}\n${again.stderr}`);
      assert.deepEqual(gitC(sb.wt, ['show', '--name-only', '--format=', 'HEAD']).trim().split('\n'), ['docs/specs/a.md'], 'only the brief changed');
      assert.deepEqual(ledgerRows(sb.brief()), [`| fake auth -&gt; real OAuth | src/a.ts | removed@${removal} |`]);
      assert.equal(sb.remote(), sb.local());
      sb.bareGit(['merge-base', '--is-ancestor', removal, `refs/heads/${sb.branch}`]);
    }, { tier: 'P' });
  });

  test('CT-IG-75: a near-miss in the work exits 5 naming file:line before anything is committed or pushed; fixing it in the worktree and re-running passes', () => {
    withSandbox((sb) => {
      sb.write('src/a.ts', `// ${MK}(a): fake auth -> real OAuth\n`);
      assert.equal(sb.run().code, 0);
      const local = sb.local();
      const remote = sb.remote();
      sb.log();
      const brief = sb.brief();
      sb.write('src/b.ts', `export const b = 1;\n// ${MK} (a): spaced\n`);
      const r = sb.run(['a'], { log: false });
      assert.equal(r.code, 5, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /near_miss: .*src\/b\.ts:2/);
      assert.match(r.stderr, /ledger_refused: proto-ledger\.mjs exited 2; nothing was committed or pushed/);
      assert.equal(sb.local(), local, 'nothing committed');
      assert.equal(sb.remote(), remote, 'nothing pushed');
      assert.equal(sb.brief(), brief, 'the brief is untouched');
      assert.doesNotMatch(r.stdout, /elapsed=/, 'no timebox line');
      sb.write('src/b.ts', `export const b = 1;\n// ${MK}(a): spaced -> real spacing\n`);
      const fixed = sb.run(['a'], { log: false }); // its Log line, written before the refusal, is still uncommitted
      assert.equal(fixed.code, 0, `${fixed.stdout}\n${fixed.stderr}`);
      assert.equal(sb.remote(), sb.local());
      assert.equal(ledgerRows(sb.brief()).length, 2);
    }, { tier: 'P' });
  });

  test('CT-IG-75: a brief without exactly one begin and one end line exits 5, nothing committed', () => {
    withSandbox((sb) => {
      const local = sb.local();
      fs.writeFileSync(path.join(sb.wt, 'docs', 'specs', 'a.md'), sb.brief().replace('<!-- proto-ledger:end -->\n', ''));
      sb.write('src/a.ts', 'export const a = 1;\n');
      const r = sb.run();
      assert.equal(r.code, 5, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /ledger_markers/);
      assert.equal(sb.local(), local);
    }, { tier: 'P' });
  });

  test('CT-IG-75: on a spike branch proto-ledger is not run (stub log empty); on a prototype the same stub is called once, with a candidate tip', () => {
    for (const [tier, calls] of [['X', 0], ['P', 1]]) {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'explore-checkpoint-stub-')));
      try {
        const log = path.join(dir, 'ledger.log');
        withSandbox((sb) => {
          sb.write('src/a.ts', `// ${MK}(a): fake auth -> real OAuth\n`);
          const r = sb.run(['a'], { extraEnv: { PROTO_LEDGER_STUB_LOG: log } });
          assert.equal(r.code, 0, `${tier}: ${r.stdout}\n${r.stderr}`);
          const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
          assert.equal(lines.length, calls, `${tier}: proto-ledger calls`);
          if (calls) {
            const call = JSON.parse(lines[0]);
            assert.deepEqual(call.argv, ['a']);
            assert.equal(call.cwd, sb.wt);
            assert.match(call.tip, /^[0-9a-f]{40}$/);
            assert.equal(gitC(sb.wt, ['rev-parse', `${call.tip}^`]).trim(), gitC(sb.wt, ['rev-parse', 'HEAD^']).trim(), 'the candidate sits on the tip the checkpoint committed on');
            assert.equal(gitC(sb.wt, ['rev-parse', `${call.tip}^{tree}`]).trim(), gitC(sb.wt, ['rev-parse', 'HEAD^{tree}']).trim(), 'and holds the tree it committed');
          }
        }, { tier, script: stubLayout(dir) });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('CT-IG-75: the ledger reads a candidate tip only when it is one commit on the branch tip (in-process; there is no CLI flag)', async () => {
    const sb = sandbox({ tier: 'P' });
    try {
      const brief = sb.brief();
      const base = gitC(sb.wt, ['rev-parse', 'trunk']).trim();
      const io = () => { const buf = []; return { buf, write: (x) => { buf.push(String(x)); return true; } }; };
      for (const tip of [base, 'HEAD', '-x']) {
        const out = io();
        const err = io();
        const code = await protoLedger(['a'], { out, err, env: sb.env, cwd: sb.wt, tip });
        assert.equal(code, 1, `${tip}: ${err.buf.join('')}`);
        assert.match(err.buf.join(''), /invalid_tip/);
        assert.equal(sb.brief(), brief, `${tip}: the brief is untouched`);
      }
      const cli = spawnSync(process.execPath, [path.join(HERE, 'proto-ledger.mjs'), 'a', '--tip', base], { cwd: sb.wt, env: sb.env, encoding: 'utf8' });
      assert.equal(cli.status, 1, 'proto-ledger has no --tip flag');
      assert.match(cli.stderr, /usage/);
    } finally {
      sb.done();
    }
  });

  test('CT-IG-75: when a refused commit is folded away, the ledger is regenerated on the folded history and never names a commit origin lacks', () => {
    withSandbox((sb) => {
      sb.write('src/c.ts', `// ${MK}(a): stub store -> real database\nexport const c = 1;\n`);
      assert.equal(sb.run().code, 0);
      // One checkpoint removes the marker and adds a credential file: refused, the commit stays local.
      sb.write('src/c.ts', 'export const c = 1;\n');
      fs.writeFileSync(path.join(sb.wt, '.env'), 'REAL=1\n');
      assert.equal(sb.run().code, 6);
      const refused = sb.local();
      // The next one (credential restored) builds on that local commit, then folds it away before the push.
      fs.writeFileSync(path.join(sb.wt, '.env'), 'COMMITTED_BY_MISTAKE=1\n');
      const r = sb.run();
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /folded 2 unpushed commit\(s\)/);
      assert.equal(sb.remote(), sb.local());
      const pushedBrief = gitC(sb.wt, ['show', 'HEAD:docs/specs/a.md']);
      assert.ok(!pushedBrief.includes(refused), 'the folded-away commit is not named');
      assert.deepEqual(ledgerRows(pushedBrief), ['| stub store -&gt; real database | src/c.ts | removed (this checkpoint) |']);
      for (const [, sha] of pushedBrief.matchAll(/removed@([0-9a-f]{40})/g)) sb.bareGit(['merge-base', '--is-ancestor', sha, `refs/heads/${sb.branch}`]);
    }, { tier: 'P' });
  });
});
