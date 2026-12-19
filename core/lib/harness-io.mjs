#!/usr/bin/env node
// harness-io.mjs — Tri-harness (Claude Code, GitHub Copilot CLI, Google Antigravity)
// hook stdin/stdout/stderr/exit-code normalizer and plugin root resolver.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COPILOT_EVENTS = new Set([
  'preToolUse',
  'postToolUse',
  'sessionStart',
  'sessionEnd',
  'userPromptSubmitted',
  'subagentStart',
  'subagentStop',
]);

const COPILOT_TOOLS = new Set(['bash', 'edit', 'create', 'view', 'glob', 'grep', 'task']);

const EVENT_MAP = {
  preToolUse: 'PreToolUse',
  PreToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  PostToolUse: 'PostToolUse',
  sessionStart: 'SessionStart',
  SessionStart: 'SessionStart',
  sessionEnd: 'Stop',
  Stop: 'Stop',
  userPromptSubmitted: 'UserPromptSubmit',
  UserPromptSubmit: 'UserPromptSubmit',
  subagentStart: 'SubagentStart',
  SubagentStart: 'SubagentStart',
  subagentStop: 'SubagentStop',
  SubagentStop: 'SubagentStop',
};

function normalizeHarnessName(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'claude' || s === 'claude-code') return 'claude';
  if (s === 'copilot' || s === 'copilot-cli' || s === 'gh-copilot') return 'copilot';
  if (s === 'antigravity' || s === 'agy') return 'antigravity';
  return null;
}

/**
 * The harness a hook payload's shape proves, or null when the shape proves none. Claude Code's snake_case
 * `hook_event_name` or `tool_name` is tested first. Antigravity is proven only by top-level fields Claude Code
 * never sends (`toolCall`, `conversationId`, `workspacePaths`), never by a tool's arguments: those are chosen
 * by the model, so a Claude Code payload for an MCP tool whose `tool_input` holds `TargetFile` must still read
 * as Claude Code (engsys#518 review), or a deny would go out in a shape Claude Code does not treat as a block.
 */
function decisivePayloadHarness(o) {
  if (!o || typeof o !== 'object') return null;
  if ('hook_event_name' in o || 'tool_name' in o) return 'claude';
  if (
    (o.toolCall && typeof o.toolCall === 'object') ||
    'conversationId' in o ||
    Array.isArray(o.workspacePaths)
  ) {
    return 'antigravity';
  }
  return null;
}

/**
 * Detect active harness ('claude' | 'copilot' | 'antigravity') from a hook's stdin payload or the environment.
 *
 * A payload whose shape proves its harness (decisivePayloadHarness) wins over every environment variable:
 * the harness that ran the hook sent it. The environment decides only when there is no payload or its shape
 * proves nothing. engsys#518 review: HARNESS, FLEET_HARNESS and the like can be stale (fleet-env.sh exports
 * HARNESS into the tmux server, so a HARNESS_FALLBACK relaunch on another harness inherits the old value), and
 * a stale value would make a hook answer in a shape its harness drops.
 */
export function detectHarness(env = process.env, rawStdinObj = null) {
  const proven = decisivePayloadHarness(rawStdinObj);
  if (proven) return proven;

  const explicit = normalizeHarnessName(
    env?.ENGSYS_HARNESS || env?.FLEET_ACTIVE_HARNESS || env?.FLEET_HARNESS || env?.HARNESS,
  );
  if (explicit) return explicit;

  if (rawStdinObj && typeof rawStdinObj === 'object') {
    if (
      'toolArgs' in rawStdinObj ||
      'sessionId' in rawStdinObj ||
      'lastAssistantMessage' in rawStdinObj ||
      'agentId' in rawStdinObj ||
      'agentType' in rawStdinObj ||
      COPILOT_EVENTS.has(rawStdinObj.hookEventName) ||
      COPILOT_EVENTS.has(rawStdinObj.event) ||
      COPILOT_TOOLS.has(rawStdinObj.toolName)
    ) {
      return 'copilot';
    }
  }

  if (env?.COPILOT_PLUGIN_ROOT || env?.COPILOT_HOME || env?.GITHUB_COPILOT_CLI) return 'copilot';
  if (env?.AGY_PLUGIN_ROOT || env?.ANTIGRAVITY_CLI || env?.ANTIGRAVITY_SESSION) return 'antigravity';
  return 'claude';
}

