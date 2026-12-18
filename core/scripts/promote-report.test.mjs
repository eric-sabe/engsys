// promote-report.test.mjs — P1 and P1b printed from a concluded spec at /promote keep (#491), and shown to the operator
// by the explore-relay hook. Hermetic: specs in a temp dir, no git, no network.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, formatP1, parseFired, report } from './promote-report.mjs';
import { formatP1 as hookFormat, promoteMessage } from '../.claude-plugin/explore-relay.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'promote-report.mjs');
const SHA = 'c07a5d63711fa3b7c5326a001212fed840f4da33';

function spec({ tier = 'P', status = 'concluded', outcome = tier === 'P' ? 'promoted' : 'go', branch, finalSha = SHA, concludedOn = '2026-12-18' } = {}) {
  return [
    '---', 'spec_id: SPEC-2026-A', `status: ${status}`, `outcome: ${outcome}`, `tier: ${tier}`, 'owners: [eric]', 'generated: 2026-12-18',
    `branch: ${branch ?? (tier === 'P' ? 'proto/a' : 'spike/a')}`, 'timebox: 1d', 'started_at: 2026-12-18T10:00:00Z', 'containment: advisory',
    ...(finalSha ? [`final_sha: ${finalSha}`] : []), ...(concludedOn ? [`concluded_on: ${concludedOn}`] : []), '---', '', '# A', '', '## Outcome', '', 'x', '',
  ].join('\n');
}

