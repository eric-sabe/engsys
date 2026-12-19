// engsys-context.test.mjs — the SessionStart context hook: the operator time line is present only
// when the fleet sets a time format, and the compaction/clear re-ground hooks carry the same line.
// #472: under Claude Code the conventions go out in parts, each within the 10,000-character cap.
// Run: node --test core/.claude-plugin/engsys-context.test.mjs (part of `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOOK_CONTEXT_CHAR_LIMIT, splitAtHeadings } from '../lib/harness-io.mjs';
import { CONTEXT_PARTS, LABEL_RESERVE, PART_BUDGET, PART_LABEL_RE, conventionParts, partLabel, renderConventions } from './engsys-context.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, '.claude-plugin', 'engsys-context.mjs');
const base = { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: ROOT };

const context = (env, args = [], input = undefined) => {
  const out = execFileSync(process.execPath, [HOOK, ...args], { env: { ...base, ...env }, encoding: 'utf8', input });
  if (out === '') return null;
  if (!out.trimStart().startsWith('{')) return out;
  const obj = JSON.parse(out);
  // Antigravity takes context as injected system messages (engsys#485); Claude Code and Copilot CLI as additionalContext.
  return obj.injectSteps ? obj.injectSteps[0].systemMessage.systemMessage : obj.hookSpecificOutput.additionalContext;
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

test('session start under Antigravity: one injectSteps system message, the only key agy accepts (engsys#485)', () => {
  const obj = JSON.parse(execFileSync(process.execPath, [HOOK], { env: { ...base, HARNESS: 'antigravity' }, encoding: 'utf8' }));
  assert.deepEqual(Object.keys(obj), ['injectSteps']);
  assert.equal(obj.injectSteps.length, 1);
  assert.deepEqual(Object.keys(obj.injectSteps[0]), ['systemMessage']);
  assert.match(obj.injectSteps[0].systemMessage.systemMessage, /Co-Authored-By: Google Antigravity/);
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

// #472: Claude Code 2.1.348 replaces a hook output over 10,000 characters with a file notice and a
// 2 KB preview. The hook splits the conventions at `## ` headings into CONTEXT_PARTS parts.

// A plugin root with a long path (a deep plugin cache): the root path is part of the rendered text.
const withLongRoot = async (fn) => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-472-'));
  let root = top;
  for (let i = 0; root.length < 300; i++) root = path.join(root, `plugin-cache-segment-${i}-abcdefghijklmnopqrstuvwxyz`);
  fs.mkdirSync(root, { recursive: true });
  for (const d of ['templates', 'commands', 'lib']) fs.symlinkSync(path.join(ROOT, d), path.join(root, d));
  try { return await fn(root); } finally { fs.rmSync(top, { recursive: true, force: true }); }
};
const stripLabel = (part) => part.replace(PART_LABEL_RE, '');

test('#472: every part is within the measured cap, labelled k of n, and the parts join back to the full text', async () => {
  assert.equal(HOOK_CONTEXT_CHAR_LIMIT, 10_000);
  assert.ok(PART_BUDGET <= HOOK_CONTEXT_CHAR_LIMIT);
  await withLongRoot((root) => {
    const env = { ...ET, CLAUDE_PLUGIN_ROOT: root };
    const full = context(env);
    assert.ok(full.includes(root), 'the long root is in the text');
    const parts = [];
    for (let k = 1; k <= CONTEXT_PARTS; k++) {
      const p = context(env, ['--part', String(k)]);
      if (p !== null) parts.push(p);
    }
    assert.ok(parts.length >= 1);
    parts.forEach((p, i) => {
      assert.ok(p.length <= PART_BUDGET, `part ${i + 1} is ${p.length} characters, over the ${PART_BUDGET} budget`);
      assert.ok(p.length <= HOOK_CONTEXT_CHAR_LIMIT, `part ${i + 1} is ${p.length} characters, over Claude Code's cap`);
      const m = p.match(PART_LABEL_RE);
      assert.ok(m, `part ${i + 1} opens with its label`);
      assert.deepEqual([Number(m[1]), Number(m[2])], [i + 1, parts.length]);
    });
    assert.equal(parts.map(stripLabel).join(''), full, 'the parts, labels removed, are the full text in order');
    assert.match(parts.at(-1), /Show dates and times to the operator/, 'the tail lines close the last part');
    assert.equal(context(env, ['--part', String(CONTEXT_PARTS + 1)]), null);
  });
});

test('#472: the render fits the wired parts, and no one section exceeds the part budget', async () => {
  await withLongRoot(async (root) => {
    const full = await renderConventions({ ...base, ...ET, CLAUDE_PLUGIN_ROOT: root });
    assert.ok(full.includes(root), 'the long root is in the text');
    assert.match(full, /Show dates and times to the operator/, 'the render finished before the root was removed');
    assert.match(full, /Host toolchain:/);
    const room = PART_BUDGET - LABEL_RESERVE;
    for (const section of splitAtHeadings(full, 0)) {
      assert.ok(section.length <= room, `section "${section.split('\n')[0]}" is ${section.length} characters, over ${room}`);
    }
    const needed = splitAtHeadings(full, room).length;
    assert.ok(needed <= CONTEXT_PARTS, `the conventions need ${needed} parts but hooks.json wires ${CONTEXT_PARTS}`);
    assert.ok(partLabel(CONTEXT_PARTS, CONTEXT_PARTS).length <= LABEL_RESERVE, 'the label fits its reserve');
    assert.match(partLabel(2, 3), PART_LABEL_RE);
  });
});

test('#472: a render that needs more parts than are wired puts the rest in the last part, over budget', () => {
  const section = (i) => `## Section ${i}\n\n${'x'.repeat(PART_BUDGET - LABEL_RESERVE - 100)}\n`;
  const text = [1, 2, 3, 4].map(section).join('');
  const parts = conventionParts(text);
  assert.equal(parts.length, CONTEXT_PARTS);
  assert.ok(parts.at(-1).length > PART_BUDGET, 'the overflow shows in the part length, which the test above checks');
  assert.equal(parts.map(stripLabel).join(''), text);
});

test('#472: both hooks.json files run each part once, on every SessionStart source', () => {
  for (const file of [path.join(ROOT, '.claude-plugin', 'hooks.json'), path.join(ROOT, 'hooks.json')]) {
    const entries = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.SessionStart
      .filter((e) => e.hooks.some((h) => h.command.includes('engsys-context.mjs')));
    const commands = entries.flatMap((e) => e.hooks.map((h) => h.command));
    assert.deepEqual(commands, Array.from({ length: CONTEXT_PARTS }, (_, i) => `node "\${CLAUDE_PLUGIN_ROOT}/.claude-plugin/engsys-context.mjs" --part ${i + 1}`), file);
    assert.ok(entries.every((e) => e.matcher === undefined), `${file}: no matcher, so startup, clear, compact and resume all inject`);
  }
});

test('#472: Copilot and Antigravity keep one output: part 1 is the whole text, parts 2 and 3 print nothing', () => {
  for (const harness of ['copilot', 'antigravity']) {
    const full = context({ HARNESS: harness });
    assert.equal(context({ HARNESS: harness }, ['--part', '1']), full, harness);
    for (let k = 2; k <= CONTEXT_PARTS; k++) assert.equal(context({ HARNESS: harness }, ['--part', String(k)]), null, `${harness} part ${k}`);
  }
});

test('#472: fail-open: a bad --part value or a missing template prints nothing and exits 0', () => {
  for (const args of [['--part'], ['--part', '0'], ['--part', '4'], ['--part', '12'], ['--part', 'x'], ['--part', '-1']]) {
    assert.equal(context({}, args), null, JSON.stringify(args)); // execFileSync throws on a non-zero exit
  }
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-472-empty-'));
  try {
    for (const args of [[], ['--part', '1']]) assert.equal(context({ CLAUDE_PLUGIN_ROOT: empty }, args), null, JSON.stringify(args));
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

// Review of #482: a Copilot or Antigravity variable in a Claude Code session's environment must not
// turn the split off. The hook's stdin payload names the harness; the environment is the fallback.
const CLAUDE_PAYLOAD = JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'startup' });
const COPILOT_PAYLOAD = JSON.stringify({ sessionId: 's', hookEventName: 'sessionStart' });

test('#472: a Claude Code payload keeps the split when Copilot or Antigravity variables are set', () => {
  for (const stray of [{ COPILOT_HOME: '/tmp/x' }, { GITHUB_COPILOT_CLI: '1' }, { COPILOT_PLUGIN_ROOT: ROOT }, { ANTIGRAVITY_SESSION: '1' }]) {
    const label = JSON.stringify(stray);
    const p1 = context(stray, ['--part', '1'], CLAUDE_PAYLOAD);
    const p2 = context(stray, ['--part', '2'], CLAUDE_PAYLOAD);
    assert.match(p1, PART_LABEL_RE, label);
    assert.ok(p1.length <= PART_BUDGET, `${label}: part 1 is ${p1.length} characters`);
    assert.match(p2 ?? '', PART_LABEL_RE, `${label}: part 2 is printed`);
    assert.match(p1, /Co-Authored-By: Claude <noreply@anthropic\.com>/, `${label}: the Claude trailer`);
  }
  // control: the same variable with no payload, or with a Copilot payload, gives Copilot's single output
  assert.equal(context({ COPILOT_HOME: '/tmp/x' }, ['--part', '2']), null);
  assert.equal(context({}, ['--part', '2'], COPILOT_PAYLOAD), null);
  assert.ok(context({}, ['--part', '1'], COPILOT_PAYLOAD).length > PART_BUDGET);
});

// engsys#518 review: the payload beats a stale harness variable both ways (a fleet relaunch on another harness
// inherits HARNESS from the tmux server).
const AGY_PAYLOAD = JSON.stringify({ conversationId: 'c', workspacePaths: ['/w'], hookEventName: 'SessionStart' });
test('#518: a Claude Code payload under HARNESS=antigravity gets Claude Code output', () => {
  const raw = execFileSync(process.execPath, [HOOK, '--part', '1'], { env: { ...base, HARNESS: 'antigravity' }, encoding: 'utf8', input: CLAUDE_PAYLOAD });
  const obj = JSON.parse(raw);
  assert.equal(obj.injectSteps, undefined);
  assert.match(obj.hookSpecificOutput.additionalContext, PART_LABEL_RE);
  assert.match(obj.hookSpecificOutput.additionalContext, /Co-Authored-By: Claude <noreply@anthropic\.com>/);
});
test('#518: an Antigravity payload under HARNESS=claude gets injectSteps', () => {
  const obj = JSON.parse(execFileSync(process.execPath, [HOOK, '--part', '1'], { env: { ...base, HARNESS: 'claude' }, encoding: 'utf8', input: AGY_PAYLOAD }));
  assert.deepEqual(Object.keys(obj), ['injectSteps']);
  assert.match(obj.injectSteps[0].systemMessage.systemMessage, /Co-Authored-By: Google Antigravity/);
});

// A stdin that stays open with nothing written must not hold the hook. The child runs in its own
// process group, and only that group is signalled if the hook overruns.
test('#472: a hook whose stdin stays open still prints its part and exits 0', async () => {
  const child = spawn(process.execPath, [HOOK, '--part', '1'], { env: { ...base }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already gone */ }
      resolve({ timedOut: true });
    }, 10000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
  });
  child.stdin.destroy();
  assert.ok(!result.timedOut, `the hook returned within 10 s (process group ${child.pid} was killed)`);
  assert.equal(result.code, 0);
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, PART_LABEL_RE);
});