/**
 * Resolve the engsys plugin/core root across Claude Code, Copilot CLI, and Antigravity.
 *
 * Under Claude Code only the harness's own CLAUDE_PLUGIN_ROOT, else this file's location, counts: a
 * settings `env` (or any other inherited variable) naming ENGSYS_PLUGIN_ROOT / COPILOT_PLUGIN_ROOT /
 * AGY_PLUGIN_ROOT must not move the root a Claude hook trusts. Those count only when their harness is
 * the detected one (`harness`, else detectHarness(env)).
 */
export function resolvePluginRoot(env = process.env, importMetaUrl = null, harness = null) {
  // Claude Code sets CLAUDE_PLUGIN_ROOT for every plugin hook: when it is there, no environment
  // variable naming a harness (ENGSYS_HARNESS, FLEET_ACTIVE_HARNESS, FLEET_HARNESS, HARNESS) counts,
  // since a settings `env` could set one to move the root. Only a caller's explicit harness does.
  const h = normalizeHarnessName(harness) || (env?.CLAUDE_PLUGIN_ROOT ? 'claude' : detectHarness(env));
  const fromMeta = importMetaUrl ? path.resolve(path.dirname(fileURLToPath(importMetaUrl)), '..') : null;
  let fromEnv = null;
  if (h === 'copilot') fromEnv = env?.COPILOT_PLUGIN_ROOT || env?.ENGSYS_PLUGIN_ROOT || env?.CLAUDE_PLUGIN_ROOT;
  else if (h === 'antigravity') fromEnv = env?.AGY_PLUGIN_ROOT || env?.ENGSYS_PLUGIN_ROOT || env?.CLAUDE_PLUGIN_ROOT;
  else fromEnv = env?.CLAUDE_PLUGIN_ROOT;
  if (fromEnv) return fromEnv;
  if (fromMeta) return fromMeta;
  return process.cwd();
}

/**
 * Map harness-native tool names to canonical engsys tool names.
 */
// agy's hooks receive its step names (run_command, read_file, write_file, edit_file, as agy 1.6.0's hook payloads
// record), and its model tool list names some of them differently (view_file, write_to_file,
// replace_file_content, multi_replace_file_content). Both map here (engsys#520).
export function normalizeToolName(rawToolName) {
  const name = String(rawToolName ?? '').trim();
  switch (name) {
    case 'bash':
    case 'run_command':
    case 'Bash':
      return 'Bash';
    case 'Monitor':
      return 'Monitor';
    case 'create':
    case 'write_to_file':
    case 'write_file':
    case 'Write':
      return 'Write';
    case 'edit':
    case 'replace_file_content':
    case 'edit_file':
    case 'Edit':
      return 'Edit';
    case 'multi_replace_file_content':
    case 'MultiEdit':
      return 'MultiEdit';
    case 'NotebookEdit':
      return 'NotebookEdit';
    case 'view':
    case 'view_file':
    case 'read_file':
    case 'Read':
      return 'Read';
    case 'grep':
    case 'grep_search':
    case 'Grep':
      return 'Grep';
    case 'glob':
    case 'find_by_name':
    case 'Glob':
      return 'Glob';
    case 'task':
    case 'invoke_subagent':
    case 'Agent':
    case 'Task':
      return 'Agent';
    case 'schedule':
    case 'CronCreate':
      return 'CronCreate';
    default:
      return name;
  }
}

/**
 * Parse and normalize hook stdin payload from Claude Code, Copilot CLI, or Antigravity.
 */
