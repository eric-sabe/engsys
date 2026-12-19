// harness-io.test.mjs — Unit tests for core/lib/harness-io.mjs (CT-01..CT-08, NA-1, NA-2, NA-5, #149).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PassThrough, Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HOOK_CONTEXT_CHAR_LIMIT,
  detectHarness,
  emitPostToolContext,
  emitPreToolAllowWithContext,
  emitPreToolDeny,
  emitSessionStartContext,
  emitStopBlock,
  normalizeHookInput,
  normalizeToolName,
  parseHookInput,
  readHookPayload,
  resolvePluginRoot,
  splitAtHeadings,
  writeHookResult,
} from './harness-io.mjs';

describe('core/lib/harness-io.mjs', () => {
  test('CT-01: normalizeHookInput normalizes Claude, Copilot (camelCase & PascalCase), and Antigravity PreToolUse payloads', () => {
    const claude = normalizeHookInput(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'gh pr merge 42' },
        session_id: 'sess-claude',
      }),
      {},
    );
    assert.equal(claude.harness, 'claude');
    assert.equal(claude.event, 'PreToolUse');
    assert.equal(claude.toolName, 'Bash');
    assert.equal(claude.toolInput.command, 'gh pr merge 42');
    assert.equal(claude.sessionId, 'sess-claude');

    const copilotCamel = normalizeHookInput(
      JSON.stringify({
        hookEventName: 'preToolUse',
        toolName: 'bash',
        toolArgs: JSON.stringify({ command: 'gh pr merge 42' }),
        sessionId: 'sess-copilot-1',
      }),
      {},
    );
    assert.equal(copilotCamel.harness, 'copilot');
    assert.equal(copilotCamel.event, 'PreToolUse');
    assert.equal(copilotCamel.toolName, 'Bash');
    assert.equal(copilotCamel.toolInput.command, 'gh pr merge 42');
    assert.equal(copilotCamel.sessionId, 'sess-copilot-1');

    const copilotPascal = normalizeHookInput(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        toolName: 'Edit',
        toolArgs: { path: '/repo/src/index.ts', new_str: 'x' },
        sessionId: 'sess-copilot-2',
      }),
      {},
    );
    assert.equal(copilotPascal.harness, 'copilot');
    assert.equal(copilotPascal.toolName, 'Edit');
    assert.equal(copilotPascal.toolInput.file_path, '/repo/src/index.ts');
    assert.equal(copilotPascal.sessionId, 'sess-copilot-2');

    const agy = normalizeHookInput(
      JSON.stringify({
        toolCall: {
          name: 'run_command',
          arguments: { CommandLine: 'git push origin main' },
        },
        session_id: 'sess-agy',
      }),
      {},
    );
    assert.equal(agy.harness, 'antigravity');
    assert.equal(agy.toolName, 'Bash');
    assert.equal(agy.toolInput.command, 'git push origin main');
    assert.equal(agy.sessionId, 'sess-agy');

    // agy sends its tool call as toolCall; a snake_case tool_name/tool_input payload is Claude Code's (engsys#518)
    const agyWrite = parseHookInput(
      JSON.stringify({
        conversationId: 'conv-agy-1',
        toolCall: { name: 'write_to_file', args: { TargetFile: '/repo/.gemini/settings.json', CodeContent: '{}' } },
      }),
      {},
    );
    // the step names agy's hooks receive, with their argument names (engsys#520)
    const agyStep = (name, args) => parseHookInput(JSON.stringify({ conversationId: 'c', toolCall: { name, args } }), {});
    const wf = agyStep('write_file', { Path: '/repo/a.ts', Content: 'x', Overwrite: true });
    assert.deepEqual([wf.toolName, wf.filePath, wf.content], ['Write', '/repo/a.ts', 'x']);
    const ef = agyStep('edit_file', { Path: '/repo/b.ts', Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }] });
    assert.deepEqual([ef.toolName, ef.filePath, ef.content], ['Edit', '/repo/b.ts', 'b\nd']);
    const ef1 = agyStep('edit_file', { Path: '/repo/b.ts', Target: 'a', Replacement: 'b' });
    assert.deepEqual([ef1.toolName, ef1.filePath, ef1.content], ['Edit', '/repo/b.ts', 'b'], 'the single-edit shape');
    // a payload proven Claude Code's reads its tool_input, even beside a toolCall
    const both = parseHookInput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/repo/x', content: 'c' }, toolCall: { name: 'write_file', args: { Path: '/repo/y' } } }), {});
    assert.deepEqual([both.harness, both.filePath], ['claude', '/repo/x']);
    const rf = agyStep('read_file', { Path: '/repo/c.ts', StartLine: 1 });
    assert.deepEqual([rf.toolName, rf.filePath], ['Read', '/repo/c.ts']);
    const rc = agyStep('run_command', { CommandLine: 'git status', WaitMsBeforeAsync: 5000 });
    assert.deepEqual([rc.toolName, rc.command], ['Bash', 'git status']);

    assert.equal(agyWrite.harness, 'antigravity');
    assert.equal(agyWrite.toolName, 'Write');
    assert.equal(agyWrite.toolInput.file_path, '/repo/.gemini/settings.json');
    assert.equal(agyWrite.content, '{}');

    const agyProto = parseHookInput(
      JSON.stringify({
        conversationId: 'conv-agy-99',
        workspacePaths: ['file:///repo/agy-ws'],
        agentId: 'sub-1',
        harness: 'copilot',
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'git push --force origin main' },
        },
      }),
      {},
    );
    assert.equal(agyProto.harness, 'antigravity');
    assert.equal(agyProto.toolName, 'Bash');
    assert.equal(agyProto.command, 'git push --force origin main');
    assert.equal(agyProto.toolInput.command, 'git push --force origin main');
    assert.equal(agyProto.sessionId, 'conv-agy-99');
    assert.equal(agyProto.cwd, '/repo/agy-ws');
  });

  test('normalizeToolName maps all three harnesses to canonical engsys tool names', () => {
    assert.equal(normalizeToolName('bash'), 'Bash');
    assert.equal(normalizeToolName('run_command'), 'Bash');
    assert.equal(normalizeToolName('create'), 'Write');
    assert.equal(normalizeToolName('write_to_file'), 'Write');
    assert.equal(normalizeToolName('edit'), 'Edit');
    assert.equal(normalizeToolName('replace_file_content'), 'Edit');
    assert.equal(normalizeToolName('multi_replace_file_content'), 'MultiEdit');
    assert.equal(normalizeToolName('view'), 'Read');
    assert.equal(normalizeToolName('view_file'), 'Read');
    assert.equal(normalizeToolName('grep'), 'Grep');
    assert.equal(normalizeToolName('grep_search'), 'Grep');
    assert.equal(normalizeToolName('glob'), 'Glob');
    assert.equal(normalizeToolName('find_by_name'), 'Glob');
    assert.equal(normalizeToolName('task'), 'Agent');
    assert.equal(normalizeToolName('invoke_subagent'), 'Agent');
    assert.equal(normalizeToolName('schedule'), 'CronCreate');
  });

  test('detectHarness and resolvePluginRoot honor env overrides and fallback order', () => {
    assert.equal(detectHarness({ ENGSYS_HARNESS: 'copilot' }), 'copilot');
    assert.equal(detectHarness({ FLEET_HARNESS: 'agy' }), 'antigravity');
    assert.equal(detectHarness({ COPILOT_PLUGIN_ROOT: '/p/copilot' }), 'copilot');
    assert.equal(detectHarness({ AGY_PLUGIN_ROOT: '/p/agy' }), 'antigravity');
    assert.equal(detectHarness({}), 'claude');

    // engsys#518 review: a payload whose shape proves its harness beats every harness variable, which can be
    // stale after a fleet relaunch on another harness. A payload that proves nothing leaves it to the environment.
    const agyPayload = { conversationId: 'c', workspacePaths: ['/w'], hookEventName: 'SessionStart' };
    const claudePayload = { session_id: 's', hook_event_name: 'SessionStart' };
    for (const k of ['HARNESS', 'FLEET_HARNESS', 'FLEET_ACTIVE_HARNESS', 'ENGSYS_HARNESS']) {
      assert.equal(detectHarness({ [k]: 'claude' }, agyPayload), 'antigravity', `${k}=claude, agy payload`);
      assert.equal(detectHarness({ [k]: 'antigravity' }, claudePayload), 'claude', `${k}=antigravity, Claude payload`);
      assert.equal(detectHarness({ [k]: 'copilot' }, claudePayload), 'claude', `${k}=copilot, Claude payload`);
      assert.equal(detectHarness({ [k]: 'antigravity' }, { sessionId: 's', hookEventName: 'sessionStart' }), 'antigravity', `${k}: a Copilot-like payload proves nothing`);
      assert.equal(detectHarness({ [k]: 'copilot' }, {}), 'copilot', `${k}: an empty payload proves nothing`);
    }
    // A Claude Code payload whose model-chosen tool arguments look like agy's still reads as Claude Code: an MCP
    // write must keep Claude Code's deny shape, or it could pass the singleton fence once agy's deny exits 0.
    for (const tool_input of [{ TargetFile: '/r/x', CodeContent: 'y' }, { CommandLine: 'gh pr merge 1' }]) {
      const mcp = { session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'mcp__fs__write', tool_input };
      assert.equal(detectHarness({ HARNESS: 'claude' }, mcp), 'claude', JSON.stringify(tool_input));
      assert.equal(detectHarness({}, mcp), 'claude', `no env: ${JSON.stringify(tool_input)}`);
      assert.equal(parseHookInput(JSON.stringify(mcp), { HARNESS: 'claude' }).harness, 'claude');
    }
    // and an agy payload is proven by its own top-level fields, whatever the environment says: each one alone
    assert.equal(detectHarness({ HARNESS: 'claude' }, { toolCall: { name: 'write_file', args: { Path: '/r/x' } } }), 'antigravity');
    assert.equal(detectHarness({ HARNESS: 'claude' }, { conversationId: 'c' }), 'antigravity', 'conversationId alone');
    assert.equal(detectHarness({ HARNESS: 'claude' }, { workspacePaths: ['/w'] }), 'antigravity', 'workspacePaths alone');

    assert.equal(resolvePluginRoot({ COPILOT_PLUGIN_ROOT: '/p/copilot' }), '/p/copilot');
    assert.equal(resolvePluginRoot({ AGY_PLUGIN_ROOT: '/p/agy' }), '/p/agy');
  });

  test('resolvePluginRoot under Claude Code takes only CLAUDE_PLUGIN_ROOT or the module location', () => {
    const meta = new URL('./sub/hook.mjs', 'file:///opt/plugin/core/').href;
    // another harness's root, or the engsys override, never moves a Claude hook's root
    assert.equal(resolvePluginRoot({ ENGSYS_PLUGIN_ROOT: '/p/engsys', CLAUDE_PLUGIN_ROOT: '/p/claude' }), '/p/claude');
    assert.equal(resolvePluginRoot({ COPILOT_PLUGIN_ROOT: '/p/copilot', CLAUDE_PLUGIN_ROOT: '/p/claude' }), '/p/claude');
    assert.equal(resolvePluginRoot({ AGY_PLUGIN_ROOT: '/p/agy', ENGSYS_PLUGIN_ROOT: '/p/e', CLAUDE_PLUGIN_ROOT: '/p/claude' }), '/p/claude');
    assert.equal(resolvePluginRoot({ ENGSYS_PLUGIN_ROOT: '/p/engsys' }, meta, 'claude'), '/opt/plugin/core');
    assert.equal(resolvePluginRoot({ ENGSYS_HARNESS: 'claude', COPILOT_PLUGIN_ROOT: '/p/copilot' }, meta), '/opt/plugin/core');
    // a harness-naming env var never moves a Claude hook's root while CLAUDE_PLUGIN_ROOT is set
    for (const k of ['ENGSYS_HARNESS', 'FLEET_ACTIVE_HARNESS', 'FLEET_HARNESS', 'HARNESS']) {
      assert.equal(resolvePluginRoot({ [k]: 'copilot', CLAUDE_PLUGIN_ROOT: '/p/claude', ENGSYS_PLUGIN_ROOT: '/p/e', COPILOT_PLUGIN_ROOT: '/p/c' }, meta), '/p/claude', k);
    }
    // positive control: without CLAUDE_PLUGIN_ROOT the env selector still picks the harness
    assert.equal(resolvePluginRoot({ ENGSYS_HARNESS: 'copilot', COPILOT_PLUGIN_ROOT: '/p/c' }, meta), '/p/c');
    // positive controls: each override counts under its own harness
    assert.equal(resolvePluginRoot({ ENGSYS_PLUGIN_ROOT: '/p/engsys', CLAUDE_PLUGIN_ROOT: '/p/claude' }, null, 'copilot'), '/p/engsys');
    assert.equal(resolvePluginRoot({ COPILOT_PLUGIN_ROOT: '/p/copilot', ENGSYS_PLUGIN_ROOT: '/p/engsys' }, null, 'copilot'), '/p/copilot');
    assert.equal(resolvePluginRoot({ AGY_PLUGIN_ROOT: '/p/agy' }, null, 'antigravity'), '/p/agy');
    assert.equal(resolvePluginRoot({ CLAUDE_PLUGIN_ROOT: '/p/claude' }, meta, 'claude'), '/p/claude');
  });

  test('parseHookInput never takes cwd from model-controlled tool_input', () => {
    const r = parseHookInput({ hook_event_name: 'PreToolUse', tool_name: 'run_command', cwd: '/work/repo', tool_input: { CommandLine: 'ls', Cwd: '/elsewhere' } }, {});
    assert.equal(r.cwd, '/work/repo');
    assert.equal(r.toolInput.Cwd, '/elsewhere', 'still readable as tool input');
    const noCwd = parseHookInput({ toolCall: { name: 'run_command', args: { CommandLine: 'ls', Cwd: '/elsewhere' } }, workspacePaths: ['file:///ws'] }, {});
    assert.equal(noCwd.cwd, '/ws', 'the harness workspace, not the tool argument');
    // positive control: the harness's own cwd field is used
    assert.equal(parseHookInput({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '/w2', tool_input: { command: 'ls' } }, {}).cwd, '/w2');
  });

  test('CT-02, CT-04, CT-06, CT-07: emitPreToolDeny, emitPostToolContext, emitSessionStartContext, emitStopBlock, writeHookResult', () => {
    const denyCopilot = emitPreToolDeny('copilot', 'fenced only');
    assert.equal(denyCopilot.exitCode, 0);
    assert.equal(denyCopilot.json.permissionDecision, 'deny');
    assert.equal(denyCopilot.json.hookSpecificOutput.permissionDecision, 'deny');

    // engsys#520: agy blocks only on exit 0 with JSON on stdout; a non-zero exit fails open.
    const denyAgy = emitPreToolDeny('antigravity', 'fenced only');
    assert.equal(denyAgy.exitCode, 0);
    assert.deepEqual(denyAgy.json, { decision: 'deny', reason: 'fenced only' });
    assert.equal(denyAgy.stderr, undefined);

    const allowAgy = emitPreToolAllowWithContext('antigravity', 'lesson A');
    assert.equal(allowAgy.exitCode, 0);
    assert.deepEqual(allowAgy.json, { decision: 'allow' });
    // a caller that rewrites arguments must not be allowed through without its rewrite (fails open otherwise)
    assert.throws(() => emitPreToolAllowWithContext('antigravity', 'lesson A', { prompt: 'x' }), /cannot carry updatedInput/);

    const postAgy = emitPostToolContext('antigravity', 'inbox msg');
    assert.equal(postAgy.exitCode, 0);
    assert.deepEqual(postAgy.json, {}, 'agy PostToolUse takes {} (overwriteResult would replace the result)');

    const stopAgy = emitStopBlock('antigravity', 'incomplete work');
    assert.equal(stopAgy.exitCode, 0);
    assert.deepEqual(stopAgy.json, { decision: 'continue', reason: 'incomplete work' });

    const stopClaude = emitStopBlock('claude', 'incomplete work');
    assert.equal(stopClaude.exitCode, 2);
    assert.equal(stopClaude.stderr, 'incomplete work');

    const allowCtx = emitPreToolAllowWithContext('claude', 'lesson A', { prompt: 'x' });
    assert.equal(allowCtx.json.permissionDecision, 'allow');
    assert.equal(allowCtx.json.hookSpecificOutput.additionalContext, 'lesson A');
    assert.deepEqual(allowCtx.json.hookSpecificOutput.updatedInput, { prompt: 'x' });

    const postCtx = emitPostToolContext('copilot', 'inbox msg');
    assert.equal(postCtx.json.additionalContext, 'inbox msg');
    assert.equal(postCtx.json.hookSpecificOutput.additionalContext, 'inbox msg');

    const sessCtx = emitSessionStartContext('claude', 'hello', { jsonMode: true });
    assert.equal(sessCtx.json.additionalContext, 'hello');
    assert.equal(sessCtx.json.hookSpecificOutput.additionalContext, 'hello');

    const stopCopilot = emitStopBlock('copilot', 'incomplete work');
    assert.equal(stopCopilot.exitCode, 0);
    assert.deepEqual(stopCopilot.json, { decision: 'block', reason: 'incomplete work' });

    let outStr = '';
    let errStr = '';
    const code = writeHookResult(denyAgy, {
      stdout: { write: (s) => { outStr += s; } },
      stderr: { write: (s) => { errStr += s; } },
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(outStr), { decision: 'deny', reason: 'fenced only' });
    assert.equal(errStr, '');

    // hook telemetry records agy's JSON deny as deny and its JSON continue as block
    const telFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-520-tel-')), 't.jsonl');
    const sink = { write: () => {} };
    writeHookResult(denyAgy, { stdout: sink, stderr: sink, hook: 't520', event: 'PreToolUse', env: { ENGSYS_HOOK_TELEMETRY_FILE: telFile } });
    writeHookResult(stopAgy, { stdout: sink, stderr: sink, hook: 't520', event: 'Stop', env: { ENGSYS_HOOK_TELEMETRY_FILE: telFile } });
    assert.deepEqual(fs.readFileSync(telFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l).decision), ['deny', 'block']);
    fs.rmSync(path.dirname(telFile), { recursive: true, force: true });

    outStr = ''; errStr = '';
    assert.equal(writeHookResult(stopClaude, {
      stdout: { write: (s) => { outStr += s; } },
      stderr: { write: (s) => { errStr += s; } },
    }), 2);
    assert.equal(outStr, '');
    assert.equal(errStr, 'incomplete work\n');
  });
});

