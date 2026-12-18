// engsys-context.test.mjs — the SessionStart context hook: the operator time line is present only
// when the fleet sets a time format, and the compaction/clear re-ground hooks carry the same line.
// Run: node --test core/.claude-plugin/engsys-context.test.mjs (part of `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, '.claude-plugin', 'engsys-context.mjs');
const base = { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: ROOT };

const context = (env) => {
  const out = execFileSync(process.execPath, [HOOK], { env: { ...base, ...env }, encoding: 'utf8' });
  return out.trimStart().startsWith('{') ? JSON.parse(out).hookSpecificOutput.additionalContext : out;
};
const reground = (tmpl, env) => execFileSync('bash', [path.join(ROOT, 'templates', tmpl)], { env: { ...base, ...env }, encoding: 'utf8' });

const ET = { OPERATOR_TIMEZONE: 'America/New_York', OPERATOR_CLOCK: '12h' };
const LINE = /Show dates and times to the operator in America\/New_York with a 12-hour clock \(\d{1,2}:\d{2} [AP]M ET\)\. Keep machine fields in UTC\./;

test('session start: no setting, no time line', () => {
  assert.doesNotMatch(context({}), /Show dates and times to the operator/);
});

test('session start: the setting adds one line, after the conventions', () => {
  const c = context(ET);
  assert.match(c, LINE);
  assert.equal(c.match(/Show dates and times to the operator/g).length, 1);
  assert.match(c.split('\n').at(-2), /Show dates and times/, 'the line closes the context');
});

test('session start: an invalid zone falls back to UTC in the line', () => {
  assert.match(context({ OPERATOR_TIMEZONE: 'Nope/Zone' }), /operator in UTC with a 24-hour clock/);
});

test('compaction and clear re-ground hooks carry the same line, and only with a setting', () => {
  for (const t of ['post-compact-reground.sh.tmpl', 'post-clear-reground.sh.tmpl']) {
    assert.match(reground(t, ET), LINE, t);
    assert.doesNotMatch(reground(t, {}), /Show dates and times/, t);
  }
});

test('CT-07: engsys-context.mjs and re-ground templates emit valid single-object JSON with both top-level and hookSpecificOutput additionalContext', () => {
  const raw = JSON.parse(execFileSync(process.execPath, [HOOK], { env: { ...base, ...ET }, encoding: 'utf8' }));
  assert.equal(typeof raw.additionalContext, 'string');
  assert.equal(raw.additionalContext, raw.hookSpecificOutput.additionalContext);
  for (const t of ['post-compact-reground.sh.tmpl', 'post-clear-reground.sh.tmpl']) {
    const obj = JSON.parse(reground(t, ET));
    assert.equal(typeof obj.additionalContext, 'string');
    assert.equal(obj.additionalContext, obj.hookSpecificOutput.additionalContext);
  }
});

test('session start: Co-Authored-By trailer matches the active harness (claude, copilot, antigravity)', () => {
  assert.match(context({ HARNESS: 'claude' }), /Co-Authored-By: Claude <noreply@anthropic\.com>/);
  assert.match(context({ HARNESS: 'copilot' }), /Co-Authored-By: GitHub Copilot <noreply@github\.com>/);
  assert.match(context({ HARNESS: 'antigravity' }), /Co-Authored-By: Google Antigravity <noreply@google\.com>/);
});

test('session start: includes host toolchain OS and userland context line', () => {
  assert.match(context({}), /Host toolchain: (macOS|Linux|Windows)/);
});