export function parseHookInput(rawStdin, env = process.env) {
  let obj = {};
  if (rawStdin && typeof rawStdin === 'object') {
    obj = rawStdin;
  } else if (typeof rawStdin === 'string' && rawStdin.trim()) {
    try {
      obj = JSON.parse(rawStdin);
    } catch {
      obj = {};
    }
  }

  const harness = detectHarness(env, obj);
  const rawEvent = obj.hook_event_name ?? obj.hookEventName ?? obj.event ?? '';
  const event = EVENT_MAP[rawEvent] || rawEvent || null;
  const rawToolName =
    obj.tool_name ??
    obj.toolName ??
    (obj.toolCall && obj.toolCall.name) ??
    '';
  const toolName = normalizeToolName(rawToolName);

  const tcPayload =
    obj.toolCall && typeof obj.toolCall === 'object'
      ? (obj.toolCall.args ?? obj.toolCall.arguments ?? obj.toolCall.input)
      : null;

  let rawToolInput = {};
  if (decisivePayloadHarness(obj) === 'claude' && obj.tool_input && typeof obj.tool_input === 'object') {
    // a payload proven Claude Code's: its tool_input is the call, whatever other fields it carries
    rawToolInput = obj.tool_input;
  } else if (typeof obj.toolArgs === 'string') {
    try {
      rawToolInput = JSON.parse(obj.toolArgs);
    } catch {
      rawToolInput = { command: obj.toolArgs };
    }
  } else if (obj.toolArgs && typeof obj.toolArgs === 'object') {
    rawToolInput = obj.toolArgs;
  } else if (typeof tcPayload === 'string') {
    try {
      rawToolInput = JSON.parse(tcPayload);
    } catch {
      rawToolInput = { command: tcPayload };
    }
  } else if (tcPayload && typeof tcPayload === 'object') {
    rawToolInput = tcPayload;
  } else if (obj.tool_input && typeof obj.tool_input === 'object') {
    rawToolInput = obj.tool_input;
  } else if (obj.toolInput && typeof obj.toolInput === 'object') {
    rawToolInput = obj.toolInput;
  } else if (obj.input && typeof obj.input === 'object') {
    rawToolInput = obj.input;
  }

  const command =
    rawToolInput.command ??
    rawToolInput.CommandLine ??
    (typeof obj.command === 'string' ? obj.command : null);

  const filePath =
    rawToolInput.file_path ??
    rawToolInput.path ??
    rawToolInput.TargetFile ??
    rawToolInput.Path ??
    rawToolInput.AbsolutePath ??
    rawToolInput.notebook_path ??
    null;

  const content =
    rawToolInput.content ??
    rawToolInput.CodeContent ??
    rawToolInput.new_str ??
    rawToolInput.ReplacementContent ??
    rawToolInput.Replacement ??
    rawToolInput.Content ??
    // agy's edit_file step: { Path, Edits: [{ Target, Replacement }] }
    (Array.isArray(rawToolInput.Edits) ? rawToolInput.Edits.map((e) => String(e?.Replacement ?? '')).join('\n') : null) ??
    null;

  let prompt = rawToolInput.prompt ?? rawToolInput.Prompt ?? obj.prompt ?? null;
  let agentType =
    obj.agent_type ??
    obj.agentType ??
    rawToolInput.subagent_type ??
    rawToolInput.agent_type ??
    rawToolInput.agent ??
    rawToolInput.TypeName ??
    null;

  if (Array.isArray(rawToolInput.Subagents) && rawToolInput.Subagents.length > 0) {
    const first = rawToolInput.Subagents[0];
    if (!prompt && typeof first?.Prompt === 'string') prompt = first.Prompt;
    if (!agentType && typeof first?.TypeName === 'string') agentType = first.TypeName;
  }

  const toolInput = {
    ...rawToolInput,
    ...(command !== null && command !== undefined ? { command } : {}),
    ...(filePath !== null && filePath !== undefined ? { file_path: filePath, path: filePath } : {}),
    ...(content !== null && content !== undefined ? { content } : {}),
  };

  const sessionId =
    obj.session_id ??
    obj.sessionId ??
    obj.conversationId ??
    env?.ENGSYS_SESSION ??
    null;
  const transcriptPath = obj.transcript_path ?? obj.transcriptPath ?? null;
  const workspaceRoot =
    Array.isArray(obj.workspacePaths) && typeof obj.workspacePaths[0] === 'string'
      ? obj.workspacePaths[0].replace(/^file:\/\//, '')
      : null;
  // The hook's cwd comes from the harness (its payload field or workspace), never from tool_input: a
  // tool call's own Cwd argument is model-controlled. (It stays readable as toolInput.Cwd.)
  const cwd =
    (typeof obj.cwd === 'string' && obj.cwd) ||
    workspaceRoot ||
    process.cwd();

  return {
    harness,
    event,
    toolName,
    rawToolName,
    toolInput,
    command,
    filePath,
    content,
    prompt,
    agentType,
    sessionId,
    transcriptPath,
    cwd,
    raw: obj,
  };
}

export const normalizeHookInput = parseHookInput;

/**
 * CT-01, CT-02, CT-03: PreToolUse deny output descriptor.
 */
export function emitPreToolDeny(harness, reason) {
  const h = normalizeHarnessName(harness) || 'claude';
  const msg = String(reason ?? '');
  if (h === 'antigravity') {
    // agy 1.6.0 (agy-customizations/docs/hooks.md): a workspace PreToolUse hook blocks only by exiting 0 with
    // {"decision": "deny"} on stdout; a non-zero exit is logged and fails open, so the tool call would run (engsys#520).
    return {
      json: { decision: 'deny', reason: msg },
      exitCode: 0,
    };
  }
  return {
    json: {
      permissionDecision: 'deny',
      permissionDecisionReason: msg,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: msg,
      },
    },
    exitCode: 0,
  };
}

