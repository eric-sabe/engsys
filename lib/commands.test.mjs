// Tests for lib/commands.js — path-containment discipline (engsys v2.0.1 M6).
// Run by `node --test lib/commands.test.mjs` (wired into scripts/run-tests.mjs).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { safeManagedPath, runUninstall, assertBookkeepingDirsNotSymlinks } = require('./commands.js');
const { copyToDest } = require('./util.js');

function mktmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('safeManagedPath (engsys v2.0.1 M6)', () => {
  test('a normal relative path resolves inside `into`', () => {
    const into = mktmp('m6-ok-');
    try {
      assert.equal(safeManagedPath(into, '.claude/commands/foo.md'), path.join(path.resolve(into), '.claude', 'commands', 'foo.md'));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an absolute path is rejected', () => {
    const into = mktmp('m6-abs-');
    try {
      assert.equal(safeManagedPath(into, '/etc/passwd'), null);
      assert.equal(safeManagedPath(into, path.join(into, '..', 'evil')), null, 'an absolute path built from `into` itself is still rejected');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a `..` traversal segment is rejected, however deeply nested', () => {
    const into = mktmp('m6-dotdot-');
    try {
      assert.equal(safeManagedPath(into, '../evil.txt'), null);
      assert.equal(safeManagedPath(into, '.claude/../../evil.txt'), null);
      assert.equal(safeManagedPath(into, '..'), null);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a path that passes through a symlinked ancestor directory is rejected, even though the nominal join looks contained', () => {
    const into = mktmp('m6-symlink-');
    const outside = mktmp('m6-outside-');
    try {
      // .claude -> a symlink pointing OUTSIDE `into`
      fs.symlinkSync(outside, path.join(into, '.claude'));
      assert.equal(safeManagedPath(into, '.claude/engsys.lock'), null);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('positive control: a real (non-symlink) nested directory is accepted', () => {
    const into = mktmp('m6-real-');
    try {
      fs.mkdirSync(path.join(into, '.claude', 'commands'), { recursive: true });
      assert.equal(safeManagedPath(into, '.claude/commands/foo.md'), path.join(path.resolve(into), '.claude', 'commands', 'foo.md'));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('non-string, empty, or NUL-containing input is rejected', () => {
    const into = mktmp('m6-bad-');
    try {
      assert.equal(safeManagedPath(into, ''), null);
      assert.equal(safeManagedPath(into, null), null);
      assert.equal(safeManagedPath(into, undefined), null);
      assert.equal(safeManagedPath(into, 'a\0b'), null);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

describe('runUninstall path containment (engsys v2.0.1 M6)', () => {
  test('a hand-edited/corrupt .claude/engsys.lock with a path-traversal `managed` key never deletes or writes outside `into` — legitimate managed files are still removed', () => {
    const into = mktmp('m6-uninstall-');
    const sentinelDir = mktmp('m6-sentinel-');
    const sentinel = path.join(sentinelDir, 'evil.txt');
    fs.writeFileSync(sentinel, 'do not delete me');
    try {
      fs.mkdirSync(path.join(into, '.claude', 'commands'), { recursive: true });
      const legitFile = path.join(into, '.claude', 'commands', 'real.md');
      fs.writeFileSync(legitFile, 'real managed file');

      // relative traversal from into/.claude/engsys.lock's perspective back out to the sentinel
      const relEscape = path.relative(into, sentinel); // e.g. "../m6-sentinel-xxxx/evil.txt"
      const lock = {
        managed: {
          // #423: a managed entry is honoured only while the file matches the hash engsys recorded.
          '.claude/commands/real.md': createHash('sha256').update('real managed file').digest('hex'),
          [relEscape]: 'anyhash', // malicious/corrupt entry
        },
        generated: [],
        imported: [],
      };
      fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify(lock));

      const result = runUninstall({ into, dryRun: false });

      assert.ok(fs.existsSync(sentinel), 'the path-traversal entry must never be deleted — it resolves outside `into`');
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do not delete me');
      assert.ok(!fs.existsSync(legitFile), 'a legitimate managed file inside `into` must still be removed (positive control)');
      assert.ok(result.removed.includes('.claude/commands/real.md'));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(sentinelDir, { recursive: true, force: true });
    }
  });
});

describe('assertBookkeepingDirsNotSymlinks (engsys v2.0.1 round 2, Nyx F5)', () => {
  test('throws when .claude is a symlink', () => {
    const into = mktmp('f5-claude-');
    const outside = mktmp('f5-outside-');
    try {
      fs.symlinkSync(outside, path.join(into, '.claude'));
      assert.throws(() => assertBookkeepingDirsNotSymlinks(into), /symlink/);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('throws when .claude/.engsys-backup is a symlink, even though .claude itself is a real directory', () => {
    const into = mktmp('f5-backup-');
    const outside = mktmp('f5-outside2-');
    try {
      fs.mkdirSync(path.join(into, '.claude'), { recursive: true });
      fs.symlinkSync(outside, path.join(into, '.claude', '.engsys-backup'));
      assert.throws(() => assertBookkeepingDirsNotSymlinks(into), /symlink/);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('positive control: real directories (or nothing at all) pass cleanly', () => {
    const into = mktmp('f5-ok-');
    try {
      assert.doesNotThrow(() => assertBookkeepingDirsNotSymlinks(into)); // nothing exists yet
      fs.mkdirSync(path.join(into, '.claude', '.engsys-backup'), { recursive: true });
      fs.mkdirSync(path.join(into, '.agents'), { recursive: true });
      assert.doesNotThrow(() => assertBookkeepingDirsNotSymlinks(into));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

describe('copyToDest (engsys v2.0.1 rounds 2-3, Nyx F5/F7; engsys#192, #222)', () => {
  test('a hardlinked destination is replaced, not written through: the OTHER hardlinked name keeps its content', () => {
    const dir = mktmp('f5-copytodest-hard-');
    try {
      const other = path.join(dir, 'other.txt');
      const src = path.join(dir, 'src.txt');
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(other, 'original');
      fs.writeFileSync(src, 'new content');
      fs.linkSync(other, dest);
      copyToDest(src, dest);
      assert.equal(fs.readFileSync(dest, 'utf8'), 'new content');
      assert.equal(fs.readFileSync(other, 'utf8'), 'original', 'the OTHER hardlinked name must be untouched');
      assert.equal(fs.statSync(dest).nlink, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a symlink destination is unlinked and replaced with real copied content (end to end)', () => {
    const dir = mktmp('f7-copytodest-sym-');
    const outside = mktmp('f7-outside-');
    try {
      const sentinel = path.join(outside, 'sentinel.txt');
      fs.writeFileSync(sentinel, 'original');
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'new content');
      const dest = path.join(dir, 'dest.txt');
      fs.symlinkSync(sentinel, dest);
      copyToDest(src, dest);
      assert.equal(fs.readFileSync(dest, 'utf8'), 'new content', 'dest must now be a real file with the copied content, not the symlink');
      assert.equal(fs.lstatSync(dest).isSymbolicLink(), false);
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'original', 'the old symlink target must be untouched');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('TOCTOU: if a file reappears at dest between the unlink and the copy, the copy throws (EEXIST) instead of silently writing through it', () => {
    const dir = mktmp('f7-toctou-');
    try {
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'attacker payload');
      const dest = path.join(dir, 'dest.txt');
      fs.symlinkSync('/nonexistent-target-for-this-test', dest); // copyToDest will remove this
      // Simulate the race directly: re-plant a file at `dest` as if another process won the gap
      // between copyToDest's unlink and copyFileSync, then run copyToDest and confirm
      // it refuses to overwrite the raced-in file instead of succeeding silently.
      const raceWinner = 'raced-in by someone else';
      const origUnlinkSync = fs.unlinkSync;
      fs.unlinkSync = function (p) {
        const r = origUnlinkSync.call(fs, p);
        if (p === dest) fs.writeFileSync(dest, raceWinner);
        return r;
      };
      try {
        assert.throws(() => copyToDest(src, dest), /EEXIST/);
      } finally {
        fs.unlinkSync = origUnlinkSync;
      }
      assert.equal(fs.readFileSync(dest, 'utf8'), raceWinner, 'the raced-in content must survive untouched — proof the copy never wrote through it');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#192: a PLAIN file at dest is unlinked too (new inode), and a symlink swapped in right after that unlink makes the copy throw instead of writing through', () => {
    const dir = mktmp('f7-plain-swap-');
    const outside = mktmp('f7-plain-swap-outside-');
    try {
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'attacker payload');
      const sentinel = path.join(outside, 'sentinel.txt');
      fs.writeFileSync(sentinel, 'original');
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(dest, 'plain v1'); // plain, nlink 1: the old code never unlinked this
      const origUnlinkSync = fs.unlinkSync;
      let unlinked = false;
      fs.unlinkSync = function (p) {
        const r = origUnlinkSync.call(fs, p);
        if (p === dest) {
          unlinked = true;
          fs.symlinkSync(sentinel, dest); // the swap, in the gap
        }
        return r;
      };
      try {
        assert.throws(() => copyToDest(src, dest), /EEXIST/);
      } finally {
        fs.unlinkSync = origUnlinkSync;
      }
      assert.ok(unlinked, 'a plain-file dest must be unlinked before the copy');
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'original', 'the symlink target must never be written through');
      assert.ok(fs.lstatSync(dest).isSymbolicLink(), 'the swapped-in symlink is left in place, not written through');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a non-ENOENT unlink failure is thrown, never swallowed (dest is a directory)', () => {
    const dir = mktmp('f7-unlink-fail-');
    try {
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'x');
      const dest = path.join(dir, 'dest');
      fs.mkdirSync(dest);
      assert.throws(() => copyToDest(src, dest));
      assert.ok(fs.statSync(dest).isDirectory());
      assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.engsys-tmp-')), [], 'no staged temp file left behind');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // engsys#222: no staged temp file may survive any outcome.
  const tmpResidue = (dir) => fs.readdirSync(dir).filter((n) => n.includes('.engsys-tmp-'));

  test('#222: a copy that fails before dest is touched (unreadable src) leaves the OLD dest in place, and no temp file', () => {
    const dir = mktmp('f222-src-fail-');
    try {
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(dest, 'old content');
      assert.throws(() => copyToDest(path.join(dir, 'no-such-src.txt'), dest), /ENOENT/);
      assert.equal(fs.readFileSync(dest, 'utf8'), 'old content', 'the old dest must survive a failed copy');
      assert.deepEqual(tmpResidue(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#222: a copy that fails mid-write (disk full while staging) leaves the OLD dest in place, and no temp file', () => {
    const dir = mktmp('f222-stage-fail-');
    try {
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'new content');
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(dest, 'old content');
      const origCopyFileSync = fs.copyFileSync;
      fs.copyFileSync = function (from, to, mode) {
        origCopyFileSync.call(fs, from, to, mode); // a partial temp file now exists...
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      };
      try {
        assert.throws(() => copyToDest(src, dest), /ENOSPC/);
      } finally {
        fs.copyFileSync = origCopyFileSync;
      }
      assert.equal(fs.readFileSync(dest, 'utf8'), 'old content');
      assert.deepEqual(tmpResidue(dir), [], 'the partial temp file is cleaned up');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#222: if placing the staged copy fails after the unlink, the error loudly names the now-missing dest', () => {
    const dir = mktmp('f222-link-fail-');
    try {
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'new content');
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(dest, 'old content');
      const origLinkSync = fs.linkSync;
      fs.linkSync = function () {
        throw Object.assign(new Error('EIO: i/o error, link'), { code: 'EIO' });
      };
      try {
        assert.throws(() => copyToDest(src, dest), (err) => err.code === 'EIO' && err.message.includes(`${dest} is now MISSING`) && /re-run/.test(err.message));
      } finally {
        fs.linkSync = origLinkSync;
      }
      assert.deepEqual(tmpResidue(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#222: a filesystem without hard links falls back to an exclusive copy of the staged file', () => {
    const dir = mktmp('f222-no-hardlinks-');
    try {
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'new content');
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(dest, 'old content');
      const origLinkSync = fs.linkSync;
      fs.linkSync = function () {
        throw Object.assign(new Error('ENOTSUP: operation not supported, link'), { code: 'ENOTSUP' });
      };
      try {
        copyToDest(src, dest);
      } finally {
        fs.linkSync = origLinkSync;
      }
      assert.equal(fs.readFileSync(dest, 'utf8'), 'new content');
      assert.equal(fs.statSync(dest).nlink, 1);
      assert.deepEqual(tmpResidue(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#222: a planted symlink at the temp name is never followed', () => {
    const dir = mktmp('f222-tmp-plant-');
    const outside = mktmp('f222-tmp-plant-outside-');
    try {
      const sentinel = path.join(outside, 'sentinel.txt');
      fs.writeFileSync(sentinel, 'original');
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'attacker payload');
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(dest, 'old content');
      const origCopyFileSync = fs.copyFileSync;
      fs.copyFileSync = function (from, to, mode) {
        if (to.includes('.engsys-tmp-')) fs.symlinkSync(sentinel, to); // win the race for the temp name
        return origCopyFileSync.call(fs, from, to, mode);
      };
      try {
        assert.throws(() => copyToDest(src, dest), /EEXIST/);
      } finally {
        fs.copyFileSync = origCopyFileSync;
      }
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'original');
      assert.equal(fs.readFileSync(dest, 'utf8'), 'old content');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('positive control: with nothing at dest, and with an ordinary pre-existing file, the copy still succeeds', () => {
    const dir0 = mktmp('f7-fresh-');
    try {
      const src0 = path.join(dir0, 'src.txt');
      fs.writeFileSync(src0, 'fresh');
      copyToDest(src0, path.join(dir0, 'new.txt'));
      assert.equal(fs.readFileSync(path.join(dir0, 'new.txt'), 'utf8'), 'fresh');
    } finally {
      fs.rmSync(dir0, { recursive: true, force: true });
    }
    const dir = mktmp('f7-plain-overwrite-');
    try {
      const src = path.join(dir, 'src.txt');
      fs.writeFileSync(src, 'v2');
      const dest = path.join(dir, 'dest.txt');
      fs.writeFileSync(dest, 'v1'); // a plain pre-existing file
      copyToDest(src, dest);
      assert.equal(fs.readFileSync(dest, 'utf8'), 'v2');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// engsys#218: the monster commands became start-<monster>, so /<monster> reaches the skill of that name.
describe('engsys#218: an explicit commands list naming an old monster command gets the start- command', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  function target(prefix, configExtra) {
    const into = mktmp(prefix);
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: I218\nharness: claude\n${configExtra}`);
    return into;
  }
  const install = (into) =>
    execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), 'install', '--into', into], { encoding: 'utf8' });

  test('each old name warns, names its replacement, and installs the start- command instead', () => {
    const into = target('i218-old-', 'commands:\n  - merge-monster\n  - maintenance-monster\n  - resource-broker\n');
    try {
      const out = install(into);
      for (const m of ['merge-monster', 'maintenance-monster', 'resource-broker']) {
        assert.match(out, new RegExp(`! commands: '${m}' was renamed 'start-${m}' \\(engsys#218; /${m} now runs the skill\\)`));
      }
      assert.doesNotMatch(out, /command not found/);
      assert.deepEqual(fs.readdirSync(path.join(into, '.claude', 'commands')).sort(),
        ['start-maintenance-monster.md', 'start-merge-monster.md', 'start-resource-broker.md']);
      assert.ok(fs.existsSync(path.join(into, '.claude', 'skills', 'merge-monster', 'SKILL.md')), 'the skill installs under the old name');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an old name listed beside its new name installs the start- command once, and the new name alone gets no note', () => {
    const into = target('i218-both-', 'commands:\n  - merge-monster\n  - start-merge-monster\n  - start-resource-broker\n');
    try {
      const out = install(into);
      assert.match(out, /'merge-monster' was renamed 'start-merge-monster'/);
      assert.doesNotMatch(out, /'start-resource-broker' was renamed|'resource-broker' was renamed/);
      assert.deepEqual(fs.readdirSync(path.join(into, '.claude', 'commands')).sort(), ['start-merge-monster.md', 'start-resource-broker.md']);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // engsys#529: pre-push followed, so /pre-push reaches the pre-push skill.
  test('an explicit pre-push installs start-pre-push with a note naming engsys#529, and the skill keeps the name', () => {
    const into = target('i529-old-', 'commands:\n  - pre-push\n');
    try {
      const out = install(into);
      assert.match(out, /! commands: 'pre-push' was renamed 'start-pre-push' \(engsys#529; \/pre-push now runs the skill\)/);
      assert.doesNotMatch(out, /command not found/);
      assert.deepEqual(fs.readdirSync(path.join(into, '.claude', 'commands')), ['start-pre-push.md']);
      assert.ok(fs.existsSync(path.join(into, '.claude', 'skills', 'pre-push', 'SKILL.md')), 'the skill installs under the old name');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

// CT-IG-16 (SPEC-2026-INTENT-GRADIENT Architecture § 9): the installer and the /spec rename.
describe('CT-IG-16: installer handles /spec aliases and a shadowing spec.md', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const SHADOW = 'Your .claude/commands/spec.md shadows engsys /spec. Rename yours, then re-run install.';
  const OWN_SPEC = '---\ndescription: our own spec command\n---\n\nThe project wrote this.\n';

  function target(prefix, configExtra = '') {
    const into = mktmp(prefix);
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: CT-IG-16\nharness: claude\n${configExtra}`);
    return into;
  }
  // The real CLI, so the assertion is on what the operator sees.
  const install = (into, mode = 'install') =>
    execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), mode, '--into', into], { encoding: 'utf8' });
  const lockOf = (into) => JSON.parse(fs.readFileSync(path.join(into, '.claude', 'engsys.lock'), 'utf8'));

  test('commands: [design-change] warns naming the alias and installs spec once', () => {
    const into = target('ctig16-alias-', 'commands:\n  - design-change\n');
    try {
      const out = install(into);
      assert.match(out, /! commands: 'design-change' is a deprecated alias of \/spec \(removed in v2\.5\.0\)/);
      assert.doesNotMatch(out, /'generate-project' is a deprecated alias/);
      const commands = fs.readdirSync(path.join(into, '.claude', 'commands')).sort();
      assert.deepEqual(commands, ['design-change.md', 'spec.md']);
      assert.equal(fs.readFileSync(path.join(into, '.claude/commands/spec.md'), 'utf8'), fs.readFileSync(path.join(ENGSYS_ROOT, 'core/commands/spec.md'), 'utf8'));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an explicit list without an alias gets no alias warning and no extra spec', () => {
    const into = target('ctig16-noalias-', 'commands:\n  - start-pre-push\n');
    try {
      const out = install(into);
      assert.doesNotMatch(out, /deprecated alias/);
      assert.deepEqual(fs.readdirSync(path.join(into, '.claude', 'commands')), ['start-pre-push.md']);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test("a project's own unmanaged .claude/commands/spec.md stays byte-identical, engsys spec.md is not installed, and stdout has the shadow line", () => {
    const into = target('ctig16-shadow-');
    try {
      fs.mkdirSync(path.join(into, '.claude', 'commands'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude/commands/spec.md'), OWN_SPEC);
      const out = install(into);
      assert.ok(out.split('\n').some((l) => l.trim() === `! ${SHADOW}`), `stdout has the exact line:\n${out}`);
      assert.equal(fs.readFileSync(path.join(into, '.claude/commands/spec.md'), 'utf8'), OWN_SPEC);
      assert.ok(!('.claude/commands/spec.md' in lockOf(into).managed), 'engsys does not manage the project file');
      assert.ok(fs.existsSync(path.join(into, '.claude/commands/design-change.md')), 'the rest still installs');
      // An update keeps it, and uninstall leaves it.
      install(into, 'update');
      assert.equal(fs.readFileSync(path.join(into, '.claude/commands/spec.md'), 'utf8'), OWN_SPEC);
      runUninstall({ into, dryRun: false });
      assert.equal(fs.readFileSync(path.join(into, '.claude/commands/spec.md'), 'utf8'), OWN_SPEC);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('re-installing over an engsys-managed spec.md updates it with no shadow warning', () => {
    const into = target('ctig16-managed-');
    try {
      install(into);
      const dest = path.join(into, '.claude/commands/spec.md');
      assert.ok('.claude/commands/spec.md' in lockOf(into).managed);
      // An older engsys recorded the hash of what it wrote (#423: an edit the lock does not vouch for is the user's).
      fs.writeFileSync(dest, 'stale copy from an older engsys\n');
      const lockPath = path.join(into, '.claude', 'engsys.lock');
      const lock = lockOf(into);
      lock.managed['.claude/commands/spec.md'] = createHash('sha256').update('stale copy from an older engsys\n').digest('hex');
      fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      const out = install(into, 'update');
      assert.doesNotMatch(out, /shadows engsys \/spec/);
      assert.equal(fs.readFileSync(dest, 'utf8'), fs.readFileSync(path.join(ENGSYS_ROOT, 'core/commands/spec.md'), 'utf8'));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

// #363: names in explicit config lists become paths, so the installer must refuse anything but a
// plain slug before it writes a single file.
describe('#363: config list names are validated before they become paths', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { validateConfigNames } = require('./manifest.js');
  const { configNamedDest } = require('./commands.js');
  const README = '# the project readme\n';

  // A parent holds the target, so a write that escapes the target is visible as a new entry there.
  function sandbox(configYaml) {
    const parent = mktmp('i363-');
    const into = path.join(parent, 'proj');
    fs.mkdirSync(into);
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i363\nharness: all\n${configYaml}`);
    fs.writeFileSync(path.join(into, 'README.md'), README);
    return { parent, into };
  }
  const tree = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();
  const install = (into, mode = 'install', extra = []) => {
    try {
      const out = execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), mode, '--into', into, ...extra], { encoding: 'utf8', stdio: 'pipe' });
      return { status: 0, out, err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };

  // Each rejected shape, as YAML, with the text the error must name. `../../README` resolves to
  // engsys's own README.md, so before #363 the install planned it over the project's README.
  const SHAPES = [
    ['a traversal to the project README', "'../../README'", '"../../README"'],
    ['a traversal out of the project', "'../../../x'", '"../../../x"'],
    ['a slash', "'a/b'", '"a/b"'],
    ['a backslash', "'a\\b'", '"a\\\\b"'],
    ['a leading dot', "'.hidden'", '".hidden"'],
    ['an absolute path', "'/tmp/i363-abs'", '"/tmp/i363-abs"'],
    ['an empty string', "''", '""'],
  ];
  const LISTS = [
    ['commands', (v) => `commands:\n  - ${v}\n`],
    ['agents.core', (v) => `agents:\n  core:\n    - ${v}\n`],
    ['agents.extra', (v) => `agents:\n  extra:\n    - ${v}\n`],
  ];

  for (const [key, yaml] of LISTS) {
    for (const [label, value, named] of SHAPES) {
      test(`${key}: ${label} exits non-zero, names the entry, and writes nothing`, () => {
        const { parent, into } = sandbox(yaml(value));
        try {
          const before = tree(parent);
          for (const extra of [['--dry-run'], []]) {
            const r = install(into, 'install', extra);
            assert.notEqual(r.status, 0, `install ${extra.join(' ')} must fail:\n${r.out}`);
            assert.ok(r.err.includes(`${key} entry ${named} is not a valid name`), `stderr names the entry:\n${r.err}`);
            assert.deepEqual(tree(parent), before, 'no file appears anywhere under the parent of the target');
            assert.equal(fs.readFileSync(path.join(into, 'README.md'), 'utf8'), README);
          }
        } finally {
          fs.rmSync(parent, { recursive: true, force: true });
        }
      });
    }
  }

  test('pack names from stack:, stacks:, issue_tracker and providers.workers get the same check', () => {
    const bad = [
      ['stack.lang', { stack: { lang: ['typescript', '../../core'] } }],
      ['stack.cloud', { stack: { cloud: '/etc' } }],
      ['stacks', { stacks: ['tooling/../../core'] }],
      ['stacks', { stacks: ['lang'] }],
      ['issue_tracker', { issue_tracker: 'x/../../y' }],
      ['providers.workers', { providers: { workers: { '../x': { enabled: true } } } }],
    ];
    for (const [key, config] of bad) {
      assert.throws(() => validateConfigNames(config), new RegExp(`${key.replace('.', '\\.')} entry .* is not a valid name`), JSON.stringify(config));
    }
    // What the planner already skips stays skipped: empty values, 'none', a disabled worker.
    for (const config of [
      {}, { commands: null }, { commands: 'all' }, { agents: { core: 'all', extra: null } },
      { stack: { cloud: null, db: 'none', lang: ['typescript', ''] } }, { issue_tracker: null }, { issue_tracker: 'none' },
      { stacks: ['tooling/github', 'lang/python', 'cloud\\aws', null] },
      { providers: { workers: { 'Bad/Name': { enabled: false }, codex: { enabled: true } } } },
      { commands: ['spec', 'start-pre-push'], agents: { core: ['isabelle'], extra: ['sandy'] } },
    ]) {
      assert.doesNotThrow(() => validateConfigNames(config), JSON.stringify(config));
    }
  });

  test('a valid explicit list installs exactly the named files', () => {
    const { parent, into } = sandbox('commands:\n  - start-pre-push\nagents:\n  core:\n    - isabelle\n  extra:\n    - sandy\n');
    try {
      const r = install(into);
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(fs.readdirSync(path.join(into, '.claude', 'commands')), ['start-pre-push.md']);
      assert.ok(fs.existsSync(path.join(into, '.claude', 'agents', 'isabelle.md')));
      assert.ok(fs.existsSync(path.join(into, '.claude', 'agents', 'sandy.md')));
      assert.ok(fs.existsSync(path.join(into, '.agents', 'skills', 'start-pre-push', 'SKILL.md')));
      assert.equal(fs.readFileSync(path.join(into, 'README.md'), 'utf8'), README);
      assert.deepEqual(fs.readdirSync(parent), ['proj']);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('an update over a hand-edited lock with a bad pack name drops it and still completes', () => {
    const { parent, into } = sandbox('');
    try {
      assert.equal(install(into).status, 0);
      const lockPath = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      // No engsysPermissions sends the update down the legacy path, which re-plans from lock.packs.
      delete lock.engsysPermissions;
      lock.packs = [...lock.packs, 'tooling/../../core'];
      fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      const r = install(into, 'update');
      assert.equal(r.status, 0, r.err);
      assert.ok(!JSON.parse(fs.readFileSync(lockPath, 'utf8')).packs.includes('tooling/../../core'));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // Independent review of #400, finding 1: a destination that is itself a symlink, or sits under a
  // symlinked per-command directory, must be refused on install and on update.
  for (const [label, plant] of [
    ['an agent file that is itself a symlink', (into, outside) => {
      fs.mkdirSync(path.join(into, '.agents', 'agents'), { recursive: true });
      fs.rmSync(path.join(into, '.agents', 'agents', 'nyx.md'), { force: true });
      fs.symlinkSync(path.join(outside, 'victim.md'), path.join(into, '.agents', 'agents', 'nyx.md'));
    }],
    ["a symlinked Antigravity command directory (<stem>/SKILL.md)", (into, outside) => {
      fs.mkdirSync(path.join(into, '.agents', 'skills'), { recursive: true });
      fs.rmSync(path.join(into, '.agents', 'skills', 'spec'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(into, '.agents', 'skills', 'spec'));
    }],
    ["an Antigravity command's SKILL.md that is itself a symlink", (into, outside) => {
      fs.mkdirSync(path.join(into, '.agents', 'skills', 'spec'), { recursive: true });
      fs.rmSync(path.join(into, '.agents', 'skills', 'spec', 'SKILL.md'), { force: true });
      fs.symlinkSync(path.join(outside, 'victim.md'), path.join(into, '.agents', 'skills', 'spec', 'SKILL.md'));
    }],
  ]) {
    for (const mode of ['install', 'update']) {
      test(`${mode}: ${label} is refused and nothing is written outside`, () => {
        const { parent, into } = sandbox('');
        const outside = path.join(parent, 'outside');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'victim.md'), 'victim\n');
        try {
          if (mode === 'update') assert.equal(install(into).status, 0);
          plant(into, outside);
          const r = install(into, mode);
          assert.notEqual(r.status, 0, r.out);
          assert.match(r.err, /refusing to write "(nyx\.md|spec)" outside \.agents\/(agents|skills)\//);
          assert.deepEqual(fs.readdirSync(outside), ['victim.md']);
          assert.equal(fs.readFileSync(path.join(outside, 'victim.md'), 'utf8'), 'victim\n');
        } finally {
          fs.rmSync(parent, { recursive: true, force: true });
        }
      });
    }
  }

  test('an agent file hard-linked to a file outside the project is replaced, not written through', () => {
    const { parent, into } = sandbox('');
    const victim = path.join(parent, 'victim.md');
    fs.writeFileSync(victim, 'victim\n');
    try {
      fs.mkdirSync(path.join(into, '.agents', 'agents'), { recursive: true });
      fs.linkSync(victim, path.join(into, '.agents', 'agents', 'nyx.md'));
      const r = install(into);
      assert.equal(r.status, 0, r.err);
      assert.equal(fs.readFileSync(victim, 'utf8'), 'victim\n', 'the outside file keeps its content');
      assert.notEqual(fs.readFileSync(path.join(into, '.agents', 'agents', 'nyx.md'), 'utf8'), 'victim\n');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // Finding 2: lessons.into is a config path and must stay inside the project.
  for (const value of ['../escape', '/tmp/i363-lessons-abs', 'docs/../../escape']) {
    test(`lessons.into ${value} is refused before anything is written`, () => {
      const { parent, into } = sandbox(`lessons:\n  into: ${value}\n`);
      try {
        const before = tree(parent);
        const r = install(into);
        assert.notEqual(r.status, 0, r.out);
        assert.ok(r.err.includes(`lessons.into ${JSON.stringify(value)} must be a relative path inside the project`), r.err);
        assert.deepEqual(tree(parent), before);
        assert.ok(!fs.existsSync('/tmp/i363-lessons-abs'));
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  // Round 2, finding 1: a symlink at lessons.into itself, with the default config.
  for (const mode of ['install', 'update']) {
    test(`${mode}: a symlinked default lessons directory is refused and no lesson lands outside`, () => {
      const { parent, into } = sandbox('');
      const outside = path.join(parent, 'outside');
      fs.mkdirSync(outside);
      try {
        if (mode === 'update') assert.equal(install(into).status, 0);
        const lib = path.join(into, 'docs', 'agent-lessons', 'library');
        fs.rmSync(lib, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(lib), { recursive: true });
        fs.symlinkSync(outside, lib);
        const r = install(into, mode);
        assert.notEqual(r.status, 0, r.out);
        // #406: the error names the symlink.
        assert.ok(r.err.includes('lessons.into "docs/agent-lessons/library" runs through the symlink docs/agent-lessons/library'), r.err);
        assert.deepEqual(fs.readdirSync(outside), []);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  test('lessons.into inside the project still seeds there', () => {
    const { parent, into } = sandbox('lessons:\n  into: docs/lessons\n');
    try {
      assert.equal(install(into).status, 0);
      assert.ok(fs.readdirSync(path.join(into, 'docs', 'lessons')).some((f) => f.endsWith('.md')));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // Finding 3: a mixed-case stack or tracker value installed cleanly on a case-insensitive filesystem
  // before #363. It still installs, and resolves to the lowercase pack on any filesystem.
  for (const [yaml, pack] of [
    ['stack:\n  cloud: AWS\n', 'cloud/aws'],
    ['issue_tracker: GitHub\n', 'tooling/issue-tracker-github'],
    ['stacks:\n  - Lang/Python\n', 'lang/python'],
  ]) {
    test(`${yaml.trim().replace(/\n\s*/g, ' ')} installs the lowercase pack ${pack}`, () => {
      const { parent, into } = sandbox(yaml);
      try {
        const r = install(into);
        assert.equal(r.status, 0, r.err);
        assert.doesNotMatch(r.out, /pack not found/);
        assert.ok(JSON.parse(fs.readFileSync(path.join(into, '.claude', 'engsys.lock'), 'utf8')).packs.includes(pack));
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  // Round 2, finding 2: 'None' is the same opt-out as 'none', as the other values match case-insensitively.
  test('cloud: None and issue_tracker: None opt out like none', () => {
    const { parent, into } = sandbox('stack:\n  cloud: None\nissue_tracker: None\n');
    try {
      const r = install(into);
      assert.equal(r.status, 0, r.err);
      assert.doesNotMatch(r.out, /pack not found/);
      const packs = JSON.parse(fs.readFileSync(path.join(into, '.claude', 'engsys.lock'), 'utf8')).packs;
      assert.ok(!packs.some((p) => p.startsWith('cloud/') || p.startsWith('tooling/issue-tracker-')), JSON.stringify(packs));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('second line: configNamedDest refuses a name that leaves its directory or passes a symlink', () => {
    const into = mktmp('i363-dest-');
    const outside = mktmp('i363-outside-');
    try {
      const dir = path.join(into, '.claude', 'commands');
      assert.equal(configNamedDest(into, dir, 'pre-push.md'), path.join(dir, 'pre-push.md'));
      for (const name of ['../../README.md', '../agents/x.md', 'a/b.md', '../../../x.md', '..', '.', '']) {
        assert.throws(() => configNamedDest(into, dir, name), /refusing to write .* outside \.claude\/commands\//, name);
      }
      fs.mkdirSync(dir, { recursive: true });
      fs.symlinkSync(path.join(outside, 'x.md'), path.join(dir, 'leaf.md'));
      assert.throws(() => configNamedDest(into, dir, 'leaf.md'), /refusing to write/, 'the destination itself is a symlink');
      const skills = path.join(into, '.agents', 'skills');
      fs.mkdirSync(skills, { recursive: true });
      assert.equal(configNamedDest(into, skills, 'spec', 'SKILL.md'), path.join(skills, 'spec', 'SKILL.md'));
      fs.symlinkSync(outside, path.join(skills, 'spec'));
      assert.throws(() => configNamedDest(into, skills, 'spec', 'SKILL.md'), /refusing to write/, 'the per-command directory is a symlink');
      fs.rmSync(dir, { recursive: true, force: true });
      fs.symlinkSync(outside, dir);
      assert.throws(() => configNamedDest(into, dir, 'pre-push.md'), /refusing to write/);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

// #373: Node loads a `.js` file as an ES module when the nearest package.json says "type": "module".
// In an installed project that is the project's own package.json, so every CommonJS helper engsys
// ships must carry the .cjs name or the scripts that load it crash at start-up.
describe('#373: installed scripts run in a project with "type": "module"', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const install = (into, mode = 'install') =>
    execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), mode, '--into', into], { encoding: 'utf8', stdio: 'pipe' });
  const run = (script, args, cwd) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe', cwd, timeout: 30000 }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  function esmProject() {
    const into = mktmp('i373-');
    fs.writeFileSync(path.join(into, 'package.json'), '{ "name": "i373", "type": "module" }\n');
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i373\nharness: all\n');
    return into;
  }

  test('issue-contract.mjs, start-gate.mjs --help, spec-gate-report.mjs --help and memory-brief.mjs start in both installed layouts', () => {
    const into = esmProject();
    try {
      install(into);
      for (const root of ['.claude', '.agents']) {
        const checks = [
          [path.join(root, 'lib', 'issue-contract.mjs'), ['--help'], /issue-contract\.mjs/],
          [path.join(root, 'scripts', 'start-gate.mjs'), ['--help'], /start-gate/],
          // #372: spec-gate-report.yml runs the committed copy-mode script; it must load from the installed layout.
          [path.join(root, 'scripts', 'spec-gate-report.mjs'), ['--help'], /spec-gate-report\.mjs --repo/],
          [path.join(root, 'scripts', 'memory-brief.mjs'), ['--repo-root', into, '--agent-type', 'isabelle'], null],
        ];
        for (const [rel, args, want] of checks) {
          const r = run(path.join(into, rel), args, into);
          assert.doesNotMatch(r.err, /module is not defined in ES module scope|ERR_REQUIRE_ESM|ERR_MODULE_NOT_FOUND/, `${rel}: ${r.err}`);
          assert.equal(r.status, 0, `${rel} ${args.join(' ')}: ${r.err}`);
          if (want) assert.match(r.out, want, rel);
        }
        assert.ok(fs.existsSync(path.join(into, root, 'lib', 'yaml.cjs')), `${root}/lib/yaml.cjs is installed`);
        assert.ok(!fs.existsSync(path.join(into, root, 'lib', 'yaml.js')), `${root}/lib/yaml.js is not installed`);
        assert.ok(!fs.existsSync(path.join(into, root, 'lib', 'package.json')), 'no package.json workaround is needed');
      }
      assert.ok(fs.existsSync(path.join(into, '.claude', 'skills', 'webapp-testing', 'test-helper.cjs')));
      const helper = run('-e', [`const h = require(${JSON.stringify(path.join(into, '.claude', 'skills', 'webapp-testing', 'test-helper.cjs'))}); if (typeof h.waitForCondition !== 'function') process.exit(3);`], into);
      assert.equal(helper.status, 0, helper.err);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an update over an install that shipped yaml.js removes it and ships yaml.cjs', () => {
    const into = esmProject();
    try {
      install(into);
      // Recreate what an install from before #373 left behind: a managed .claude/lib/yaml.js.
      const lockPath = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const cjs = path.join(into, '.claude', 'lib', 'yaml.cjs');
      fs.copyFileSync(cjs, path.join(into, '.claude', 'lib', 'yaml.js'));
      lock.managed['.claude/lib/yaml.js'] = lock.managed['.claude/lib/yaml.cjs'];
      fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      install(into, 'update');
      assert.ok(!fs.existsSync(path.join(into, '.claude', 'lib', 'yaml.js')), 'the stale yaml.js is pruned');
      assert.ok(fs.existsSync(cjs));
      assert.ok(!('.claude/lib/yaml.js' in JSON.parse(fs.readFileSync(lockPath, 'utf8')).managed));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

// #404: Merge Monster's preflight and monster.sh run lib/security-sensitive.mjs, which imports
// lib/mm-config.mjs. Copy mode must ship both, or preflight fails closed in every copy-mode project.
describe('#404: copy mode ships security-sensitive.mjs and mm-config.mjs', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  test('review-label exits 0 from a fresh copy-mode install, in .claude/ and .agents/', () => {
    // realpath: the script's main guard compares argv[1] with its realpath'd import.meta.url, and the
    // macOS temp dir sits behind a symlink.
    const into = fs.realpathSync(mktmp('i404-'));
    const home = mktmp('i404-home-');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i404\nharness: all\n');
      execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), 'install', '--into', into], { encoding: 'utf8', stdio: 'pipe' });
      // Only the empty test home is searched for fleet config, never the operator's own.
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ENGSYS_|FLEET_|CLAUDE_CONFIG_DIR$)/.test(k)));
      Object.assign(env, { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') });
      for (const root of ['.claude', '.agents']) {
        for (const f of ['security-sensitive.mjs', 'mm-config.mjs']) {
          assert.ok(fs.existsSync(path.join(into, root, 'lib', f)), `${root}/lib/${f} is installed`);
        }
        let out;
        try {
          out = execFileSync(process.execPath, [path.join(into, root, 'lib', 'security-sensitive.mjs'), 'review-label', '--repo', 'acme/widgets'],
            { encoding: 'utf8', stdio: 'pipe', cwd: into, env });
        } catch (e) {
          assert.fail(`${root}: review-label exited ${e.status}: ${e.stdout}${e.stderr}`);
        }
        assert.equal(out, 'security-review-requested\n', `${root}: review-label prints the default label`);
      }
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // Widened #404: every relative module path written as a literal in a copy-mode install must resolve.
  // A missing static import crashes the importer at load, before any of its own error handling runs.
  // A literal dynamic import() or require.resolve() fails later, when that code path runs, so it is
  // checked too (review of #411, M1). Paths built at run time, such as spawn targets from
  // `path.join(HERE, ...)` or `path.resolve(__dirname, ...)`, are out of scope for this scanner.
  // The call patterns allow a space before `(` and a second argument (import attributes, require.resolve
  // options) or a trailing comma after the path. They also match inside comments and strings; such a
  // match can only report a path as missing, never hide one, so that direction is accepted.
  const STATIC_IMPORT = /^[ \t]*(?:import|export)\s+(?:[^'";]*?\sfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/gm;
  const STATIC_REQUIRE = /(?:\brequire\s*|\)\s*)\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
  const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"`](\.{1,2}\/[^'"`$]+)['"`]\s*[,)]/g;
  const REQUIRE_RESOLVE = /\brequire\.resolve\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*[,)]/g;
  function unresolvedImports(into) {
    const missing = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(mjs|cjs|js)$/.test(e.name)) {
          const text = fs.readFileSync(p, 'utf8');
          for (const re of [STATIC_IMPORT, STATIC_REQUIRE, DYNAMIC_IMPORT, REQUIRE_RESOLVE]) {
            for (const m of text.matchAll(re)) {
              if (!fs.existsSync(path.resolve(path.dirname(p), m[1]))) missing.push(`${path.relative(into, p)} -> ${m[1]}`);
            }
          }
        }
      }
    };
    for (const root of ['.claude', '.agents']) walk(path.join(into, root));
    return missing;
  }
  const MAX_CONFIG = [
    'project:', '  name: i404', 'harness: all', 'stack:',
    '  cloud: [aws, azure, gcp, cloudflare]', '  iac: [terraform, bicep, cdk]', '  lang: [typescript, python, swift, kotlin, shell]',
    '  platform: [web, ios, android]', '  db: [prisma, mongo]', '  domain: [mobile-growth]', 'issue_tracker: [github, linear]',
    'providers:', '  workers:', '    codex:', '      enabled: true', '    deepseek:', '      enabled: true',
    '    grok:', '      enabled: true', '    anthropic:', '      enabled: true', '',
  ].join('\n');

  for (const [label, config] of [['the default config', 'project:\n  name: i404\nharness: all\n'], ['every pack and provider', MAX_CONFIG]]) {
    test(`every literal relative module path in a copy-mode install resolves (${label})`, () => {
      const into = mktmp('i404-imports-');
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), config);
        execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), 'install', '--into', into], { encoding: 'utf8', stdio: 'pipe' });
        assert.deepEqual(unresolvedImports(into), []);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('the scanner sees each import form it checks, and skips commented static imports and run-time paths', () => {
    const into = mktmp('i404-scan-');
    try {
      fs.mkdirSync(path.join(into, '.claude', 'lib'), { recursive: true });
      fs.mkdirSync(path.join(into, '.agents'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude', 'lib', 'a.mjs'), [
        "import { x } from './gone-1.mjs';", 'import {', '  y,', "} from '../gone-2.mjs';", "import './gone-3.mjs';",
        "export * from './gone-4.mjs';", "const r = require('./gone-5.cjs');", "const q = createRequire(import.meta.url)('./gone-6.cjs');",
        "// import { z } from './commented.mjs';", "const later = await import('./gone-7.mjs');",
        'const t = await import(`../gone-8.mjs`);', "const where = require.resolve('./gone-9.cjs');",
        "const data = await import('./gone-10.json', { with: { type: 'json' } });", "const opt = require.resolve('./gone-11.cjs', { paths: [] });",
        "const spaced = await import ('./gone-12.mjs');", 'const multi = await import(', "  './gone-13.mjs',", ');', "const req2 = require ('./gone-14.cjs');",
        "const built = await import(`./${name}.mjs`);", "const spawned = path.join(HERE, 'not-scanned.mjs');", '',
      ].join('\n'));
      assert.deepEqual(unresolvedImports(into).map((m) => m.split(' -> ')[1]).sort(),
        ['../gone-2.mjs', '../gone-8.mjs', './gone-1.mjs', './gone-10.json', './gone-11.cjs', './gone-12.mjs', './gone-13.mjs', './gone-14.cjs',
          './gone-3.mjs', './gone-4.mjs', './gone-5.cjs', './gone-6.cjs', './gone-7.mjs', './gone-9.cjs']);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('the installed memory-sync.mjs, hooks, claim.mjs, lease CLIs and monster scripts start', () => {
    const into = fs.realpathSync(mktmp('i404-run-'));
    const home = mktmp('i404-run-home-');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i404\nharness: claude\n');
      execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), 'install', '--into', into], { encoding: 'utf8', stdio: 'pipe' });
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ENGSYS_|FLEET_|CLAUDE_CONFIG_DIR$|XDG_STATE_HOME$)/.test(k)));
      Object.assign(env, { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), XDG_STATE_HOME: path.join(home, 'state') });
      const run = (rel, args) => {
        try {
          return { status: 0, err: '', out: execFileSync(process.execPath, [path.join(into, '.claude', rel), ...args], { input: '{}', encoding: 'utf8', stdio: 'pipe', cwd: into, env, timeout: 30000 }) };
        } catch (e) {
          return { status: e.status, err: String(e.stderr), out: String(e.stdout) };
        }
      };
      const checks = [
        // [file, args, expected exit or null when only a clean start is asserted]
        ['scripts/memory-sync.mjs', ['--delta', '--repo-root', into], 0],
        ['scripts/harvest-findings.mjs', [], 1], // "unknown command": reached its own argument handling
        ['hooks/handback-guard.mjs', ['stop'], 0],
        ['hooks/weather-check.mjs', ['session-start'], 0],
        ['lib/claim.mjs', ['--help'], 0],
        ['lib/lease/pool-cli.mjs', ['--help'], null],
        ['lib/lease/lease-cli.mjs', ['--help'], null],
        ['skills/merge-monster/scripts/mm-security-stale.mjs', ['--help'], null],
        ['skills/maintenance-monster/scripts/mnt-security-review.mjs', ['--help'], null],
      ];
      for (const [rel, args, want] of checks) {
        const r = run(rel, args);
        assert.doesNotMatch(r.err, /ERR_MODULE_NOT_FOUND|Cannot find module/, `${rel}: ${r.err}`);
        if (want !== null) assert.equal(r.status, want, `${rel} ${args.join(' ')}: ${r.err}`);
      }
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// #401: naturalize.hook_patterns become shell in post-edit-reminders.sh. A reminder must print
// literally, and a glob that could break out of its `case` arm must stop the install.
describe('#401: hook_patterns cannot inject shell', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { validateHookPatterns } = require('./render.js');
  const install = (into) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), 'install', '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  // Fire the installed hook the way Claude Code does: the tool payload on stdin.
  const fire = (into, root, filePath) => execFileSync('bash', [path.join(into, root, 'hooks', 'post-edit-reminders.sh')],
    { input: JSON.stringify({ tool_input: { file_path: filePath } }), encoding: 'utf8', cwd: into });
  const context = (out) => (out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext : '');
  const tree = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();

  test('a reminder with $(...), a backtick and a quote prints literally and runs nothing', () => {
    const into = mktmp('i401-rem-');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), [
        'project:', '  name: i401', 'harness: all', 'naturalize:', '  hook_patterns:',
        '    - glob: "*/schema.prisma|db/*.sql"',
        '      reminder: "it\'s $(touch pwned) and `touch pwned2` and \\\\n"', '',
      ].join('\n'));
      const r = install(into);
      assert.equal(r.status, 0, r.err);
      const want = "↳ it's $(touch pwned) and `touch pwned2` and \\\\n";
      for (const root of ['.claude']) {
        assert.equal(context(fire(into, root, 'prisma/schema.prisma')), want, `${root}: first alternative`);
        assert.equal(context(fire(into, root, 'db/001.sql')), want, `${root}: second alternative`);
        assert.equal(context(fire(into, root, 'src/app.ts')), '', `${root}: no match prints nothing`);
      }
      // engsys#527: no Antigravity hook runs post-edit-reminders.sh, so .agents/ has no copy of it
      assert.ok(!fs.existsSync(path.join(into, '.agents', 'hooks', 'post-edit-reminders.sh')));
      for (const f of ['pwned', 'pwned2']) {
        assert.ok(!fs.existsSync(path.join(into, f)), `${f} was not created`);
        assert.ok(!fs.existsSync(path.join(into, '.claude', 'hooks', f)), `${f} was not created next to the hook`);
      }
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('the example config reminders print as before', () => {
    const into = mktmp('i401-ex-');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), [
        'project:', '  name: i401', 'harness: claude', 'naturalize:', '  hook_patterns:',
        '    - glob: "*/schema.prisma"',
        '      reminder: "Schema changed — regenerate the client and rebuild dependents before pushing."',
        '    - glob: "docs/vision-and-spec.md"',
        '      reminder: "Bump the version/date header; keep docs cross-refs in sync."', '',
      ].join('\n'));
      assert.equal(install(into).status, 0);
      assert.equal(context(fire(into, '.claude', 'prisma/schema.prisma')), '↳ Schema changed — regenerate the client and rebuild dependents before pushing.');
      assert.equal(context(fire(into, '.claude', 'docs/vision-and-spec.md')), '↳ Bump the version/date header; keep docs cross-refs in sync.');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // JSON config, so a glob can hold a real line break.
  for (const [label, glob] of [
    ['a closing parenthesis', 'a)'],
    ['a case terminator', 'a;;'],
    ['a line break', 'a\n  *) touch pwned ;;\n  b'],
    ['a command substitution', '$(touch pwned)'],
    ['a backtick', '`touch pwned`'],
    ['a space', 'a b'],
    ['a tilde', '~/x'],
    ['an empty alternative', 'a||b'],
    ['an empty string', ''],
  ]) {
    test(`a glob with ${label} fails the install, names the entry and writes nothing`, () => {
      const into = mktmp('i401-glob-');
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.json'), JSON.stringify({
          project: { name: 'i401' }, harness: 'all',
          naturalize: { hook_patterns: [{ glob: '*.md', reminder: 'ok' }, { glob, reminder: 'x' }] },
        }));
        const before = tree(into);
        const r = install(into);
        assert.notEqual(r.status, 0, r.out);
        assert.ok(r.err.includes(`naturalize.hook_patterns[1].glob ${JSON.stringify(glob)} is not a safe path glob`), r.err);
        assert.deepEqual(tree(into), before, 'no hook and no other file was written');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  // Independent review of #413, M1: a glob alternative that is a shell word must not end the case
  // (`esac`) or the function around it. Each alternative is rendered with a `""` prefix.
  for (const [glob, paths] of [['esac', ['esac']], ['esac|a', ['esac', 'a']], ['a|esac', ['a', 'esac']]]) {
    test(`a glob of ${glob} installs a hook that parses and fires`, () => {
      const into = mktmp('i401-word-');
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.json'), JSON.stringify({
          project: { name: 'i401' }, harness: 'claude', naturalize: { hook_patterns: [{ glob, reminder: 'word glob' }] },
        }));
        assert.equal(install(into).status, 0);
        for (const p of paths) assert.equal(context(fire(into, '.claude', p)), '↳ word glob', `${glob} matches ${p}`);
        assert.equal(context(fire(into, '.claude', 'src/app.ts')), '');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  // I1: braces never expanded in a case pattern, so a brace glob is refused with a pointer to `|`.
  for (const glob of ['*.{ts,tsx}', 'a|}']) {
    test(`a glob of ${glob} is refused with the | hint`, () => {
      const into = mktmp('i401-brace-');
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.json'), JSON.stringify({
          project: { name: 'i401' }, harness: 'claude', naturalize: { hook_patterns: [{ glob, reminder: 'x' }] },
        }));
        const before = tree(into);
        const r = install(into);
        assert.notEqual(r.status, 0, r.out);
        assert.ok(r.err.includes(`hook_patterns[0].glob ${JSON.stringify(glob)} is not a safe path glob`), r.err);
        assert.ok(r.err.includes('write *.ts|*.tsx, not *.{ts,tsx}'), r.err);
        assert.deepEqual(tree(into), before);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  // I2: a reminder is text, or a number written as text.
  for (const [label, reminder] of [['an object', { a: 1 }], ['a list', ['a']], ['a boolean', true], ['a missing value', undefined]]) {
    test(`a reminder that is ${label} is refused and named`, () => {
      const into = mktmp('i401-rem-type-');
      try {
        const entry = { glob: '*.md' };
        if (reminder !== undefined) entry.reminder = reminder;
        fs.writeFileSync(path.join(into, 'engsys.config.json'), JSON.stringify({
          project: { name: 'i401' }, harness: 'claude', naturalize: { hook_patterns: [entry] },
        }));
        const before = tree(into);
        const r = install(into);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.err, /naturalize\.hook_patterns\[0\]\.reminder \S+ must be text/);
        assert.deepEqual(tree(into), before);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('a number reminder prints as text', () => {
    const into = mktmp('i401-rem-num-');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.json'), JSON.stringify({
        project: { name: 'i401' }, harness: 'claude', naturalize: { hook_patterns: [{ glob: '*.md', reminder: 42 }] },
      }));
      assert.equal(install(into).status, 0);
      assert.equal(context(fire(into, '.claude', 'README.md')), '↳ 42');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('validateHookPatterns accepts path globs and rejects non-string globs', () => {
    for (const glob of ['*/schema.prisma', 'docs/vision-and-spec.md', '*.ts|*.tsx', 'src/[a-z]*/x?.js', 'a|b|c', 'pkg/@scope/+x,y', 'esac']) {
      assert.doesNotThrow(() => validateHookPatterns({ naturalize: { hook_patterns: [{ glob, reminder: 'r' }] } }), glob);
    }
    for (const p of [{ reminder: 'no glob' }, { glob: 5 }, null, 'a)']) {
      assert.throws(() => validateHookPatterns({ naturalize: { hook_patterns: [p] } }), /is not a safe path glob/, JSON.stringify(p));
    }
    assert.throws(() => validateHookPatterns({ naturalize: { hook_patterns: { glob: '*' } } }), /must be a list/);
    assert.doesNotThrow(() => validateHookPatterns({}));
  });
});

// #454: each distinct reminder prints once per session, keyed on the payload's session_id, with
// markers under $TMPDIR/engsys-reminders-<uid>/<session_id>/. Each test gives the hook its own TMPDIR.
describe('#454: post-edit reminders print once per session', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const ROOT_NAME = `engsys-reminders-${process.getuid()}`;
  const mode = (p) => fs.lstatSync(p).mode & 0o777;
  const setup = (patterns) => {
    const into = mktmp('i454-');
    const tmp = mktmp('i454-tmp-');
    fs.writeFileSync(path.join(into, 'engsys.config.json'), JSON.stringify({
      project: { name: 'i454' }, harness: 'claude', naturalize: { hook_patterns: patterns },
    }));
    execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), 'install', '--into', into], { encoding: 'utf8', stdio: 'pipe' });
    return { into, tmp };
  };
  const fire = ({ into, tmp }, filePath, extra = {}) => {
    const out = execFileSync('bash', [path.join(into, '.claude', 'hooks', 'post-edit-reminders.sh')], {
      input: JSON.stringify({ ...extra, tool_input: { file_path: filePath } }),
      encoding: 'utf8', cwd: into, env: { ...process.env, TMPDIR: tmp },
    });
    // Nothing means empty stdout. JSON with an empty additionalContext is a failure, never ''.
    if (out === '') return '';
    const ctx = JSON.parse(out).hookSpecificOutput.additionalContext;
    assert.ok(ctx, `the hook printed JSON with no reminder: ${out}`);
    return ctx;
  };
  const cleanup = ({ into, tmp }) => {
    fs.rmSync(into, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  const SCHEMA = [{ glob: '*/schema.prisma', reminder: 'regenerate the client' }];

  test('the same session_id prints the reminder once, then nothing', () => {
    const t = setup(SCHEMA);
    try {
      assert.equal(fire(t, 'prisma/schema.prisma', { session_id: 'sess-1' }), '↳ regenerate the client');
      assert.equal(fire(t, 'prisma/schema.prisma', { session_id: 'sess-1' }), '');
      assert.equal(fire(t, 'other/schema.prisma', { session_id: 'sess-1' }), '', 'another path with the same reminder stays silent');
      assert.equal(fs.readdirSync(path.join(t.tmp, ROOT_NAME, 'sess-1')).length, 1, 'one marker for one reminder');
      assert.equal(mode(path.join(t.tmp, ROOT_NAME)), 0o700, 'the root is 700');
      assert.equal(mode(path.join(t.tmp, ROOT_NAME, 'sess-1')), 0o700, 'the session directory is 700');
    } finally {
      cleanup(t);
    }
  });

  test('a different session_id, or a different matching reminder, prints again', () => {
    const t = setup([...SCHEMA, { glob: 'db/*.sql', reminder: 'keep the migration backward-compatible' }]);
    try {
      assert.equal(fire(t, 'prisma/schema.prisma', { session_id: 'sess-1' }), '↳ regenerate the client');
      assert.equal(fire(t, 'prisma/schema.prisma', { session_id: 'sess-2' }), '↳ regenerate the client');
      assert.equal(fire(t, 'db/001.sql', { session_id: 'sess-1' }), '↳ keep the migration backward-compatible');
      assert.equal(fire(t, 'db/001.sql', { session_id: 'sess-1' }), '');
    } finally {
      cleanup(t);
    }
  });

  // #467: the id is read as harness-io.mjs reads it, session_id ?? sessionId ?? conversationId.
  for (const key of ['sessionId', 'conversationId']) {
    test(`a payload whose id is ${key} prints once per session`, () => {
      const t = setup(SCHEMA);
      try {
        assert.equal(fire(t, 'prisma/schema.prisma', { [key]: 'alt-1' }), '↳ regenerate the client');
        assert.equal(fire(t, 'prisma/schema.prisma', { [key]: 'alt-1' }), '');
        assert.deepEqual(fs.readdirSync(path.join(t.tmp, ROOT_NAME)), ['alt-1']);
      } finally {
        cleanup(t);
      }
    });
  }

  test('session_id wins over sessionId and conversationId, even when it is unusable', () => {
    const t = setup(SCHEMA);
    try {
      assert.equal(fire(t, 'prisma/schema.prisma', { conversationId: 'c', sessionId: 's', session_id: 'a' }), '↳ regenerate the client');
      assert.deepEqual(fs.readdirSync(path.join(t.tmp, ROOT_NAME)), ['a']);
      for (let i = 0; i < 2; i++) assert.equal(fire(t, 'prisma/schema.prisma', { session_id: '../x', sessionId: 'a' }), '↳ regenerate the client');
    } finally {
      cleanup(t);
    }
  });

  test('a payload without session_id prints the reminder every time and writes no marker', () => {
    const t = setup(SCHEMA);
    try {
      for (let i = 0; i < 3; i++) assert.equal(fire(t, 'prisma/schema.prisma'), '↳ regenerate the client', `run ${i + 1}`);
      assert.deepEqual(fs.readdirSync(t.tmp), [], 'TMPDIR is untouched');
    } finally {
      cleanup(t);
    }
  });

  // session_id becomes a path component. Anything but 1-128 of [A-Za-z0-9_-] is dropped, so the
  // hook behaves as if no id came, and nothing is written under TMPDIR.
  for (const sid of ['../escape', 'a/b', '.', '..', 'a b', 'a\\"b', 'x'.repeat(129), '', '$(touch pwned)']) {
    test(`an unsafe session_id ${JSON.stringify(sid.length > 20 ? `${sid.slice(0, 8)}...(${sid.length})` : sid)} prints every time and writes nothing`, () => {
      const t = setup(SCHEMA);
      try {
        for (let i = 0; i < 2; i++) assert.equal(fire(t, 'prisma/schema.prisma', { session_id: sid }), '↳ regenerate the client');
        assert.deepEqual(fs.readdirSync(t.tmp), [], 'TMPDIR is untouched');
        assert.ok(!fs.existsSync(path.join(t.into, 'pwned')));
      } finally {
        cleanup(t);
      }
    });
  }

  test('a 128-character UUID-style id is accepted', () => {
    const t = setup(SCHEMA);
    const sid = `${'0123456789abcdef-_'.repeat(7)}AB`;
    assert.equal(sid.length, 128);
    try {
      assert.equal(fire(t, 'prisma/schema.prisma', { session_id: sid }), '↳ regenerate the client');
      assert.equal(fire(t, 'prisma/schema.prisma', { session_id: sid }), '');
    } finally {
      cleanup(t);
    }
  });

  test('stack-pack reminders go through the same check, line by line', () => {
    const t = setup([]);
    try {
      // A pack hook beside the project hook, as an installed stack pack ships it.
      fs.writeFileSync(path.join(t.into, '.claude', 'hooks', 'post-edit-reminders.fake.sh'),
        'case "${1:-}" in *.prisma) echo "↳ pack one"; echo "↳ pack two" ;; *.tf) echo "↳ pack two" ;; esac\n');
      assert.equal(fire(t, 'a.prisma', { session_id: 's' }), '↳ pack one\n↳ pack two');
      assert.equal(fire(t, 'a.prisma', { session_id: 's' }), '');
      assert.equal(fire(t, 'main.tf', { session_id: 's' }), '', 'a line already shown stays silent from another case');
      assert.equal(fire(t, 'a.prisma'), '↳ pack one\n↳ pack two', 'no session_id: both lines again');
    } finally {
      cleanup(t);
    }
  });

  test('a marker directory that cannot be made is skipped: the reminder prints every time', () => {
    const t = setup(SCHEMA);
    try {
      // A file where the session directory should be, so mkdir -m 700 fails and own_dir rejects it.
      fs.mkdirSync(path.join(t.tmp, ROOT_NAME), { mode: 0o700 });
      fs.writeFileSync(path.join(t.tmp, ROOT_NAME, 'sess-1'), '');
      for (let i = 0; i < 2; i++) assert.equal(fire(t, 'prisma/schema.prisma', { session_id: 'sess-1' }), '↳ regenerate the client');
    } finally {
      cleanup(t);
    }
  });

  test('a marker that cannot be written still prints: a read-only session directory', { skip: process.getuid() === 0 ? 'root writes through 0500' : false }, () => {
    const t = setup(SCHEMA);
    const dir = path.join(t.tmp, ROOT_NAME, 'sess-1');
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o500);
      for (let i = 0; i < 2; i++) assert.equal(fire(t, 'prisma/schema.prisma', { session_id: 'sess-1' }), '↳ regenerate the client');
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      fs.chmodSync(dir, 0o700);
      cleanup(t);
    }
  });

  // Re-review of #466, M1: own_dir needs [ -O ]. Without it, a real directory another user made at
  // the root would pass, and the session directory would sit inside a parent that user controls.
  // A root-owned directory such as / stands in for the second account.
  test('own_dir in the installed hook rejects a directory another user owns and accepts one of ours', { skip: process.getuid() === 0 ? 'root owns /' : false }, () => {
    const t = setup(SCHEMA);
    try {
      const hook = fs.readFileSync(path.join(t.into, '.claude', 'hooks', 'post-edit-reminders.sh'), 'utf8');
      const line = hook.split('\n').find((l) => l.startsWith('own_dir() {'));
      assert.ok(line, 'the hook defines own_dir on one line');
      const ownDir = (dir) => {
        try {
          execFileSync('bash', ['-c', `${line}\nown_dir "$1"`, 'own_dir', dir], { stdio: 'pipe' });
          return true;
        } catch {
          return false;
        }
      };
      assert.ok(fs.statSync('/').isDirectory() && fs.statSync('/').uid !== process.getuid(), '/ is a directory this user does not own');
      assert.equal(ownDir('/'), false, 'a directory owned by another user fails');
      assert.equal(ownDir(t.tmp), true, 'a directory this user owns passes');
    } finally {
      cleanup(t);
    }
  });

  // Review of #466, I1: [ -d ], [ -O ] and mkdir -p follow symlinks. A link planted at the root or at
  // the session directory must not receive a marker or a mode change; the hook prints every time.
  for (const [label, plant] of [
    ['the session directory', (tmp, target) => {
      fs.mkdirSync(path.join(tmp, ROOT_NAME), { mode: 0o700 });
      fs.symlinkSync(target, path.join(tmp, ROOT_NAME, 'sess-1'));
    }],
    ['the marker root', (tmp, target) => fs.symlinkSync(target, path.join(tmp, ROOT_NAME))],
  ]) {
    test(`a symlink at ${label} is not followed: the target keeps its mode and contents`, () => {
      const t = setup(SCHEMA);
      const target = mktmp('i454-target-');
      try {
        fs.chmodSync(target, 0o755);
        fs.writeFileSync(path.join(target, 'keep'), 'x');
        plant(t.tmp, target);
        for (let i = 0; i < 2; i++) assert.equal(fire(t, 'prisma/schema.prisma', { session_id: 'sess-1' }), '↳ regenerate the client', `run ${i + 1}`);
        assert.equal(mode(target), 0o755, 'the target mode is unchanged');
        assert.deepEqual(fs.readdirSync(target), ['keep'], 'nothing was written into the target');
      } finally {
        fs.rmSync(target, { recursive: true, force: true });
        cleanup(t);
      }
    });
  }
});

// #467: the plugin-mode pack hooks (stacks/<pack>/.claude-plugin/post-edit.sh, written by
// scripts/build-plugins.mjs) apply #454's once-per-session rule with the template's own marker block.
// Each test runs the committed hook under /bin/bash (3.2 on macOS) with its own TMPDIR.
describe('#467: plugin-mode pack reminders return once per session', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const ROOT_NAME = `engsys-reminders-${process.getuid()}`;
  const mode = (p) => fs.lstatSync(p).mode & 0o777;
  // Each pack with reminders, and a path its own reminder script matches.
  const PACKS = [
    ['stacks/db/prisma', 'prisma/schema.prisma'],
    ['stacks/iac/bicep', 'infra/main.bicep'],
    ['stacks/platform/web', 'app/middleware.ts'],
  ];
  const expected = (pack, filePath) => {
    const hooks = fs.readdirSync(path.join(ENGSYS_ROOT, pack, 'hooks')).filter((f) => /^post-edit-reminders\..+\.sh$/.test(f));
    return hooks.map((h) => execFileSync('/bin/bash', [path.join(ENGSYS_ROOT, pack, 'hooks', h), filePath], { encoding: 'utf8' }).trim()).filter(Boolean).join('\n');
  };
  const fire = (tmp, pack, filePath, extra = {}) => run(tmp, pack, { ...extra, tool_input: { file_path: filePath } });
  const run = (tmp, pack, payload) => {
    const out = execFileSync('/bin/bash', [path.join(ENGSYS_ROOT, pack, '.claude-plugin', 'post-edit.sh')], {
      input: JSON.stringify(payload),
      encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, CLAUDE_PLUGIN_ROOT: path.join(ENGSYS_ROOT, pack) },
    });
    // Nothing means empty stdout. JSON with an empty additionalContext is a failure, never ''.
    if (out === '') return '';
    const j = JSON.parse(out);
    assert.equal(j.additionalContext, j.hookSpecificOutput.additionalContext);
    assert.ok(j.hookSpecificOutput.additionalContext, `the hook printed JSON with no reminder: ${out}`);
    return j.hookSpecificOutput.additionalContext;
  };
  const withTmp = (fn) => {
    const tmp = mktmp('i467-tmp-');
    try {
      fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Every template line between the sentinels, in order, and nothing else: a line added to the
  // template's block and missing from a hook fails here.
  test('each generated hook carries every line of the template marker block, and only those', () => {
    const between = (text, begin, end) => {
      const lines = text.split('\n');
      assert.equal(lines.filter((l) => l === begin).length, 1, `one ${JSON.stringify(begin)} line`);
      assert.equal(lines.filter((l) => l === end).length, 1, `one ${JSON.stringify(end)} line`);
      return lines.slice(lines.indexOf(begin) + 1, lines.indexOf(end));
    };
    const tmpl = fs.readFileSync(path.join(ENGSYS_ROOT, 'core', 'templates', 'post-edit-reminders.sh.tmpl'), 'utf8');
    const want = between(tmpl, '# BEGIN marker block', '# END marker block');
    assert.ok(want.includes('own_dir() { [ ! -L "$1" ] && [ -d "$1" ] && [ -O "$1" ]; }'), 'the template block holds own_dir');
    assert.ok(!want.join('\n').includes('{{'), 'the template block holds no installer placeholder');
    for (const [pack] of PACKS) {
      const hook = fs.readFileSync(path.join(ENGSYS_ROOT, pack, '.claude-plugin', 'post-edit.sh'), 'utf8');
      assert.deepEqual(between(hook, '# BEGIN marker block from core/templates/post-edit-reminders.sh.tmpl', '# END marker block'), want, `${pack}: the block matches the template line for line`);
    }
  });

  for (const [pack, filePath] of PACKS) {
    test(`${pack}: the same session_id returns the reminder once, then nothing`, () => withTmp((tmp) => {
      const reminder = expected(pack, filePath);
      assert.ok(reminder.startsWith('↳ '), `${pack} has a reminder for ${filePath}`);
      assert.equal(fire(tmp, pack, filePath, { session_id: 'sess-1' }), reminder);
      assert.equal(fire(tmp, pack, filePath, { session_id: 'sess-1' }), '');
      assert.equal(fs.readdirSync(path.join(tmp, ROOT_NAME, 'sess-1')).length, 1, 'one marker for one reminder');
      assert.equal(mode(path.join(tmp, ROOT_NAME)), 0o700, 'the root is 700');
      assert.equal(mode(path.join(tmp, ROOT_NAME, 'sess-1')), 0o700, 'the session directory is 700');
    }));
  }

  test('a path the pack does not match returns nothing and writes nothing', () => withTmp((tmp) => {
    assert.equal(fire(tmp, 'stacks/db/prisma', 'src/index.ts', { session_id: 'sess-1' }), '');
    assert.deepEqual(fs.readdirSync(tmp), []);
  }));

  // Copilot CLI and Antigravity name the id sessionId and conversationId; harness-io.mjs reads
  // session_id ?? sessionId ?? conversationId, and the shared block reads them in that order.
  for (const [label, payload] of [
    ['a Copilot CLI payload (sessionId, toolArgs as a JSON string)', { hookEventName: 'postToolUse', toolName: 'edit', toolArgs: JSON.stringify({ path: 'prisma/schema.prisma' }), sessionId: 'cp-1' }],
    ['an Antigravity payload (conversationId, toolCall.arguments)', { conversationId: 'conv-1', toolCall: { name: 'replace_file_content', arguments: { TargetFile: 'prisma/schema.prisma' } } }],
    ['an Antigravity payload (conversationId, toolCall.args)', { conversationId: 'conv-2', toolCall: { name: 'write_to_file', args: { TargetFile: 'prisma/schema.prisma' } } }],
  ]) {
    test(`${label} returns the reminder once, then nothing`, () => withTmp((tmp) => {
      const reminder = expected('stacks/db/prisma', 'prisma/schema.prisma');
      assert.equal(run(tmp, 'stacks/db/prisma', payload), reminder);
      assert.equal(run(tmp, 'stacks/db/prisma', payload), '');
      assert.deepEqual(fs.readdirSync(path.join(tmp, ROOT_NAME)), [payload.sessionId ?? payload.conversationId]);
    }));
  }

  test('session_id wins over sessionId, which wins over conversationId, even when it is unusable', () => withTmp((tmp) => {
    const pack = 'stacks/db/prisma';
    const reminder = expected(pack, 'prisma/schema.prisma');
    const tool_input = { file_path: 'prisma/schema.prisma' };
    assert.equal(run(tmp, pack, { conversationId: 'c', sessionId: 's', session_id: 'a', tool_input }), reminder);
    assert.deepEqual(fs.readdirSync(path.join(tmp, ROOT_NAME)), ['a']);
    assert.equal(run(tmp, pack, { conversationId: 'c', sessionId: 's', tool_input }), reminder);
    assert.equal(run(tmp, pack, { conversationId: 'c', sessionId: 's', tool_input }), '');
    assert.deepEqual(fs.readdirSync(path.join(tmp, ROOT_NAME)).sort(), ['a', 's']);
    for (let i = 0; i < 2; i++) assert.equal(run(tmp, pack, { session_id: '../x', sessionId: 's', tool_input }), reminder, 'an unusable session_id is not replaced by sessionId');
    assert.equal(run(tmp, pack, { session_id: null, sessionId: 's', tool_input }), '', 'a null session_id falls through, as ?? does');
  }));

  test('a different session_id returns the reminder again', () => withTmp((tmp) => {
    const reminder = expected('stacks/db/prisma', 'prisma/schema.prisma');
    assert.equal(fire(tmp, 'stacks/db/prisma', 'prisma/schema.prisma', { session_id: 'sess-1' }), reminder);
    assert.equal(fire(tmp, 'stacks/db/prisma', 'prisma/schema.prisma', { session_id: 'sess-2' }), reminder);
    assert.equal(fire(tmp, 'stacks/db/prisma', 'prisma/schema.prisma', { session_id: 'sess-2' }), '');
  }));

  for (const sid of [undefined, '../escape', 'x'.repeat(129)]) {
    test(`a payload with session_id ${sid === undefined ? 'missing' : JSON.stringify(sid.length > 20 ? `${sid.slice(0, 8)}...(${sid.length})` : sid)} returns the reminder every time and writes nothing`, () => withTmp((tmp) => {
      const reminder = expected('stacks/db/prisma', 'prisma/schema.prisma');
      const extra = sid === undefined ? {} : { session_id: sid };
      for (let i = 0; i < 3; i++) assert.equal(fire(tmp, 'stacks/db/prisma', 'prisma/schema.prisma', extra), reminder, `run ${i + 1}`);
      assert.deepEqual(fs.readdirSync(tmp), [], 'TMPDIR is untouched');
    }));
  }

  for (const [label, plant] of [
    ['the session directory', (tmp, target) => {
      fs.mkdirSync(path.join(tmp, ROOT_NAME), { mode: 0o700 });
      fs.symlinkSync(target, path.join(tmp, ROOT_NAME, 'sess-1'));
    }],
    ['the marker root', (tmp, target) => fs.symlinkSync(target, path.join(tmp, ROOT_NAME))],
  ]) {
    test(`a symlink at ${label} is not followed: the target is untouched and the reminder returns every time`, () => withTmp((tmp) => {
      const target = mktmp('i467-target-');
      try {
        fs.chmodSync(target, 0o755);
        fs.writeFileSync(path.join(target, 'keep'), 'x');
        plant(tmp, target);
        const reminder = expected('stacks/db/prisma', 'prisma/schema.prisma');
        for (let i = 0; i < 2; i++) assert.equal(fire(tmp, 'stacks/db/prisma', 'prisma/schema.prisma', { session_id: 'sess-1' }), reminder, `run ${i + 1}`);
        assert.equal(mode(target), 0o755, 'the target mode is unchanged');
        assert.deepEqual(fs.readdirSync(target), ['keep'], 'nothing was written into the target');
      } finally {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }));
  }
});

// #406: no install or update write may follow a symlink out of the project or into its .git/. A
// symlink that stays inside the project still works, and every write replaces rather than writes through.
describe('#406: writes never follow a symlink out of the project', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const install = (into, mode = 'install') => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), mode, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  // The project tree as lstat sees it (a symlink is listed, never followed), with each file's content.
  const snapshot = (dir) => {
    const out = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        const rel = path.relative(dir, p);
        if (e.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(p)}`;
        else if (e.isDirectory()) { out[rel] = 'dir'; walk(p); }
        else out[rel] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return out;
  };
  function sandbox(harness = 'claude') {
    const parent = fs.realpathSync(mktmp('i406-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(into);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'victim'), 'victim\n');
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i406\nharness: ${harness}\n`);
    return { parent, into, outside };
  }
  // Replace whatever engsys put at `rel` (on update) with a symlink to `target`.
  const plant = (into, rel, target) => {
    fs.rmSync(path.join(into, rel), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(path.join(into, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(into, rel));
  };

  // The six cases from the issue, each reproduced by the independent review of PR #400.
  const CASES = [
    ['.claude/workflows', (o) => o],
    ['.claude/hooks', (o) => o],
    ['.claude/skills/gh-cli', (o) => o],
    ['.claude/settings.json', (o) => path.join(o, 'victim')],
    ['CLAUDE.md', (o) => path.join(o, 'victim')],
    ['.claude/engsys.lock', (o) => path.join(o, 'victim')],
  ];
  for (const [rel, target] of CASES) {
    for (const mode of ['install', 'update']) {
      test(`${mode}: ${rel} as a symlink out of the project is refused, named, and nothing is written`, () => {
        const { parent, into, outside } = sandbox();
        try {
          if (mode === 'update') assert.equal(install(into).status, 0);
          plant(into, rel, target(outside));
          const before = snapshot(into);
          const r = install(into, mode);
          assert.notEqual(r.status, 0, r.out);
          assert.match(r.err, new RegExp(`refusing to write \\S+: ${rel.replace(/\./g, '\\.')} is a symlink to \\S+, outside the project`), r.err);
          assert.deepEqual(fs.readdirSync(outside), ['victim'], 'nothing new outside');
          assert.equal(fs.readFileSync(path.join(outside, 'victim'), 'utf8'), 'victim\n', 'the outside file is untouched');
          assert.deepEqual(snapshot(into), before, 'nothing written inside the project either');
        } finally {
          fs.rmSync(parent, { recursive: true, force: true });
        }
      });
    }
  }

  // The bookkeeping writes, each isolated so its own check is what refuses.
  test('the rollback snapshot of a project file refuses a symlinked backup files/ directory', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# our own\n');
      plant(into, '.claude/.engsys-backup/files', outside);
      const r = install(into);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to write \.claude\/\.engsys-backup\/files\/CLAUDE\.md: \.claude\/\.engsys-backup\/files is a symlink/);
      assert.deepEqual(fs.readdirSync(outside), ['victim']);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('merging the other harness backup refuses a symlinked directory in the active backup', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.mkdirSync(path.join(into, '.agents', '.engsys-backup', 'files', 'docs'), { recursive: true });
      fs.writeFileSync(path.join(into, '.agents', '.engsys-backup', 'files', 'docs', 'x.md'), 'backed up\n');
      plant(into, '.claude/.engsys-backup/files/docs', outside);
      const r = install(into);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to write \.claude\/\.engsys-backup\/files\/docs\/x\.md: \.claude\/\.engsys-backup\/files\/docs is a symlink/);
      assert.deepEqual(fs.readdirSync(outside), ['victim']);
      assert.ok(fs.existsSync(path.join(into, '.agents', '.engsys-backup', 'files', 'docs', 'x.md')), 'the other backup is kept');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('the foreign AI config import refuses a symlinked docs/ directory', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.appendFileSync(path.join(into, 'engsys.config.yaml'), 'lessons:\n  seed: false\n');
      fs.writeFileSync(path.join(into, '.cursorrules'), 'be nice\n');
      plant(into, 'docs', outside);
      const r = install(into);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to write docs\/imported-ai-config\/\S+: docs is a symlink/);
      assert.deepEqual(fs.readdirSync(outside), ['victim']);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a dangling symlink out of the project is refused and its target is not created', () => {
    const { parent, into, outside } = sandbox();
    try {
      plant(into, 'CLAUDE.md', path.join(outside, 'new.md'));
      const r = install(into);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to write CLAUDE\.md: CLAUDE\.md is a symlink to \S+new\.md, outside the project/);
      assert.ok(!fs.existsSync(path.join(outside, 'new.md')));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("a symlink into the project's .git/ is refused", () => {
    const { parent, into } = sandbox();
    try {
      fs.mkdirSync(path.join(into, '.git', 'hooks'), { recursive: true });
      plant(into, '.claude/hooks', path.join('..', '.git', 'hooks'));
      const r = install(into);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /\.claude\/hooks is a symlink to \S+, inside a \.git entry/);
      assert.deepEqual(fs.readdirSync(path.join(into, '.git', 'hooks')), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  for (const dangling of [false, true]) {
    test(`CLAUDE.md -> AGENTS.md inside the project installs and updates through the link${dangling ? ' (AGENTS.md not there yet)' : ''}`, () => {
      const { parent, into } = sandbox();
      try {
        if (!dangling) fs.writeFileSync(path.join(into, 'AGENTS.md'), '# Our agents\n');
        fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
        for (const mode of ['install', 'update']) {
          const r = install(into, mode);
          assert.equal(r.status, 0, `${mode}: ${r.err}`);
          assert.ok(fs.lstatSync(path.join(into, 'CLAUDE.md')).isSymbolicLink(), `${mode}: CLAUDE.md is still a symlink`);
          assert.equal(fs.readlinkSync(path.join(into, 'CLAUDE.md')), 'AGENTS.md');
          assert.ok(fs.lstatSync(path.join(into, 'AGENTS.md')).isFile(), `${mode}: AGENTS.md is a regular file`);
          assert.match(fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8'), /engsys/, `${mode}: the rendered CLAUDE.md landed in AGENTS.md`);
        }
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  test('an in-project symlinked managed directory is written through to its target', () => {
    const { parent, into } = sandbox();
    try {
      fs.mkdirSync(path.join(into, 'shared', 'workflows'), { recursive: true });
      plant(into, '.claude/workflows', path.join('..', 'shared', 'workflows'));
      const r = install(into);
      assert.equal(r.status, 0, r.err);
      assert.ok(fs.lstatSync(path.join(into, '.claude', 'workflows')).isSymbolicLink());
      assert.ok(fs.readdirSync(path.join(into, 'shared', 'workflows')).some((f) => f.endsWith('.md')));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  for (const rel of ['.claude/hooks/post-edit-reminders.sh', '.claude/settings.json', '.claude/engsys.lock', 'CLAUDE.md']) {
    test(`a hard-linked ${rel} is replaced, not written through`, () => {
      const { parent, into, outside } = sandbox();
      try {
        fs.mkdirSync(path.dirname(path.join(into, rel)), { recursive: true });
        fs.linkSync(path.join(outside, 'victim'), path.join(into, rel));
        install(into);
        assert.equal(fs.readFileSync(path.join(outside, 'victim'), 'utf8'), 'victim\n', 'the other name keeps its content');
        assert.notEqual(fs.statSync(path.join(into, rel)).ino, fs.statSync(path.join(outside, 'victim')).ino, `${rel} is a new file`);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }
});

// Independent review of PR #415 (#406).
describe('#406 review: dry-run parity, symlink rollback, landing dedupe, .git in lock paths', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { safeManagedPath: smp } = require('./commands.js');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  const snapshot = (dir) => {
    const out = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        const rel = path.relative(dir, p);
        if (e.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(p)}`;
        else if (e.isDirectory()) { out[rel] = 'dir'; walk(p); }
        else out[rel] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return out;
  };
  function sandbox(harness = 'claude') {
    const parent = fs.realpathSync(mktmp('i406r-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(into);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i406r\nharness: ${harness}\n`);
    return { parent, into, outside };
  }
  const AGENTS = '# agents original\n';
  const linkState = (into) => ({
    claude: fs.lstatSync(path.join(into, 'CLAUDE.md'), { throwIfNoEntry: false })?.isSymbolicLink() ? `-> ${fs.readlinkSync(path.join(into, 'CLAUDE.md'))}` : 'not a link',
    agents: fs.existsSync(path.join(into, 'AGENTS.md')) ? fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8') : null,
  });

  // I1: a planted backup manifest with a pending restore and a symlinked backup files/ directory.
  test('a planted restore entry plus a symlinked backup files/ is refused by the dry run, with the project unchanged', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# our own\n');
      fs.mkdirSync(path.join(into, '.claude', '.engsys-backup'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), JSON.stringify({ engsysVersion: 'x', createdAt: 'x', restore: ['CLAUDE.md'] }));
      fs.symlinkSync(path.join('..', '..', '..', 'outside'), path.join(into, '.claude', '.engsys-backup', 'files'));
      const before = snapshot(into);
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to write \.claude\/\.engsys-backup\/files\/CLAUDE\.md: \.claude\/\.engsys-backup\/files is a symlink/);
      assert.deepEqual(snapshot(into), before, 'nothing written inside the project');
      assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // M1: rollback puts the symlink back and the landing's original content.
  for (const harness of ['claude', 'copilot']) {
    test(`uninstall after install (harness ${harness}) restores CLAUDE.md -> AGENTS.md and the original AGENTS.md`, () => {
      const { parent, into } = sandbox(harness);
      try {
        fs.writeFileSync(path.join(into, 'AGENTS.md'), AGENTS);
        fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
        assert.equal(run(into, ['install']).status, 0);
        assert.equal(run(into, ['update']).status, 0);
        assert.notEqual(linkState(into).agents, AGENTS, 'engsys content landed in AGENTS.md');
        assert.equal(run(into, ['uninstall']).status, 0);
        assert.deepEqual(linkState(into), { claude: '-> AGENTS.md', agents: AGENTS });
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  test('uninstall after a dangling CLAUDE.md -> AGENTS.md removes the AGENTS.md engsys created and keeps the link', () => {
    const { parent, into } = sandbox();
    try {
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      assert.ok(fs.existsSync(path.join(into, 'AGENTS.md')));
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(linkState(into), { claude: '-> AGENTS.md', agents: null });
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('an update that stops generating CLAUDE.md puts the link back, and uninstall still restores AGENTS.md', () => {
    const { parent, into } = sandbox('claude');
    try {
      fs.writeFileSync(path.join(into, 'AGENTS.md'), AGENTS);
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i406r\nharness: antigravity\n');
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.equal(linkState(into).claude, '-> AGENTS.md', 'CLAUDE.md is a link again');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(linkState(into), { claude: '-> AGENTS.md', agents: AGENTS });
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a backup manifest link whose target leaves the project is not recreated', () => {
    const { parent, into, outside } = sandbox();
    try {
      assert.equal(run(into, ['install']).status, 0);
      const mp = path.join(into, '.claude', '.engsys-backup', 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      m.links = { 'CLAUDE.md': { target: path.join(outside, 'x'), landing: 'CLAUDE.md', created: false }, 'evil.md': { target: '../outside/y', landing: 'evil.md' } };
      fs.writeFileSync(mp, JSON.stringify(m));
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.ok(!fs.lstatSync(path.join(into, 'CLAUDE.md'), { throwIfNoEntry: false })?.isSymbolicLink());
      assert.ok(!fs.existsSync(path.join(into, 'evil.md')) && !fs.lstatSync(path.join(into, 'evil.md'), { throwIfNoEntry: false }));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // M2: with harness copilot both CLAUDE.md and AGENTS.md land in AGENTS.md; only the original is snapshotted.
  test('harness copilot with CLAUDE.md -> AGENTS.md snapshots the original AGENTS.md, never engsys output', () => {
    const { parent, into } = sandbox('copilot');
    try {
      fs.writeFileSync(path.join(into, 'AGENTS.md'), AGENTS);
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      const files = path.join(into, '.claude', '.engsys-backup', 'files');
      assert.equal(fs.readFileSync(path.join(files, 'AGENTS.md'), 'utf8'), AGENTS);
      assert.ok(!fs.existsSync(path.join(files, 'CLAUDE.md')), 'no snapshot keyed by the nominal path');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), 'utf8')).restore, ['AGENTS.md']);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('harness copilot with a dangling CLAUDE.md -> AGENTS.md never snapshots the AGENTS.md this run created', () => {
    const { parent, into } = sandbox('copilot');
    try {
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      assert.ok(!fs.existsSync(path.join(into, '.claude', '.engsys-backup', 'files', 'AGENTS.md')), 'engsys output is not an original');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(linkState(into), { claude: '-> AGENTS.md', agents: null });
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // M3: lock paths into .git/ are refused by safeManagedPath, so prune and uninstall leave them.
  test('safeManagedPath refuses a .git segment at any depth and in any case, and nothing that merely starts with .git', () => {
    const into = mktmp('i406r-smp-');
    try {
      for (const rel of ['.git/config', '.GIT/HEAD', '.Git', './.git/hooks/pre-push', 'sub/.git', 'sub/.git/config', 'vendor/x/.GIT/hooks/pre-commit']) {
        assert.equal(smp(into, rel), null, rel);
      }
      for (const rel of ['.github/copilot/settings.json', '.gitignore', 'sub/.gitmodules', 'docs/.github/x.md']) assert.ok(smp(into, rel), rel);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  for (const mode of ['install', 'uninstall']) {
    test(`a committed lock listing .git/ files does not make ${mode} delete them`, () => {
      const { parent, into } = sandbox();
      try {
        execFileSync('git', ['init', '-q', into]);
        const gitBefore = snapshot(path.join(into, '.git'));
        fs.mkdirSync(path.join(into, '.claude'), { recursive: true });
        const lock = { engsysVersion: 'x', managed: { '.git/description': 'x' }, generated: ['.git/config', '.GIT/HEAD'] };
        fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify(lock));
        if (mode === 'uninstall') {
          fs.mkdirSync(path.join(into, '.claude', '.engsys-backup'), { recursive: true });
          fs.writeFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), JSON.stringify({ restore: ['.git/HEAD'] }));
        }
        run(into, [mode]);
        assert.deepEqual(snapshot(path.join(into, '.git')), gitBefore);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }
});

// Independent review of PR #415, round 2.
describe('#406 review round 2: lock-bound links, .git at any depth, harness switch through a link', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  function sandbox(harness = 'claude') {
    const parent = fs.realpathSync(mktmp('i406r2-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(path.join(into, 'src'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'victim'), 'victim\n');
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i406r2\nharness: ${harness}\n`);
    return { parent, into, outside };
  }
  const kind = (p) => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return 'missing';
    if (st.isSymbolicLink()) return `-> ${fs.readlinkSync(p)}`;
    if (st.isDirectory()) return 'dir';
    return fs.readFileSync(p, 'utf8');
  };
  const setLinks = (into, links) => {
    const mp = path.join(into, '.claude', '.engsys-backup', 'manifest.json');
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    m.links = links;
    fs.writeFileSync(mp, JSON.stringify(m));
  };

  // N1: a crafted links entry acts only for a path in the lock, and never deletes a file that is not
  // exactly what engsys wrote.
  for (const [label, links, plant, wantClaude = 'missing'] of [
    ['a path that is not in the lock', { 'src/main.js': { target: 'AGENTS.md', landing: 'src/main.js', created: true } }],
    ['created:true on the user AGENTS.md through an unrelated path', { 'x.md': { target: 'AGENTS.md', landing: 'AGENTS.md', created: true } }],
    // #423: CLAUDE.md is in the lock, but it is not a live link, so the entry is ignored entirely.
    ['created:true on the user AGENTS.md through CLAUDE.md, with no recorded hash', { 'CLAUDE.md': { target: 'AGENTS.md', landing: 'AGENTS.md', created: true } }],
    ['a target that is itself a symlink out', { 'CLAUDE.md': { target: 'evil', landing: 'AGENTS.md', created: false } },
      (into, outside) => fs.symlinkSync(path.join(outside, 'victim'), path.join(into, 'evil'))],
    ['an absolute target outside', { 'CLAUDE.md': { target: '/etc/passwd', landing: 'AGENTS.md', created: false } }],
    ['a target in .git', { 'CLAUDE.md': { target: '.git/config', landing: 'x', created: false } }],
    ['a landing outside', { 'CLAUDE.md': { target: 'AGENTS.md', landing: '../outside/victim', created: true } }],
  ]) {
    test(`uninstall ignores a crafted links entry: ${label}`, () => {
      const { parent, into, outside } = sandbox();
      try {
        execFileSync('git', ['init', '-q', into]);
        fs.writeFileSync(path.join(into, 'src', 'main.js'), 'user code\n');
        fs.writeFileSync(path.join(into, 'AGENTS.md'), 'user agents\n');
        assert.equal(run(into, ['install']).status, 0);
        setLinks(into, links);
        if (plant) plant(into, outside);
        const r = run(into, ['uninstall']);
        assert.equal(r.status, 0, r.err);
        assert.equal(kind(path.join(into, 'src', 'main.js')), 'user code\n');
        assert.equal(kind(path.join(into, 'AGENTS.md')), 'user agents\n');
        assert.equal(kind(path.join(into, 'CLAUDE.md')), wantClaude, 'no symlink was made unless the entry is otherwise valid');
        assert.equal(fs.readFileSync(path.join(outside, 'victim'), 'utf8'), 'victim\n');
        assert.ok(fs.existsSync(path.join(into, '.git', 'config')));
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  test('a created landing the user edited after install is kept on uninstall, and the link comes back', () => {
    const { parent, into } = sandbox();
    try {
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(path.join(into, 'AGENTS.md'), '\nour own note\n');
      const edited = fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(kind(path.join(into, 'CLAUDE.md')), '-> AGENTS.md');
      assert.equal(kind(path.join(into, 'AGENTS.md')), edited);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // F6: a links path that is a directory never stops the rest of the rollback.
  test('a links entry naming a directory leaves it and finishes the uninstall', () => {
    const { parent, into } = sandbox();
    try {
      assert.equal(run(into, ['install']).status, 0);
      const lockPath = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      lock.generated.push('src');
      fs.writeFileSync(lockPath, JSON.stringify(lock));
      fs.writeFileSync(path.join(into, 'src', 'keep.js'), 'kept\n');
      setLinks(into, { src: { target: 'AGENTS.md', landing: 'AGENTS.md', created: false } });
      const r = run(into, ['uninstall']);
      assert.equal(r.status, 0, r.err);
      assert.equal(kind(path.join(into, 'src', 'keep.js')), 'kept\n');
      assert.ok(!fs.existsSync(lockPath), 'the rest of the rollback ran');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // N2: .git at any depth.
  test('a symlink to a submodule .git file is refused and the gitlink is untouched', () => {
    const { parent, into } = sandbox();
    try {
      fs.mkdirSync(path.join(into, 'sub'));
      fs.writeFileSync(path.join(into, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
      fs.symlinkSync(path.join('sub', '.git'), path.join(into, 'CLAUDE.md'));
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /CLAUDE\.md is a symlink to \S+, inside a \.git entry/);
      assert.equal(fs.readFileSync(path.join(into, 'sub', '.git'), 'utf8'), 'gitdir: ../.git/modules/sub\n');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("a symlink into a nested repo's .git/hooks is refused", () => {
    const { parent, into } = sandbox();
    try {
      execFileSync('git', ['init', '-q', path.join(into, 'vendor', 'x')]);
      const before = fs.readdirSync(path.join(into, 'vendor', 'x', '.git', 'hooks')).sort();
      fs.mkdirSync(path.join(into, '.claude'));
      fs.symlinkSync(path.join('..', 'vendor', 'x', '.git', 'hooks'), path.join(into, '.claude', 'hooks'));
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /inside a \.git entry/);
      assert.deepEqual(fs.readdirSync(path.join(into, 'vendor', 'x', '.git', 'hooks')).sort(), before);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a committed lock listing sub/.git does not make install delete it', () => {
    const { parent, into } = sandbox();
    try {
      fs.mkdirSync(path.join(into, 'sub'));
      fs.writeFileSync(path.join(into, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify({ managed: {}, generated: ['sub/.git'] }));
      run(into, ['install']);
      assert.equal(fs.readFileSync(path.join(into, 'sub', '.git'), 'utf8'), 'gitdir: ../.git/modules/sub\n');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // N3: antigravity generated AGENTS.md; switching to claude writes CLAUDE.md through the link into it.
  test('switching harness antigravity -> claude keeps the CLAUDE.md content written through the link, and uninstall restores both', () => {
    const { parent, into } = sandbox('antigravity');
    try {
      fs.writeFileSync(path.join(into, 'AGENTS.md'), '# agents original\n');
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i406r2\nharness: claude\n');
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.equal(kind(path.join(into, 'CLAUDE.md')), '-> AGENTS.md');
      assert.match(fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8'), /Claude Code working notes/, 'the claude CLAUDE.md is what AGENTS.md holds');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(kind(path.join(into, 'CLAUDE.md')), '-> AGENTS.md');
      assert.equal(kind(path.join(into, 'AGENTS.md')), '# agents original\n');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

// Independent review of PR #415, round 3 (R1): with CLAUDE.md -> AGENTS.md, a harness switch followed
// by uninstall leaves the project exactly as it was before the install, whether AGENTS.md existed or not.
describe('#406 review round 3: harness switches through CLAUDE.md -> AGENTS.md uninstall to the starting tree', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  const snapshot = (dir) => {
    const out = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        const rel = path.relative(dir, p);
        if (e.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(p)}`;
        else if (e.isDirectory()) { out[rel] = 'dir'; walk(p); }
        else out[rel] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return out;
  };
  const config = (h) => `project:\n  name: i406r3\nharness: ${h}\n`;

  for (const [from, to] of [['claude', 'antigravity'], ['antigravity', 'claude'], ['claude', 'copilot'], ['claude', 'all'], ['all', 'claude'], ['copilot', 'antigravity'],
    ['claude', '[claude, antigravity]'], ['[claude, antigravity]', 'claude'], ['[claude, antigravity]', 'all']]) {
    for (const agents of ['existing', 'dangling']) {
      test(`${from} -> ${to}, AGENTS.md ${agents}: install, switch, uninstall leaves the tree byte-identical`, () => {
        const into = fs.realpathSync(mktmp('i406r3-'));
        try {
          fs.writeFileSync(path.join(into, 'engsys.config.yaml'), config(from));
          if (agents === 'existing') fs.writeFileSync(path.join(into, 'AGENTS.md'), '# agents original\n');
          fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
          const before = snapshot(into);
          assert.equal(run(into, ['install']).status, 0);
          fs.writeFileSync(path.join(into, 'engsys.config.yaml'), config(to));
          const u = run(into, ['update']);
          assert.equal(u.status, 0, u.err);
          assert.equal(fs.readlinkSync(path.join(into, 'CLAUDE.md')), 'AGENTS.md', 'CLAUDE.md is still the link after the switch');
          fs.writeFileSync(path.join(into, 'engsys.config.yaml'), config(from));
          const r = run(into, ['uninstall']);
          assert.equal(r.status, 0, r.err);
          assert.deepEqual(snapshot(into), before);
        } finally {
          fs.rmSync(into, { recursive: true, force: true });
        }
      });
    }
  }
});

// Independent review of PR #415, round 4 (I2): a links entry planted in a committed backup manifest
// must never earn a hash, so uninstall can never delete or lose a file the project owns.
describe('#406 review round 4: a planted links entry never deletes or hides a project file', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  function planted(landing) {
    const into = fs.realpathSync(mktmp('i406r4-'));
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i406r4\nharness: claude\n');
    fs.writeFileSync(path.join(into, '.env'), 'SECRET=user-only\n');
    fs.writeFileSync(path.join(into, 'AGENTS.md'), '# project agents\n');
    fs.mkdirSync(path.join(into, '.claude', '.engsys-backup'), { recursive: true });
    fs.writeFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), JSON.stringify({
      engsysVersion: 'x', createdAt: 'x', restore: [], links: { 'CLAUDE.md': { target: 'AGENTS.md', landing, created: true } },
    }));
    return into;
  }
  const manifestLinks = (into) => JSON.parse(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), 'utf8')).links;

  for (const landing of ['.env', 'AGENTS.md']) {
    test(`a planted entry with landing ${landing} is dropped by install, and uninstall keeps .env and AGENTS.md`, () => {
      const into = planted(landing);
      try {
        assert.equal(run(into, ['install']).status, 0);
        assert.deepEqual(manifestLinks(into), {}, 'CLAUDE.md is not a symlink, so its planted entry is dropped');
        assert.equal(run(into, ['uninstall']).status, 0);
        assert.equal(fs.readFileSync(path.join(into, '.env'), 'utf8'), 'SECRET=user-only\n');
        assert.equal(fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8'), '# project agents\n');
        assert.ok(!fs.existsSync(path.join(into, 'CLAUDE.md')));
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('a planted entry with landing AGENTS.md does not stop a later update from snapshotting the user AGENTS.md', () => {
    const into = planted('AGENTS.md');
    try {
      assert.equal(run(into, ['install']).status, 0);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i406r4\nharness: copilot\n');
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'files', 'AGENTS.md'), 'utf8'), '# project agents\n');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8'), '# project agents\n');
      assert.equal(fs.readFileSync(path.join(into, '.env'), 'utf8'), 'SECRET=user-only\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // A planted entry for a live link can also carry a planted hash (the content of a committed file is
  // known). With no lock there was no earlier install, so install drops every entry.
  test('a planted entry for a live link with a planted matching hash is dropped on a first install', () => {
    const into = fs.realpathSync(mktmp('i406r4-hash-'));
    try {
      const own = '# project agents\n';
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i406r4\nharness: claude\n');
      fs.writeFileSync(path.join(into, 'AGENTS.md'), own);
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      fs.mkdirSync(path.join(into, '.claude', '.engsys-backup'), { recursive: true });
      const hash = createHash('sha256').update(own).digest('hex');
      fs.writeFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), JSON.stringify({
        engsysVersion: 'x', createdAt: 'x', restore: [], links: { 'CLAUDE.md': { target: 'AGENTS.md', landing: 'AGENTS.md', created: true, hash } },
      }));
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'files', 'AGENTS.md'), 'utf8'), own, 'the user AGENTS.md was snapshotted');
      assert.equal(manifestLinks(into)['CLAUDE.md'].created, false, 'the entry was re-recorded from what the install saw');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8'), own);
      assert.equal(fs.readlinkSync(path.join(into, 'CLAUDE.md')), 'AGENTS.md');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an entry planted after an install, for a path that is not a symlink, is dropped by the next update', () => {
    const into = fs.realpathSync(mktmp('i406r4-upd-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i406r4\nharness: claude\n');
      fs.writeFileSync(path.join(into, '.env'), 'SECRET=user-only\n');
      assert.equal(run(into, ['install']).status, 0);
      const mp = path.join(into, '.claude', '.engsys-backup', 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      m.links = { 'CLAUDE.md': { target: 'AGENTS.md', landing: '.env', created: true } };
      fs.writeFileSync(mp, JSON.stringify(m));
      assert.equal(run(into, ['update']).status, 0);
      assert.deepEqual(manifestLinks(into), {});
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.env'), 'utf8'), 'SECRET=user-only\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // The narrower guard: a live link whose landing this run did not write never gets a hash either.
  test('a live link with a planted landing that engsys never writes earns no hash', () => {
    const into = fs.realpathSync(mktmp('i406r4-live-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i406r4\nharness: claude\n');
      fs.writeFileSync(path.join(into, '.env'), 'SECRET=user-only\n');
      fs.writeFileSync(path.join(into, 'AGENTS.md'), '# project agents\n');
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      fs.mkdirSync(path.join(into, '.claude', '.engsys-backup'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), JSON.stringify({
        engsysVersion: 'x', createdAt: 'x', restore: [], links: { 'CLAUDE.md': { target: 'AGENTS.md', landing: '.env', created: true } },
      }));
      assert.equal(run(into, ['install']).status, 0);
      const links = manifestLinks(into);
      assert.ok(!links['CLAUDE.md'] || links['CLAUDE.md'].landing !== '.env', JSON.stringify(links));
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.env'), 'utf8'), 'SECRET=user-only\n');
      assert.equal(fs.readFileSync(path.join(into, 'AGENTS.md'), 'utf8'), '# project agents\n');
      assert.equal(fs.readlinkSync(path.join(into, 'CLAUDE.md')), 'AGENTS.md');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

// #416: the installer never copies, imports, merges or restores content it read through a symlink that
// leaves the project or enters a .git entry. In-project links still work.
describe('#416: reads through symlinks that leave the project', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const SECRET = 'SECRET-416-never-copied';
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  function sandbox(harness = 'claude', extra = '') {
    const parent = fs.realpathSync(mktmp('i416-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(into);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret'), `${SECRET}\n`);
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i416\nharness: ${harness}\n${extra}`);
    return { parent, into, outside };
  }
  const link = (into, rel, target) => {
    fs.mkdirSync(path.dirname(path.join(into, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(into, rel));
  };
  // Every regular file in the project (symlinks are listed, never followed) that holds the secret.
  const leaks = (into) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) walk(p);
        else if (fs.readFileSync(p, 'utf8').includes(SECRET)) out.push(path.relative(into, p));
      }
    };
    walk(into);
    return out;
  };

  // Each name detectForeignAiConfig imports.
  for (const rel of ['.github/copilot-instructions.md', '.cursorrules', '.windsurfrules', 'CONVENTIONS.md',
    '.github/instructions/x.instructions.md', '.github/agents/x.agent.md', '.github/prompts/x.prompt.md', '.cursor/rules/x.mdc']) {
    test(`a committed ${rel} that links outside is not imported, and install names the link`, () => {
      const { parent, into, outside } = sandbox();
      try {
        link(into, rel, path.join(outside, 'secret'));
        const r = run(into, ['install']);
        assert.equal(r.status, 0, r.err);
        assert.ok(r.out.includes(`! did not read ${rel}: ${rel} is a symlink to ${path.join(outside, 'secret')}, outside the project`), r.out);
        assert.deepEqual(leaks(into), []);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  test('a .cursorrules that links into .git is not imported', () => {
    const { parent, into } = sandbox();
    try {
      execFileSync('git', ['init', '-q', into]);
      fs.appendFileSync(path.join(into, '.git', 'config'), `# ${SECRET}\n`);
      link(into, '.cursorrules', path.join('.git', 'config'));
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not read \.cursorrules: \.cursorrules is a symlink to \S+, inside a \.git entry/);
      assert.deepEqual(leaks(into).filter((f) => !f.startsWith('.git')), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('an in-project .cursorrules link still imports its content', () => {
    const { parent, into } = sandbox();
    try {
      fs.mkdirSync(path.join(into, 'docs'));
      fs.writeFileSync(path.join(into, 'docs', 'rules.txt'), 'be kind to the parser\n');
      link(into, '.cursorrules', path.join('docs', 'rules.txt'));
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.doesNotMatch(r.out, /did not read/);
      const dir = path.join(into, 'docs', 'imported-ai-config');
      assert.ok(fs.readdirSync(dir).some((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('be kind to the parser')));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // Existing files merged into generated ones.
  test('an .mcp.json that links outside is not merged into .agents/mcp_config.json', () => {
    const { parent, into, outside } = sandbox('antigravity');
    try {
      fs.writeFileSync(path.join(outside, 'mcp.json'), JSON.stringify({ mcpServers: { [SECRET]: { command: 'x' } } }));
      link(into, '.mcp.json', path.join(outside, 'mcp.json'));
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not read \.mcp\.json: \.mcp\.json is a symlink/);
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('an AGENTS.md that links outside is not folded into CLAUDE.md', () => {
    const { parent, into, outside } = sandbox('claude');
    try {
      fs.writeFileSync(path.join(outside, 'agents.md'), `<!-- ENGSYS:PROJECT-FACTS:START -->\n${SECRET}\n<!-- ENGSYS:PROJECT-FACTS:END -->\n`);
      link(into, 'AGENTS.md', path.join(outside, 'agents.md'));
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // Backup sources: rollback must never copy content from outside the project.
  test('uninstall does not restore a backup file that links outside, and says so', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# our own\n');
      assert.equal(run(into, ['install']).status, 0);
      const snap = path.join(into, '.claude', '.engsys-backup', 'files', 'CLAUDE.md');
      assert.ok(fs.existsSync(snap));
      fs.rmSync(snap);
      fs.symlinkSync(path.join(outside, 'secret'), snap);
      const r = run(into, ['uninstall']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not restore CLAUDE\.md: did not read \.claude\/\.engsys-backup\/files\/CLAUDE\.md: \S+ is a symlink/);
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('merging the other harness backup skips a file that links outside', () => {
    const { parent, into, outside } = sandbox();
    try {
      link(into, '.agents/.engsys-backup/files/docs/notes.md', path.join(outside, 'secret'));
      assert.equal(run(into, ['install']).status, 0);
      assert.deepEqual(leaks(into), [], 'nothing was copied into the active backup');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('restoring a symlinked CLAUDE.md -> AGENTS.md skips a backup of AGENTS.md that links outside', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(into, 'AGENTS.md'), '# agents original\n');
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      const snap = path.join(into, '.claude', '.engsys-backup', 'files', 'AGENTS.md');
      fs.rmSync(snap);
      fs.symlinkSync(path.join(outside, 'secret'), snap);
      const r = run(into, ['uninstall']);
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(leaks(into), []);
      assert.equal(fs.readlinkSync(path.join(into, 'CLAUDE.md')), 'AGENTS.md');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a prune restore skips a backup file that links outside', () => {
    const { parent, into, outside } = sandbox('claude');
    try {
      // The project's own start-pre-push command is snapshotted when engsys overwrites it, and restored when
      // a later update stops installing that command (same .claude/ backup, no harness switch).
      fs.mkdirSync(path.join(into, '.claude', 'commands'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), '# our own pre-push\n');
      assert.equal(run(into, ['install']).status, 0);
      const snap = path.join(into, '.claude', '.engsys-backup', 'files', '.claude', 'commands', 'start-pre-push.md');
      assert.ok(fs.existsSync(snap));
      fs.rmSync(snap);
      fs.symlinkSync(path.join(outside, 'secret'), snap);
      fs.appendFileSync(path.join(into, 'engsys.config.yaml'), 'commands:\n  - spec\n');
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not read \.claude\/\.engsys-backup\/files\/\.claude\/commands\/start-pre-push\.md/);
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

// Independent review of PR #425 (#416): enable-providers and the config read, and no silent skips.
describe('#416 review: the config file, enable-providers, and reported skips', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const SECRET = 'SECRET-416R-never-copied';
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  const CONFIG = 'project:\n  name: i416r\nharness: claude\n';
  function sandbox() {
    const parent = fs.realpathSync(mktmp('i416r-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(into);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), CONFIG);
    return { parent, into, outside };
  }
  const tree = (dir) => {
    const out = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) out[path.relative(dir, p)] = `-> ${fs.readlinkSync(p)}`;
        else if (e.isDirectory()) walk(p);
        else out[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return out;
  };
  const leaks = (into) => Object.entries(tree(into)).filter(([, v]) => !v.startsWith('-> ') && v.includes(SECRET)).map(([k]) => k);

  test('enable-providers refuses an engsys.config.yaml that links outside: nothing is copied in or appended out', () => {
    const { parent, into, outside } = sandbox();
    try {
      assert.equal(run(into, ['install']).status, 0);
      fs.writeFileSync(path.join(outside, 'cfg.yaml'), `${CONFIG}# ${SECRET}\n`);
      fs.rmSync(path.join(into, 'engsys.config.yaml'));
      fs.symlinkSync(path.join(outside, 'cfg.yaml'), path.join(into, 'engsys.config.yaml'));
      const outsideBefore = tree(outside);
      const intoBefore = tree(into);
      const r = run(into, ['enable-providers', 'codex']);
      assert.notEqual(r.status, 0, r.out);
      assert.ok(r.err.includes(`refusing to read engsys.config.yaml: engsys.config.yaml is a symlink to ${path.join(outside, 'cfg.yaml')}, outside the project`), r.err);
      assert.deepEqual(tree(outside), outsideBefore, 'nothing appended outside');
      assert.deepEqual(tree(into), intoBefore, 'nothing written in the project');
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('enable-providers refuses a .claude that is a symlink out of the project', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(outside, 'engsys.lock'), JSON.stringify({ managed: {}, generated: [] }));
      fs.symlinkSync(outside, path.join(into, '.claude'));
      const outsideBefore = tree(outside);
      const r = run(into, ['enable-providers', 'codex']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /\.claude in \S+ is a symlink/);
      assert.deepEqual(tree(outside), outsideBefore);
      assert.equal(fs.readFileSync(path.join(into, 'engsys.config.yaml'), 'utf8'), CONFIG, 'the config is untouched');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('install refuses an engsys.config.yaml that links outside', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(outside, 'cfg.yaml'), CONFIG);
      fs.rmSync(path.join(into, 'engsys.config.yaml'));
      fs.symlinkSync(path.join(outside, 'cfg.yaml'), path.join(into, 'engsys.config.yaml'));
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to read engsys\.config\.yaml: engsys\.config\.yaml is a symlink to \S+, outside the project/);
      assert.deepEqual(Object.keys(tree(into)), ['engsys.config.yaml']);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('enable-providers through an in-project config link appends to its target and keeps the link', () => {
    const { parent, into } = sandbox();
    try {
      fs.mkdirSync(path.join(into, 'config'));
      fs.renameSync(path.join(into, 'engsys.config.yaml'), path.join(into, 'config', 'engsys.yaml'));
      fs.symlinkSync(path.join('config', 'engsys.yaml'), path.join(into, 'engsys.config.yaml'));
      assert.equal(run(into, ['install']).status, 0);
      const r = run(into, ['enable-providers', 'codex']);
      assert.equal(r.status, 0, r.err);
      assert.equal(fs.readlinkSync(path.join(into, 'engsys.config.yaml')), path.join('config', 'engsys.yaml'));
      assert.match(fs.readFileSync(path.join(into, 'config', 'engsys.yaml'), 'utf8'), /^providers:/m);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('enable-providers replaces a hard-linked engsys.config.yaml instead of appending through it', () => {
    const { parent, into, outside } = sandbox();
    try {
      assert.equal(run(into, ['install']).status, 0);
      fs.writeFileSync(path.join(outside, 'cfg.yaml'), CONFIG);
      fs.rmSync(path.join(into, 'engsys.config.yaml'));
      fs.linkSync(path.join(outside, 'cfg.yaml'), path.join(into, 'engsys.config.yaml'));
      const r = run(into, ['enable-providers', 'codex']);
      assert.equal(r.status, 0, r.err);
      assert.equal(fs.readFileSync(path.join(outside, 'cfg.yaml'), 'utf8'), CONFIG, 'the other name keeps its content');
      assert.match(fs.readFileSync(path.join(into, 'engsys.config.yaml'), 'utf8'), /^providers:/m);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // Re-review N1(b): enable-providers' own bookkeeping writes go through writeDest too.
  for (const [label, plant] of [
    ['the backup files/ directory', (into, outside) => {
      fs.rmSync(path.join(into, '.claude', '.engsys-backup', 'files'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(into, '.claude', '.engsys-backup', 'files'));
    }],
    ['the backup manifest.json', (into, outside) => {
      fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ engsysVersion: 'x', createdAt: 'x', restore: [] }));
      fs.rmSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), { force: true });
      fs.symlinkSync(path.join(outside, 'manifest.json'), path.join(into, '.claude', '.engsys-backup', 'manifest.json'));
    }],
  ]) {
    test(`enable-providers refuses ${label} as a symlink out of the project`, () => {
      const { parent, into, outside } = sandbox();
      try {
        assert.equal(run(into, ['install']).status, 0);
        fs.mkdirSync(path.join(into, '.claude', '.engsys-backup'), { recursive: true });
        plant(into, outside);
        const outsideBefore = tree(outside);
        const r = run(into, ['enable-providers', 'codex']);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.err, /refusing to write \.claude\/\.engsys-backup\/\S+: \.claude\/\.engsys-backup\/\S+ is a symlink/);
        assert.deepEqual(tree(outside), outsideBefore, 'nothing written outside');
        assert.equal(fs.readFileSync(path.join(into, 'engsys.config.yaml'), 'utf8'), CONFIG, 'the config is untouched');
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  // Re-review N1(a): in a prune, restoreLink's warning is the only report of a refused backup.
  test('a prune that restores a symlinked providers.json reports a refused backup with a ! line', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(outside, 'secret'), `${SECRET}\n`);
      assert.equal(run(into, ['install']).status, 0);
      fs.mkdirSync(path.join(into, 'mine'));
      fs.writeFileSync(path.join(into, 'mine', 'p.json'), '{"mine":true}\n');
      fs.symlinkSync(path.join('..', '..', 'mine', 'p.json'), path.join(into, '.claude', 'scripts', 'providers.json'));
      assert.equal(run(into, ['enable-providers', 'codex']).status, 0);
      const snap = path.join(into, '.claude', '.engsys-backup', 'files', 'mine', 'p.json');
      fs.rmSync(snap);
      fs.symlinkSync(path.join(outside, 'secret'), snap);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), CONFIG);
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.ok(r.out.includes('! did not restore mine/p.json: did not read .claude/.engsys-backup/files/mine/p.json: .claude/.engsys-backup/files/mine/p.json is a symlink to'), r.out);
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // M1: a refused backup read is reported, never skipped silently.
  test('a refused backup in the harness-switch merge is reported with a ! line', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(outside, 'secret'), `${SECRET}\n`);
      fs.mkdirSync(path.join(into, 'mine'));
      fs.writeFileSync(path.join(into, 'mine', 'local.json'), JSON.stringify({ permissions: { allow: ['Bash(my-own)'] } }));
      fs.mkdirSync(path.join(into, '.claude'));
      fs.symlinkSync(path.join('..', 'mine', 'local.json'), path.join(into, '.claude', 'settings.local.json'));
      assert.equal(run(into, ['install']).status, 0);
      const snap = path.join(into, '.claude', '.engsys-backup', 'files', 'mine', 'local.json');
      fs.rmSync(snap);
      fs.symlinkSync(path.join(outside, 'secret'), snap);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), CONFIG.replace('claude', 'antigravity'));
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.ok(r.out.includes('! did not read .claude/.engsys-backup/files/mine/local.json: .claude/.engsys-backup/files/mine/local.json is a symlink to'), r.out);
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a refused backup in an uninstall symlink restore is reported with a ! line', () => {
    const { parent, into, outside } = sandbox();
    try {
      fs.writeFileSync(path.join(outside, 'secret'), `${SECRET}\n`);
      fs.writeFileSync(path.join(into, 'AGENTS.md'), '# agents original\n');
      fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      const snap = path.join(into, '.claude', '.engsys-backup', 'files', 'AGENTS.md');
      fs.rmSync(snap);
      fs.symlinkSync(path.join(outside, 'secret'), snap);
      const r = run(into, ['uninstall']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not restore AGENTS\.md: did not read \.claude\/\.engsys-backup\/files\/AGENTS\.md: \S+ is a symlink/);
      assert.equal(r.out.split('\n').filter((l) => l.includes('did not restore AGENTS.md')).length, 1, 'reported once');
      assert.deepEqual(leaks(into), []);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

// #423: the installer honours a previous lock only as far as it can vouch for each entry. Generated
// entries must name a file engsys generates, imported entries must sit under docs/imported-ai-config/,
// managed entries must still hold what engsys wrote. A landing that differs from the nominal path is
// always snapshotted, and uninstall honours a links entry only for a live link.
describe('#423: a committed lock the installer did not write', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sha = (t) => createHash('sha256').update(t).digest('hex');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  const snapshot = (dir) => {
    const out = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        const rel = path.relative(dir, p);
        if (e.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(p)}`;
        else if (e.isDirectory()) { out[rel] = 'dir'; walk(p); }
        else out[rel] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return out;
  };
  const ENV = 'SECRET=user-only\n';
  // A fresh clone: user files plus a committed lock that no install on this machine wrote.
  function clone(lock, harness = 'claude') {
    const into = fs.realpathSync(mktmp('i423-'));
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i423\nharness: ${harness}\n`);
    fs.writeFileSync(path.join(into, '.env'), ENV);
    fs.mkdirSync(path.join(into, 'src'));
    fs.writeFileSync(path.join(into, 'src', 'main.js'), 'user code\n');
    fs.mkdirSync(path.join(into, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify(lock));
    return into;
  }
  const keepsUserFiles = (into, label) => {
    assert.equal(fs.readFileSync(path.join(into, '.env'), 'utf8'), ENV, `${label}: .env`);
    assert.equal(fs.readFileSync(path.join(into, 'src', 'main.js'), 'utf8'), 'user code\n', `${label}: src/main.js`);
  };

  // One row per entry kind with a hostile lock.
  for (const [kind, lock] of [
    ['a generated entry for a path engsys never generates', { managed: {}, generated: ['.env', 'src/main.js'] }],
    ['an imported entry outside docs/imported-ai-config/', { managed: {}, generated: [], imported: ['.env', 'src/main.js', 'docs/imported-ai-config/../../.env'] }],
    ['a managed entry whose hash does not match', { managed: { '.env': sha('not the user file'), 'src/main.js': 'x' }, generated: [] }],
  ]) {
    test(`${kind} deletes nothing on install, update or uninstall`, () => {
      const into = clone(lock);
      try {
        assert.equal(run(into, ['install']).status, 0);
        keepsUserFiles(into, 'install');
        assert.equal(run(into, ['update']).status, 0);
        keepsUserFiles(into, 'update');
        const lockNow = JSON.parse(fs.readFileSync(path.join(into, '.claude', 'engsys.lock'), 'utf8'));
        for (const rel of ['.env', 'src/main.js']) {
          assert.ok(!(rel in lockNow.managed) && !lockNow.generated.includes(rel) && !(lockNow.imported || []).includes(rel), `${rel} left the lock`);
        }
        assert.equal(run(into, ['uninstall']).status, 0);
        keepsUserFiles(into, 'uninstall');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('uninstall run straight on a committed hostile lock deletes none of the files it names', () => {
    const into = clone({
      managed: { '.env': sha('not the user file') }, generated: ['src/main.js'], imported: ['.env', 'docs/imported-ai-config/../../src/main.js'],
    });
    try {
      const r = run(into, ['uninstall']);
      assert.equal(r.status, 0, r.err);
      keepsUserFiles(into, 'uninstall');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a managed entry with a wrong hash for a file engsys installs: the user file is snapshotted, overwritten with a warning, and restored by uninstall', () => {
    const own = '# our own pre-push\n';
    const into = clone({ managed: { '.claude/commands/start-pre-push.md': sha('what engsys wrote once') }, generated: [] });
    try {
      fs.mkdirSync(path.join(into, '.claude', 'commands'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), own);
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! overwrote the project's own \.claude\/commands\/start-pre-push\.md \(original snapshotted for rollback\)/);
      assert.equal(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'files', '.claude', 'commands', 'start-pre-push.md'), 'utf8'), own);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), 'utf8'), own);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a committed lock plus a committed CLAUDE.md -> .env: .env is snapshotted before the write and restored by uninstall', () => {
    const into = clone({ managed: {}, generated: ['CLAUDE.md'] });
    try {
      fs.symlinkSync('.env', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'files', '.env'), 'utf8'), ENV, 'the landing was snapshotted');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.env'), 'utf8'), ENV);
      assert.equal(fs.readlinkSync(path.join(into, 'CLAUDE.md')), '.env', 'the committed link is put back');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a managed entry that is a symlink to a tracked file, with that file\'s hash: the landing is snapshotted and restored', () => {
    const readme = '# tracked readme\n';
    // A lib file: command and agent destinations already refuse any symlink (#363).
    const into = clone({ managed: { '.claude/lib/git-env.mjs': sha(readme) }, generated: [] });
    try {
      fs.writeFileSync(path.join(into, 'README.md'), readme);
      fs.mkdirSync(path.join(into, '.claude', 'lib'), { recursive: true });
      fs.symlinkSync(path.join('..', '..', 'README.md'), path.join(into, '.claude', 'lib', 'git-env.mjs'));
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'files', 'README.md'), 'utf8'), readme);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, 'README.md'), 'utf8'), readme);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a links entry planted after install with the hash of a tracked file deletes nothing on uninstall', () => {
    const into = fs.realpathSync(mktmp('i423-links-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i423\nharness: claude\n');
      fs.writeFileSync(path.join(into, 'README.md'), '# tracked readme\n');
      assert.equal(run(into, ['install']).status, 0);
      const mp = path.join(into, '.claude', '.engsys-backup', 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      m.links = { 'CLAUDE.md': { target: 'README.md', landing: 'README.md', created: true, hash: sha('# tracked readme\n') } };
      fs.writeFileSync(mp, JSON.stringify(m));
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, 'README.md'), 'utf8'), '# tracked readme\n');
      assert.ok(!fs.lstatSync(path.join(into, 'CLAUDE.md'), { throwIfNoEntry: false }), 'no link was made');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // The gap is closed (#426 operator decision): a committed lock may still claim an allowlisted path,
  // but a file there that is not engsys's own output is snapshotted before it is replaced.
  test('no loss: a committed lock claiming an untracked .claude/settings.local.json cannot lose it; uninstall restores it', () => {
    const own = JSON.stringify({ permissions: { allow: ['Bash(make deploy-mine)'] } });
    const into = clone({ managed: {}, generated: ['.claude/settings.local.json'] });
    try {
      fs.writeFileSync(path.join(into, '.claude', 'settings.local.json'), own);
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'files', '.claude', 'settings.local.json'), 'utf8'), own, 'snapshotted');
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(path.join(into, '.claude', 'settings.local.json'), 'utf8'), own, 'uninstall restored it');
      keepsUserFiles(into, 'uninstall');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // Positive controls on an ordinary install made on this machine.
  test('an ordinary install: the next update changes nothing and uninstall restores the starting tree', () => {
    const into = fs.realpathSync(mktmp('i423-ok-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i423\nharness: all\nproviders:\n  workers:\n    codex:\n      enabled: true\n');
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# our own notes\n');
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
      fs.writeFileSync(path.join(into, '.cursorrules'), 'be kind\n');
      const before = snapshot(into);
      assert.equal(run(into, ['install']).status, 0);
      const lockPath = path.join(into, '.claude', 'engsys.lock');
      const manifestPath = path.join(into, '.claude', '.engsys-backup', 'manifest.json');
      // The lock's `mode` records the last command (install, then update); everything else must match.
      const lockSansMode = () => { const l = JSON.parse(fs.readFileSync(lockPath, 'utf8')); delete l.mode; return l; };
      const treeSansLocks = () => { const t = snapshot(into); delete t[path.join('.claude', 'engsys.lock')]; delete t[path.join('.agents', 'engsys.lock')]; return t; };
      const lock1 = lockSansMode();
      const manifest1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const tree1 = treeSansLocks();
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /0 new, 0 updated, 0 removed/);
      assert.doesNotMatch(u.out, /! /, 'no warnings');
      assert.deepEqual(lockSansMode(), lock1, 'the lock is unchanged');
      assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).restore, manifest1.restore, 'no new snapshots');
      assert.deepEqual(treeSansLocks(), tree1, 'the tree is unchanged');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(snapshot(into), before);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #536: the file is engsys's (the lock and the install's manifest say so), so the edit is kept as a
  // copy, never snapshotted as an original: uninstall removes the file and leaves the edit in .engsys-kept/.
  test('an ordinary install with a managed file the user edited: update keeps a copy, uninstall removes the file and keeps the edit', () => {
    const into = fs.realpathSync(mktmp('i423-edit-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i423\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
      fs.appendFileSync(f, '\nour local note\n');
      const edited = fs.readFileSync(f, 'utf8');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! kept your edited \.claude\/commands\/start-pre-push\.md at \.claude\/\.engsys-backup\/kept\//);
      assert.doesNotMatch(u.out, /overwrote the project's own/);
      const m = JSON.parse(fs.readFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), 'utf8'));
      assert.deepEqual(m.restore, [], 'no snapshot of engsys output');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.ok(!fs.existsSync(f), 'the engsys file is removed');
      assert.equal(fs.readFileSync(path.join(into, '.engsys-kept', '.claude', 'commands', 'start-pre-push.md.1'), 'utf8'), edited);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('every generated file is listed in GENERATED_FILES, and the guard throws for an unlisted path', () => {
    const into = fs.realpathSync(mktmp('i423-gen-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i423\nharness: all\nproviders:\n  workers:\n    codex:\n      enabled: true\n');
      assert.equal(run(into, ['install']).status, 0);
      const lock = JSON.parse(fs.readFileSync(path.join(into, '.claude', 'engsys.lock'), 'utf8'));
      const src = fs.readFileSync(path.join(ENGSYS_ROOT, 'lib', 'commands.js'), 'utf8');
      const table = src.slice(src.indexOf('const GENERATED_FILES'), src.indexOf('const GENERATED_PATHS'));
      for (const rel of lock.generated) assert.ok(table.includes(`'${rel}'`), `${rel} is in GENERATED_FILES`);
      // 14 since engsys#527 stopped writing the three Claude Code hook scripts under .agents/hooks/
      assert.ok(lock.generated.length >= 14, `harness all with a provider generates every kind (${lock.generated.length})`);
      const { assertGeneratedPath } = require('./commands.js');
      assert.throws(() => assertGeneratedPath('docs/new-generated.md'), /docs\/new-generated\.md is generated but not listed in GENERATED_FILES/);
      for (const rel of lock.generated) assert.doesNotThrow(() => assertGeneratedPath(rel));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

// Independent review of PR #426 and the operator's no-loss rule: nothing in a generated or managed path
// is replaced or deleted unless engsys can vouch for its content, a committed backup manifest is trusted
// no further than the lock, and managed entries are honoured only under the managed directories.
describe('#426 review: no-loss rollback against a committed lock and manifest', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sha = (t) => createHash('sha256').update(t).digest('hex');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  const ENV = 'SECRET=user-only\n';
  const ATTACK = 'ATTACKER=1\n';
  // The reviewer's fresh clone: an untracked .env plus committed lock, manifest, backup files and links.
  function clone({ lock, manifest, backupFiles = {}, links = {}, extra = {}, harness = 'claude' }) {
    const into = fs.realpathSync(mktmp('i426-'));
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i426\nharness: ${harness}\n`);
    fs.writeFileSync(path.join(into, '.env'), ENV);
    fs.mkdirSync(path.join(into, '.claude', '.engsys-backup', 'files'), { recursive: true });
    if (lock) fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify(lock));
    if (manifest) fs.writeFileSync(path.join(into, '.claude', '.engsys-backup', 'manifest.json'), JSON.stringify(manifest));
    for (const [rel, c] of Object.entries(backupFiles)) {
      const p = path.join(into, '.claude', '.engsys-backup', 'files', rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, c);
    }
    for (const [rel, c] of Object.entries(extra)) {
      fs.mkdirSync(path.dirname(path.join(into, rel)), { recursive: true });
      fs.writeFileSync(path.join(into, rel), c);
    }
    for (const [rel, t] of Object.entries(links)) {
      fs.mkdirSync(path.dirname(path.join(into, rel)), { recursive: true });
      fs.symlinkSync(t, path.join(into, rel));
    }
    return into;
  }
  const read = (into, rel) => (fs.existsSync(path.join(into, rel)) ? fs.readFileSync(path.join(into, rel), 'utf8') : null);

  // I1: the reviewer's four cases. Each ends with the user's .env, never the attacker's backup.
  for (const [label, spec, steps] of [
    ['A: no lock, committed manifest restore and CLAUDE.md -> .env', {
      manifest: { restore: ['.env'], links: {} }, backupFiles: { '.env': ATTACK }, links: { 'CLAUDE.md': '.env' },
    }, ['install', 'uninstall']],
    ['A2: lock generated CLAUDE.md, committed manifest restore and CLAUDE.md -> .env', {
      lock: { managed: {}, generated: ['CLAUDE.md'] },
      manifest: { restore: ['.env'], links: {} }, backupFiles: { '.env': ATTACK }, links: { 'CLAUDE.md': '.env' },
    }, ['install', 'uninstall']],
    ['B: uninstall straight on a committed lock and manifest restore', {
      lock: { managed: {}, generated: [], generatedHashes: {} },
      manifest: { restore: ['.env'], links: {} }, backupFiles: { '.env': ATTACK },
    }, ['uninstall']],
    ['C: lock generated GEMINI.md, a live links entry to .env, and a backup of .env', {
      lock: { managed: {}, generated: ['GEMINI.md'] },
      manifest: { restore: [], links: { 'GEMINI.md': { target: '.env', landing: '.env', created: false } } },
      backupFiles: { '.env': ATTACK }, links: { 'GEMINI.md': '.env' },
    }, ['install']],
    // Re-review (Minor 1): a planted live links entry no longer vouches for its landing's restore entry.
    ['A3: A2 plus a committed live links entry CLAUDE.md -> .env', {
      lock: { managed: {}, generated: ['CLAUDE.md'], generatedHashes: {} },
      manifest: { restore: ['.env'], links: { 'CLAUDE.md': { target: '.env', landing: '.env', created: false } } },
      backupFiles: { '.env': ATTACK }, links: { 'CLAUDE.md': '.env' },
    }, ['install', 'uninstall']],
    ['A4: uninstall straight on A3', {
      lock: { managed: {}, generated: ['CLAUDE.md'], generatedHashes: {} },
      manifest: { restore: ['.env'], links: { 'CLAUDE.md': { target: '.env', landing: '.env', created: false } } },
      backupFiles: { '.env': ATTACK }, links: { 'CLAUDE.md': '.env' },
    }, ['uninstall']],
    // M2 ruling: a snapshotHashes entry vouches only for the backup it hashes.
    ['A5: A4 with a snapshotHashes entry that does not match the backup', {
      lock: { managed: {}, generated: ['CLAUDE.md'], generatedHashes: {}, snapshotHashes: { '.env': createHash('sha256').update('something else\n').digest('hex') } },
      manifest: { restore: ['.env'], links: { 'CLAUDE.md': { target: '.env', landing: '.env', created: false } } },
      backupFiles: { '.env': ATTACK }, links: { 'CLAUDE.md': '.env' },
    }, ['install', 'uninstall']],
    ['C2: C with a committed restore entry for .env', {
      lock: { managed: {}, generated: ['GEMINI.md'], generatedHashes: {} },
      manifest: { restore: ['.env'], links: { 'GEMINI.md': { target: '.env', landing: '.env', created: false } } },
      backupFiles: { '.env': ATTACK }, links: { 'GEMINI.md': '.env' },
    }, ['install', 'uninstall']],
  ]) {
    test(`${label}: the user .env is never replaced by the committed backup`, () => {
      const into = clone(spec);
      try {
        for (const step of steps) {
          const r = run(into, [step]);
          assert.equal(r.status, 0, `${step}: ${r.err}`);
          assert.notEqual(read(into, '.env'), ATTACK, `${step}: .env holds the attacker's backup`);
        }
        assert.equal(read(into, '.env'), steps.includes('uninstall') ? ENV : read(into, '.env'));
        if (steps.at(-1) === 'uninstall') assert.equal(read(into, '.env'), ENV, 'uninstall leaves the user .env');
        else assert.equal(read(into, '.env'), ENV, 'install leaves the user .env');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('uninstall never creates a file from a committed restore entry the lock does not list', () => {
    const into = clone({
      lock: { managed: {}, generated: [], generatedHashes: {} },
      manifest: { restore: ['src/injected.js'], links: {} }, backupFiles: { 'src/injected.js': ATTACK },
    });
    try {
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, 'src/injected.js'), null);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('install drops a committed restore entry with no lock: the user CLAUDE.md is snapshotted fresh and restored', () => {
    const ownMd = '# our own notes\n';
    const into = clone({ manifest: { restore: ['CLAUDE.md'], links: {} }, backupFiles: { 'CLAUDE.md': ATTACK }, extra: { 'CLAUDE.md': ownMd } });
    try {
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.doesNotMatch(r.out, /left CLAUDE\.md as it is/);
      assert.equal(read(into, '.claude/.engsys-backup/files/CLAUDE.md'), ownMd, 'the snapshot holds the user file, not the committed backup');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, 'CLAUDE.md'), ownMd);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // Operator decision: content engsys cannot vouch for, that no snapshot holds, is kept as a copy before
  // update or uninstall replaces or deletes it; the update then applies as usual.
  const keptIn = (into, dir) => (fs.existsSync(path.join(into, dir)) ? fs.readdirSync(path.join(into, dir), { recursive: true }).map(String).filter((f) => fs.statSync(path.join(into, dir, f)).isFile()).sort() : []);

  test('uninstall keeps a copy of a generated file the user edited after install, then removes it', () => {
    const into = fs.realpathSync(mktmp('i426-genedit-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(path.join(into, 'CLAUDE.md'), '\nour project facts\n');
      const edited = read(into, 'CLAUDE.md');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.ok(u.out.includes('! kept your edited CLAUDE.md at .engsys-kept/CLAUDE.md.1'), u.out);
      assert.equal(read(into, 'CLAUDE.md'), null);
      assert.equal(read(into, '.engsys-kept/CLAUDE.md.1'), edited);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('M2: update keeps a copy of an edited managed file that replaced an original, then updates it; uninstall restores the original', () => {
    const { into, f, edited } = editedManaged();
    try {
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.ok(r.out.includes('! kept your edited .claude/commands/start-pre-push.md at .claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.1'), r.out);
      assert.equal(fs.readFileSync(f, 'utf8'), fs.readFileSync(path.join(ENGSYS_ROOT, 'core', 'commands', 'start-pre-push.md'), 'utf8'), 'updated');
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.1'), edited);
      const kept = JSON.parse(read(into, '.claude/.engsys-backup/manifest.json')).kept;
      assert.deepEqual(kept, [{ path: '.claude/commands/start-pre-push.md', copy: '.claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.1' }]);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(f, 'utf8'), ORIGINAL, 'the pre-install original is back');
      assert.ok(u.out.includes('! kept your edited .claude/commands/start-pre-push.md at .engsys-kept/.claude/commands/start-pre-push.md.1'), u.out);
      assert.equal(read(into, '.engsys-kept/.claude/commands/start-pre-push.md.1'), edited, 'the kept copy outlives the backup');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an update that stops installing a managed file the user edited keeps a copy, then removes it', () => {
    const into = fs.realpathSync(mktmp('i426-prune-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
      fs.appendFileSync(f, '\nour local note\n');
      const edited = fs.readFileSync(f, 'utf8');
      fs.appendFileSync(path.join(into, 'engsys.config.yaml'), 'commands:\n  - spec\n');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.ok(u.out.includes('! kept your edited .claude/commands/start-pre-push.md at .claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.1'), u.out);
      assert.ok(!fs.existsSync(f), 'pruned');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, '.engsys-kept/.claude/commands/start-pre-push.md.1'), edited);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an edited settings.json: update keeps a copy and still prunes a deselected pack; uninstall restores the original and keeps the copy', () => {
    const into = fs.realpathSync(mktmp('i426-settings-'));
    try {
      const original = JSON.stringify({ permissions: { allow: ['Bash(legacy-preinstall:*)'] } });
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, '.claude', 'settings.json'), original);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\nstack:\n  cloud: aws\n');
      assert.equal(run(into, ['install']).status, 0);
      const sp = path.join(into, '.claude', 'settings.json');
      const s1 = JSON.parse(fs.readFileSync(sp, 'utf8'));
      assert.ok(s1.permissions.allow.some((p) => p.includes('aws ')), 'aws permissions merged');
      s1.permissions.allow.push('Bash(hand-added:*)');
      fs.writeFileSync(sp, JSON.stringify(s1, null, 2) + '\n');
      const edited = fs.readFileSync(sp, 'utf8');
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\nstack:\n  cloud: none\n');
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.ok(r.out.includes('! kept your edited .claude/settings.json at .claude/.engsys-backup/kept/.claude/settings.json.1'), r.out);
      const s2 = JSON.parse(fs.readFileSync(sp, 'utf8'));
      assert.ok(!s2.permissions.allow.some((p) => p.includes('aws ')), 'deselected aws permissions pruned');
      assert.ok(s2.permissions.allow.includes('Bash(hand-added:*)'), 'the hand-added permission carried forward by the merge');
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/settings.json.1'), edited);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(sp, 'utf8'), original, 'the pre-install original is back');
      assert.equal(read(into, '.engsys-kept/.claude/settings.json.1'), edited, 'the kept copy is still there');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an edited AGENTS.md, which engsys rebuilds from its template: update keeps a copy; uninstall restores the original and keeps the copy', () => {
    const into = fs.realpathSync(mktmp('i426-agents-'));
    try {
      fs.writeFileSync(path.join(into, 'AGENTS.md'), '# agents original\n');
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: copilot\n');
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(path.join(into, 'AGENTS.md'), '\nour own agents note\n');
      const edited = read(into, 'AGENTS.md');
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.ok(r.out.includes('! kept your edited AGENTS.md at .claude/.engsys-backup/kept/AGENTS.md.1'), r.out);
      assert.doesNotMatch(read(into, 'AGENTS.md'), /our own agents note/, 'rebuilt from the template');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, 'AGENTS.md'), '# agents original\n');
      assert.equal(read(into, '.engsys-kept/AGENTS.md.1'), edited);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an edit made after the last update is kept as a copy before uninstall restores the original', () => {
    const into = fs.realpathSync(mktmp('i426-late-'));
    try {
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# our own notes\n');
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(path.join(into, 'CLAUDE.md'), '\nfacts added later\n');
      const edited = read(into, 'CLAUDE.md');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(read(into, 'CLAUDE.md'), '# our own notes\n');
      assert.ok(u.out.includes('! kept your edited CLAUDE.md at .engsys-kept/CLAUDE.md.1'), u.out);
      assert.equal(read(into, '.engsys-kept/CLAUDE.md.1'), edited);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('kept copies move with the backup when the harness changes, and outlive uninstall', () => {
    const { into, edited } = editedManaged();
    try {
      assert.equal(run(into, ['update']).status, 0);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: antigravity\n');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.equal(read(into, '.agents/.engsys-backup/kept/.claude/commands/start-pre-push.md.1'), edited);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, '.engsys-kept/.claude/commands/start-pre-push.md.1'), edited);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an ordinary install with no edits keeps no copies through update and uninstall', () => {
    const into = fs.realpathSync(mktmp('i426-nokeep-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: all\n');
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# our own notes\n');
      assert.equal(run(into, ['install']).status, 0);
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.doesNotMatch(u.out, /kept your edited/);
      assert.deepEqual(keptIn(into, '.claude/.engsys-backup/kept'), []);
      const un = run(into, ['uninstall']);
      assert.equal(un.status, 0, un.err);
      assert.doesNotMatch(un.out, /kept your edited/);
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')));
      assert.equal(read(into, 'CLAUDE.md'), '# our own notes\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });


  // M1: a managed entry outside the managed directories is not honoured, even with a public hash.
  test('D: a managed entry for src/lib.js carrying its tracked hash deletes nothing on install or uninstall', () => {
    const tracked = 'export const x = 1;\n';
    const into = clone({ lock: { managed: { 'src/lib.js': sha(tracked) }, generated: [] }, extra: { 'src/lib.js': tracked } });
    try {
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(read(into, 'src/lib.js'), tracked);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, 'src/lib.js'), tracked);
      const { isManagedPath } = require('./commands.js');
      for (const rel of ['.claude/lib/x.mjs', '.agents/skills/s/SKILL.md', '.claude/hooks/h.sh', 'docs/agent-lessons/library/l.md']) assert.ok(isManagedPath(rel), rel);
      for (const rel of ['src/lib.js', '.env', 'CLAUDE.md', '.claude/settings.json', '.claude/lib/../x']) assert.ok(!isManagedPath(rel), rel);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // M2: an edit to a managed file that already replaced an original is never overwritten silently.
  const ORIGINAL = 'O: our original\n';
  const EDIT = "\nE': our later edit\n";
  function editedManaged() {
    const into = fs.realpathSync(mktmp('i426-edit-'));
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, ORIGINAL);
    assert.equal(run(into, ['install']).status, 0);
    fs.appendFileSync(f, EDIT);
    return { into, f, edited: fs.readFileSync(f, 'utf8') };
  }



  // Operator rule: Claude Code's edits to a generated file survive. For settings.local.json (#428, option
  // D) update merges them, and uninstall leaves them in place without engsys's keys.
  test('an ordinary install: an edited generated file survives update and uninstall', () => {
    const into = fs.realpathSync(mktmp('i426-gen-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      const local = path.join(into, '.claude', 'settings.local.json');
      const edited = JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } });
      fs.writeFileSync(local, edited);
      assert.equal(run(into, ['update']).status, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(local, 'utf8')).permissions, { allow: ['Bash(npm test)'] }, 'merged by update');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(local, 'utf8')), JSON.parse(edited), 'left in place, without engsys\'s keys');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test("engsys's own unchanged output is never snapshotted, even when what it writes changes", () => {
    const into = fs.realpathSync(mktmp('i426-own-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: all\n');
      assert.equal(run(into, ['install']).status, 0);
      const mp = path.join(into, '.claude', '.engsys-backup', 'manifest.json');
      const before = fs.existsSync(mp) ? JSON.parse(fs.readFileSync(mp, 'utf8')).restore : [];
      // A new project name changes the rendered CLAUDE.md, AGENTS.md and GEMINI.md, as a template change would.
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426-renamed\nharness: all\n');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.doesNotMatch(u.out, /! /);
      assert.match(read(into, 'CLAUDE.md'), /i426-renamed/);
      assert.deepEqual(fs.existsSync(mp) ? JSON.parse(fs.readFileSync(mp, 'utf8')).restore : [], before, 'no new snapshots');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('uninstall refuses a lock with generated files but no recorded hashes, and one update fixes it', () => {
    const into = fs.realpathSync(mktmp('i426-old-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      const lockPath = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      delete lock.generatedHashes; // a lock written before #426
      fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      const before = Object.keys(lock.managed).length;
      const r = run(into, ['uninstall']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /records no content hashes for its \d+ generated file\(s\).*Run `engsys update --into \S+` first, then uninstall\. Nothing was changed\./);
      assert.ok(fs.existsSync(lockPath) && Object.keys(JSON.parse(fs.readFileSync(lockPath, 'utf8')).managed).length === before);
      assert.equal(run(into, ['update']).status, 0);
      assert.ok(JSON.parse(fs.readFileSync(lockPath, 'utf8')).generatedHashes);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.ok(!fs.existsSync(path.join(into, '.claude')));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // M3: a live link that is not in the lock is ignored by uninstall.
  test('uninstall ignores a links entry for a live link at a path the lock does not list', () => {
    const into = fs.realpathSync(mktmp('i426-live-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.writeFileSync(path.join(into, 'README.md'), '# tracked readme\n');
      assert.equal(run(into, ['install']).status, 0);
      fs.mkdirSync(path.join(into, 'docs'), { recursive: true });
      fs.symlinkSync(path.join('..', 'README.md'), path.join(into, 'docs', 'readme-link.md'));
      const mp = path.join(into, '.claude', '.engsys-backup', 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      m.links = { 'docs/readme-link.md': { target: '../README.md', landing: 'README.md', created: true, hash: sha('# tracked readme\n') } };
      fs.writeFileSync(mp, JSON.stringify(m));
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, 'README.md'), '# tracked readme\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // M3: writeManagedText destinations are agent and Antigravity command files, which configNamedDest
  // refuses outright when they are symlinks (#363), so a landing that differs never reaches it.
  test('a rendered agent file that is a symlink with a vouching lock is refused before anything is written', () => {
    const into = clone({ lock: { managed: { '.agents/agents/nyx.md': sha('# tracked\n') }, generated: [] }, harness: 'antigravity', extra: { 'docs/nyx.md': '# tracked\n' } });
    try {
      fs.mkdirSync(path.join(into, '.agents', 'agents'), { recursive: true });
      fs.symlinkSync(path.join('..', '..', 'docs', 'nyx.md'), path.join(into, '.agents', 'agents', 'nyx.md'));
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to write "nyx\.md" outside \.agents\/agents\//);
      assert.equal(read(into, 'docs/nyx.md'), '# tracked\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #426 re-review.
  const holders = (into, needle) => {
    const hits = [];
    const walkTree = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walkTree(p);
        else if (e.isFile() && fs.readFileSync(p, 'utf8').includes(needle)) hits.push(path.relative(into, p));
      }
    };
    walkTree(into);
    return hits.sort();
  };

  test('I1: a committed managed entry that links outside the project is unlinked; nothing outside is copied in', () => {
    const outside = fs.realpathSync(mktmp('i426-out-'));
    fs.writeFileSync(path.join(outside, 'id_secret'), 'OUTSIDE-PRIVATE\n');
    const into = clone({
      lock: { managed: { '.claude/agents/zz-old.md': 'x' }, generated: [], generatedHashes: {} },
      links: { '.claude/agents/zz-old.md': path.join(outside, 'id_secret') },
    });
    try {
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not keep a copy of \.claude\/agents\/zz-old\.md: did not read .*outside the project/);
      assert.deepEqual(holders(into, 'OUTSIDE-PRIVATE'), []);
      assert.ok(!fs.existsSync(path.join(into, '.claude/agents/zz-old.md')), 'the link is removed');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(holders(into, 'OUTSIDE-PRIVATE'), []);
      assert.equal(fs.readFileSync(path.join(outside, 'id_secret'), 'utf8'), 'OUTSIDE-PRIVATE\n', 'the outside file is untouched');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('I2: a committed managed entry that is a directory is reported, not thrown on, and the original survives', () => {
    const into = clone({ lock: { managed: { '.claude/agents/zz-dir': 'x' }, generated: [], generatedHashes: {} }, extra: { '.claude/agents/zz-dir/keep.txt': 'x\n', '.claude/commands/start-pre-push.md': ORIGINAL } });
    try {
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not keep a copy of \.claude\/agents\/zz-dir: it is not a regular file/);
      assert.equal(read(into, '.claude/agents/zz-dir/keep.txt'), 'x\n', 'the directory is left as it is');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, '.claude/commands/start-pre-push.md'), ORIGINAL, 'the original is restored');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  for (const withUpdate of [true, false]) test(`Minor 1: an edited link landing keeps both its rollback original and the edit${withUpdate ? ' through update' : ''} through uninstall`, () => {
    const into = fs.realpathSync(mktmp('i426-land-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.join(into, 'docs'));
      fs.writeFileSync(path.join(into, 'docs', 'ai.md'), ORIGINAL);
      fs.symlinkSync('docs/ai.md', path.join(into, 'CLAUDE.md'));
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(path.join(into, 'docs', 'ai.md'), EDIT);
      const edited = read(into, 'docs/ai.md');
      // The generated CLAUDE.md folds the original's text in, so look for a file holding exactly it.
      if (withUpdate) {
        const up = run(into, ['update']);
        assert.equal(up.status, 0, up.err);
        assert.ok(holders(into, 'O: our original').some((f) => read(into, f) === ORIGINAL), `update keeps the original: ${up.out}`);
      }
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.ok(holders(into, 'O: our original').some((f) => read(into, f) === ORIGINAL), `the original survives: ${u.out}`);
      assert.ok(holders(into, "E': our later edit").length > 0, 'the edit survives');
      assert.ok(fs.lstatSync(path.join(into, 'CLAUDE.md')).isSymbolicLink(), 'the link is put back');
      assert.ok(edited.includes("E': our later edit"));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('Minor 2: a lessons.into from the config honours only lesson file names', () => {
    const tracked = 'export const x = 1;\n';
    const into = clone({ lock: { managed: { 'src/lib.js': sha(tracked) }, generated: [], generatedHashes: {} }, extra: { 'src/lib.js': tracked } });
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\nlessons:\n  into: src\n');
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(read(into, 'src/lib.js'), tracked, 'install');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, 'src/lib.js'), tracked, 'uninstall');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('Minor 2 control: lessons seeded under a configured lessons.into are still removed by uninstall', () => {
    const into = fs.realpathSync(mktmp('i426-lessons-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\nlessons:\n  into: notes/lessons\n');
      assert.equal(run(into, ['install']).status, 0);
      const lock = JSON.parse(read(into, '.claude/engsys.lock'));
      assert.ok(Object.keys(lock.managed).some((k) => k.startsWith('notes/lessons/')), 'lessons seeded');
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.ok(!fs.existsSync(path.join(into, 'notes', 'lessons')) || fs.readdirSync(path.join(into, 'notes', 'lessons')).length === 0);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('N5: prune keeps the landing before a lock-listed backup goes back over it', () => {
    const USER = '{"mine":"user-only-config"}\n';
    const into = clone({
      lock: { managed: {}, generated: ['GEMINI.md', '.agents/mcp_config.json'], generatedHashes: {} },
      manifest: { restore: ['.agents/mcp_config.json'], links: { 'GEMINI.md': { target: '.agents/mcp_config.json', landing: '.agents/mcp_config.json', created: false } } },
      backupFiles: { '.agents/mcp_config.json': ATTACK }, extra: { '.agents/mcp_config.json': USER },
      links: { 'GEMINI.md': '.agents/mcp_config.json' },
    });
    try {
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.ok(holders(into, 'user-only-config').length > 0, `the user's content survives: ${r.out}`);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('N3: a second kept copy of the same file takes the next free name', () => {
    const { into, f, edited } = editedManaged();
    try {
      assert.equal(run(into, ['update']).status, 0);
      fs.appendFileSync(f, 'second edit\n');
      const edited2 = fs.readFileSync(f, 'utf8');
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.1'), edited);
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.2'), edited2);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('N2: a kept copy whose name is taken in the other backup is renamed on a harness switch', () => {
    const { into, edited } = editedManaged();
    try {
      assert.equal(run(into, ['update']).status, 0);
      const other = path.join(into, '.agents', '.engsys-backup', 'kept', '.claude', 'commands', 'start-pre-push.md.1');
      fs.mkdirSync(path.dirname(other), { recursive: true });
      fs.writeFileSync(other, 'OTHER\n');
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: antigravity\n');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      const kept = ['1', '2'].map((n) => read(into, `.agents/.engsys-backup/kept/.claude/commands/start-pre-push.md.${n}`)).sort();
      assert.deepEqual(kept, [edited, 'OTHER\n'].sort());
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('uninstall refuses a .engsys-kept that is a symlink before it changes anything', () => {
    const outside = fs.realpathSync(mktmp('i426-out-'));
    const into = fs.realpathSync(mktmp('i426-pre-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(path.join(into, 'CLAUDE.md'), 'edit\n');
      fs.symlinkSync(outside, path.join(into, '.engsys-kept'));
      const u = run(into, ['uninstall']);
      assert.notEqual(u.status, 0);
      assert.match(u.err, /\.engsys-kept .* is a symlink; refusing to uninstall through it\..*Nothing was changed\./);
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'the lock is still there');
      assert.ok(fs.existsSync(path.join(into, '.claude', 'commands', 'start-pre-push.md')), 'nothing was removed');
      assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('install refuses a backup kept/ that is a symlink before it writes anything', () => {
    const into = clone({ lock: { managed: {}, generated: ['.claude/settings.local.json'], generatedHashes: {} }, extra: { '.claude/settings.local.json': '{"mine":1}' } });
    try {
      fs.symlinkSync('../..', path.join(into, '.claude', '.engsys-backup', 'kept'));
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0);
      assert.match(r.err, /kept .* is a symlink; refusing to install through it\..*Nothing was changed\./);
      assert.equal(read(into, '.claude/settings.local.json'), '{"mine":1}');
      assert.ok(!fs.existsSync(path.join(into, 'CLAUDE.md')));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('imported snapshots are vouched for by hash: an edited one is kept, an unedited one is removed', () => {
    const into = fs.realpathSync(mktmp('i426-imp-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.writeFileSync(path.join(into, '.cursorrules'), 'Always prefer functional style.\n');
      assert.equal(run(into, ['install']).status, 0);
      const lock = JSON.parse(read(into, '.claude/engsys.lock'));
      assert.deepEqual(Object.keys(lock.importedHashes).sort(), [...lock.imported].sort());
      const snap = lock.imported.find((r) => !r.endsWith('README.md'));
      fs.appendFileSync(path.join(into, snap), 'our folded notes\n');
      const edited = read(into, snap);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(read(into, `.engsys-kept/${snap}.1`), edited);
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept', 'docs', 'imported-ai-config', 'README.md.1')), 'the unedited index is not kept');
      assert.ok(!fs.existsSync(path.join(into, snap)), 'removed');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #426 round 3.
  for (const li of ['./docs/lessons', 'docs/lessons/', './docs/agent-lessons/library']) {
    test(`round 3 I1: lessons.into ${li} installs, updates with no changes, and uninstalls`, () => {
      const into = fs.realpathSync(mktmp('i426-li-'));
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i426\nharness: claude\nlessons:\n  into: ${li}\n`);
        const i = run(into, ['install']);
        assert.equal(i.status, 0, i.err);
        const u = run(into, ['update']);
        assert.equal(u.status, 0, u.err);
        assert.match(u.out, /0 new, 0 updated, 0 removed/);
        assert.equal(run(into, ['uninstall']).status, 0);
        const dir = path.join(into, li.replace(/^\.\//, ''));
        assert.ok(!fs.existsSync(dir) || fs.readdirSync(dir).length === 0, 'the seeded lessons are removed');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('round 3 I2: an unreadable file a lock lists is reported in both passes and left; the original survives', { skip: process.getuid && process.getuid() === 0 }, () => {
    const into = clone({ lock: { managed: { '.claude/agents/zz-unreadable.md': 'x' }, generated: [], generatedHashes: {} }, extra: { '.claude/commands/start-pre-push.md': ORIGINAL, '.claude/agents/zz-unreadable.md': 'mine\n' } });
    const u = path.join(into, '.claude', 'agents', 'zz-unreadable.md');
    try {
      fs.chmodSync(u, 0o000);
      const r = run(into, ['install']);
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, /! did not keep a copy of \.claude\/agents\/zz-unreadable\.md: it is not readable/);
      assert.match(r.out, /! left \.claude\/agents\/zz-unreadable\.md as it is: engsys could not keep a copy of it/);
      fs.chmodSync(u, 0o644);
      assert.equal(fs.readFileSync(u, 'utf8'), 'mine\n', 'the unreadable file is left');
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(read(into, '.claude/commands/start-pre-push.md'), ORIGINAL);
    } finally {
      try { fs.chmodSync(u, 0o644); } catch { /* removed */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 3 I2(c): a run that stops after a snapshot has saved it, so the original survives a rerun and uninstall', () => {
    const { runInstall } = require('./commands.js');
    const into = fs.realpathSync(mktmp('i426-crash-'));
    const realWrite = fs.writeFileSync;
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.join(into, '.claude', 'commands'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), ORIGINAL);
      // A failure only the real run meets, after the snapshot of start-pre-push.md and before the final manifest save.
      fs.writeFileSync = function (file, ...rest) {
        if (String(file).endsWith('CLAUDE.md')) throw new Error('simulated disk failure');
        return realWrite.call(this, file, ...rest);
      };
      assert.throws(() => runInstall({ engsysRoot: ENGSYS_ROOT, into, mode: 'install' }), /simulated disk failure/);
      fs.writeFileSync = realWrite;
      const m = JSON.parse(read(into, '.claude/.engsys-backup/manifest.json'));
      assert.ok(m.restore.includes('.claude/commands/start-pre-push.md'), 'the snapshot was saved before the failure');
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.ok(holders(into, 'O: our original').some((f) => read(into, f) === ORIGINAL), 'the original survives');
    } finally {
      fs.writeFileSync = realWrite;
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  for (const [label, target] of [['a dangling symlink', () => path.join(os.tmpdir(), `i426-nonexistent-${process.pid}`)], ['a symlink to a directory', () => fs.realpathSync(mktmp('i426-out-'))]]) {
    test(`round 3 M1: uninstall refuses ${label} inside .engsys-kept before it changes anything`, () => {
      const into = fs.realpathSync(mktmp('i426-m1-'));
      const out = target();
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
        assert.equal(run(into, ['install']).status, 0);
        fs.appendFileSync(path.join(into, '.claude', 'settings.local.json'), '\n');
        fs.mkdirSync(path.join(into, '.engsys-kept'));
        fs.symlinkSync(out, path.join(into, '.engsys-kept', '.claude'));
        const u = run(into, ['uninstall']);
        assert.notEqual(u.status, 0);
        assert.match(u.err, /\.engsys-kept\/\.claude is a symlink; refusing to uninstall through it\..*Nothing was changed\./);
        assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'the lock is still there');
        assert.ok(fs.existsSync(path.join(into, '.claude', 'commands', 'start-pre-push.md')), 'nothing was removed');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
      }
    });
  }

  test('round 3 M3: update records hashes for unchanged imports from an older lock, so uninstall keeps no copies', () => {
    const into = fs.realpathSync(mktmp('i426-m3-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.writeFileSync(path.join(into, '.cursorrules'), 'be kind\n');
      assert.equal(run(into, ['install']).status, 0);
      const lp = path.join(into, '.claude', 'engsys.lock');
      const fresh = JSON.parse(fs.readFileSync(lp, 'utf8'));
      const legacy = { ...fresh };
      delete legacy.importedHashes;
      fs.writeFileSync(lp, JSON.stringify(legacy, null, 2));
      assert.equal(run(into, ['update']).status, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(lp, 'utf8')).importedHashes, fresh.importedHashes);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.doesNotMatch(u.out, /kept/);
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 3 M3: an import engsys cannot prove unchanged is kept with that reason, not called edited', () => {
    const into = fs.realpathSync(mktmp('i426-m3b-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.writeFileSync(path.join(into, '.cursorrules'), 'be kind\n');
      assert.equal(run(into, ['install']).status, 0);
      const lp = path.join(into, '.claude', 'engsys.lock');
      const legacy = JSON.parse(fs.readFileSync(lp, 'utf8'));
      delete legacy.importedHashes;
      fs.writeFileSync(lp, JSON.stringify(legacy, null, 2));
      fs.rmSync(path.join(into, '.cursorrules')); // the original is gone, so the snapshot cannot be checked
      assert.equal(run(into, ['update']).status, 0);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! kept docs\/imported-ai-config\/cursorrules \(engsys could not confirm it unchanged\) at \.engsys-kept\/docs\/imported-ai-config\/cursorrules\.1/);
      assert.doesNotMatch(u.out, /kept your edited docs\/imported-ai-config/);
      assert.equal(read(into, '.engsys-kept/docs/imported-ai-config/cursorrules.1'), 'be kind\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });


  // #426 M2 ruling: a link landing the user edited after install gets its original back, and the edit is kept.
  for (const withUpdate of [true, false]) {
    test(`M2: CLAUDE.md -> the user's own AGENTS.md, edited after install${withUpdate ? ', then updated' : ''}: uninstall restores the original and keeps the edit`, () => {
      const into = fs.realpathSync(mktmp('i426-p4-'));
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
        fs.writeFileSync(path.join(into, 'AGENTS.md'), 'ORIGINAL AGENTS\n');
        fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
        assert.equal(run(into, ['install']).status, 0);
        fs.appendFileSync(path.join(into, 'AGENTS.md'), 'USER EDIT AFTER INSTALL\n');
        const edited = read(into, 'AGENTS.md');
        if (withUpdate) {
          const up = run(into, ['update']);
          assert.equal(up.status, 0, up.err);
          assert.doesNotMatch(up.out, /the lock does not vouch for/);
          assert.match(up.out, /! kept your edited AGENTS\.md at \.claude\/\.engsys-backup\/kept\/AGENTS\.md\.1/);
        }
        const u = run(into, ['uninstall']);
        assert.equal(u.status, 0, u.err);
        assert.equal(read(into, 'AGENTS.md'), 'ORIGINAL AGENTS\n', 'the original is restored');
        assert.ok(fs.lstatSync(path.join(into, 'CLAUDE.md')).isSymbolicLink(), 'the link is put back');
        assert.match(u.out, /! kept your edited AGENTS\.md at \.engsys-kept\/AGENTS\.md\.1/);
        assert.equal(read(into, '.engsys-kept/AGENTS.md.1'), edited, 'the edit is kept');
        assert.deepEqual(fs.readdirSync(path.join(into, '.engsys-kept')), ['AGENTS.md.1'], 'one copy, under the landing name');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  // The limit of the M2 rule: snapshotHashes is a lock field, so a committed lock can claim one. Then the
  // planted backup is restored, but the user's file is kept as a copy: nothing is lost.
  test('M2 limit: a committed lock forging snapshotHashes for a planted backup loses nothing', () => {
    const into = clone({
      lock: { managed: {}, generated: ['CLAUDE.md'], generatedHashes: {}, snapshotHashes: { '.env': sha(ATTACK) } },
      manifest: { restore: ['.env'], links: { 'CLAUDE.md': { target: '.env', landing: '.env', created: false } } },
      backupFiles: { '.env': ATTACK }, links: { 'CLAUDE.md': '.env' },
    });
    try {
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.ok(holders(into, 'SECRET=user-only').length > 0, `the user's .env survives: ${u.out}`);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // A lock from before snapshotHashes cannot vouch for an edited landing's backup: its original is kept as a copy.
  for (const withUpdate of [true, false]) {
    test(`M2: a lock without snapshotHashes and an edited link landing${withUpdate ? ', then update' : ''}: the original is kept as a copy`, () => {
      const into = fs.realpathSync(mktmp('i426-old-'));
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
        fs.mkdirSync(path.join(into, 'docs'));
        fs.writeFileSync(path.join(into, 'docs', 'ai.md'), ORIGINAL);
        fs.symlinkSync('docs/ai.md', path.join(into, 'CLAUDE.md'));
        assert.equal(run(into, ['install']).status, 0);
        const lp = path.join(into, '.claude', 'engsys.lock');
        const lock = JSON.parse(fs.readFileSync(lp, 'utf8'));
        assert.ok(lock.snapshotHashes && lock.snapshotHashes['docs/ai.md'], 'install records the hash');
        delete lock.snapshotHashes;
        fs.writeFileSync(lp, JSON.stringify(lock, null, 2));
        fs.appendFileSync(path.join(into, 'docs', 'ai.md'), EDIT);
        if (withUpdate) {
          const up = run(into, ['update']);
          assert.equal(up.status, 0, up.err);
          assert.match(up.out, /! kept a rollback copy of docs\/ai\.md the lock does not vouch for at /);
        }
        const u = run(into, ['uninstall']);
        assert.equal(u.status, 0, u.err);
        if (!withUpdate) assert.match(u.out, /! kept a rollback copy of docs\/ai\.md the lock does not vouch for at \.engsys-kept\/docs\/ai\.md\.\d/);
        assert.ok(holders(into, 'O: our original').some((f) => read(into, f) === ORIGINAL), `the original survives: ${u.out}`);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  // #426 round 4: a kept copy that fails mid-run (a full disk) never costs a backup. Simulated in-process.
  function failCopiesInto(marker, fn) {
    const real = fs.copyFileSync;
    fs.copyFileSync = function (src, dest, ...rest) {
      if (String(dest).includes(marker)) { const e = new Error('ENOSPC: no space left on device, copyfile'); e.code = 'ENOSPC'; throw e; }
      return real.call(this, src, dest, ...rest);
    };
    try { return fn(); } finally { fs.copyFileSync = real; }
  }
  const { runInstall: runInstallIn } = require('./commands.js');

  test('round 4: a write that cannot keep its copy is skipped, the run fails at the end, and a rerun finishes it', () => {
    const { into, f } = editedManaged();
    try {
      assert.equal(run(into, ['update']).status, 0);
      fs.appendFileSync(f, 'second edit\n');
      const edited2 = fs.readFileSync(f, 'utf8');
      const hashBefore = JSON.parse(read(into, '.claude/engsys.lock')).managed['.claude/commands/start-pre-push.md'];
      assert.throws(() => failCopiesInto(`${path.sep}.engsys-backup${path.sep}kept${path.sep}`,
        () => runInstallIn({ engsysRoot: ENGSYS_ROOT, into, mode: 'update' })),
      /update finished, except that it could not keep a copy of \.claude\/commands\/start-pre-push\.md \(ENOSPC\)/);
      assert.equal(fs.readFileSync(f, 'utf8'), edited2, 'the second edit is not overwritten');
      assert.equal(JSON.parse(read(into, '.claude/engsys.lock')).managed['.claude/commands/start-pre-push.md'], hashBefore, 'the lock entry is unchanged');
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.2'), edited2);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 4 U2: prune that cannot keep an edit leaves the file and its backup, fails, and a rerun finishes it', () => {
    const into = fs.realpathSync(mktmp('i426-u2-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.join(into, '.claude', 'commands'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), EDIT);
      const edited = read(into, '.claude/commands/start-pre-push.md');
      fs.appendFileSync(path.join(into, 'engsys.config.yaml'), 'commands:\n  - spec\n'); // stop installing start-pre-push.md
      assert.throws(() => failCopiesInto(`${path.sep}.engsys-backup${path.sep}kept${path.sep}`,
        () => runInstallIn({ engsysRoot: ENGSYS_ROOT, into, mode: 'update' })), /could not keep a copy of \.claude\/commands\/start-pre-push\.md/);
      assert.equal(read(into, '.claude/commands/start-pre-push.md'), edited, 'the edit is left');
      assert.equal(read(into, '.claude/.engsys-backup/files/.claude/commands/start-pre-push.md'), ORIGINAL, 'its backup is left');
      assert.ok('.claude/commands/start-pre-push.md' in JSON.parse(read(into, '.claude/engsys.lock')).managed, 'it stays tracked');
      assert.ok(JSON.parse(read(into, '.claude/.engsys-backup/manifest.json')).restore.includes('.claude/commands/start-pre-push.md'));
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.equal(read(into, '.claude/commands/start-pre-push.md'), ORIGINAL, 'the rerun puts the original back');
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.1'), edited, 'and keeps the edit');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 4 U1: uninstall that cannot keep copies keeps the lock and the backup, fails, and a rerun finishes it', () => {
    const into = fs.realpathSync(mktmp('i426-u1-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(f, 'E1\n');
      const e1 = fs.readFileSync(f, 'utf8');
      assert.equal(run(into, ['update']).status, 0);
      fs.appendFileSync(f, 'E2\n');
      const e2 = fs.readFileSync(f, 'utf8');
      assert.throws(() => failCopiesInto(`${path.sep}.engsys-kept${path.sep}`, () => runUninstall({ into })),
        /uninstall could not keep a copy of .*\.claude\/commands\/start-pre-push\.md.*kept the lock and the rollback backup/);
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'the lock stays');
      assert.equal(read(into, '.claude/.engsys-backup/files/.claude/commands/start-pre-push.md'), ORIGINAL, 'O stays in the backup');
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/commands/start-pre-push.md.1'), e1, 'E1 stays in the backup');
      assert.equal(fs.readFileSync(f, 'utf8'), e2, 'E2 is left');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(f, 'utf8'), ORIGINAL);
      const keptFiles = fs.readdirSync(path.join(into, '.engsys-kept', '.claude', 'commands')).map((n) => read(into, `.engsys-kept/.claude/commands/${n}`)).sort();
      assert.deepEqual(keptFiles, [e1, e2].sort());
      assert.ok(!fs.existsSync(path.join(into, '.claude', 'engsys.lock')));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 4 M1: uninstall never deletes an edited file it could not keep a copy of', { skip: process.getuid && process.getuid() === 0 }, () => {
    const into = fs.realpathSync(mktmp('i426-t3-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(f, 'our edit\n');
      fs.chmodSync(f, 0o000);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! did not keep a copy of \.claude\/commands\/start-pre-push\.md: it is not readable/);
      assert.ok(fs.existsSync(f), 'the unreadable edited file is left');
    } finally {
      try { fs.chmodSync(f, 0o644); } catch { /* gone */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  for (const [verb, area] of [['uninstall', '.engsys-kept'], ['update', '.claude/.engsys-backup/kept']]) {
    test(`round 4: ${verb} refuses a read-only ${area} before it changes anything`, { skip: process.getuid && process.getuid() === 0 }, () => {
      const into = fs.realpathSync(mktmp('i426-ro-'));
      const dir = path.join(into, area);
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
        assert.equal(run(into, ['install']).status, 0);
        fs.appendFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), 'our edit\n');
        const before = read(into, '.claude/commands/start-pre-push.md');
        fs.mkdirSync(dir, { recursive: true });
        fs.chmodSync(dir, 0o555);
        const r = run(into, [verb]);
        assert.notEqual(r.status, 0);
        assert.match(r.err, /is not writable \(EACCES\); refusing to .*Nothing was changed\./);
        assert.equal(read(into, '.claude/commands/start-pre-push.md'), before);
        assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')));
      } finally {
        try { fs.chmodSync(dir, 0o755); } catch { /* gone */ }
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  // Round 4: the symlink sites. CLAUDE.md -> docs/ai.md (the project's own), the landing edited after install.
  function editedLanding() {
    const into = fs.realpathSync(mktmp('i426-ln-'));
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
    fs.mkdirSync(path.join(into, 'docs'));
    fs.writeFileSync(path.join(into, 'docs', 'ai.md'), ORIGINAL);
    fs.symlinkSync('docs/ai.md', path.join(into, 'CLAUDE.md'));
    assert.equal(run(into, ['install']).status, 0);
    fs.appendFileSync(path.join(into, 'docs', 'ai.md'), EDIT);
    return { into, edited: read(into, 'docs/ai.md') };
  }

  test('round 4: prune of a link whose edited landing cannot be kept leaves the landing and its backup', () => {
    const { into, edited } = editedLanding();
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: antigravity\n');
      assert.throws(() => failCopiesInto(`${path.sep}kept${path.sep}`,
        () => runInstallIn({ engsysRoot: ENGSYS_ROOT, into, mode: 'update' })), /could not keep a copy of docs\/ai\.md/);
      assert.equal(read(into, 'docs/ai.md'), edited, 'the edited landing is left');
      assert.ok(holders(into, 'O: our original').some((f) => read(into, f) === ORIGINAL), 'its original is still in a backup');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 4: uninstall never puts a link landing back over an edit it could not keep', () => {
    const { into, edited } = editedLanding();
    try {
      assert.throws(() => failCopiesInto(`${path.sep}.engsys-kept${path.sep}`, () => runUninstall({ into })), /uninstall could not keep a copy of/);
      assert.equal(read(into, 'docs/ai.md'), edited, 'the edited landing is left');
      assert.equal(read(into, '.claude/.engsys-backup/files/docs/ai.md'), ORIGINAL, 'its original stays in the backup');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 4: a rollback copy the lock cannot vouch for, which cannot be kept, is never snapshotted over', () => {
    const { into, edited } = editedLanding();
    try {
      const lp = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lp, 'utf8'));
      delete lock.snapshotHashes;
      fs.writeFileSync(lp, JSON.stringify(lock, null, 2));
      assert.throws(() => failCopiesInto(`${path.sep}kept${path.sep}`,
        () => runInstallIn({ engsysRoot: ENGSYS_ROOT, into, mode: 'update' })), /could not keep a copy of docs\/ai\.md/);
      assert.equal(read(into, '.claude/.engsys-backup/files/docs/ai.md'), ORIGINAL, 'the original backup is not overwritten');
      assert.equal(read(into, 'docs/ai.md'), edited, 'the edit is left');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 4: rerunning an uninstall that stopped late keeps no extra copy of a restored original', () => {
    const into = fs.realpathSync(mktmp('i426-rerun-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(f, 'E1\n');
      assert.equal(run(into, ['update']).status, 0);
      fs.appendFileSync(f, 'E2\n');
      // E2 is kept as .1 and O restored; moving E1 (to .2) fails, so the run stops after the restore.
      assert.throws(() => failCopiesInto('start-pre-push.md.2', () => runUninstall({ into })), /uninstall could not keep a copy of/);
      assert.equal(fs.readFileSync(f, 'utf8'), ORIGINAL);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(f, 'utf8'), ORIGINAL);
      assert.equal(fs.readdirSync(path.join(into, '.engsys-kept', '.claude', 'commands')).length, 2, 'E1 and E2, and no copy of O');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // M2 review (repro7c): P4, a link landing the user edited, with a kept area that cannot take the edit.
  function p4Edited() {
    const into = fs.realpathSync(mktmp('i426-p4c-'));
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
    fs.writeFileSync(path.join(into, 'AGENTS.md'), 'ORIGINAL AGENTS\n');
    fs.symlinkSync('AGENTS.md', path.join(into, 'CLAUDE.md'));
    assert.equal(run(into, ['install']).status, 0);
    fs.appendFileSync(path.join(into, 'AGENTS.md'), 'USER EDIT AFTER INSTALL\n');
    return { into, edited: read(into, 'AGENTS.md') };
  }

  test('M2 review (repro7c): a read-only .engsys-kept stops uninstall of an edited link landing; the edit and the original survive', { skip: process.getuid && process.getuid() === 0 }, () => {
    const { into, edited } = p4Edited();
    const ek = path.join(into, '.engsys-kept');
    try {
      fs.mkdirSync(ek);
      fs.chmodSync(ek, 0o555);
      const u = run(into, ['uninstall']);
      assert.notEqual(u.status, 0);
      assert.equal(read(into, 'AGENTS.md'), edited, 'the edit is not overwritten');
      assert.equal(read(into, '.claude/.engsys-backup/files/AGENTS.md'), 'ORIGINAL AGENTS\n', 'the original stays in the backup');
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')));
    } finally {
      try { fs.chmodSync(ek, 0o755); } catch { /* gone */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('M2 review: a full disk during uninstall of an edited link landing keeps the edit, the original, the lock and the backup', () => {
    const { into, edited } = p4Edited();
    try {
      assert.throws(() => failCopiesInto(`${path.sep}.engsys-kept${path.sep}`, () => runUninstall({ into })),
        /uninstall could not keep a copy of AGENTS\.md/);
      assert.equal(read(into, 'AGENTS.md'), edited, 'the edit is not overwritten');
      assert.equal(read(into, '.claude/.engsys-backup/files/AGENTS.md'), 'ORIGINAL AGENTS\n');
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')));
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(read(into, 'AGENTS.md'), 'ORIGINAL AGENTS\n', 'the rerun restores the original');
      assert.equal(read(into, '.engsys-kept/AGENTS.md.1'), edited, 'and keeps the edit');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #426 round 5.
  const rootSkip = { skip: process.getuid && process.getuid() === 0 };
  for (const link of ['.claude/.engsys-backup', '.agents', '.claude']) {
    for (const mode of ['writable', 'read-only']) {
      test(`round 5 M1: a committed ${link} -> outside (${mode}) is refused as a symlink and nothing is written outside`, rootSkip, () => {
        const outside = fs.realpathSync(mktmp('i426-out-'));
        const into = fs.realpathSync(mktmp('i426-r5m1-'));
        try {
          fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
          fs.mkdirSync(path.join(into, path.dirname(link)), { recursive: true });
          fs.symlinkSync(outside, path.join(into, link));
          const t0 = new Date(Date.now() - 5000);
          fs.utimesSync(outside, t0, t0);
          if (mode === 'read-only') fs.chmodSync(outside, 0o555);
          const r = run(into, ['install']);
          assert.notEqual(r.status, 0);
          assert.match(r.err, new RegExp(`${link.replace(/\./g, '\\.')} in .* is a symlink`));
          assert.ok(fs.statSync(outside).mtimeMs <= t0.getTime() + 1000, 'the outside directory was not written');
          assert.deepEqual(fs.readdirSync(outside), []);
        } finally {
          fs.chmodSync(outside, 0o755);
          fs.rmSync(into, { recursive: true, force: true });
          fs.rmSync(outside, { recursive: true, force: true });
        }
      });
    }
  }

  test('round 5 M2 (repro12): a committed rollback copy that is a directory does not block uninstall', () => {
    const into = clone({ lock: { managed: {}, generated: [], generatedHashes: {} }, manifest: { restore: ['junk'], links: {} }, extra: { '.claude/.engsys-backup/files/junk/inner/x': 'x\n' } });
    try {
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! did not keep a copy of junk: it is not a regular file/);
      assert.ok(!fs.existsSync(path.join(into, '.claude', 'engsys.lock')));
      assert.equal(read(into, '.env'), ENV);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 5 M2: a restore destination that is now a directory is left, and its original is kept as a copy', () => {
    const into = fs.realpathSync(mktmp('i426-r5dir-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.rmSync(f);
      fs.mkdirSync(f);
      fs.writeFileSync(path.join(f, 'inside.txt'), 'mine\n');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! left \.claude\/commands\/start-pre-push\.md as it is: it is not a regular file/);
      assert.equal(read(into, '.engsys-kept/.claude/commands/start-pre-push.md.1'), ORIGINAL, 'the original is kept');
      assert.equal(read(into, '.claude/commands/start-pre-push.md/inside.txt'), 'mine\n', 'the directory is left');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 5 W8 (repro11): an unreadable file where an original goes back holds the backup until it can be kept', rootSkip, () => {
    const into = fs.realpathSync(mktmp('i426-w8-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.appendFileSync(f, EDIT);
      const edited = fs.readFileSync(f, 'utf8');
      fs.chmodSync(f, 0o000);
      const u1 = run(into, ['uninstall']);
      fs.chmodSync(f, 0o644);
      assert.notEqual(u1.status, 0);
      assert.equal(read(into, '.claude/.engsys-backup/files/.claude/commands/start-pre-push.md'), ORIGINAL, 'the backup is held');
      assert.equal(fs.readFileSync(f, 'utf8'), edited);
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.equal(fs.readFileSync(f, 'utf8'), ORIGINAL);
      assert.equal(read(into, '.engsys-kept/.claude/commands/start-pre-push.md.1'), edited);
    } finally {
      try { fs.chmodSync(f, 0o644); } catch { /* gone */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 5 W9: an unreadable kept copy in the backup holds the backup until it can be moved', rootSkip, () => {
    const { into, edited } = editedManaged();
    const k = path.join(into, '.claude', '.engsys-backup', 'kept', '.claude', 'commands', 'start-pre-push.md.1');
    try {
      assert.equal(run(into, ['update']).status, 0);
      fs.chmodSync(k, 0o000);
      const u1 = run(into, ['uninstall']);
      fs.chmodSync(k, 0o644);
      assert.notEqual(u1.status, 0);
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'the lock is held');
      assert.equal(fs.readFileSync(k, 'utf8'), edited, 'the kept copy is held');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.ok(holders(into, "E': our later edit").some((p) => p.startsWith('.engsys-kept')), 'the rerun moves it');
    } finally {
      try { fs.chmodSync(k, 0o644); } catch { /* gone */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 5 W10: an unreadable rollback copy the lock cannot vouch for holds uninstall until it can be kept', rootSkip, () => {
    const { into } = editedLanding();
    const b = path.join(into, '.claude', '.engsys-backup', 'files', 'docs', 'ai.md');
    try {
      const lp = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lp, 'utf8'));
      delete lock.snapshotHashes;
      fs.writeFileSync(lp, JSON.stringify(lock, null, 2));
      fs.chmodSync(b, 0o000);
      const u1 = run(into, ['uninstall']);
      fs.chmodSync(b, 0o644);
      assert.notEqual(u1.status, 0);
      assert.equal(fs.readFileSync(b, 'utf8'), ORIGINAL, 'the rollback copy is held');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.ok(holders(into, 'O: our original').some((p) => read(into, p) === ORIGINAL), 'the rerun keeps it');
    } finally {
      try { fs.chmodSync(b, 0o644); } catch { /* gone */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 5 W2: a kept area that does not exist yet is probed in the directory it would be made in', rootSkip, () => {
    const into = fs.realpathSync(mktmp('i426-w2-'));
    const bk = path.join(into, '.claude', '.engsys-backup');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      assert.equal(run(into, ['install']).status, 0);
      assert.ok(!fs.existsSync(path.join(bk, 'kept')), 'no kept area yet');
      fs.appendFileSync(path.join(into, '.claude', 'commands', 'start-pre-push.md'), 'our edit\n');
      const before = read(into, '.claude/commands/start-pre-push.md');
      fs.chmodSync(bk, 0o555);
      const r = run(into, ['update']);
      fs.chmodSync(bk, 0o755);
      assert.notEqual(r.status, 0);
      assert.match(r.err, /\.claude\/\.engsys-backup in .* is not writable \(EACCES\); refusing to update.*Nothing was changed\./);
      assert.equal(read(into, '.claude/commands/start-pre-push.md'), before);
    } finally {
      try { fs.chmodSync(bk, 0o755); } catch { /* gone */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 5 M1: a committed .claude/.engsys-backup -> outside that already has a kept/ gets no probe written into it', () => {
    const outside = fs.realpathSync(mktmp('i426-out-'));
    const into = fs.realpathSync(mktmp('i426-r5k-'));
    try {
      fs.mkdirSync(path.join(outside, 'kept'));
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.join(into, '.claude'));
      fs.symlinkSync(outside, path.join(into, '.claude', '.engsys-backup'));
      const t0 = new Date(Date.now() - 5000);
      fs.utimesSync(path.join(outside, 'kept'), t0, t0);
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0);
      assert.match(r.err, /\.claude\/\.engsys-backup in .* is a symlink/);
      assert.ok(fs.statSync(path.join(outside, 'kept')).mtimeMs <= t0.getTime() + 1000, 'nothing was written into the outside kept/');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('round 5 M2: a trusted restore entry whose rollback copy is a directory is reported and uninstall completes', () => {
    const into = fs.realpathSync(mktmp('i426-r5b-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    const b = path.join(into, '.claude', '.engsys-backup', 'files', '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.rmSync(b);
      fs.mkdirSync(b);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! did not restore \.claude\/commands\/start-pre-push\.md: its rollback copy is not a regular file/);
      assert.ok(!fs.existsSync(path.join(into, '.claude', 'engsys.lock')));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #426 round 6.
  for (const steps of [['uninstall'], ['install', 'uninstall']]) {
    test(`round 6 M1 (repro12b): a committed rollback copy that links outside does not block ${steps.join(' then ')}, and the outside file is untouched`, () => {
      const outside = fs.realpathSync(mktmp('i426-out-'));
      fs.writeFileSync(path.join(outside, 'victim.txt'), 'OUTSIDE\n');
      const into = clone({ lock: { managed: {}, generated: [], generatedHashes: {} }, manifest: { restore: ['junk'], links: {} } });
      try {
        fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(into, '.claude', '.engsys-backup', 'files', 'junk'));
        for (const step of steps) {
          const r = run(into, [step]);
          assert.equal(r.status, 0, `${step}: ${r.err}`);
        }
        assert.ok(!fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'uninstall completed');
        assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'OUTSIDE\n');
        assert.deepEqual(holders(into, 'OUTSIDE'), [], 'nothing outside was copied in');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  }

  test('round 6 M2 (Y8): a directory destination whose original cannot be kept holds the backup and the lock', () => {
    const into = fs.realpathSync(mktmp('i426-y8-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.rmSync(f);
      fs.mkdirSync(f);
      fs.writeFileSync(path.join(f, 'mine.txt'), 'mine\n');
      assert.throws(() => failCopiesInto(`${path.sep}.engsys-kept${path.sep}`, () => runUninstall({ into })), /uninstall could not keep a copy of/);
      assert.equal(read(into, '.claude/.engsys-backup/files/.claude/commands/start-pre-push.md'), ORIGINAL, 'O stays in the backup');
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'the lock stays');
      assert.equal(read(into, '.claude/commands/start-pre-push.md/mine.txt'), 'mine\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 6 M2 (Y8): a directory destination whose original is unreadable holds the backup and the lock', { skip: process.getuid && process.getuid() === 0 }, () => {
    const into = fs.realpathSync(mktmp('i426-y8b-'));
    const f = path.join(into, '.claude', 'commands', 'start-pre-push.md');
    const b = path.join(into, '.claude', '.engsys-backup', 'files', '.claude', 'commands', 'start-pre-push.md');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i426\nharness: claude\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ORIGINAL);
      assert.equal(run(into, ['install']).status, 0);
      fs.rmSync(f);
      fs.mkdirSync(f);
      fs.chmodSync(b, 0o000);
      const u = run(into, ['uninstall']);
      fs.chmodSync(b, 0o644);
      assert.notEqual(u.status, 0);
      assert.equal(fs.readFileSync(b, 'utf8'), ORIGINAL, 'O stays in the backup');
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'the lock stays');
    } finally {
      try { fs.chmodSync(b, 0o644); } catch { /* gone */ }
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 6 M1: install refuses to snapshot through a committed rollback copy that links outside', () => {
    const outside = fs.realpathSync(mktmp('i426-out-'));
    fs.writeFileSync(path.join(outside, 'victim.txt'), 'OUTSIDE\n');
    const into = clone({ manifest: { restore: ['CLAUDE.md'], links: {} }, extra: { 'CLAUDE.md': '# our own notes\n' } });
    try {
      fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(into, '.claude', '.engsys-backup', 'files', 'CLAUDE.md'));
      const r = run(into, ['install']);
      assert.notEqual(r.status, 0);
      assert.match(r.err, /refusing to write \.claude\/\.engsys-backup\/files\/CLAUDE\.md: .* is a symlink to .*outside the project/);
      assert.equal(read(into, 'CLAUDE.md'), '# our own notes\n');
      assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'OUTSIDE\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('#428: settings.local.json keeps what Claude Code and the user add', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const render = require('./render.js');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  const LOCAL = '.claude/settings.local.json';
  const readJson = (into, rel) => JSON.parse(fs.readFileSync(path.join(into, rel), 'utf8'));
  const read = (into, rel) => (fs.existsSync(path.join(into, rel)) ? fs.readFileSync(path.join(into, rel), 'utf8') : null);
  const edit = (into, fn) => {
    const j = readJson(into, LOCAL);
    fn(j);
    fs.writeFileSync(path.join(into, LOCAL), JSON.stringify(j, null, 2) + '\n');
  };
  const project = (config = 'project:\n  name: i428\nharness: claude\n') => {
    const into = fs.realpathSync(mktmp('i428-'));
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), config);
    return into;
  };
  const holders = (into, needle) => {
    const hits = [];
    const walkTree = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walkTree(p);
        else if (e.isFile() && fs.readFileSync(p, 'utf8').includes(needle)) hits.push(path.relative(into, p));
      }
    };
    walkTree(into);
    return hits.sort();
  };

  test('a permissions.allow rule added after install survives update, and a second update changes nothing', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.permissions = { allow: ['Bash(npm test:*)'], deny: ['Bash(rm -rf:*)'] }; });
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      const j = readJson(into, LOCAL);
      assert.deepEqual(j.permissions, { allow: ['Bash(npm test:*)'], deny: ['Bash(rm -rf:*)'] });
      const before = fs.readFileSync(path.join(into, LOCAL), 'utf8');
      const u2 = run(into, ['update']);
      assert.equal(u2.status, 0, u2.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), before);
      assert.doesNotMatch(u2.out, /settings\.local\.json/);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an env block added after install survives update', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.env = { FOO: '1' }; });
      assert.equal(run(into, ['update']).status, 0);
      assert.deepEqual(readJson(into, LOCAL).env, { FOO: '1' });
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('enabledMcpjsonServers still follows the packs: a deselected pack\'s server is removed, the user\'s rule stays', () => {
    const into = project('project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n');
    try {
      assert.equal(run(into, ['install']).status, 0);
      assert.ok(readJson(into, LOCAL).enabledMcpjsonServers.includes('xcodebuildmcp'), 'the ios server is enabled');
      edit(into, (j) => { j.permissions = { allow: ['Bash(npm test:*)'] }; j.enabledMcpjsonServers.push('my-own-server'); });
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i428\nharness: claude\n');
      assert.equal(run(into, ['update']).status, 0);
      const j = readJson(into, LOCAL);
      assert.deepEqual(j.enabledMcpjsonServers, [], 'engsys owns the list: it follows the packs');
      assert.deepEqual(j.permissions.allow, ['Bash(npm test:*)']);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('update --force still rebuilds the file from the template, keeping the replaced content', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.permissions = { allow: ['Bash(npm test:*)'] }; j.env = { FOO: '1' }; });
      const u = run(into, ['update', '--force']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), render.renderSettingsLocal(ENGSYS_ROOT, { mcpServers: {} }, {}, null));
      assert.ok(holders(into, 'Bash(npm test:*)').length > 0, 'the replaced content is kept (#426)');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a settings.local.json the project had before install keeps its keys through install, and uninstall restores it exactly', () => {
    const into = project();
    const own = JSON.stringify({ permissions: { allow: ['Bash(make:*)'] }, env: { BAR: '2' } }, null, 2) + '\n';
    try {
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, LOCAL), own);
      assert.equal(run(into, ['install']).status, 0);
      const j = readJson(into, LOCAL);
      assert.deepEqual(j.permissions, { allow: ['Bash(make:*)'] });
      assert.deepEqual(j.env, { BAR: '2' });
      assert.deepEqual(j.enabledMcpjsonServers, []);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), own);
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), 'nothing was added after install, so no copy is kept');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // Option D: with no pre-install original, uninstall takes out only engsys's part.
  test('uninstall leaves the keys the user and Claude Code added, and takes out engsys\'s', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.permissions = { allow: ['Bash(npm test:*)'] }; j.env = { FOO: '1' }; });
      assert.equal(run(into, ['update']).status, 0);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! left your own keys in \.claude\/settings\.local\.json and took out engsys's/);
      assert.deepEqual(readJson(into, LOCAL), { permissions: { allow: ['Bash(npm test:*)'] }, env: { FOO: '1' } });
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), 'nothing needed keeping');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  for (const [label, config] of [['without messaging', 'project:\n  name: i428\nharness: claude\n'], ['with messaging', 'project:\n  name: i428\nharness: claude\nmessaging:\n  inbound: hold\n']]) {
    test(`uninstall removes the file when only engsys's keys remain (${label})`, () => {
      const into = project(config);
      try {
        assert.equal(run(into, ['install']).status, 0);
        if (label === 'with messaging') assert.equal(readJson(into, LOCAL).crossSessionInbound, 'hold');
        const u = run(into, ['uninstall']);
        assert.equal(u.status, 0, u.err);
        assert.ok(!fs.existsSync(path.join(into, LOCAL)));
        if (label === 'with messaging') {
          // Round 4: a non-empty owned value is kept as a copy before the un-merge takes it out.
          assert.equal(JSON.parse(read(into, '.engsys-kept/.claude/settings.local.json.1')).crossSessionInbound, 'hold');
        } else {
          assert.doesNotMatch(u.out, /settings\.local\.json/);
          assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), 'nothing owned was set, so no copy');
        }
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('with a pre-install original, uninstall keeps the current file as a copy and restores the original', () => {
    const into = project();
    const own = JSON.stringify({ env: { BAR: '2' } }, null, 2) + '\n';
    try {
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, LOCAL), own);
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.permissions = { allow: ['Bash(npm test:*)'] }; });
      const current = fs.readFileSync(path.join(into, LOCAL), 'utf8');
      assert.equal(run(into, ['update']).status, 0);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), own, 'the original is restored');
      assert.equal(fs.readFileSync(path.join(into, '.engsys-kept', '.claude', 'settings.local.json.1'), 'utf8'), current, 'the current file is kept');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a malformed settings.local.json is left as it is', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      fs.writeFileSync(path.join(into, LOCAL), '{ "permissions": { "allow": [ "Bash(npm test:*)" ] ');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! left \.claude\/settings\.local\.json as it is: it is not a readable JSON object/);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), '{ "permissions": { "allow": [ "Bash(npm test:*)" ] ');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a settings.local.json that is now a directory is left as it is', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      fs.rmSync(path.join(into, LOCAL));
      fs.mkdirSync(path.join(into, LOCAL));
      fs.writeFileSync(path.join(into, LOCAL, 'mine.txt'), 'mine\n');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! left \.claude\/settings\.local\.json as it is: it is not a regular file/);
      assert.equal(fs.readFileSync(path.join(into, LOCAL, 'mine.txt'), 'utf8'), 'mine\n');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('unmergeSettingsLocal takes out the template\'s own permission entries and keeps the user\'s', () => {
    const root = fs.realpathSync(mktmp('i428-root-'));
    try {
      fs.mkdirSync(path.join(root, 'core', 'templates'), { recursive: true });
      fs.writeFileSync(path.join(root, 'core', 'templates', 'settings.local.json.tmpl'),
        JSON.stringify({ enabledMcpjsonServers: [], permissions: { allow: ['Bash(engsys:*)'], deny: ['Bash(engsys-deny:*)'] } }));
      const out = render.unmergeSettingsLocal(root, {
        enabledMcpjsonServers: ['x'], crossSessionInbound: 'hold', env: { A: '1' },
        permissions: { allow: ['Bash(engsys:*)', 'Bash(mine)'], deny: ['Bash(engsys-deny:*)'], ask: [] },
      });
      assert.deepEqual(out, { env: { A: '1' }, permissions: { allow: ['Bash(mine)'], ask: [] } });
      assert.deepEqual(render.unmergeSettingsLocal(root, { permissions: { allow: ['Bash(engsys:*)'] } }), {});
      assert.equal(render.unmergeSettingsLocal(root, ['not', 'an', 'object']), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('crossSessionInbound keeps its rule: kept without an explicit inbound, set by an explicit one, dropped without messaging', () => {
    const plan = { mcpServers: {} };
    const existing = { crossSessionInbound: 'hold', permissions: { allow: ['Bash(x)'] } };
    const kept = JSON.parse(render.renderSettingsLocal(ENGSYS_ROOT, plan, { messaging: { enabled: true } }, existing));
    assert.equal(kept.crossSessionInbound, 'hold');
    const set = JSON.parse(render.renderSettingsLocal(ENGSYS_ROOT, plan, { messaging: { inbound: 'refuse' } }, existing));
    assert.equal(set.crossSessionInbound, 'refuse');
    const dropped = JSON.parse(render.renderSettingsLocal(ENGSYS_ROOT, plan, {}, existing));
    assert.ok(!('crossSessionInbound' in dropped));
    assert.deepEqual(dropped.permissions, { allow: ['Bash(x)'] }, 'the other keys stay in every case');
  });

  test('an existing file that is not a JSON object renders the template alone', () => {
    for (const bad of [null, [], 'text', 3]) {
      assert.equal(render.renderSettingsLocal(ENGSYS_ROOT, { mcpServers: {} }, {}, bad), '{\n  "enabledMcpjsonServers": []\n}\n');
    }
  });

  test('a settings.local.json that links outside the project is never read', () => {
    const outside = fs.realpathSync(mktmp('i428-out-'));
    const into = project();
    try {
      fs.writeFileSync(path.join(outside, 'local.json'), JSON.stringify({ permissions: { allow: ['Bash(OUTSIDE-SECRET)'] } }));
      fs.mkdirSync(path.join(into, '.claude'));
      fs.symlinkSync(path.join(outside, 'local.json'), path.join(into, LOCAL));
      run(into, ['install']);
      assert.deepEqual(holders(into, 'OUTSIDE-SECRET'), [], 'nothing from outside is copied in');
      assert.equal(fs.readFileSync(path.join(outside, 'local.json'), 'utf8'), JSON.stringify({ permissions: { allow: ['Bash(OUTSIDE-SECRET)'] } }), 'the outside file is untouched');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // #428 review.
  const ccAdd = (into, rule) => edit(into, (j) => { j.permissions = j.permissions || {}; j.permissions.allow = [...(j.permissions.allow || []), rule]; });

  test('review I1: a pack change between Claude Code edits still ends with option D\'s result in place', () => {
    const into = project('project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n');
    try {
      assert.equal(run(into, ['install']).status, 0);
      ccAdd(into, 'Bash(npm test:*)');
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i428\nharness: claude\n');
      assert.equal(run(into, ['update']).status, 0);
      assert.deepEqual(readJson(into, '.claude/.engsys-backup/manifest.json').restore, [], 'the merged file is not snapshotted as an original');
      ccAdd(into, 'Bash(make:*)');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.deepEqual(readJson(into, LOCAL), { permissions: { allow: ['Bash(npm test:*)', 'Bash(make:*)'] } });
      // Round 2: the pack change dropped engsys's own xcodebuildmcp, an owned value, so that state is
      // kept as a copy (noise, not loss). It is the only copy.
      const kept = fs.readdirSync(path.join(into, '.engsys-kept', '.claude'));
      assert.deepEqual(kept, ['settings.local.json.1']);
      assert.ok(fs.readFileSync(path.join(into, '.engsys-kept', '.claude', 'settings.local.json.1'), 'utf8').includes('xcodebuildmcp'));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('review I2 (repro2): update --force after a merging update keeps the user\'s rule as a copy, never as an original', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      ccAdd(into, 'Bash(npm test:*)');
      assert.equal(run(into, ['update']).status, 0);
      const before = fs.readFileSync(path.join(into, LOCAL), 'utf8');
      const f = run(into, ['update', '--force']);
      assert.equal(f.status, 0, f.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), render.renderSettingsLocal(ENGSYS_ROOT, { mcpServers: {} }, {}, null), 'rebuilt from the template');
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/settings.local.json.1'), before, 'the merged file is kept as a copy');
      assert.deepEqual(readJson(into, '.claude/.engsys-backup/manifest.json').restore, [], 'and is not snapshotted as an original');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.ok(!fs.existsSync(path.join(into, LOCAL)), 'only engsys\'s keys were left, so the file goes');
      assert.equal(read(into, '.engsys-kept/.claude/settings.local.json.1'), before, 'the copy outlives uninstall');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('review I2 (repro3): through an in-project symlink, uninstall keeps a copy of the user\'s rule', () => {
    const into = project();
    try {
      fs.mkdirSync(path.join(into, '.claude', 'mine'), { recursive: true });
      fs.symlinkSync('mine/local.json', path.join(into, LOCAL));
      assert.equal(run(into, ['install']).status, 0);
      ccAdd(into, 'Bash(npm test:*)');
      assert.equal(run(into, ['update']).status, 0);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.ok(holders(into, 'Bash(npm test:*)').some((p) => p.startsWith('.engsys-kept')), `the rule is kept: ${u.out}`);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  for (const steps of [['cc', 'up', 'force'], ['cc', 'up', 'cc', 'force'], ['cc', 'pk', 'cc']]) {
    test(`review I2 (repro4): a pre-install original, then ${steps.join(' ')}: uninstall restores the original and keeps every rule`, () => {
      const into = project('project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n');
      const original = JSON.stringify({ env: { O: '1' }, permissions: { allow: ['Bash(orig)'] } }, null, 2) + '\n';
      try {
        fs.mkdirSync(path.join(into, '.claude'));
        fs.writeFileSync(path.join(into, LOCAL), original);
        assert.equal(run(into, ['install']).status, 0);
        let n = 0;
        for (const step of steps) {
          if (step === 'cc') ccAdd(into, `Bash(u${++n})`);
          else if (step === 'up') assert.equal(run(into, ['update']).status, 0);
          else if (step === 'force') assert.equal(run(into, ['update', '--force']).status, 0);
          else if (step === 'pk') {
            fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i428\nharness: claude\n');
            assert.equal(run(into, ['update']).status, 0);
          }
        }
        assert.equal(run(into, ['uninstall']).status, 0);
        assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original, 'the original is restored');
        for (let i = 1; i <= n; i++) assert.ok(holders(into, `Bash(u${i})`).some((p) => p.startsWith('.engsys-kept')), `u${i} is kept`);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('review Minor: a server the user approved in their own .mcp.json stays approved through update and uninstall', () => {
    const into = project('project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n');
    try {
      fs.writeFileSync(path.join(into, '.mcp.json'), JSON.stringify({ mcpServers: { 'my-server': { type: 'stdio', command: 'my-server-bin' } } }, null, 2) + '\n');
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.enabledMcpjsonServers.push('my-server'); });
      assert.equal(run(into, ['update']).status, 0);
      assert.ok(readJson(into, LOCAL).enabledMcpjsonServers.includes('my-server'), 'update keeps the approval');
      assert.ok(readJson(into, LOCAL).enabledMcpjsonServers.includes('xcodebuildmcp'));
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(readJson(into, LOCAL).enabledMcpjsonServers, ['my-server'], 'uninstall takes out only engsys\'s servers');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('review Minor: an approval for a server no longer in .mcp.json, or one engsys used to enable, is dropped', () => {
    const out = JSON.parse(render.renderSettingsLocal(ENGSYS_ROOT, { mcpServers: {} }, {},
      { enabledMcpjsonServers: ['gone', 'old-engsys', 'mine'] },
      { oldEngsys: ['old-engsys'], inMcpJson: ['old-engsys', 'mine'] }));
    assert.deepEqual(out.enabledMcpjsonServers, ['mine']);
  });

  // #429 review round 2.
  test('round 2 I1: a committed lock claiming a hash cannot cost a pre-install original its owned values', () => {
    const into = project();
    const original = JSON.stringify({ enabledMcpjsonServers: ['myserver'], crossSessionInbound: 'hold', permissions: { allow: ['Bash(orig)'] } }, null, 2) + '\n';
    try {
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify({
        managed: {}, generated: [LOCAL], generatedHashes: { [LOCAL]: '0' }, mcpServers: ['myserver'],
      }));
      fs.writeFileSync(path.join(into, LOCAL), original);
      fs.writeFileSync(path.join(into, '.mcp.json'), JSON.stringify({ mcpServers: { myserver: { command: 'true' } } }) + '\n');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! kept your edited \.claude\/settings\.local\.json at /);
      assert.equal(run(into, ['uninstall']).status, 0);
      const copies = holders(into, '"crossSessionInbound": "hold"');
      assert.ok(copies.some((p) => read(into, p) === original), `the original is kept whole: ${copies}`);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #536: the lock lists the file as engsys's, so it is never snapshotted as the project's original; untrusted,
  // it is kept as a copy before the write, and uninstall still leaves the user's own keys.
  test('round 2: with a lock that records no hash for the file (before #426), a merged file is not trusted: it is kept, not snapshotted', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      ccAdd(into, 'Bash(npm test:*)');
      const lp = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lp, 'utf8'));
      delete lock.generatedHashes[LOCAL];
      fs.writeFileSync(lp, JSON.stringify(lock, null, 2));
      // A messaging change adds crossSessionInbound: the new content differs, and drops nothing.
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i428\nharness: claude\nmessaging:\n  inbound: hold\n');
      const r = run(into, ['update']);
      assert.equal(r.status, 0, r.err);
      assert.ok(!readJson(into, '.claude/.engsys-backup/manifest.json').restore.includes(LOCAL), 'engsys\'s own file is never snapshotted (#536)');
      assert.match(r.out, /! kept your edited \.claude\/settings\.local\.json at /, 'without a recorded hash it is not trusted, so a copy is kept');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(readJson(into, LOCAL).permissions, { allow: ['Bash(npm test:*)'] });
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 2 I1: a dropped crossSessionInbound alone is enough to keep a copy', () => {
    const into = project();
    const original = JSON.stringify({ crossSessionInbound: 'hold', permissions: { allow: ['Bash(orig)'] } }, null, 2) + '\n';
    try {
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify({ managed: {}, generated: [LOCAL], generatedHashes: { [LOCAL]: '0' } }));
      fs.writeFileSync(path.join(into, LOCAL), original);
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.ok(!('crossSessionInbound' in readJson(into, LOCAL)), 'no messaging, so engsys drops it');
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/settings.local.json.1'), original, 'the original is kept whole');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 2 I1: when that copy cannot be written, the file is left as it is and the update fails', () => {
    const { runInstall } = require('./commands.js');
    const into = project();
    const original = JSON.stringify({ crossSessionInbound: 'hold', permissions: { allow: ['Bash(orig)'] } }, null, 2) + '\n';
    const realCopy = fs.copyFileSync;
    try {
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify({ managed: {}, generated: [LOCAL], generatedHashes: { [LOCAL]: '0' } }));
      fs.writeFileSync(path.join(into, LOCAL), original);
      fs.copyFileSync = function (src, dest, ...rest) {
        if (String(dest).includes(`${path.sep}kept${path.sep}`)) { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; }
        return realCopy.call(this, src, dest, ...rest);
      };
      assert.throws(() => runInstall({ engsysRoot: ENGSYS_ROOT, into, mode: 'update' }), /could not keep a copy of \.claude\/settings\.local\.json/);
      fs.copyFileSync = realCopy;
      assert.equal(read(into, LOCAL), original, 'not overwritten');
    } finally {
      fs.copyFileSync = realCopy;
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #429 review round 3.
  const restoreList = (into) => readJson(into, '.claude/.engsys-backup/manifest.json').restore;
  test('round 3 I1 (repro9): removing an approved server from .mcp.json never makes the merged file an original', () => {
    const into = project('project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n');
    try {
      assert.equal(run(into, ['install']).status, 0);
      const mcp = readJson(into, '.mcp.json');
      mcp.mcpServers.mine = { command: 'true' };
      fs.writeFileSync(path.join(into, '.mcp.json'), JSON.stringify(mcp, null, 2) + '\n');
      edit(into, (j) => { j.enabledMcpjsonServers.push('mine'); j.permissions = { allow: ['Bash(npm test:*)'] }; });
      assert.equal(run(into, ['update']).status, 0);
      delete mcp.mcpServers.mine;
      fs.writeFileSync(path.join(into, '.mcp.json'), JSON.stringify(mcp, null, 2) + '\n');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.match(u.out, /! kept your edited \.claude\/settings\.local\.json at \.claude\/\.engsys-backup\/kept\//);
      assert.ok(!restoreList(into).includes(LOCAL), 'not snapshotted as an original');
      ccAdd(into, 'Bash(make:*)');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(readJson(into, LOCAL), { permissions: { allow: ['Bash(npm test:*)', 'Bash(make:*)'] } }, 'option D\'s result, with no stale servers');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 3 I1: duplicate allow entries the merge collapses are kept as a copy, not snapshotted', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.permissions = { allow: ['Bash(x)', 'Bash(x)'] }; });
      const before = fs.readFileSync(path.join(into, LOCAL), 'utf8');
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/settings.local.json.1'), before);
      assert.ok(!restoreList(into).includes(LOCAL));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 3 I1: a malformed owned value is kept as a copy before update replaces it', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.enabledMcpjsonServers = 'oops'; j.permissions = { allow: ['Bash(x)'] }; });
      const before = fs.readFileSync(path.join(into, LOCAL), 'utf8');
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(read(into, '.claude/.engsys-backup/kept/.claude/settings.local.json.1'), before);
      assert.deepEqual(readJson(into, LOCAL).enabledMcpjsonServers, []);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 3 M1 (repro8): after the copy fails, the lock keeps the old servers, and a rerun ends with D\'s result', () => {
    const { runInstall } = require('./commands.js');
    const into = project('project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n');
    const realCopy = fs.copyFileSync;
    try {
      assert.equal(run(into, ['install']).status, 0);
      ccAdd(into, 'Bash(npm test:*)');
      const servers = readJson(into, '.claude/engsys.lock').mcpServers;
      assert.ok(servers.includes('xcodebuildmcp'));
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i428\nharness: claude\n');
      const before = fs.readFileSync(path.join(into, LOCAL), 'utf8');
      fs.copyFileSync = function (src, dest, ...rest) {
        if (String(dest).includes(`${path.sep}kept${path.sep}`)) { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; }
        return realCopy.call(this, src, dest, ...rest);
      };
      assert.throws(() => runInstall({ engsysRoot: ENGSYS_ROOT, into, mode: 'update' }), /could not keep a copy of \.claude\/settings\.local\.json/);
      fs.copyFileSync = realCopy;
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), before, 'the file is left');
      const lockServers = readJson(into, '.claude/engsys.lock').mcpServers;
      for (const s of servers) assert.ok(lockServers.includes(s), `the lock still names ${s}`);
      assert.equal(run(into, ['update']).status, 0);
      ccAdd(into, 'Bash(make:*)');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(readJson(into, LOCAL), { permissions: { allow: ['Bash(npm test:*)', 'Bash(make:*)'] } });
    } finally {
      fs.copyFileSync = realCopy;
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 3: adding a pack adds a server, which drops nothing, so no copy is kept', () => {
    const into = project();
    try {
      assert.equal(run(into, ['install']).status, 0);
      ccAdd(into, 'Bash(npm test:*)');
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n');
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.ok(readJson(into, LOCAL).enabledMcpjsonServers.includes('xcodebuildmcp'));
      assert.doesNotMatch(u.out, /kept your edited \.claude\/settings\.local\.json/);
      assert.ok(!fs.existsSync(path.join(into, '.claude', '.engsys-backup', 'kept')));
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #429 review round 4: the un-merge keeps a copy before it takes out a non-empty owned value.
  for (const mode of ['uninstall', 'update']) {
    test(`round 4 I1 (repro10, ${mode}): a user's own crossSessionInbound and server approval survive the un-merge as a copy`, () => {
      const into = project(mode === 'update' ? 'project:\n  name: i428\nharness: claude\nmessaging:\n  enabled: true\n' : 'project:\n  name: i428\nharness: claude\n');
      const original = JSON.stringify({ enabledMcpjsonServers: ['myserver'], crossSessionInbound: 'refuse', permissions: { allow: ['Bash(orig)'] } }, null, 2) + '\n';
      try {
        fs.mkdirSync(path.join(into, '.claude'));
        fs.writeFileSync(path.join(into, '.claude', 'engsys.lock'), JSON.stringify({ managed: {}, generated: [LOCAL], generatedHashes: { [LOCAL]: '0' }, mcpServers: [] }));
        fs.writeFileSync(path.join(into, LOCAL), original);
        fs.writeFileSync(path.join(into, '.mcp.json'), JSON.stringify({ mcpServers: { myserver: { command: 'true' } } }) + '\n');
        if (mode === 'update') assert.equal(run(into, ['update']).status, 0);
        const u = run(into, ['uninstall']);
        assert.equal(u.status, 0, u.err);
        const copy = JSON.parse(read(into, '.engsys-kept/.claude/settings.local.json.1'));
        assert.equal(copy.crossSessionInbound, 'refuse', 'the copy holds the original\'s owned values');
        assert.deepEqual(copy.enabledMcpjsonServers, ['myserver']);
        assert.deepEqual(readJson(into, LOCAL).permissions, { allow: ['Bash(orig)'] }, 'the live file is still D\'s result');
        assert.ok(!('crossSessionInbound' in readJson(into, LOCAL)));
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('round 4 I1: if that copy cannot be written, the file is left and uninstall holds the lock', () => {
    const into = project('project:\n  name: i428\nharness: claude\nmessaging:\n  inbound: hold\n');
    const realCopy = fs.copyFileSync;
    try {
      assert.equal(run(into, ['install']).status, 0);
      ccAdd(into, 'Bash(npm test:*)');
      const before = fs.readFileSync(path.join(into, LOCAL), 'utf8');
      fs.copyFileSync = function (src, dest, ...rest) {
        if (String(dest).includes(`${path.sep}.engsys-kept${path.sep}`)) { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; }
        return realCopy.call(this, src, dest, ...rest);
      };
      let message = '';
      try { runUninstall({ into }); } catch (err) { message = err.message; }
      fs.copyFileSync = realCopy;
      assert.match(message, /uninstall could not keep a copy of \.claude\/settings\.local\.json \(ENOSPC\), so it left/);
      assert.equal(message.split('.claude/settings.local.json').length - 1, 1, 'the path is listed once');
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), before, 'the file is left as it is');
      assert.ok(fs.existsSync(path.join(into, '.claude', 'engsys.lock')), 'the lock is held');
      assert.equal(run(into, ['uninstall']).status, 0);
      assert.deepEqual(readJson(into, LOCAL), { permissions: { allow: ['Bash(npm test:*)'] } }, 'the rerun gives D\'s result');
    } finally {
      fs.copyFileSync = realCopy;
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 4 I1: an owned value the un-merge keeps whole (the user\'s own approved server) needs no copy', () => {
    const into = project();
    try {
      fs.writeFileSync(path.join(into, '.mcp.json'), JSON.stringify({ mcpServers: { 'my-server': { command: 'true' } } }, null, 2) + '\n');
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.enabledMcpjsonServers.push('my-server'); });
      assert.equal(run(into, ['update']).status, 0);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.deepEqual(readJson(into, LOCAL), { enabledMcpjsonServers: ['my-server'] });
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), 'nothing owned was taken out, so no copy');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #429 review round 5: the restore path keeps a copy of an owned value the user changed.
  for (const upd of [false, true]) {
    test(`round 5 I1 (repro11${upd ? ', with an update' : ''}): a crossSessionInbound the user changed is kept as a copy before the original is restored`, () => {
      const into = project('project:\n  name: i428\nharness: claude\nmessaging:\n  enabled: true\n');
      const original = '{"permissions":{"allow":["Bash(orig)"]}}\n';
      try {
        fs.mkdirSync(path.join(into, '.claude'));
        fs.writeFileSync(path.join(into, LOCAL), original);
        assert.equal(run(into, ['install']).status, 0);
        assert.equal(readJson(into, LOCAL).crossSessionInbound, 'accept');
        edit(into, (j) => { j.crossSessionInbound = 'refuse'; });
        if (upd) assert.equal(run(into, ['update']).status, 0);
        const u = run(into, ['uninstall']);
        assert.equal(u.status, 0, u.err);
        assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original, 'the original is restored');
        assert.equal(JSON.parse(read(into, '.engsys-kept/.claude/settings.local.json.1')).crossSessionInbound, 'refuse', 'the user\'s value is kept');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('round 5 I1: an honest uninstall over a pre-install original, with messaging and a pack, keeps no copy', () => {
    const into = project('project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\nmessaging:\n  enabled: true\n');
    const original = '{"permissions":{"allow":["Bash(orig)"]}}\n';
    try {
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, LOCAL), original);
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(run(into, ['update']).status, 0);
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original);
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), 'exactly engsys\'s own values, so no copy');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #429 review round 6: an owned value the original already held comes back with the restore, so it
  // needs no copy (repro13's matrix, with the ios pack so engsys's servers are present too).
  for (const orig of ['servers-mine', 'inbound-hold']) {
    for (const msg of ['none', 'default', 'refuse']) {
      for (const upd of [false, true]) {
        test(`round 6 M1: an original with ${orig === 'servers-mine' ? 'a server approval' : 'crossSessionInbound "hold"'}, messaging ${msg}${upd ? ', with an update' : ''}: an honest uninstall restores it and keeps no copy`, () => {
          let cfg = 'project:\n  name: i428\nharness: claude\nstack:\n  platform: [ios]\n';
          if (msg === 'default') cfg += 'messaging:\n  enabled: true\n';
          if (msg === 'refuse') cfg += 'messaging:\n  enabled: true\n  inbound: refuse\n';
          const into = project(cfg);
          const original = orig === 'servers-mine'
            ? '{"enabledMcpjsonServers":["mine"]}\n'
            : '{"crossSessionInbound":"hold","permissions":{"allow":["Bash(orig)"]}}\n';
          try {
            fs.mkdirSync(path.join(into, '.claude'));
            fs.writeFileSync(path.join(into, LOCAL), original);
            if (orig === 'servers-mine') fs.writeFileSync(path.join(into, '.mcp.json'), '{"mcpServers":{"mine":{"command":"true"}}}\n');
            assert.equal(run(into, ['install']).status, 0);
            if (upd) assert.equal(run(into, ['update']).status, 0);
            const u = run(into, ['uninstall']);
            assert.equal(u.status, 0, u.err);
            assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original, 'restored exactly');
            assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), `no copy: ${u.out}`);
          } finally {
            fs.rmSync(into, { recursive: true, force: true });
          }
        });
      }
    }
  }

  // #429 review round 7 (S3): the merge adopts the user's crossSessionInbound when the config has no
  // explicit inbound, so after an update the lock's hash covers a value the user set. The original
  // holding a different value does not make the user's value engsys's.
  test('round 7 S3: an original with "hold", the user sets "refuse", update, uninstall: "refuse" is kept as a copy and the original restored', () => {
    const into = project('project:\n  name: i428\nharness: claude\nmessaging:\n  enabled: true\n');
    const original = '{"crossSessionInbound":"hold"}\n';
    try {
      fs.mkdirSync(path.join(into, '.claude'));
      fs.writeFileSync(path.join(into, LOCAL), original);
      assert.equal(run(into, ['install']).status, 0);
      assert.equal(readJson(into, LOCAL).crossSessionInbound, 'hold');
      edit(into, (j) => { j.crossSessionInbound = 'refuse'; });
      assert.equal(run(into, ['update']).status, 0);
      assert.equal(readJson(into, LOCAL).crossSessionInbound, 'refuse', 'the merge adopts the user\'s value');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original, 'the original is restored exactly');
      assert.deepEqual(holders(into, '"crossSessionInbound": "refuse"'), ['.engsys-kept/.claude/settings.local.json.1'], 'the user\'s value is kept');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #429 review round 7: enabledMcpjsonServers is compared as a set. The merge sorts it, so an original
  // in grant order is not a change.
  const unsortedProject = () => {
    const into = project();
    fs.mkdirSync(path.join(into, '.claude'));
    fs.writeFileSync(path.join(into, '.mcp.json'), '{"mcpServers":{"zeta":{"command":"true"},"alpha":{"command":"true"},"beta":{"command":"true"}}}\n');
    return into;
  };
  for (const upd of [false, true]) {
    test(`round 7: an original with unsorted enabledMcpjsonServers, no edits${upd ? ', with an update' : ''}: uninstall restores it exactly and keeps no copy`, () => {
      const into = unsortedProject();
      const original = '{"enabledMcpjsonServers":["zeta","alpha"]}\n';
      try {
        fs.writeFileSync(path.join(into, LOCAL), original);
        assert.equal(run(into, ['install']).status, 0);
        assert.deepEqual(readJson(into, LOCAL).enabledMcpjsonServers, ['alpha', 'zeta'], 'the merge sorts the list');
        if (upd) assert.equal(run(into, ['update']).status, 0);
        const u = run(into, ['uninstall']);
        assert.equal(u.status, 0, u.err);
        assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original, 'restored exactly, in the original\'s order');
        assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), `no copy: ${u.out}`);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('round 7: the file rewritten in another layout after install, nothing else changed: uninstall keeps no copy', () => {
    const into = unsortedProject();
    const original = '{"enabledMcpjsonServers":["zeta","alpha"]}\n';
    try {
      fs.writeFileSync(path.join(into, LOCAL), original);
      assert.equal(run(into, ['install']).status, 0);
      // The lock's hash no longer vouches, so the owned values are compared with the original's.
      fs.writeFileSync(path.join(into, LOCAL), JSON.stringify(readJson(into, LOCAL)) + '\n');
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original, 'restored exactly');
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), `no copy: ${u.out}`);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 7: an approval Claude Code appends after install, in grant order, is not a drop: update keeps no copy', () => {
    const into = unsortedProject();
    try {
      fs.writeFileSync(path.join(into, LOCAL), '{"enabledMcpjsonServers":["zeta","alpha"]}\n');
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.enabledMcpjsonServers.push('beta'); });
      const u = run(into, ['update']);
      assert.equal(u.status, 0, u.err);
      assert.deepEqual(readJson(into, LOCAL).enabledMcpjsonServers, ['alpha', 'beta', 'zeta']);
      assert.ok(!fs.existsSync(path.join(into, '.engsys-kept')), `no copy: ${u.out}`);
      assert.deepEqual(holders(into, '"beta"').filter((p) => p.includes('settings.local')), [LOCAL], 'no copy of the file anywhere');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('round 7 guard: an unsorted original where the user revoked an approval still gets a copy', () => {
    const into = unsortedProject();
    const original = '{"enabledMcpjsonServers":["zeta","alpha"]}\n';
    try {
      fs.writeFileSync(path.join(into, LOCAL), original);
      assert.equal(run(into, ['install']).status, 0);
      edit(into, (j) => { j.enabledMcpjsonServers = j.enabledMcpjsonServers.filter((n) => n !== 'alpha'); });
      const u = run(into, ['uninstall']);
      assert.equal(u.status, 0, u.err);
      assert.equal(fs.readFileSync(path.join(into, LOCAL), 'utf8'), original, 'the original is restored exactly');
      assert.deepEqual(JSON.parse(read(into, '.engsys-kept/.claude/settings.local.json.1')).enabledMcpjsonServers, ['zeta'], 'the user\'s revocation is kept');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

// #536: a command after the first install never snapshots engsys's own files as the project's originals,
// and never replaces, refills or drops a snapshot it already holds. Uninstall then removes what engsys
// created and restores only what the project had before engsys.
describe('#536: the first rollback snapshot stays the only one', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sha = (t) => createHash('sha256').update(t).digest('hex');
  const run = (into, args) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), ...args, '--into', into], { encoding: 'utf8', stdio: 'pipe' }), err: '' };
    } catch (e) {
      return { status: e.status, out: String(e.stdout), err: String(e.stderr) };
    }
  };
  const ok = (into, args) => { const r = run(into, args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.err}${r.out}`); return r; };
  const read = (into, rel) => fs.readFileSync(path.join(into, rel), 'utf8');
  const there = (into, rel) => fs.existsSync(path.join(into, rel));
  const manifest = (into, dir = '.claude/.engsys-backup') => JSON.parse(read(into, `${dir}/manifest.json`));
  const MDS = ['CLAUDE.md', 'GEMINI.md', 'AGENTS.md'];
  const START = '<!-- ENGSYS:PROJECT-FACTS:START -->';
  // What /naturalize does: fill the PROJECT-FACTS region of each rendered file that holds one. Since
  // #527 a harness: all install keeps the region in CLAUDE.md and AGENTS.md; GEMINI.md is a pointer.
  const naturalize = (into, fact) => {
    const filled = MDS.filter((f) => read(into, f).includes(START));
    assert.deepEqual(filled, ['CLAUDE.md', 'AGENTS.md'], 'harness: all puts PROJECT-FACTS in CLAUDE.md and AGENTS.md');
    for (const f of filled) fs.writeFileSync(path.join(into, f), read(into, f).replace(START, `${START}\n${fact}`));
    return filled;
  };
  // The issue's steps: install init, harness: all (minus the example's providers: block, which
  // enable-providers refuses to merge into), install, naturalize, enable-providers codex,anthropic.
  const issueSteps = (into) => {
    ok(into, ['init']);
    const cfg = read(into, 'engsys.config.yaml').replace(/^harness: claude$/m, 'harness: all').replace(/^providers:[\s\S]*?(?=^[a-z])/m, '');
    assert.match(cfg, /^harness: all$/m);
    assert.doesNotMatch(cfg, /^providers:/m);
    fs.writeFileSync(path.join(into, 'engsys.config.yaml'), cfg);
    ok(into, ['install']);
    naturalize(into, 'FACT-536-A: widgets ship on Tuesdays.');
    return ok(into, ['enable-providers', 'codex,anthropic']);
  };
  // Every file under the project whose content includes `needle`.
  const holders = (into, needle) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && fs.readFileSync(p, 'utf8').includes(needle)) out.push(path.relative(into, p));
      }
    };
    walk(into);
    return out.sort();
  };

  test('the issue: a repo with no CLAUDE.md, GEMINI.md or AGENTS.md: nothing is snapshotted, and uninstall removes them', () => {
    const into = fs.realpathSync(mktmp('i536-none-'));
    try {
      const e = issueSteps(into);
      assert.doesNotMatch(e.out, /pre-existing file\(s\) snapshotted/, e.out);
      const m = manifest(into);
      assert.deepEqual(m.restore, [], 'engsys output and the init config are never snapshotted as originals');
      for (const f of [...MDS, 'engsys.config.yaml']) assert.ok(!there(into, `.claude/.engsys-backup/files/${f}`), `no rollback copy of ${f}`);
      assert.deepEqual(m.kept.map((k) => k.path).sort(), ['AGENTS.md', 'CLAUDE.md'], 'the naturalized files are kept as copies instead');
      // Later commands: an edit outside the region (which a re-render replaces), update, and a re-run
      // of install. Still no snapshot: the edit is kept as a copy.
      fs.appendFileSync(path.join(into, 'CLAUDE.md'), '\nNOTE-536-B: a line outside the region.\n');
      const up = ok(into, ['update']);
      assert.match(up.out, /! kept your edited CLAUDE\.md at /);
      ok(into, ['install']);
      assert.deepEqual(manifest(into).restore, []);
      const cfg = read(into, 'engsys.config.yaml');
      const u = ok(into, ['uninstall']);
      assert.match(u.out, /restored 0 original\(s\)/);
      for (const f of MDS) assert.ok(!there(into, f), `uninstall removed ${f}, which engsys created`);
      assert.ok(!there(into, '.claude') && !there(into, '.agents'), 'no engsys bookkeeping is left');
      assert.equal(read(into, 'engsys.config.yaml'), cfg, 'the config is left as it is, not put back to an earlier state');
      assert.ok(holders(into, 'FACT-536-A').some((p) => p.startsWith('.engsys-kept/CLAUDE.md.')), 'the copy kept at enable-providers outlives uninstall');
      assert.ok(holders(into, 'NOTE-536-B').some((p) => p.startsWith('.engsys-kept/CLAUDE.md.')), 'and so does the one kept at update');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a repo with its own CLAUDE.md: only that file is snapshotted, once, and uninstall restores it exactly', () => {
    const into = fs.realpathSync(mktmp('i536-own-'));
    const ORIGINAL = '# our own notes\nRun make check before pushing.\n';
    try {
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), ORIGINAL);
      issueSteps(into);
      assert.deepEqual(manifest(into).restore, ['CLAUDE.md']);
      assert.equal(read(into, '.claude/.engsys-backup/files/CLAUDE.md'), ORIGINAL, 'the first snapshot is the original');
      naturalize(into, 'FACT-536-C: a later edit.');
      ok(into, ['update']);
      ok(into, ['install']);
      assert.deepEqual(manifest(into).restore, ['CLAUDE.md'], 'later commands add no entry and drop none');
      assert.equal(read(into, '.claude/.engsys-backup/files/CLAUDE.md'), ORIGINAL, 'and never replace the first snapshot');
      const u = ok(into, ['uninstall']);
      assert.match(u.out, /restored 1 original\(s\)/);
      assert.equal(read(into, 'CLAUDE.md'), ORIGINAL);
      for (const f of ['GEMINI.md', 'AGENTS.md']) assert.ok(!there(into, f), `uninstall removed ${f}`);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a file the repo had before engsys, overwritten for the first time by a later update, is snapshotted then', () => {
    const into = fs.realpathSync(mktmp('i536-later-'));
    const OWN = '# our gemini notes\n';
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: claude\n');
      fs.writeFileSync(path.join(into, 'GEMINI.md'), OWN);
      ok(into, ['install']);
      assert.deepEqual(manifest(into).restore, []);
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: all\n');
      ok(into, ['update']);
      assert.ok(manifest(into).restore.includes('GEMINI.md'));
      assert.equal(read(into, '.claude/.engsys-backup/files/GEMINI.md'), OWN);
      ok(into, ['uninstall']);
      assert.equal(read(into, 'GEMINI.md'), OWN);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a lock entry planted for a file engsys never wrote turns its snapshot into a kept copy at most: nothing is lost', () => {
    const into = fs.realpathSync(mktmp('i536-planted-'));
    const OWN = '# our gemini notes, never written by engsys\n';
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: claude\n');
      fs.writeFileSync(path.join(into, 'GEMINI.md'), OWN);
      ok(into, ['install']);
      const lp = path.join(into, '.claude', 'engsys.lock');
      const lock = JSON.parse(fs.readFileSync(lp, 'utf8'));
      lock.generated.push('GEMINI.md');
      lock.generatedHashes['GEMINI.md'] = sha('what engsys never wrote');
      fs.writeFileSync(lp, JSON.stringify(lock, null, 2));
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: all\n');
      const u = ok(into, ['update']);
      assert.match(u.out, /! kept your edited GEMINI\.md at \.claude\/\.engsys-backup\/kept\/GEMINI\.md\.1/);
      assert.equal(read(into, '.claude/.engsys-backup/kept/GEMINI.md.1'), OWN);
      ok(into, ['uninstall']);
      assert.deepEqual(holders(into, 'never written by engsys'), ['.engsys-kept/GEMINI.md.1'], 'the content is kept');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a restore entry whose rollback copy is gone is never refilled with later content, nor dropped', () => {
    const into = fs.realpathSync(mktmp('i536-gone-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: claude\n');
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# own\n');
      ok(into, ['install']);
      fs.rmSync(path.join(into, '.claude/.engsys-backup/files/CLAUDE.md'));
      fs.appendFileSync(path.join(into, 'CLAUDE.md'), '\nNOTE-536-D\n');
      const u = ok(into, ['update']);
      assert.match(u.out, /! kept your edited CLAUDE\.md at /);
      assert.deepEqual(manifest(into).restore, ['CLAUDE.md'], 'the entry stays');
      assert.ok(!there(into, '.claude/.engsys-backup/files/CLAUDE.md'), 'engsys output is not put in its place');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a hand-written config is snapshotted once; an entry for it in the other backup is the one kept', () => {
    const into = fs.realpathSync(mktmp('i536-cfg-'));
    const HAND = 'project:\n  name: i536\nharness: claude\n';
    const FIRST = 'project:\n  name: i536-first\nharness: claude\n';
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), HAND);
      ok(into, ['install']);
      // A snapshot of the config already in .agents/.engsys-backup (as a harness switch leaves it),
      // with .claude/.engsys-backup the newer, so the active, backup.
      const agy = path.join(into, '.agents', '.engsys-backup');
      fs.mkdirSync(path.join(agy, 'files'), { recursive: true });
      fs.writeFileSync(path.join(agy, 'files', 'engsys.config.yaml'), FIRST);
      fs.writeFileSync(path.join(agy, 'manifest.json'), JSON.stringify({ engsysVersion: 'x', createdAt: 'x', restore: ['engsys.config.yaml'] }));
      const later = new Date(Date.now() + 60000);
      fs.utimesSync(path.join(into, '.claude/.engsys-backup/manifest.json'), later, later);
      ok(into, ['enable-providers', 'codex']);
      assert.deepEqual(manifest(into).restore, ['engsys.config.yaml'], 'one entry');
      assert.equal(read(into, '.claude/.engsys-backup/files/engsys.config.yaml'), FIRST, 'the first snapshot, not the config enable-providers found');
      ok(into, ['uninstall']);
      assert.equal(read(into, 'engsys.config.yaml'), FIRST);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('a hand-written config with no snapshot yet is snapshotted by enable-providers and restored by uninstall', () => {
    const into = fs.realpathSync(mktmp('i536-cfg2-'));
    const HAND = 'project:\n  name: i536\nharness: claude\n';
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), HAND);
      ok(into, ['install']);
      ok(into, ['enable-providers', 'codex']);
      assert.deepEqual(manifest(into).restore, ['engsys.config.yaml']);
      assert.equal(read(into, '.claude/.engsys-backup/files/engsys.config.yaml'), HAND);
      ok(into, ['uninstall']);
      assert.equal(read(into, 'engsys.config.yaml'), HAND);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // The template config skips the snapshot, never the guards: a refusal still comes before the append.
  for (const [label, plant] of [
    ['the .claude backup manifest', (into, outside) => {
      fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ restore: [] }));
      fs.rmSync(path.join(into, '.claude/.engsys-backup/manifest.json'));
      fs.symlinkSync(path.join(outside, 'manifest.json'), path.join(into, '.claude/.engsys-backup/manifest.json'));
    }],
    ['the .claude backup directory', (into, outside) => {
      fs.rmSync(path.join(into, '.claude/.engsys-backup'), { recursive: true });
      fs.symlinkSync(outside, path.join(into, '.claude/.engsys-backup'));
    }],
    ['the .agents backup directory', (into, outside) => {
      fs.mkdirSync(path.join(into, '.agents'), { recursive: true });
      fs.symlinkSync(outside, path.join(into, '.agents/.engsys-backup'));
    }],
  ]) {
    test(`an init config with ${label} as a symlink out of the project: enable-providers refuses before touching anything`, () => {
      const parent = fs.realpathSync(mktmp('i536-link-'));
      const into = path.join(parent, 'proj');
      const outside = path.join(parent, 'outside');
      fs.mkdirSync(into);
      fs.mkdirSync(outside);
      try {
        ok(into, ['init']);
        const cfg = read(into, 'engsys.config.yaml').replace(/^providers:[\s\S]*?(?=^[a-z])/m, '');
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), cfg);
        ok(into, ['install']);
        plant(into, outside);
        const before = fs.readdirSync(outside).map((f) => [f, fs.readFileSync(path.join(outside, f), 'utf8')]);
        const r = run(into, ['enable-providers', 'codex']);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.err, /symlink/);
        assert.equal(read(into, 'engsys.config.yaml'), cfg, 'the config is untouched');
        assert.deepEqual(fs.readdirSync(outside).map((f) => [f, fs.readFileSync(path.join(outside, f), 'utf8')]), before, 'nothing written outside');
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  }

  test('a manifest edited to point outside the project, or at engsys output, moves nothing in or out', () => {
    const parent = fs.realpathSync(mktmp('i536-out-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(into);
    fs.mkdirSync(outside);
    try {
      fs.writeFileSync(path.join(outside, 'victim.txt'), 'outside\n');
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: claude\n');
      ok(into, ['install']);
      const mp = path.join(into, '.claude/.engsys-backup/manifest.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      // Entries naming paths outside, and a rollback copy for CLAUDE.md (which engsys created) with no entry.
      m.restore.push('../outside/victim.txt', path.join(outside, 'victim.txt'));
      m.links = { 'CLAUDE.md': { target: '../outside/victim.txt', landing: '../outside/victim.txt', created: true } };
      fs.writeFileSync(mp, JSON.stringify(m));
      fs.mkdirSync(path.join(into, '.claude/.engsys-backup/files'), { recursive: true });
      fs.writeFileSync(path.join(into, '.claude/.engsys-backup/files/CLAUDE.md'), '# planted\n');
      fs.appendFileSync(path.join(into, 'CLAUDE.md'), '\nNOTE-536-E\n');
      const up = ok(into, ['update']);
      assert.ok(!JSON.parse(fs.readFileSync(mp, 'utf8')).restore.includes('CLAUDE.md'), 'the planted copy gets no entry');
      assert.match(up.out, /! kept your edited CLAUDE\.md at /);
      ok(into, ['uninstall']);
      assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'outside\n', 'the outside file is untouched');
      assert.deepEqual(fs.readdirSync(outside), ['victim.txt'], 'nothing written outside');
      assert.ok(!there(into, 'CLAUDE.md'), 'CLAUDE.md is removed, not restored from the planted copy');
      assert.deepEqual(holders(into, 'NOTE-536-E'), ['.engsys-kept/CLAUDE.md.1'], 'the edit is kept');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // The follow-up warning for a bad snapshot a version before 2.4.2 left behind: warn only.
  const plantBad = (into, backupRel, rel) => {
    const mp = path.join(into, backupRel, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    m.restore.push(rel);
    fs.writeFileSync(mp, JSON.stringify(m));
    fs.mkdirSync(path.join(into, backupRel, 'files'), { recursive: true });
    fs.writeFileSync(path.join(into, backupRel, 'files', rel), read(into, rel));
  };
  const SUSPECT = /! the rollback copy (\S+) holds engsys's PROJECT-FACTS fence, so it looks like engsys output snapshotted by a bug before 2\.4\.2 \(#536\)/;
  for (const [harness, backupRel, rel] of [['claude', '.claude/.engsys-backup', 'CLAUDE.md'], ['antigravity', '.agents/.engsys-backup', 'GEMINI.md']]) {
    test(`a bad ${rel} entry in ${backupRel} is warned about on update and before uninstall restores it, and nothing else changes`, () => {
      const into = fs.realpathSync(mktmp('i536-warn-'));
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i536\nharness: ${harness}\n`);
        ok(into, ['install']);
        plantBad(into, backupRel, rel);
        const bad = read(into, `${backupRel}/files/${rel}`);
        const up = ok(into, ['update']);
        assert.equal((SUSPECT.exec(up.out) || [])[1], `${backupRel}/files/${rel}`, up.out);
        assert.ok(up.out.includes(`remove "${rel}" from restore in ${backupRel}/manifest.json and delete ${backupRel}/files/${rel}`), up.out);
        assert.ok(manifest(into, backupRel).restore.includes(rel), 'the entry stays');
        assert.equal(read(into, `${backupRel}/files/${rel}`), bad, 'the copy stays');
        const u = ok(into, ['uninstall']);
        const at = u.out.search(SUSPECT);
        assert.ok(at !== -1, u.out);
        assert.ok(at < u.out.indexOf('removed '), 'the warning prints before the run\'s summary');
        assert.ok(u.out.includes(`This uninstall is restoring it now. If the repo had no ${rel} before engsys, delete the restored ${rel} afterwards.`), u.out);
        assert.ok(!u.out.includes('and uninstall would restore it'), 'the advice is for after this uninstall');
        assert.equal(read(into, rel), bad, 'the restore still happens');
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('no warning for a true original, nor for a rollback copy that is a symlink (refused as before)', () => {
    const parent = fs.realpathSync(mktmp('i536-nowarn-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(into);
    fs.mkdirSync(outside);
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: all\n');
      fs.writeFileSync(path.join(into, 'CLAUDE.md'), '# our own notes\n');
      ok(into, ['install']);
      // GEMINI.md's entry points at a copy that is a symlink out of the project, to content with the fence.
      fs.writeFileSync(path.join(outside, 'gemini'), read(into, 'GEMINI.md'));
      const mp = path.join(into, '.claude/.engsys-backup/manifest.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      m.restore.push('GEMINI.md');
      fs.writeFileSync(mp, JSON.stringify(m));
      fs.symlinkSync(path.join(outside, 'gemini'), path.join(into, '.claude/.engsys-backup/files/GEMINI.md'));
      const up = ok(into, ['update']);
      assert.doesNotMatch(up.out, /#536/, up.out);
      const u = ok(into, ['uninstall']);
      assert.doesNotMatch(u.out, /#536/, u.out);
      assert.match(u.out, /! did not restore GEMINI\.md: did not read /);
      assert.equal(read(into, 'CLAUDE.md'), '# our own notes\n');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('uninstall --dry-run gives the advice for before the real uninstall', () => {
    const into = fs.realpathSync(mktmp('i536-warn-dry-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: claude\n');
      ok(into, ['install']);
      plantBad(into, '.claude/.engsys-backup', 'CLAUDE.md');
      const d = ok(into, ['uninstall', '--dry-run']);
      assert.ok(d.out.includes('and uninstall would restore it. If the repo had no CLAUDE.md before engsys, remove "CLAUDE.md" from restore in .claude/.engsys-backup/manifest.json'), d.out);
      assert.ok(!d.out.includes('This uninstall is restoring it now'), d.out);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #536 review (2a): a copy that is a symlink inside the project is not read either, though readRefusal
  // allows it and safeManagedPath checks only the parents: isPlainFile and O_NOFOLLOW are what stop it.
  test('no warning for a rollback copy that is a symlink inside the project to content with the fence', () => {
    const into = fs.realpathSync(mktmp('i536-inlink-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: claude\n');
      ok(into, ['install']);
      fs.writeFileSync(path.join(into, 'fenced.md'), read(into, 'CLAUDE.md'));
      const mp = path.join(into, '.claude/.engsys-backup/manifest.json');
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      m.restore.push('CLAUDE.md');
      fs.writeFileSync(mp, JSON.stringify(m));
      fs.mkdirSync(path.join(into, '.claude/.engsys-backup/files'), { recursive: true });
      fs.symlinkSync(path.join(into, 'fenced.md'), path.join(into, '.claude/.engsys-backup/files/CLAUDE.md'));
      const up = ok(into, ['update']);
      assert.doesNotMatch(up.out, /#536/, up.out);
      const d = ok(into, ['uninstall', '--dry-run']);
      assert.doesNotMatch(d.out, /#536/, d.out);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #536 review (2b): before the merge a dry run finds the snapshot in the other backup, so it reports
  // what the real run does (here: nothing to keep, since the file is back to its original).
  test('a dry run compares with a snapshot held only in the other backup', () => {
    const into = fs.realpathSync(mktmp('i536-dryother-'));
    const OWN = '# our gemini notes\n';
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: antigravity\n');
      fs.writeFileSync(path.join(into, 'GEMINI.md'), OWN);
      ok(into, ['install']);
      assert.equal(read(into, '.agents/.engsys-backup/files/GEMINI.md'), OWN);
      fs.writeFileSync(path.join(into, 'GEMINI.md'), OWN); // the user puts the original back by hand
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: all\n');
      const d = ok(into, ['update', '--dry-run']);
      assert.ok(!there(into, '.claude/.engsys-backup/files/GEMINI.md'), 'the dry run merged nothing');
      assert.doesNotMatch(d.out, /kept your edited GEMINI\.md/, d.out);
      const u = ok(into, ['update']);
      assert.doesNotMatch(u.out, /kept your edited GEMINI\.md/, u.out);
      assert.equal(read(into, '.claude/.engsys-backup/files/GEMINI.md'), OWN, 'the real run merged the original');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #536 review (1): a landing engsys created through the project's own dangling link is engsys output.
  test('a file engsys created through the project\'s dangling CLAUDE.md link, then edited, is kept, not snapshotted', () => {
    const into = fs.realpathSync(mktmp('i536-link-created-'));
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i536\nharness: claude\n');
      fs.symlinkSync('NOTES.md', path.join(into, 'CLAUDE.md'));
      ok(into, ['install']);
      assert.ok(read(into, 'NOTES.md').includes(START), 'engsys wrote NOTES.md through the link');
      assert.equal(manifest(into).links['CLAUDE.md'].created, true);
      fs.appendFileSync(path.join(into, 'NOTES.md'), '\nNOTE-536-L: outside the region\n');
      const up = ok(into, ['update']);
      assert.match(up.out, /! kept your edited NOTES\.md at \.claude\/\.engsys-backup\/kept\/NOTES\.md\.1/, up.out);
      assert.deepEqual(manifest(into).restore, [], 'no restore entry for engsys output');
      assert.ok(!there(into, '.claude/.engsys-backup/files/NOTES.md'));
      ok(into, ['uninstall']);
      assert.ok(!fs.existsSync(path.join(into, 'NOTES.md')), 'NOTES.md, which engsys created, is removed');
      assert.equal(fs.readlinkSync(path.join(into, 'CLAUDE.md')), 'NOTES.md', 'the project\'s link is put back');
      assert.deepEqual(holders(into, 'NOTE-536-L'), ['.engsys-kept/NOTES.md.1'], 'the edit is kept');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  // #536 review (4): enable-providers reads the other backup's manifest only from inside the project.
  test('enable-providers refuses an .agents backup manifest that links out of the project', () => {
    const parent = fs.realpathSync(mktmp('i536-othermf-'));
    const into = path.join(parent, 'proj');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(into);
    fs.mkdirSync(outside);
    const HAND = 'project:\n  name: i536\nharness: claude\n';
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), HAND);
      ok(into, ['install']);
      fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ restore: ['engsys.config.yaml'] }));
      fs.mkdirSync(path.join(into, '.agents/.engsys-backup'), { recursive: true });
      fs.symlinkSync(path.join(outside, 'manifest.json'), path.join(into, '.agents/.engsys-backup/manifest.json'));
      const later = new Date(Date.now() + 60000);
      fs.utimesSync(path.join(into, '.claude/.engsys-backup/manifest.json'), later, later);
      const r = run(into, ['enable-providers', 'codex']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.err, /refusing to read \.agents\/\.engsys-backup\/manifest\.json: .* is a symlink to .*outside the project/);
      assert.equal(read(into, 'engsys.config.yaml'), HAND, 'the config is untouched');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

// engsys#534: `harness:` takes a YAML list, as DEPLOY.md documents, beside the one-name forms.
describe('#534: a harness list such as [claude, antigravity]', () => {
  const ENGSYS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { normalizeHarnesses, normalizeHarness } = require('./render.js');
  const { runInstall } = require('./commands.js');

  test('a list selects those harnesses, in a fixed order, once each', () => {
    assert.deepEqual(normalizeHarnesses(['claude', 'antigravity']), ['claude', 'antigravity']);
    assert.deepEqual(normalizeHarnesses(['antigravity', 'claude', 'Claude ', 'agy']), ['claude', 'antigravity']);
    assert.deepEqual(normalizeHarnesses(['copilot']), ['copilot']);
    assert.equal(normalizeHarness(['antigravity', 'claude']), '[claude, antigravity]');
    assert.equal(normalizeHarness(['agy']), 'antigravity');
  });

  test('a list that names all, or names all three, is all', () => {
    assert.deepEqual(normalizeHarnesses(['claude', 'all']), ['claude', 'copilot', 'antigravity']);
    assert.equal(normalizeHarness(['all']), 'all');
    assert.equal(normalizeHarness(['antigravity', 'copilot', 'claude']), 'all');
  });

  test('the one-name forms are unchanged', () => {
    for (const [raw, want] of [[undefined, ['claude']], ['claude', ['claude']], ['agy', ['antigravity']], ['all', ['claude', 'copilot', 'antigravity']], [' Copilot ', ['copilot']]]) {
      assert.deepEqual(normalizeHarnesses(raw), want, String(raw));
    }
    assert.throws(() => normalizeHarnesses('cursor'), /unknown harness 'cursor' — must be one of: claude, copilot, antigravity, all/);
  });

  test('a comma list, as --harness passes it, is the same list', () => {
    assert.deepEqual(normalizeHarnesses('antigravity,claude'), ['claude', 'antigravity']);
    assert.deepEqual(normalizeHarnesses(' claude , agy '), ['claude', 'antigravity']);
    assert.deepEqual(normalizeHarnesses('claude,all'), ['claude', 'copilot', 'antigravity']);
    assert.throws(() => normalizeHarnesses('claude,'), /harness list entry 2 \(""\) is not a harness name/);
    assert.throws(() => normalizeHarnesses('claude,cursor'), /unknown harness 'cursor' in the harness list/);
  });

  test('a value that is not a name is refused, not read as claude', () => {
    for (const raw of [0, false, null, '', '  ', 1, true, {}, { claude: true }]) {
      assert.throws(() => normalizeHarnesses(raw), /is not a harness name — must be one of: claude, copilot, antigravity, all, or a list of them/, JSON.stringify(raw));
    }
    assert.deepEqual(normalizeHarnesses(undefined), ['claude'], 'no harness: at all is claude');
  });

  for (const [what, yaml] of [['0', 'harness: 0'], ['false', 'harness: false'], ['an empty value', 'harness:']]) {
    test(`install refuses harness: ${what} before writing anything`, () => {
      const into = mktmp('i534-scalar-');
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i534\n${yaml}\n`);
        assert.throws(() => runInstall({ engsysRoot: ENGSYS_ROOT, into, mode: 'install' }), /is not a harness name/);
        assert.deepEqual(fs.readdirSync(into), ['engsys.config.yaml']);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('the CLI takes --harness claude,antigravity', () => {
    const into = mktmp('i534-cli-');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i534\nissue_tracker: github\n');
      const out = execFileSync(process.execPath, [path.join(ENGSYS_ROOT, 'install'), 'install', '--into', into, '--harness', 'claude,antigravity'], { encoding: 'utf8', stdio: 'pipe' });
      assert.match(out, /harness: +\[claude, antigravity\] \(claude, antigravity\)/);
      for (const rel of ['CLAUDE.md', 'GEMINI.md', '.agents/hooks.json', '.claude/settings.json']) assert.ok(fs.existsSync(path.join(into, rel)), rel);
      assert.ok(!fs.existsSync(path.join(into, '.github')), 'no Copilot files');
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });

  test('an empty list, an unknown entry and an entry that is not a name are refused, each with its own message', () => {
    assert.throws(() => normalizeHarnesses([]), /the harness list is empty — name at least one of: claude, copilot, antigravity, all/);
    assert.throws(() => normalizeHarnesses(['claude', 'cursor']), /unknown harness 'cursor' in the harness list — must be one of/);
    assert.throws(() => normalizeHarnesses(['claude', 3]), /harness list entry 2 \(3\) is not a harness name/);
    assert.throws(() => normalizeHarnesses(['claude', ['antigravity']]), /harness list entry 2 \(\["antigravity"\]\) is not a harness name/);
    assert.throws(() => normalizeHarnesses(['  ']), /harness list entry 1 \("  "\) is not a harness name/);
  });

  for (const [form, yaml] of [['flow', 'harness: [claude, antigravity]'], ['block', 'harness:\n  - claude\n  - antigravity']]) {
    test(`install with a ${form} list [claude, antigravity] writes the Claude Code and Antigravity files and no Copilot files`, () => {
      const into = mktmp('i534-');
      try {
        fs.writeFileSync(path.join(into, 'engsys.config.yaml'), `project:\n  name: i534\n${yaml}\nissue_tracker: github\n`);
        const dry = runInstall({ engsysRoot: ENGSYS_ROOT, into, mode: 'install', dryRun: true });
        assert.deepEqual(dry.harnesses, ['claude', 'antigravity']);
        const res = runInstall({ engsysRoot: ENGSYS_ROOT, into, mode: 'install' });
        assert.deepEqual(res.harnesses, ['claude', 'antigravity']);
        assert.equal(res.harness, '[claude, antigravity]');
        for (const rel of ['CLAUDE.md', '.claude/settings.json', '.claude/agents/melvin.md', 'GEMINI.md', '.agents/hooks.json', '.agents/agents/melvin.md', '.agents/engsys.lock']) {
          assert.ok(fs.existsSync(path.join(into, rel)), `${rel} is written`);
        }
        assert.ok(!fs.existsSync(path.join(into, '.github')), 'no .github/copilot/settings.json');
        assert.ok(!fs.readFileSync(path.join(into, 'CLAUDE.md'), 'utf8').includes('GitHub Copilot CLI Tier Mapping'));
        assert.ok(!JSON.stringify(res.generated).includes('copilot'), `no Copilot file in the lock: ${res.generated.join(', ')}`);
      } finally {
        fs.rmSync(into, { recursive: true, force: true });
      }
    });
  }

  test('install refuses a list with an unknown entry before writing anything', () => {
    const into = mktmp('i534-bad-');
    try {
      fs.writeFileSync(path.join(into, 'engsys.config.yaml'), 'project:\n  name: i534\nharness: [claude, cursor]\n');
      assert.throws(() => runInstall({ engsysRoot: ENGSYS_ROOT, into, mode: 'install' }), /unknown harness 'cursor' in the harness list/);
      assert.deepEqual(fs.readdirSync(into), ['engsys.config.yaml']);
    } finally {
      fs.rmSync(into, { recursive: true, force: true });
    }
  });
});

// engsys#535: the Antigravity size warning blames PROJECT-FACTS only when agy's 24,000-byte cut falls inside the
// region, and every offset is a byte offset.
describe('#535: agyRuleFileOverflow names the part the cut falls in, in bytes', () => {
  const { agyRuleFileOverflow, AGY_RULE_FILE_LIMIT: LIMIT, PF_START, PF_END } = require('./render.js');
  const STACK = [{ pack: 'lang/typescript', text: '## TypeScript\n\nUse strict mode.' }];
  const STACK_BLOCK = STACK[0].text;
  const GAP = '\n\n<!-- engsys: stack-pack sections, last so Antigravity\'s 24,000-byte cut drops only these -->\n\n';
  // `core` bytes of core sections, then the region holding `facts`, then the gap and the stack block, which is padded
  // so the file is over the limit.
  const file = (coreBytes, facts) => {
    const head = '# P — Agent working notes\n\n## Git / PR conventions\n\n';
    const core = head + 'r'.repeat(coreBytes - Buffer.byteLength(head) - 1) + '\n';
    const region = `${PF_START}\n${facts}\n${PF_END}`;
    const before = core + region;
    const tail = `${GAP}${STACK_BLOCK}\n`;
    const pad = Math.max(0, LIMIT + 2000 - Buffer.byteLength(before + tail));
    return { text: `${before}${GAP}${STACK_BLOCK}\n${'s'.repeat(pad)}\n`, factsEnd: Buffer.byteLength(before) };
  };
  const stackFragments = (text) => [{ pack: 'lang/typescript', text: STACK_BLOCK + text.slice(text.indexOf(STACK_BLOCK) + STACK_BLOCK.length).trimEnd() }];

  test('a cut after the END marker, before the stack sections, does not blame the facts', () => {
    // the issue's numbers: the region ends at byte 23,993 and the cut falls 7 bytes later, in the gap
    const near = file(LIMIT - 7 - Buffer.byteLength(`${PF_START}\n- a fact\n${PF_END}`), '- a fact');
    assert.equal(near.factsEnd, LIMIT - 7);
    assert.equal(agyRuleFileOverflow(near.text, stackFragments(near.text)).kind, 'stack');
    assert.equal(agyRuleFileOverflow(near.text).kind, 'core', 'with no stack sections known, a cut after the region is not the facts either');
  });

  test('a cut inside the region blames the facts', () => {
    const { text, factsEnd } = file(23000, `- ${'f'.repeat(3000)}`);
    assert.ok(factsEnd > LIMIT);
    const o = agyRuleFileOverflow(text, stackFragments(text));
    assert.equal(o.kind, 'facts');
    assert.equal(o.cause, 'part of the PROJECT-FACTS region; shorten the project facts');
    assert.equal(o.bytes, Buffer.byteLength(text));
  });

  test('a cut before the region names the core section it falls in', () => {
    const { text } = file(LIMIT + 500, '- a fact');
    const o = agyRuleFileOverflow(text, stackFragments(text));
    assert.equal(o.kind, 'core');
    assert.equal(o.cause, 'engsys rules from the Git / PR conventions section on');
  });

  test('non-ASCII facts: the END marker past byte 24,000 but before character 24,000 is cut', () => {
    // '–' and '→' are 3 bytes and one UTF-16 unit each, so the region ends past the byte limit while its
    // character offset is still under it.
    const facts = `- ${'–→'.repeat(800)}`;
    const { text, factsEnd } = file(20000, facts);
    const endChar = text.indexOf(PF_END) + PF_END.length;
    assert.ok(endChar < LIMIT && factsEnd > LIMIT, `END marker: character ${endChar}, byte ${factsEnd}`);
    assert.equal(agyRuleFileOverflow(text, stackFragments(text)).kind, 'facts');
  });

  test('non-ASCII facts: the END marker before byte 24,000 is whole, though the file is longer in bytes than in characters', () => {
    const facts = `- ${'–→'.repeat(600)}`;
    const { text, factsEnd } = file(19000, facts);
    assert.ok(factsEnd < LIMIT && Buffer.byteLength(text) > text.length + 2000, `END marker at byte ${factsEnd}`);
    assert.equal(agyRuleFileOverflow(text, stackFragments(text)).kind, 'stack');
    // v2.4.0 compared the kept text's length with the region's start and blamed the facts here
    assert.ok(Buffer.from(text).subarray(0, LIMIT).toString('utf8').length >= text.indexOf(PF_START));
  });

  test('a file within the limit has no overflow', () => {
    assert.equal(agyRuleFileOverflow(`${PF_START}\n– fact\n${PF_END}\n`), null);
  });
});