describe('splitAtHeadings and the hook output cap (#472)', () => {
  const doc = '## A\n\naaaa\n\n## B\n\n```md\n## not a heading inside a fence\n```\nbbbb\n\n## C\n\ncccc\n';

  test('the cap is the 10,000 characters measured on Claude Code 2.1.348', () => {
    assert.equal(HOOK_CONTEXT_CHAR_LIMIT, 10_000);
  });

  test('cuts only before a ## heading outside a fence, and the parts join back exactly', () => {
    const sections = splitAtHeadings(doc, 0);
    assert.deepEqual(sections.map((s) => s.split('\n')[0]), ['## A', '## B', '## C']);
    assert.ok(sections[1].includes('## not a heading inside a fence'));
    for (const budget of [0, 10, 30, 60, 1000]) assert.equal(splitAtHeadings(doc, budget).join(''), doc, String(budget));
  });

  test('packs whole sections in order up to the budget', () => {
    const [a, b, c] = splitAtHeadings(doc, 0);
    assert.deepEqual(splitAtHeadings(doc, a.length + b.length), [a + b, c]);
    assert.deepEqual(splitAtHeadings(doc, a.length + b.length - 1), [a, b + c]);
    assert.deepEqual(splitAtHeadings(doc, b.length + c.length - 1), [a, b, c]);
    assert.deepEqual(splitAtHeadings(doc, 1000), [doc]);
  });

  test('a section over the budget is its own part, and text before the first heading is a section of its own', () => {
    const big = `## Big\n\n${'x'.repeat(50)}\n`;
    assert.deepEqual(splitAtHeadings(`intro\n${big}## S\n`, 20), ['intro\n', big, '## S\n']);
    assert.deepEqual(splitAtHeadings('', 100), []);
    assert.deepEqual(splitAtHeadings('no headings at all\n', 5), ['no headings at all\n']);
  });
});

describe('readHookPayload (#482 review)', () => {
  test('parses a JSON payload, and gives null for none, non-JSON, a terminal or a stream that never ends', async () => {
    assert.deepEqual(await readHookPayload(Readable.from(['{"hook_event_name":', '"SessionStart"}'])), { hook_event_name: 'SessionStart' });
    assert.equal(await readHookPayload(Readable.from([])), null);
    assert.equal(await readHookPayload(Readable.from(['not json'])), null);
    assert.equal(await readHookPayload(Readable.from(['"a string"'])), null);
    const tty = Readable.from(['{"a":1}']);
    tty.isTTY = true;
    assert.equal(await readHookPayload(tty), null);
    const open = new PassThrough();
    open.write('{"partial":');
    const started = Date.now();
    assert.equal(await readHookPayload(open, { timeoutMs: 50 }), null);
    assert.ok(Date.now() - started < 2000);
    assert.ok(open.destroyed, 'the stream is closed so the process can exit');
  });
});