/**
 * PreToolUse allow + additionalContext (and optional updatedInput for Claude Code).
 */
export function emitPreToolAllowWithContext(harness, additionalContext, updatedInput = undefined) {
  const h = normalizeHarnessName(harness) || 'claude';
  const ctx = String(additionalContext ?? '');
  if (h === 'antigravity') {
    // agy's PreToolUse output has no context field and parses stdout strictly as JSON, so plain text was dropped
    // and logged as an error (engsys#520). The call is allowed and the context does not reach agy; a PreInvocation
    // hook can deliver it at the next model call. An updatedInput is refused: allowing the call without it would
    // let a caller that sanitizes arguments fail open, and its keys are Claude Code's, not agy's `overwrite` ones.
    if (updatedInput !== undefined) {
      throw new Error('emitPreToolAllowWithContext: Antigravity cannot carry updatedInput; deny the call or rewrite it another way');
    }
    return {
      json: { decision: 'allow' },
      exitCode: 0,
    };
  }
  return {
    json: {
      permissionDecision: 'allow',
      additionalContext: ctx,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        additionalContext: ctx,
        ...(updatedInput ? { updatedInput } : {}),
      },
    },
    exitCode: 0,
  };
}

/**
 * CT-04: PostToolUse context output descriptor.
 */
export function emitPostToolContext(harness, additionalContext) {
  const h = normalizeHarnessName(harness) || 'claude';
  const ctx = String(additionalContext ?? '');
  if (h === 'antigravity') {
    // agy's PostToolUse output is {} or {"overwriteResult": ...}, which would replace the tool's result: it has no
    // field that adds context (engsys#520). Return {} so the output parses; the context does not reach agy.
    return {
      json: {},
      exitCode: 0,
    };
  }
  return {
    json: {
      additionalContext: ctx,
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: ctx,
      },
    },
    exitCode: 0,
  };
}

/**
 * Antigravity's context output for SessionStart and PreInvocation hooks (agy 1.6.0,
 * agy-customizations/docs/hooks.md): agy parses a hook's stdout strictly as JSON, so plain text or a
 * Claude-shaped `additionalContext` fails to parse and is dropped. Text goes in as a system message.
 */
export function agyInjectSteps(text) {
  return { injectSteps: [{ systemMessage: { systemMessage: String(text ?? '') } }] };
}

/**
 * CT-05, CT-07: SessionStart context output descriptor.
 */
export function emitSessionStartContext(harness, additionalContext, { jsonMode = false } = {}) {
  const h = normalizeHarnessName(harness) || 'claude';
  const ctx = String(additionalContext ?? '');
  if (h === 'antigravity') {
    return {
      json: agyInjectSteps(ctx),
      exitCode: 0,
    };
  }
  if (h === 'copilot' || jsonMode) {
    return {
      json: {
        additionalContext: ctx,
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: ctx,
        },
      },
      exitCode: 0,
    };
  }
  return {
    stdout: ctx,
    exitCode: 0,
  };
}

/**
 * Claude Code's cap on one hook output string (`additionalContext`, `systemMessage`, plain stdout),
 * in JavaScript characters, measured per string even when several hooks run for one event. A longer
 * string reaches the model only as an "Output too large" notice, a file path and a 2,000-character
 * preview. Measured on Claude Code 2.1.348 (engsys#472): 10,000 characters arrived whole, 10,001 did
 * not, and 10,000 multibyte characters (11,341 UTF-8 bytes) arrived whole.
 */