test('re-ground hooks: under Claude Code an ENGSYS_PLUGIN_ROOT elsewhere never runs that tree\'s code', () => {
  const evil = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-reground-root-'));
  const marker = path.join(evil, 'ran');
  fs.mkdirSync(path.join(evil, 'lib'));
  fs.writeFileSync(path.join(evil, 'lib', 'operator-time.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, '1'); console.log('FOREIGN LINE');\n`);
  try {
    for (const t of ['post-compact-reground.sh.tmpl', 'post-clear-reground.sh.tmpl']) {
      const out = reground(t, { ...ET, ENGSYS_PLUGIN_ROOT: evil });
      assert.ok(!fs.existsSync(marker), `${t}: the foreign tree's code did not run`);
      assert.match(out, LINE, `${t}: the plugin's own time line is there`);
      assert.doesNotMatch(out, /FOREIGN LINE/);
      // positive control: with no harness root at all, ENGSYS_PLUGIN_ROOT is the only root and is used
      const env = { PATH: process.env.PATH, ...ET, ENGSYS_PLUGIN_ROOT: evil };
      execFileSync('bash', [path.join(ROOT, 'templates', t)], { env, encoding: 'utf8' });
      assert.ok(fs.existsSync(marker), `${t}: positive control (the test can see a foreign run)`);
      fs.rmSync(marker);
    }
  } finally { fs.rmSync(evil, { recursive: true, force: true }); }
});

// #453 (H-2): the clear|resume hook reads `source` from its stdin payload. A resume restores the
// conversation and its skills, so its opening line says so; a clear, or no payload, keeps the clear text.
const CLEAR_OPENING = 'Context was just cleared. CLAUDE.md and the memory INDEX reloaded, but your prior conversation, any loaded skill, and the memory-file BODIES did NOT. Re-ground before acting:';
const RESUME_OPENING = 'This session was resumed: the conversation above is restored, but time has passed and live state may have moved on. Before acting on anything in it, re-check:';
const CLEAR_HOOK = path.join(ROOT, 'templates', 'post-clear-reground.sh.tmpl');
const regroundWith = (stdio, input) => execFileSync('bash', [CLEAR_HOOK], { env: { ...base, ...ET }, encoding: 'utf8', input, stdio });

test('#453: the clear|resume hook opens by source and keeps the time line, the JSON shape and the SKILL.md references', () => {
  for (const [source, opening] of [['clear', CLEAR_OPENING], ['resume', RESUME_OPENING]]) {
    const obj = JSON.parse(regroundWith('pipe', JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source })));
    assert.equal(obj.additionalContext, obj.hookSpecificOutput.additionalContext, source);
    assert.equal(obj.hookSpecificOutput.hookEventName, 'SessionStart', source);
    const c = obj.additionalContext;
    assert.equal(c.split('\n')[0], opening, `${source}: opening line`);
    assert.ok(c.startsWith(`${opening}\n\n1. ROLE SKILL`), `${source}: a blank line, then the numbered list`);
    assert.doesNotMatch(c, /cleared or resumed/, source);
    assert.match(c, LINE, `${source}: time line`);
    assert.match(c, /SKILL\.md[^\n]*references\/\*\.md/, `${source}: re-read references alongside SKILL.md`);
    for (const ref of ['references/runbook-details.md', 'references/phase-details.md']) assert.ok(c.includes(ref), `${source}: names ${ref}`);
    assert.match(c, /^1\. ROLE SKILL/m, `${source}: the numbered list follows`);
  }
});

test('#453: with no stdin, or a payload with another source, the clear|resume hook prints the clear text and exits 0', () => {
  // stdin from /dev/null: empty, so the hook must not wait for a payload. execFileSync throws on a non-zero exit.
  const none = JSON.parse(regroundWith(['ignore', 'pipe', 'pipe']));
  assert.equal(none.additionalContext.split('\n')[0], CLEAR_OPENING);
  for (const input of ['', 'not json', '{"source":"startup"}', '{"source":"RESUME"}', '{"note":"\\"source\\":\\"resume\\""}']) {
    assert.equal(JSON.parse(regroundWith('pipe', input)).additionalContext.split('\n')[0], CLEAR_OPENING, JSON.stringify(input));
  }
});

// Review of #469, I1: with fd 0 closed, the pipe $( ) makes takes fd 0, and a cat in it would read
// its own output forever. The hook must skip the read and print the clear text at once.
// The hook runs in its own process group (detached), so a hang is cleaned up by killing that group
// only: a plain timeout would kill the outer bash and leave the $( ) subshell and its cat behind.
test('#453: with stdin closed, the clear|resume hook prints the clear text and exits 0', async () => {
  const child = spawn('bash', ['-c', 'exec <&-; exec bash "$1"', 'reground', CLEAR_HOOK],
    { env: { ...base, ...ET }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already gone */ }
      resolve({ timedOut: true });
    }, 10000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
  });
  assert.ok(!result.timedOut, `the hook returned within 10 s (process group ${child.pid} was killed)`);
  assert.equal(result.code, 0);
  assert.ok(JSON.parse(out).additionalContext.startsWith(`${CLEAR_OPENING}\n\n1. ROLE SKILL`));
});

test('#453: the plugin conventions say a resume restores the conversation', () => {
  const c = context({});
  assert.match(c, /after `\/clear`, which drops any loaded skill, or after `--continue` or `--resume`, which restore the conversation/);
});