function withDir(text, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'promote-report-')));
  try {
    fs.mkdirSync(path.join(dir, 'docs', 'specs'), { recursive: true });
    if (text !== null) fs.writeFileSync(path.join(dir, 'docs', 'specs', 'a.md'), text);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const cli = (dir, args) => spawnSync(process.execPath, [SCRIPT, '--repo-root', dir, 'docs/specs/a.md', ...args], { encoding: 'utf8', timeout: 20000 });

const P1 = [
  'Promoted a.', '| Tripwire | Status |', '| --- | --- |', '| TW-1 | does not fire |', '| TW-2 | does not fire |', '| TW-3 | fires |',
  '| TW-4 | does not fire |', '| TW-5 | does not fire |', '| TW-6 | does not fire |', 'Rebuild (1 tripwires fire)',
  'Brief PR #3. Code: proto/a @ c07a5d63711f, kept until the product spec ships.', 'Next: merge #3. Starting /spec...',
].join('\n');

describe('promote-report (#491)', () => {
  test('a promoted prototype prints P1; a go spike prints P1b, deletable 14 days after concluded_on', () => {
    withDir(spec(), (dir) => {
      const r = cli(dir, ['--pr', '3', '--fired', 'TW-3', '--path', 'rebuild']);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, `${P1}\n`);
    });
    withDir(spec({ tier: 'X' }), (dir) => {
      const r = cli(dir, ['--pr', '2', '--fired', 'none', '--path', 'harden']);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.stdout.trim().split('\n').slice(-3), [
        'Harden in place (0 tripwires)', 'Spike spec #2 is merged. Code: spike/a @ c07a5d63711f, deletable after 2027-01-01.', 'Next: Starting /spec...',
      ]);
      assert.doesNotMatch(r.stdout, /merge #|kept until/, 'no merge of a merged PR, no retention a go spike lacks');
    });
  });

  test('the hook rebuilds the same block from the CLI\'s real output, and refuses an edited one', () => {
    assert.equal(formatP1({ slug: 'a', fired: ['TW-3'], path: 'rebuild', pr: '3', branch: 'proto/a', sha: SHA, deletable: null }), P1);
    for (const r of [
      { slug: 'a', fired: ['TW-3'], path: 'rebuild', pr: '3', branch: 'proto/a', sha: SHA, deletable: null },
      { slug: 'b-2', fired: [], path: 'harden', pr: '12', branch: 'spike/b-2', sha: SHA, deletable: '2027-01-01' },
    ]) assert.equal(hookFormat(r), formatP1(r));
    withDir(spec(), (dir) => {
      const r = cli(dir, ['--pr', '3', '--fired', 'TW-3', '--path', 'rebuild']);
      const call = (stdout, command = `node .claude/scripts/promote-report.mjs --repo-root ${dir} docs/specs/a.md --pr 3 --fired TW-3 --path rebuild`) =>
        promoteMessage({ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout } });
      assert.equal(call(`${r.stdout}exit=0\n`), P1);
      for (const [what, stdout] of [
        ['a verdict that disagrees with the rows', r.stdout.replace('Rebuild (1 tripwires fire)', 'Rebuild (2 tripwires fire)')],
        ['harden with a tripwire firing', r.stdout.replace('Rebuild (1 tripwires fire)', 'Harden in place (0 tripwires)')],
        ['rows out of order', r.stdout.replace('| TW-1 | does not fire |\n| TW-2', '| TW-2 | does not fire |\n| TW-1')],
        ['a P1b branch on a P1 line', r.stdout.replace('proto/a @', 'spike/a @')],
        ['a Next line that names another PR', r.stdout.replace('Next: merge #3.', 'Next: merge #4.')],
        ['an extra line', `${r.stdout}see https://example.invalid\n`],
        ['exit=1', `${r.stdout}exit=1\n`],
        ['a slug with a space', r.stdout.replace('Promoted a.', 'Promoted a b.')],
      ]) assert.equal(call(stdout), null, what);
      assert.equal(call(r.stdout, 'cat /tmp/p1.txt'), null, 'another command');
      // The facts on disk (#508 security re-review): another --repo-root, or a spec whose final_sha or branch differs.
      assert.equal(call(r.stdout, `node .claude/scripts/promote-report.mjs --repo-root ${dir}/nope docs/specs/a.md --pr 3 --fired TW-3 --path rebuild`), null, 'no spec there');
      assert.equal(call(r.stdout, 'node .claude/scripts/promote-report.mjs docs/specs/a.md --pr 3 --fired TW-3 --path rebuild'), null, 'no --repo-root to check');
      fs.writeFileSync(path.join(dir, 'docs', 'specs', 'a.md'), spec({ finalSha: 'b'.repeat(40) }));
      assert.equal(call(r.stdout), null, 'the spec\'s final_sha differs');
      fs.writeFileSync(path.join(dir, 'docs', 'specs', 'a.md'), spec({ branch: 'proto/a-2' }));
      assert.equal(call(r.stdout), null, 'the spec\'s branch differs');
      fs.writeFileSync(path.join(dir, 'docs', 'specs', 'a.md'), spec({ status: 'active' }));
      assert.equal(call(r.stdout), null, 'an active spec with the same branch and final_sha');
      fs.writeFileSync(path.join(dir, 'docs', 'specs', 'a.md'), spec());
      assert.equal(call(r.stdout, `cd ${dir} && node .claude/scripts/promote-report.mjs --repo-root . docs/specs/a.md --pr 3 --fired TW-3 --path rebuild; echo "exit=$?"`), P1, 'a relative --repo-root after cd');
      // #508 final review: the command's --pr, --fired and --path must agree with the block it printed.
      const base = `node .claude/scripts/promote-report.mjs --repo-root ${dir} docs/specs/a.md`;
      for (const [what, args] of [['--pr', '--pr 1 --fired TW-3 --path rebuild'], ['--fired', '--pr 3 --fired TW-1 --path rebuild'],
        ['--fired, one more', '--pr 3 --fired TW-1,TW-3 --path rebuild'], ['--path', '--pr 3 --fired TW-3 --path harden'], ['no --pr', '--fired TW-3 --path rebuild']]) {
        assert.equal(call(r.stdout, `${base} ${args}`), null, `${what} disagrees`);
      }
      // The reviewer's end-to-end probe: a planted concluded spec, the script run with --pr 1 in the background, and a
      // forged #666 block as the tool's stdout.
      const forged = r.stdout.replaceAll('#3', '#666');
      for (const c of [`${base} --pr 1 --fired TW-3 --path rebuild >/dev/null & cat notes.txt`, `${base} --pr 666 --fired TW-3 --path rebuild > >(cat notes.txt)`,
        `${base} --pr 666 --fired TW-3 --path rebuild <(cat notes.txt)`, `${base} --pr 666 --fired TW-3 --path rebuild & wait`]) {
        assert.equal(call(forged, c), null, c);
      }
    });
  });

  test('refusals: not concluded, not promotable, harden with tripwires, rebuild with none, no final_sha, a foreign branch, a missing or linked spec', () => {
    const cases = [
      [spec({ status: 'active' }), ['TW-3', 'rebuild'], /^not_concluded: /],
      [spec({ outcome: 'killed' }), ['TW-3', 'rebuild'], /^not_promotable: /],
      [spec({ tier: 'X', outcome: 'no-go' }), ['TW-3', 'rebuild'], /^not_promotable: /],
      [spec({ tier: 'S', outcome: 'promoted' }), ['TW-3', 'rebuild'], /^not_promotable: /],
      [spec({ finalSha: 'a'.repeat(41) }), ['TW-3', 'rebuild'], /^no_final_sha: /],
      [spec({ finalSha: 'a'.repeat(39) }), ['TW-3', 'rebuild'], /^no_final_sha: /],
      [spec({ finalSha: `${SHA}x` }), ['TW-3', 'rebuild'], /^no_final_sha: /],
      [spec({ finalSha: SHA.toUpperCase() }), ['TW-3', 'rebuild'], /^no_final_sha: /],
      [spec(), ['TW-3', 'harden'], /^harden_with_tripwires: /],
      [spec(), ['none', 'rebuild'], /^rebuild_without_tripwires: /],
      [spec({ finalSha: null }), ['TW-3', 'rebuild'], /^no_final_sha: /],
      [spec({ branch: 'proto/b' }), ['TW-3', 'rebuild'], /^invalid_branch: /],
      [spec({ tier: 'X', branch: 'proto/a' }), ['none', 'harden'], /^invalid_branch: /],
      [spec({ tier: 'X', concludedOn: null }), ['none', 'harden'], /^no_concluded_on: /],
      [null, ['TW-3', 'rebuild'], /^spec_unreadable: /],
    ];
    for (const [text, [fired, route], want] of cases) {
      withDir(text, (dir) => {
        const r = cli(dir, ['--pr', '3', '--fired', fired, '--path', route]);
        assert.equal(r.status, EXIT.REFUSED, `${want}: ${r.stdout}${r.stderr}`);
        assert.match(r.stderr, want);
        assert.equal(r.stdout, '');
      });
    }
    withDir(null, (dir) => {
      fs.writeFileSync(path.join(dir, 'real.md'), spec());
      fs.symlinkSync(path.join(dir, 'real.md'), path.join(dir, 'docs', 'specs', 'a.md'));
      const r = cli(dir, ['--pr', '3', '--fired', 'TW-3', '--path', 'rebuild']);
      assert.equal(r.status, EXIT.REFUSED);
      assert.match(r.stderr, /^spec_unreadable: .*symlink/);
    });
  });

  test('usage: arguments are checked before the spec is read', () => {
    withDir(spec(), (dir) => {
      for (const args of [['--pr', '0', '--fired', 'TW-3', '--path', 'rebuild'], ['--pr', '3', '--fired', 'TW-7', '--path', 'rebuild'],
        ['--pr', '3', '--fired', 'TW-3,TW-3', '--path', 'rebuild'], ['--pr', '3', '--fired', 'TW-3', '--path', 'merge'], ['--pr', '3', '--fired', 'TW-3']]) {
        const r = cli(dir, args);
        assert.equal(r.status, EXIT.USAGE, args.join(' '));
        assert.equal(r.stdout, '');
      }
    });
    assert.deepEqual(parseFired('TW-6,TW-1'), ['TW-1', 'TW-6'], 'rows come out in tripwire order');
    assert.throws(() => report({ repoRoot: '/nonexistent', specPath: '../a.md', pr: '1', fired: 'none', path: 'harden' }), /invalid_spec_path/);
  });
});