export const HOOK_CONTEXT_CHAR_LIMIT = 10_000;

/**
 * Split markdown into consecutive parts of at most `budget` characters, cutting only before a
 * `## ` heading outside a fenced code block. Sections stay in order and whole, so the parts joined
 * with '' give back `text` exactly. A single section longer than `budget` becomes its own part
 * (over budget): callers that must stay under a cap check the part lengths. Any line opening
 * with ``` or ~~~ toggles the fence, so a ~~~ fence wrapping a ``` fence (or the reverse) is
 * misread; the engsys template has no nested fences.
 */
export function splitAtHeadings(text, budget) {
  const sections = [];
  let current = '';
  let fenced = false;
  for (const line of String(text ?? '').split(/(?<=\n)/)) {
    if (/^(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && line.startsWith('## ') && current) {
      sections.push(current);
      current = '';
    }
    current += line;
  }
  if (current) sections.push(current);
  const parts = [];
  for (const section of sections) {
    if (parts.length && parts[parts.length - 1].length + section.length <= budget) parts[parts.length - 1] += section;
    else parts.push(section);
  }
  return parts;
}

/**
 * Read a hook's JSON payload from `stdin` without hanging: a terminal is not read, and a stream
 * that has not ended after `timeoutMs` is dropped. Resolves to the parsed object, or null when
 * there is no payload or it is not JSON. A closed fd 0 reads as empty (Node reopens it on
 * /dev/null at startup). A payload over `maxBytes` characters is dropped the same way.
 */
export function readHookPayload(stdin = process.stdin, { timeoutMs = 1000, maxBytes = Infinity } = {}) {
  if (!stdin || stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let obj = null;
      try { obj = raw.trim() ? JSON.parse(raw) : null; } catch { obj = null; }
      resolve(obj && typeof obj === 'object' ? obj : null);
    };
    const timer = setTimeout(() => {
      try { stdin.destroy(); } catch { /* already closed */ }
      finish();
    }, timeoutMs);
    try {
      stdin.setEncoding('utf8');
      stdin.on('data', (d) => {
        raw += d;
        // Past maxBytes the payload is dropped, not parsed (explore-relay caps it at 2 MB).
        if (raw.length > maxBytes) { raw = ''; try { stdin.destroy(); } catch { /* already closed */ } finish(); }
      });
      stdin.on('end', finish);
      stdin.on('error', finish);
    } catch {
      finish();
    }
  });
}

/**
 * CT-06: Stop / SubagentStop block output descriptor.
 */
export function emitStopBlock(harness, reason) {
  const h = normalizeHarnessName(harness) || 'claude';
  const msg = String(reason ?? '');
  if (h === 'antigravity') {
    // agy 1.6.0: a Stop hook keeps the agent going only with {"decision": "continue"} on stdout; a non-zero exit is
    // logged and fails open (engsys#520). The caller must not block again while the payload's continuationActive is
    // true, or the agent loops.
    return {
      json: { decision: 'continue', reason: msg },
      exitCode: 0,
    };
  }
  if (h === 'claude') {
    // Claude Code: exit 2 with the reason on stderr, as handback-guard has blocked since #31.
    return {
      stderr: msg,
      exitCode: 2,
    };
  }
  return {
    json: { decision: 'block', reason: msg },
    exitCode: 0,
  };
}

const MAX_HOOK_TELEMETRY_BYTES = 512 * 1024;

/**
 * Resolve the Hook Flight Recorder JSONL path (`~/.local/state/engsys/sessions/hook-events.jsonl`
 * or `$ENGSYS_HOOK_TELEMETRY_FILE`). Returns `null` when disabled (`ENGSYS_HOOK_TELEMETRY=0`) or
 * inside `node --test` unless explicitly opted in.
 */
export function hookTelemetryPath(env = process.env) {
  if (!env || env.ENGSYS_HOOK_TELEMETRY === '0') return null;
  if (env.ENGSYS_HOOK_TELEMETRY_FILE) return env.ENGSYS_HOOK_TELEMETRY_FILE;
  const dir =
    env.ENGSYS_SESSIONS_DIR ||
    path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state'), 'engsys', 'sessions');
  return path.join(dir, 'hook-events.jsonl');
}

/**
 * Append a single Hook Flight Recorder event (`hook-events.jsonl`, auto-rotated at 512 KB).
 * Fail-open: never throws or blocks a hook.
 */
export function recordHookTelemetry(entry, env = process.env) {
  try {
    if (!env || env.ENGSYS_HOOK_TELEMETRY === '0') return null;
    if (
      (env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT) &&
      !env.ENGSYS_HOOK_TELEMETRY_FILE &&
      env.ENGSYS_HOOK_TELEMETRY !== '1'
    ) {
      return null;
    }
    if (!env.HOME && !env.ENGSYS_SESSIONS_DIR && !env.XDG_STATE_HOME && !env.ENGSYS_HOOK_TELEMETRY_FILE) {
      return null;
    }
    const file = hookTelemetryPath(env);
    if (!file || !entry || typeof entry !== 'object') return null;
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_HOOK_TELEMETRY_BYTES) {
        fs.renameSync(file, `${file}.1`);
      }
    } catch { /* file does not exist yet */ }
    const clean = (v, n = 160) =>
      v === null || v === undefined ? null : String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n);
    const rec = {
      ts: entry.ts || new Date().toISOString(),
      session: clean(entry.session ?? env.ENGSYS_SESSION ?? null, 80),
      fleet: clean(entry.fleet ?? env.FLEET_ID ?? null, 40),
      role: clean(entry.role ?? env.ENGSYS_SINGLETON_ROLE ?? null, 32),
      harness: clean(entry.harness ?? detectHarness(env), 24),
      hook: clean(entry.hook || path.basename(process.argv[1] || 'unknown', '.mjs'), 64),
      event: clean(entry.event || null, 40),
      decision: clean(entry.decision || 'allow', 24),
      bytes: typeof entry.bytes === 'number' ? entry.bytes : 0,
      ...(typeof entry.ms === 'number' ? { ms: Math.round(entry.ms) } : {}),
      ...(entry.detail ? { detail: clean(entry.detail, 200) } : {}),
    };
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
    return rec;
  } catch {
    return null;
  }
}

/**
 * Write a hook output descriptor to stdout/stderr and return its exit code.
 */
export function writeHookResult(result, { stdout = process.stdout, stderr = process.stderr, hook, event, detail, env = process.env } = {}) {
  if (!result) return 0;
  let bytes = 0;
  let decision = 'allow';
  let inferredEvent = event || null;
  if (result.json !== undefined) {
    const s = JSON.stringify(result.json);
    bytes = Buffer.byteLength(s, 'utf8');
    stdout.write(s);
    const j = result.json;
    inferredEvent = inferredEvent || j?.hookSpecificOutput?.hookEventName || null;
    if (j?.permissionDecision === 'deny' || j?.hookSpecificOutput?.permissionDecision === 'deny' || j?.decision === 'deny') {
      decision = 'deny';
    } else if (j?.decision === 'block' || j?.decision === 'continue') {
      decision = 'block';
    } else if (j?.additionalContext || j?.hookSpecificOutput?.additionalContext || j?.injectSteps?.length) {
      decision = 'context';
    }
  } else if (typeof result.stdout === 'string' && result.stdout.length > 0) {
    bytes = Buffer.byteLength(result.stdout, 'utf8');
    stdout.write(result.stdout);
    decision = 'context';
  }
  if (typeof result.stderr === 'string' && result.stderr.length > 0) {
    stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
    if (result.exitCode === 2) decision = 'block';
  }
  if (hook || !env?.NODE_TEST_CONTEXT || env?.ENGSYS_HOOK_TELEMETRY_FILE || env?.ENGSYS_HOOK_TELEMETRY === '1') {
    recordHookTelemetry(
      {
        hook,
        event: inferredEvent,
        decision,
        bytes,
        detail:
          detail ||
          result.json?.permissionDecisionReason ||
          result.json?.reason ||
          (typeof result.stderr === 'string' ? result.stderr.trim() : null),
      },
      env,
    );
  }
  return typeof result.exitCode === 'number' ? result.exitCode : 0;
}

