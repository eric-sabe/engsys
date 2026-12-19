'use strict';

const { path, readText, exists, uniq } = require('./util');

// The Antigravity (agy) model id per engsys tier lives in one file, which the launcher's agy adapter
// (antigravity.sh) also reads; see the file's header for where each id comes from (engsys#486).
const ANTIGRAVITY_MODELS_FILE = path.join(__dirname, '..', 'core', 'skills', 'agent-sessions', 'scripts', 'lib', 'harness', 'antigravity-models.conf');
const ANTIGRAVITY_MODEL_TIERS = ['judgement', 'execution', 'escalation', 'fast'];

const AGY_NAME_RE = /^[A-Za-z0-9._-]+$/;

// Parse the map: "<tier> <agy model id>" and "levels <family> <level>..." lines, # starting a comment. Throws on
// a malformed line, a name outside A-Z a-z 0-9 . _ -, an unknown or repeated tier or family, a missing tier, or a
// tier id that is not <family>-<level> for a listed family, so a broken map fails the install instead of
// rendering a blank or unlaunchable model. Returns { tiers, levels, defaultFamily } (levels: family -> its effort
// levels; defaultFamily: agy's family with no --model, or null).
function parseAntigravityModelMap(text, file = ANTIGRAVITY_MODELS_FILE) {
  const tiers = {};
  const levels = {};
  let defaultFamily = null;
  const bad = (raw, why) => new Error(`${file}: bad line '${raw.trim()}': ${why}`);
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').replace(/\r/g, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const odd = parts.find((p) => !AGY_NAME_RE.test(p));
    if (odd !== undefined) throw bad(raw, `'${odd}' has a character outside A-Z a-z 0-9 . _ -`);
    if (parts[0] === 'default') {
      if (parts.length !== 2 || defaultFamily !== null) throw bad(raw, "expected one 'default <family>' line");
      defaultFamily = parts[1];
      continue;
    }
    if (parts[0] === 'levels') {
      if (parts.length < 3 || parts[1] in levels) throw bad(raw, "expected 'levels <family> <level>...', one line per family");
      levels[parts[1]] = parts.slice(2);
      continue;
    }
    if (parts.length !== 2 || !ANTIGRAVITY_MODEL_TIERS.includes(parts[0]) || parts[0] in tiers) {
      throw bad(raw, `expected one '<tier> <agy model id>' per tier: ${ANTIGRAVITY_MODEL_TIERS.join(', ')}`);
    }
    tiers[parts[0]] = parts[1];
  }
  const missing = ANTIGRAVITY_MODEL_TIERS.filter((t) => !(t in tiers));
  if (missing.length) throw new Error(`${file}: no model id for tier(s) ${missing.join(', ')}`);
  for (const [tier, id] of Object.entries(tiers)) {
    if (!agyModelLevel(id, levels)) throw new Error(`${file}: the ${tier} id ${id} is not <family>-<level> for a family on a levels line`);
  }
  if (defaultFamily !== null && !(defaultFamily in levels)) throw new Error(`${file}: the default family ${defaultFamily} has no levels line`);
  return { tiers, levels, defaultFamily };
}

// The tier ids alone (judgement, execution, escalation, fast).
function parseAntigravityModels(text, file = ANTIGRAVITY_MODELS_FILE) {
  return parseAntigravityModelMap(text, file).tiers;
}

// { family, level } when `id` is <family>-<level> for a family and level in `levels`, else null.
function agyModelLevel(id, levels = ANTIGRAVITY_MODEL_LEVELS) {
  const v = String(id || '');
  for (const [family, list] of Object.entries(levels || {})) {
    if (v.startsWith(`${family}-`) && list.includes(v.slice(family.length + 1))) return { family, level: v.slice(family.length + 1) };
  }
  return null;
}

const { tiers: ANTIGRAVITY_MODELS, levels: ANTIGRAVITY_MODEL_LEVELS } = parseAntigravityModelMap(readText(ANTIGRAVITY_MODELS_FILE));

const PF_START = '<!-- ENGSYS:PROJECT-FACTS:START -->';
const PF_END = '<!-- ENGSYS:PROJECT-FACTS:END -->';

function fill(tmpl, vars) {
  return tmpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? vars[k] : `{{${k}}}`));
}

function renderCommandsList(commands) {
  if (!commands.length) return '_No commands installed._';
  return commands
    .map((c) => {
      const name = c.name.replace(/\.md$/, '');
      const desc = c.description ? ` — ${c.description}` : '';
      return `- \`/${name}\`${desc}`;
    })
    .join('\n');
}

// --- Worker providers (docs/multi-provider-spec.md § 6.3) -------------------
// The providers: block renders twice from one source: a machine-readable
// .claude/scripts/providers.json that worker-run/worker-package enforce, and a
// human routing table in CLAUDE.md. One source, so they can never disagree.

const PROVIDER_FAMILIES = {
  codex: 'openai',
  deepseek: 'deepseek',
  grok: 'xai',
  anthropic: 'anthropic',
  copilot: 'github-copilot',
  agy: 'google',
};
const ALL_ROLES = ['implement', 'review', 'critique', 'investigate'];
// How each worker is sandboxed (engsys#367), recorded in providers.json from this table and never from config:
// `provider` = the CLI brings its own sandbox (codex workspace-write, grok's read-only route); `none` = worker-run must
// wrap it in the OS sandbox (core/scripts/workers/_sandbox.mjs holds the same table; worker-run.test.sh checks they
// agree). An adapter the table does not name is `none`.
const WORKER_SANDBOX = Object.freeze({
  codex: 'provider',
  grok: 'provider',
  anthropic: 'none',
  deepseek: 'none',
  copilot: 'none',
  agy: 'none',
  antigravity: 'none',
});

function normalizeProviders(config) {
  const p = config.providers || {};
  const workers = {};
  for (const [name, w] of Object.entries(p.workers || {})) {
    if (!w || typeof w !== 'object' || w.enabled === false) continue;
    workers[name] = {
      enabled: true,
      family: w.family || PROVIDER_FAMILIES[name] || name,
      roles: [].concat(w.roles || (name === 'grok' ? ['review', 'critique', 'investigate'] : ALL_ROLES)),
      models: w.models || {},
      via: w.via || undefined,
      sandbox: Object.prototype.hasOwnProperty.call(WORKER_SANDBOX, name) ? WORKER_SANDBOX[name] : 'none',
    };
  }
  const routing = p.routing || {};
  const enabledNames = Object.keys(workers);
  const defaultChain = ['codex', 'grok', 'deepseek', 'copilot', 'agy', 'anthropic'].filter((n) => enabledNames.includes(n));
  return {
    conductor: p.conductor || 'anthropic',
    workers,
    routing: {
      implement_default: routing.implement_default || (enabledNames.includes('codex') ? 'codex' : enabledNames[0] || null),
      review: routing.review || 'cross_family',
      review_fallback_chain: [].concat(routing.review_fallback_chain || defaultChain),
      overflow: routing.overflow || (enabledNames.includes('deepseek') ? 'deepseek' : null),
      critique: routing.critique || (enabledNames.includes('grok') ? 'grok' : null),
    },
    parallel: {
      enabled: (p.parallel && p.parallel.enabled) === true,
      max_workers: (p.parallel && p.parallel.max_workers) || 3,
      require_nonoverlapping_touches: (p.parallel && p.parallel.require_nonoverlapping_touches) !== false,
    },
    timeouts: Object.assign({ implement: 3600, review: 2700, critique: 1800, investigate: 1800 }, p.timeouts || {}),
  };
}

function renderProvidersJson(config) {
  return JSON.stringify(normalizeProviders(config), null, 2) + '\n';
}

// Per-role model defaults used when `enable-providers` writes a fresh block.
// One place, so the subcommand, the example config, and the docs agree.
const PROVIDER_DEFAULT_MODELS = {
  codex: { implement: 'gpt-6.1-sol', review: 'gpt-6-astra', critique: 'gpt-6-astra', investigate: 'gpt-6.1-sol' },
  deepseek: { implement: 'deepseek-flash', review: 'deepseek-v4-pro', critique: 'deepseek-v4-pro', investigate: 'deepseek-v4-pro' },
  grok: { review: 'grok-4.7', critique: 'grok-4.7', investigate: 'grok-4.7' },
  anthropic: { implement: 'sonnet', review: 'opus', critique: 'opus', investigate: 'sonnet' },
  copilot: { implement: 'claude-sonnet-5.5', review: 'claude-opus-5.5', critique: 'claude-opus-5.5', investigate: 'claude-sonnet-5.5' },
  agy: {
    implement: ANTIGRAVITY_MODELS.execution,
    review: ANTIGRAVITY_MODELS.judgement,
    critique: ANTIGRAVITY_MODELS.judgement,
    investigate: ANTIGRAVITY_MODELS.execution,
  },
};

// The providers: block `engsys enable-providers` appends to a project config.
// Emitted in the same block style as engsys.config.example.yaml so the mini
// YAML parser and human readers see the identical shape.
function providersBlock(names) {
  const unknown = names.filter((n) => !(n in PROVIDER_DEFAULT_MODELS));
  if (unknown.length) {
    throw new Error(`unknown provider(s): ${unknown.join(', ')} — known: ${Object.keys(PROVIDER_DEFAULT_MODELS).join(', ')}`);
  }
  const lines = [
    '',
    '# Worker providers (docs/multi-provider-spec.md) — added by `engsys enable-providers`.',
    '# Models are per-role defaults; worker-run --model overrides per dispatch.',
    'providers:',
    '  workers:',
  ];
  for (const name of names) {
    lines.push(`    ${name}:`);
    lines.push('      enabled: true');
    if (name === 'grok') lines.push('      via: auto     # cli (Grok Build subscription) | api (XAI_API_KEY) | auto');
    lines.push('      models:');
    for (const [role, model] of Object.entries(PROVIDER_DEFAULT_MODELS[name])) {
      lines.push(`        ${role}: ${model}`);
    }
  }
  return lines.join('\n') + '\n';
}

function renderProviderRouting(config) {
  const n = normalizeProviders(config);
  const names = Object.keys(n.workers);
  if (!names.length) return '_No external worker providers configured (providers: block in engsys.config.yaml)._';
  const rows = names.map((name) => {
    const w = n.workers[name];
    const models = Object.entries(w.models).map(([r, m]) => `${r}: \`${m}\``).join(', ') || '—';
    return `| ${name} | ${w.family} | ${w.roles.join(', ')} | ${models} |`;
  });
  const lines = [
    'External models work as **workers** under the worker contract',
    '([worker-dispatch](.claude/workflows/worker-dispatch.md)): package in, receipt out,',
    'conductor owns gates, commits, and merges. Machine-readable routing:',
    '[providers.json](.claude/scripts/providers.json).',
    '',
    '| Worker | Family | Roles | Models |',
    '|--------|--------|-------|--------|',
    ...rows,
    '',
    `- **Hard rule: author family ≠ reviewer family.** Review fallback chain: ${n.routing.review_fallback_chain.join(' → ')} (minus the author's family). Same-family review only with explicit operator sign-off, logged as an exception.`,
    `- Implement default: **${n.routing.implement_default || '—'}**${n.routing.overflow ? `; overflow: **${n.routing.overflow}**` : ''}${n.routing.critique ? `; critique: **${n.routing.critique}**` : ''}. Judgment-heavy work stays with the conductor's personas.`,
    `- Workers never commit/push/PR — the conductor commits per issue with a \`Worker: <provider>/<model>\` trailer.`,
    n.parallel.enabled
      ? `- Parallel dispatch: ENABLED (max ${n.parallel.max_workers}, non-overlapping touches required).`
      : '- Parallel dispatch: disabled (serial until the § 8.3 preconditions in the multi-provider spec pass).',
  ];
  return lines.join('\n');
}

function renderMcpServers(mcpServers) {
  const keys = Object.keys(mcpServers);
  if (!keys.length) return '_No MCP servers required by the selected stack._';
  return keys
    .map((k) => {
      const s = mcpServers[k];
      const loc = s.url || (s.command ? `${s.command} ${(s.args || []).join(' ')}` : '');
      return `- \`${k}\` — ${s.type || 'stdio'}${loc ? ` (${loc})` : ''}`;
    })
    .join('\n');
}

// Render CLAUDE.md from template. On update, preserve the PROJECT-FACTS region
// from the existing file.
function renderClaudeMd(engsysRoot, config, plan, existingClaudeMd, seedFacts) {
  const tmpl = readText(path.join(engsysRoot, 'core', 'templates', 'CLAUDE.md.tmpl'));
  const project = config.project || {};
  const nat = config.naturalize || {};

  const stackFragments = plan.claudeFragments.length
    ? plan.claudeFragments.map((f) => f.text).join('\n\n')
    : '## Stack\n\n_No stack packs selected._';

  let projectFacts = nat.project_facts ||
    '> TODO (naturalize): describe this project — services, runtimes, build/verify toolchain, hard invariants, key paths. Run `/naturalize` or fill this in by hand.';

  const invariants = Array.isArray(nat.invariants) ? nat.invariants.filter(Boolean) : [];
  if (invariants.length) {
    projectFacts += '\n\n**Invariants (hard rules).**\n' + invariants.map((i) => `- ${i}`).join('\n');
  }

  // A foreign CLAUDE.md (or imported AI config) seeds the facts on first adoption.
  if (seedFacts) projectFacts = seedFacts;

  // Preserve hand-edited project facts on update (prior engsys region wins).
  if (existingClaudeMd) {
    const s = existingClaudeMd.indexOf(PF_START);
    const e = existingClaudeMd.indexOf(PF_END);
    if (s !== -1 && e !== -1 && e > s) {
      const preserved = existingClaudeMd.slice(s + PF_START.length, e).trim();
      if (preserved) projectFacts = preserved;
    }
  }

  const lessonsCfg = config.lessons || {};
  const lessonsNote = lessonsCfg.seed === false
    ? 'Project-specific lessons accrue in `docs/agent-lessons/`.'
    : `Cross-project lessons are seeded under \`${lessonsCfg.into || 'docs/agent-lessons/library'}\` — consult them before implementing. Project-specific lessons accrue in \`docs/agent-lessons/\` and graduate back to the engsys lessons-library by PR.`;

  const msgCfg = resolveMessagingConfig(config);
  const messagingNote = msgCfg
    ? `\n- **Cross-session & cross-fleet messaging (namespace \`${msgCfg.nsPrefix}*\`):**\n` +
      `  - **Same-fleet (Claude Code):** Name sessions \`${msgCfg.nsPrefix}<role>\` (\`--name ${msgCfg.nsPrefix}<role>${msgCfg.remoteControl ? ' --remote-control' : ''}\`) with \`crossSessionInbound: "${msgCfg.inbound}"\` in \`.claude/settings.local.json\`. Only address or trust peer \`SendMessage\` / \`ListAgents\` sessions matching \`${msgCfg.nsPrefix}*\`, and re-verify every inbound nudge against live GitHub before acting.\n` +
      `  - **Same-fleet (Copilot CLI / Antigravity):** Claude Code's \`SendMessage\` Unix socket is not available across \`tmux\` windows; skip peer \`SendMessage\` nudges (\`fleet msg route\` reports this) and rely on GitHub PR comments/labels.\n` +
      `  - **Cross-fleet (all harnesses):** \`fleet msg send --to <fleet>:<session>\` posts a GitHub App-signed \`<!-- fleet-msg -->\` comment; \`fleet relay\` delivers verified pointers to \`$FLEET_INBOX_DIR/<session>.jsonl\`, surfaced via the \`fleet-inbox.mjs\` hook and monster \`FLEET_MSG\` watch events.`
    : '';

  return fill(tmpl, {
    PROJECT_NAME: project.name || 'Project',
    PROJECT_DESCRIPTION: project.description || '',
    MODEL_STRATEGY: nat.model_strategy ||
      'Opus for orchestration, synthesis, and judgement; Sonnet for execution. Escalate to Opus when a task needs cross-file reasoning, security analysis, or design tradeoffs.',
    PROVIDER_ROUTING: renderProviderRouting(config),
    STACK_FRAGMENTS: stackFragments,
    MCP_SERVERS: renderMcpServers(plan.mcpServers),
    COMMANDS_LIST: renderCommandsList(plan.commands),
    MESSAGING_NOTE: messagingNote,
    PROJECT_FACTS: projectFacts,
    LESSONS_NOTE: lessonsNote,
  });
}

function resolveMessagingConfig(config) {
  const msg = config && config.messaging;
  if (!msg || typeof msg !== 'object') return null;
  if (msg.enabled === false || msg.enabled === 0) return null;
  const hasExplicitField = msg.enabled === true || Boolean(msg.inbound || msg.crossSessionInbound || msg.namespace || msg.namespace_prefix);
  if (!hasExplicitField) return null;
  const rawInbound = msg.inbound || msg.crossSessionInbound;
  const inbound = String(rawInbound || 'accept').trim().toLowerCase();
  if (inbound !== 'accept' && inbound !== 'hold' && inbound !== 'refuse') {
    throw new Error(`messaging.inbound must be one of: accept, hold, refuse (got '${rawInbound}')`);
  }
  const rawNs = msg.namespace_prefix || (msg.namespace ? `${String(msg.namespace).replace(/-+$/, '')}-` : 'acme-');
  const nsPrefix = String(rawNs).trim().endsWith('-') ? String(rawNs).trim() : `${String(rawNs).trim()}-`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}-$/.test(nsPrefix)) {
    throw new Error(`messaging.namespace must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/ (got '${rawNs}')`);
  }
  return {
    inbound,
    hasExplicitInbound: Boolean(rawInbound),
    nsPrefix,
    remoteControl: msg.remote_control !== false,
  };
}

function computeEngsysPermissions(engsysRoot, plan) {
  const base = JSON.parse(readText(path.join(engsysRoot, 'core', 'templates', 'settings.json.tmpl')));
  base.permissions = base.permissions || { allow: [], deny: [] };
  let allow = base.permissions.allow || [];
  let deny = base.permissions.deny || [];
  for (const frag of (plan.settingsFragments || [])) {
    if (frag.permissions) {
      allow = allow.concat(frag.permissions.allow || []);
      deny = deny.concat(frag.permissions.deny || []);
    }
  }
  return { allow: uniq(allow).sort(), deny: uniq(deny).sort() };
}

// Merge base settings template with pack permission fragments (+ optional
// existing settings on update, to preserve hand-added permissions while
// pruning permissions from packs that were deselected since oldLock).
function renderSettings(engsysRoot, plan, existingSettings, oldEngsysPermissions, backupSettings) {
  const base = JSON.parse(readText(path.join(engsysRoot, 'core', 'templates', 'settings.json.tmpl')));
  const engsysPerms = computeEngsysPermissions(engsysRoot, plan);
  let allow = engsysPerms.allow.slice();
  let deny = engsysPerms.deny.slice();

  if (existingSettings && existingSettings.permissions) {
    const oldAllow = new Set((oldEngsysPermissions && oldEngsysPermissions.allow) || []);
    const oldDeny = new Set((oldEngsysPermissions && oldEngsysPermissions.deny) || []);
    const bkpAllow = new Set((backupSettings && backupSettings.permissions && backupSettings.permissions.allow) || []);
    const bkpDeny = new Set((backupSettings && backupSettings.permissions && backupSettings.permissions.deny) || []);
    const userAllow = (existingSettings.permissions.allow || []).filter((p) => bkpAllow.has(p) || !oldAllow.has(p));
    const userDeny = (existingSettings.permissions.deny || []).filter((p) => bkpDeny.has(p) || !oldDeny.has(p));
    allow = allow.concat(userAllow);
    deny = deny.concat(userDeny);
  }

  base.permissions = {
    ...(existingSettings && existingSettings.permissions ? existingSettings.permissions : {}),
    ...(base.permissions || {}),
    allow: uniq(allow).sort(),
    deny: uniq(deny).sort(),
  };
  return JSON.stringify(base, null, 2) + '\n';
}

// .claude/settings.local.json is shared with Claude Code, which adds a rule to permissions.allow each time
// the user answers a prompt with "don't ask again" (#428). engsys owns only the template's keys plus
// crossSessionInbound; every other key in the existing file is kept as it is. For permissions.allow and
// permissions.deny, the template's entries (none today) are added to the file's own. A null
// `existingSettingsLocal` (no file, an unreadable one, or --force) renders the template alone.
const SETTINGS_LOCAL_OWNED = Object.freeze(['enabledMcpjsonServers', 'crossSessionInbound']);
// `servers`: { oldEngsys, inMcpJson } (#428 review, Minor). An enabledMcpjsonServers entry the file
// already has, that was not engsys's (not in oldEngsys) and is still defined in .mcp.json, is the user's
// approval of their own server, recorded by Claude Code: it stays.
function renderSettingsLocal(engsysRoot, plan, config = {}, existingSettingsLocal = null, servers = {}) {
  const base = JSON.parse(readText(path.join(engsysRoot, 'core', 'templates', 'settings.local.json.tmpl')));
  const existing = isPlainObject(existingSettingsLocal) ? existingSettingsLocal : null;
  const planServers = Object.keys(plan.mcpServers);
  const oldEngsys = new Set(servers.oldEngsys || []);
  const inMcpJson = new Set(servers.inMcpJson || []);
  const userServers = existing && Array.isArray(existing.enabledMcpjsonServers)
    ? existing.enabledMcpjsonServers.filter((n) => typeof n === 'string' && !oldEngsys.has(n) && inMcpJson.has(n))
    : [];
  base.enabledMcpjsonServers = uniq([...planServers, ...userServers]).sort();
  const msgCfg = resolveMessagingConfig(config);
  if (msgCfg) {
    const existingInbound = existing && typeof existing.crossSessionInbound === 'string'
      ? existing.crossSessionInbound
      : null;
    base.crossSessionInbound = (!msgCfg.hasExplicitInbound && existingInbound)
      ? existingInbound
      : msgCfg.inbound;
  }
  if (!existing) return JSON.stringify(base, null, 2) + '\n';
  const out = { ...existing };
  // An owned key engsys does not render this time (crossSessionInbound without messaging) is dropped,
  // as before #428.
  for (const key of SETTINGS_LOCAL_OWNED) if (!(key in base)) delete out[key];
  for (const [key, value] of Object.entries(base)) {
    if (key !== 'permissions') out[key] = value;
  }
  if (base.permissions || isPlainObject(existing.permissions)) {
    const own = isPlainObject(existing.permissions) ? existing.permissions : {};
    const tmpl = isPlainObject(base.permissions) ? base.permissions : {};
    const perms = { ...own, ...tmpl };
    for (const list of ['allow', 'deny']) {
      const mine = Array.isArray(own[list]) ? own[list] : [];
      const theirs = Array.isArray(tmpl[list]) ? tmpl[list] : [];
      if (mine.length || theirs.length || list in own) perms[list] = uniq([...mine, ...theirs]);
    }
    out.permissions = perms;
  }
  return JSON.stringify(out, null, 2) + '\n';
}

// #428 (option D): the reverse of the merge, for uninstall. Removes what engsys owns from a parsed
// settings.local.json (the owned keys, and any allow or deny entry the template contributes) and returns
// what is left, the user's own part. An allow or deny list, or the permissions object, that only engsys's
// entries filled is removed too. Returns null when `existing` is not a JSON object.
// `engsysServers`: the MCP servers engsys enabled. With it, only those leave enabledMcpjsonServers and the
// user's own approvals stay; without it (an older lock), the whole list is engsys's.
function unmergeSettingsLocal(engsysRoot, existing, engsysServers = null) {
  if (!isPlainObject(existing)) return null;
  const tmpl = JSON.parse(readText(path.join(engsysRoot, 'core', 'templates', 'settings.local.json.tmpl')));
  const tmplPerms = isPlainObject(tmpl.permissions) ? tmpl.permissions : {};
  const out = { ...existing };
  for (const key of [...SETTINGS_LOCAL_OWNED, ...Object.keys(tmpl).filter((k) => k !== 'permissions')]) delete out[key];
  if (Array.isArray(engsysServers) && Array.isArray(existing.enabledMcpjsonServers)) {
    const theirs = new Set(engsysServers);
    const mine = existing.enabledMcpjsonServers.filter((n) => !theirs.has(n));
    if (mine.length) out.enabledMcpjsonServers = mine;
  }
  if (isPlainObject(existing.permissions)) {
    const perms = { ...existing.permissions };
    for (const list of ['allow', 'deny']) {
      if (!Array.isArray(perms[list])) continue;
      const theirs = new Set(Array.isArray(tmplPerms[list]) ? tmplPerms[list] : []);
      const mine = perms[list].filter((e) => !theirs.has(e));
      if (mine.length) perms[list] = mine;
      else if (perms[list].length) delete perms[list]; // only engsys's entries were there
    }
    if (Object.keys(perms).length || !Object.keys(existing.permissions).length) out.permissions = perms;
    else delete out.permissions;
  }
  return out;
}

// #429 review round 3: every top-level key engsys owns in settings.local.json: the always-owned keys plus
// every key the template sets, except permissions, whose entries are handled by the un-merge.
function settingsLocalOwnedKeys(engsysRoot) {
  const tmpl = JSON.parse(readText(path.join(engsysRoot, 'core', 'templates', 'settings.local.json.tmpl')));
  return uniq([...SETTINGS_LOCAL_OWNED, ...Object.keys(tmpl).filter((k) => k !== 'permissions')]);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const NATURALIZE_PLACEHOLDER_RE = /^<naturalize:.*>$/;

// Deep-merge a fresh pack mcpServer definition with what's already on disk.
// The pack's own values win (keeps structure current across engsys updates),
// except where the fresh value is still an unfilled "<naturalize: ...>"
// placeholder and the existing value is a real, previously-naturalized
// replacement — that survives `engsys update` instead of being clobbered.
function mergeMcpServer(fresh, existing) {
  if (fresh === null || typeof fresh !== 'object' || Array.isArray(fresh)) {
    if (typeof fresh === 'string' && NATURALIZE_PLACEHOLDER_RE.test(fresh) &&
        typeof existing === 'string' && !NATURALIZE_PLACEHOLDER_RE.test(existing)) {
      return existing;
    }
    return fresh;
  }
  const out = {};
  for (const key of Object.keys(fresh)) {
    out[key] = mergeMcpServer(fresh[key], existing && existing[key]);
  }
  return out;
}

function filterUserMcpServers(existingMcp, oldEngsysMcpServers, backupMcp) {
  const existingServers = (existingMcp && existingMcp.mcpServers) || {};
  const oldSet = new Set(oldEngsysMcpServers || []);
  const bkpSet = new Set(Object.keys((backupMcp && backupMcp.mcpServers) || {}));
  const kept = {};
  for (const [name, srv] of Object.entries(existingServers)) {
    if (bkpSet.has(name) || !oldSet.has(name)) kept[name] = srv;
  }
  return kept;
}

function hasActiveMcpServers(plan, existingMcp, oldEngsysMcpServers, backupMcp) {
  if (Object.keys(plan.mcpServers || {}).length > 0) return true;
  if (!existingMcp) return false;
  return Object.keys(filterUserMcpServers(existingMcp, oldEngsysMcpServers, backupMcp)).length > 0;
}

function renderMcpJson(plan, existingMcp, oldEngsysMcpServers, backupMcp) {
  const existingServers = (existingMcp && existingMcp.mcpServers) || {};
  const servers = filterUserMcpServers(existingMcp, oldEngsysMcpServers, backupMcp);
  for (const [name, fresh] of Object.entries(plan.mcpServers || {})) {
    servers[name] = mergeMcpServer(fresh, existingServers[name]);
  }
  return JSON.stringify({ mcpServers: servers }, null, 2) + '\n';
}

// #401: hook_patterns become shell in post-edit-reminders.sh. A glob is written as a `case` pattern,
// so it may hold only path characters and glob syntax: letters, digits, `.`, `_`, `/`, `-`, `+`, `@`,
// `,`, `*`, `?`, `[`, `]`, and `|` between non-empty alternatives. No quote, `$`, backtick, `)`, `;`,
// `~`, backslash, space or line break can reach the hook. Braces are refused: bash does not
// brace-expand a case pattern, so `*.{ts,tsx}` never matched anything.
const HOOK_GLOB_RE = /^[A-Za-z0-9._\/+@,*?[\]-]+(\|[A-Za-z0-9._\/+@,*?[\]-]+)*$/;

// Throws on the first hook_patterns entry whose glob or reminder is not safe to write. runInstall
// calls it before the first write, and renderHook calls it again.
function validateHookPatterns(config) {
  const patterns = (config.naturalize && config.naturalize.hook_patterns) || [];
  if (!Array.isArray(patterns)) throw new Error('engsys.config: naturalize.hook_patterns must be a list. Nothing was installed.');
  patterns.forEach((p, i) => {
    const entry = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    const glob = entry.glob;
    if (typeof glob !== 'string' || !HOOK_GLOB_RE.test(glob)) {
      const braces = typeof glob === 'string' && /[{}]/.test(glob) ? ' Braces do not expand in a case pattern: write *.ts|*.tsx, not *.{ts,tsx}.' : '';
      throw new Error(`engsys.config: naturalize.hook_patterns[${i}].glob ${JSON.stringify(glob)} is not a safe path glob `
        + `(use letters, digits, . _ / - + @ , and the glob characters * ? [ ], with | between alternatives, e.g. *.ts|*.tsx).${braces} Nothing was installed.`);
    }
    const r = entry.reminder;
    if (typeof r !== 'string' && !(typeof r === 'number' && Number.isFinite(r))) {
      throw new Error(`engsys.config: naturalize.hook_patterns[${i}].reminder ${JSON.stringify(r) ?? String(r)} must be text. Nothing was installed.`);
    }
  });
  return patterns;
}

// A single-quoted shell literal: nothing inside it expands, and a `'` is closed, escaped and reopened.
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// A case pattern with each alternative led by `""`. The empty quotes match nothing extra, but they
// keep an alternative that is a shell word, such as `esac`, from being read as one.
const casePattern = (glob) => glob.split('|').map((alt) => `""${alt}`).join('|');

function renderHook(engsysRoot, config) {
  const tmpl = readText(path.join(engsysRoot, 'core', 'templates', 'post-edit-reminders.sh.tmpl'));
  const patterns = validateHookPatterns(config);
  let cases;
  if (!patterns.length) {
    cases = '  # No project reminders configured yet. Add them under naturalize.hook_patterns.';
  } else {
    cases = patterns
      .map((p) => `  ${casePattern(p.glob)})\n    printf '%s\\n' ${shellQuote(`↳ ${p.reminder}`)} ;;`)
      .join('\n');
  }
  return fill(tmpl, { REMINDER_CASES: cases });
}

const HARNESS_NAMES = ['claude', 'copilot', 'antigravity'];

// One harness name: claude, copilot, antigravity (or its alias agy), or all.
function harnessName(raw, where = '') {
  const h = String(raw).trim().toLowerCase();
  if (h === 'agy') return 'antigravity';
  if (h === 'all' || HARNESS_NAMES.includes(h)) return h;
  throw new Error(`unknown harness '${raw}'${where} — must be one of: claude, copilot, antigravity, all`);
}

// The harnesses `harness:` selects, in a fixed order with no repeats. It takes one name, `all`, a YAML list of
// names such as [claude, antigravity], or the same list written with commas, as `--harness claude,antigravity`
// passes it (engsys#534). A list that names `all` selects all three. With no `harness:` at all it is claude; any
// other value that is not a name (0, false, null, a mapping) is refused, never read as claude.
function normalizeHarnesses(raw) {
  if (raw === undefined) return ['claude'];
  if (typeof raw === 'string' && raw.includes(',')) raw = raw.split(',');
  if (Array.isArray(raw)) {
    if (!raw.length) throw new Error('the harness list is empty — name at least one of: claude, copilot, antigravity, all');
    const names = raw.map((entry, i) => {
      if (typeof entry !== 'string' || !entry.trim()) {
        throw new Error(`harness list entry ${i + 1} (${JSON.stringify(entry)}) is not a harness name — must be one of: claude, copilot, antigravity, all`);
      }
      return harnessName(entry, ' in the harness list');
    });
    if (names.includes('all')) return [...HARNESS_NAMES];
    return HARNESS_NAMES.filter((n) => names.includes(n));
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`harness ${JSON.stringify(raw)} is not a harness name — must be one of: claude, copilot, antigravity, all, or a list of them`);
  }
  const h = harnessName(raw);
  return h === 'all' ? [...HARNESS_NAMES] : [h];
}

// The selection as one label: the harness name, `all` for all three, or a list such as [claude, antigravity].
function normalizeHarness(raw) {
  const list = normalizeHarnesses(raw);
  if (list.length === HARNESS_NAMES.length) return 'all';
  return list.length === 1 ? list[0] : `[${list.join(', ')}]`;
}

// The security tier (nyx and every `security: true` agent) runs on Claude Opus 4.8 on every harness,
// with no override: Opus 4.8 is the only model the security lane is cleared to run on.
const SECURITY_MODEL = 'claude-opus-4-8';
// How each harness spells that one model. `null` = the harness cannot run Claude Opus 4.8, so a
// security-tier agent renders there as a refusal stub instead of being mapped to another model.
const SECURITY_MODEL_BY_HARNESS = {
  claude: SECURITY_MODEL,
  copilot: 'claude-opus-4.8',
  antigravity: null,
};

const HARNESS_DEFAULT_MODEL_TIERS = {
  claude: {
    judgement: 'opus',
    execution: 'sonnet',
    security: SECURITY_MODEL_BY_HARNESS.claude,
    escalation: 'fable',
    fast: 'haiku',
  },
  copilot: {
    judgement: 'claude-opus-5.5',
    execution: 'claude-sonnet-5.5',
    security: SECURITY_MODEL_BY_HARNESS.copilot,
    escalation: 'claude-opus-5.5',
    fast: 'claude-haiku-5.5',
  },
  antigravity: {
    judgement: ANTIGRAVITY_MODELS.judgement,
    execution: ANTIGRAVITY_MODELS.execution,
    security: SECURITY_MODEL_BY_HARNESS.antigravity,
    escalation: ANTIGRAVITY_MODELS.escalation,
    fast: ANTIGRAVITY_MODELS.fast,
  },
};

// Security-tier agent names that a `models:` key could target directly. nyx is always one; callers
// that know the installed persona set pass every `security: true` agent as well.
const DEFAULT_SECURITY_AGENTS = ['nyx'];

// Reject any engsys.config `models:` entry that would move the security tier off Claude Opus 4.8:
// `models.security`, or a key naming a security-tier agent (nyx, or any `security: true` agent).
// Throws with a message naming the key and the only accepted value; returns nothing on success.
function validateModelsConfig(config = {}, securityAgents = DEFAULT_SECURITY_AGENTS) {
  const m = (config && config.models && typeof config.models === 'object') ? config.models : null;
  if (!m) return;
  const guarded = new Set(['security', ...securityAgents.map((a) => String(a).toLowerCase())]);
  for (const [key, value] of Object.entries(m)) {
    if (!guarded.has(String(key).toLowerCase())) continue;
    if (String(value == null ? '' : value).trim() !== SECURITY_MODEL) {
      throw new Error(
        `engsys.config models.${key} = '${value}' is not allowed: the security tier (nyx and every ` +
        `\`security: true\` agent) always runs on ${SECURITY_MODEL}. Remove models.${key} or set it to ${SECURITY_MODEL}.`
      );
    }
  }
}

function resolveModelTiers(config = {}, harness = 'claude') {
  validateModelsConfig(config);
  const h = (harness === 'copilot' || harness === 'antigravity') ? harness : 'claude';
  const defaults = HARNESS_DEFAULT_MODEL_TIERS[h];
  const m = (config && config.models && typeof config.models === 'object') ? config.models : {};
  return {
    judgement: m.judgement || m.judgment || m.opus || defaults.judgement,
    execution: m.execution || m.sonnet || defaults.execution,
    // Never configurable: validateModelsConfig rejects anything but SECURITY_MODEL, and the value is
    // the harness's own spelling of that model (null where the harness cannot run it).
    security: defaults.security,
    escalation: m.escalation || m.fable || m.top || defaults.escalation,
    fast: m.fast || m.haiku || defaults.fast,
  };
}

function classifyPersonaTier(rawModel, isSecurity) {
  const v = String(rawModel || '').trim().toLowerCase();
  if (isSecurity || v === 'claude-opus-4-8' || v === 'claude-opus-4.8' || v === 'security') {
    return { tier: 'security', effort: 'high' };
  }
  if (v === 'sonnet' || v.includes('sonnet') || v === 'execution') {
    return { tier: 'execution', effort: 'medium' };
  }
  if (v === 'haiku' || v.includes('haiku') || v === 'fast' || v === 'flash' || v.includes('flash')) {
    return { tier: 'fast', effort: 'low' };
  }
  return { tier: 'judgement', effort: 'high' };
}

// A frontmatter line that marks a persona security-tier: `security:` (any key case) set to a YAML
// true (true / yes / on, any case, optionally quoted).
const SECURITY_LINE_RE = /^security\s*:\s*(["']?)(true|yes|on)\1\s*(#.*)?$/i;
function isSecurityFrontmatterLine(line) {
  return SECURITY_LINE_RE.test(String(line).trim());
}
// True when a persona markdown file's frontmatter marks it security-tier.
function isSecurityPersona(agentMarkdown) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(String(agentMarkdown));
  return Boolean(m && m[1].split(/\r?\n/).some(isSecurityFrontmatterLine));
}

// Read the persona frontmatter fields the renderers need. `tools` is null when the persona has no
// `tools:` line, which means it inherits every tool the session has (the v1.16.0 default).
function personaFrontmatter(agentMarkdown) {
  // CRLF files (e.g. a Windows checkout) parse like LF ones, so the security pin can never be skipped.
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(String(agentMarkdown).replace(/\r\n/g, '\n'));
  if (!m) return null;
  const fmLines = m[1].split('\n');
  let rawModel = '';
  let isSecurity = false;
  let tools = null;
  let name = '';
  let description = '';
  for (const line of fmLines) {
    if (/^model\s*:/.test(line)) rawModel = line.slice(line.indexOf(':') + 1).trim();
    if (isSecurityFrontmatterLine(line)) isSecurity = true;
    if (/^name\s*:/.test(line)) name = line.slice(line.indexOf(':') + 1).trim();
    if (/^description\s*:/.test(line)) description = line.slice(line.indexOf(':') + 1).trim();
    if (/^tools\s*:/.test(line)) {
      tools = line.slice(line.indexOf(':') + 1).trim()
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
    }
  }
  return { fmLines, body: m[2], rawModel, isSecurity, tools, name, description };
}

// A security-tier agent on a harness that cannot run Claude Opus 4.8: keep the name so delegation
// resolves, map it to no model, and make its only behavior a refusal that escalates.
function renderSecurityRefusalStub(fm, harnessLabel) {
  const name = fm.name || 'security-agent';
  const lines = [
    '---',
    `name: ${name}`,
    `description: UNSUPPORTED on ${harnessLabel}. ${name} is a security-tier agent that runs only on ${SECURITY_MODEL}, which ${harnessLabel} cannot run. Do not delegate security work to it here; escalate to a Claude Code session.`,
    'security: true',
    'unsupported: true',
    'tier: security',
    'enable_write_tools: false',
    '---',
    '',
    `# ${name} — unsupported on ${harnessLabel}`,
    '',
    `This agent is a security-tier agent. It runs only on Claude Opus 4.8 (\`${SECURITY_MODEL}\`), and ${harnessLabel} cannot run that model. engsys does not substitute another model for security work.`,
    '',
    'If you were invoked: do not perform the task. Reply with exactly this hand-back and nothing else:',
    '',
    '```',
    `STATUS: INCOMPLETE — ${name} is unsupported on ${harnessLabel}; escalate to the operator to run ${name} in a Claude Code session on ${SECURITY_MODEL}.`,
    '```',
    '',
  ];
  return lines.join('\n');
}

// Translate a persona markdown file for Claude or Copilot (.claude/agents/<name>.md)
// when `harness: copilot` or when a custom `models:` block is configured in engsys.config.yaml.
// A security-tier persona always renders the harness's spelling of SECURITY_MODEL.
function renderAgentForHarness(agentMarkdown, harness = 'claude', config = {}) {
  const hasCustomModels = Boolean(config && config.models && typeof config.models === 'object' && Object.keys(config.models).length > 0);
  if (hasCustomModels) validateModelsConfig(config);
  const fm = personaFrontmatter(agentMarkdown);
  if (!fm) return agentMarkdown;
  const h = harness === 'copilot' ? 'copilot' : 'claude';
  const { tier } = classifyPersonaTier(fm.rawModel, fm.isSecurity);
  // A security-tier persona is always rewritten to the security model, even with no models: block.
  if (h === 'claude' && !hasCustomModels && tier !== 'security') return agentMarkdown;
  const tiers = resolveModelTiers(config, h);
  const targetModel = tier === 'security' ? SECURITY_MODEL_BY_HARNESS[h] : (tiers[tier] || fm.rawModel);
  const updatedLines = fm.fmLines.map((line) => (/^model\s*:/.test(line) ? `model: ${targetModel}` : line));
  // A security-tier persona with no model: line gets one, so it never inherits the session's model.
  if (tier === 'security' && !fm.fmLines.some((l) => /^model\s*:/.test(l))) updatedLines.push(`model: ${targetModel}`);
  return `---\n${updatedLines.join('\n')}\n---\n${fm.body}`;
}

// Translate a persona markdown file for Antigravity (.agents/agents/<name>.md):
// 1. Maps Claude tier aliases (`opus`, `sonnet`, `haiku`) to the agy model id for the persona's tier, from
//    antigravity-models.conf or a `models:` override. agy ids carry the effort level (gemini-4-neon-high), and
//    the default ids match the `effort:` line written below.
// 2. A security-tier persona (`security: true`, or the Opus 4.8 pin) renders as a refusal stub:
//    Antigravity cannot run Claude Opus 4.8, and security work is never mapped to another model.
// 3. Read-only critic personas (a `tools:` line without Edit and without Bash, per NA-PS-1) receive
//    `enable_write_tools: false`; implementer personas and personas with no `tools:` line (full tool
//    set) receive `enable_write_tools: true`.
// The effort an agy id runs at: its last part when that is an effort level (agy ids carry it, and agy refuses
// a different --effort beside them), else `fallback`.
function agyEffortOf(id, fallback) {
  const m = /-(none|low|medium|high|xhigh|max)$/.exec(String(id || ''));
  return m ? m[1] : fallback;
}

function renderAntigravityAgent(agentMarkdown, config = {}) {
  const fm = personaFrontmatter(agentMarkdown);
  if (!fm) return agentMarkdown;
  const { tier, effort } = classifyPersonaTier(fm.rawModel, fm.isSecurity);
  if (tier === 'security') {
    validateModelsConfig(config);
    return renderSecurityRefusalStub(fm, 'Antigravity');
  }
  const canWrite = fm.tools === null || fm.tools.includes('Edit') || fm.tools.includes('Bash');
  const tiers = resolveModelTiers(config, 'antigravity');
  const agyModel = tiers[tier] || tiers.judgement;
  const filteredLines = fm.fmLines
    .filter((l) => !/^(enable_write_tools|tier|effort)\s*:/.test(l))
    .map((l) => (/^model\s*:/.test(l) ? `model: ${agyModel}` : l));
  filteredLines.push(`tier: ${tier}`);
  filteredLines.push(`effort: ${agyEffortOf(agyModel, effort)}`);
  filteredLines.push(`enable_write_tools: ${canWrite ? 'true' : 'false'}`);
  return `---\n${filteredLines.join('\n')}\n---\n${fm.body}`;
}

// The string a command's frontmatter value stands for: the text of a "double" (JSON) or 'single' quoted value,
// else the raw text after the colon, taken literally (so `[slug] [keep|kill]` or `<slug> [--channel #name]` is
// the hint as written, never a YAML list or a cut-off comment).
function frontmatterText(raw) {
  const v = String(raw).trim();
  if (/^"(?:[^"\\]|\\.)*"$/.test(v)) {
    try { return JSON.parse(v); } catch { /* a YAML-only escape: keep the text between the quotes */ return v.slice(1, -1); }
  }
  if (/^'(?:[^']|'')*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

// Characters YAML 1.2 does not allow in a document (outside its printable set), plus the line and paragraph
// separators, which YAML 1.1 reads as line breaks.
const YAML_UNPRINTABLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F\u2028\u2029\uFFFE\uFFFF]/;
// The escapes a YAML double-quoted scalar allows.
const YAML_DQ_ESCAPE = /\\(?:[0abtnvfre "/\\N_LP\t]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})/y;
// A plain value both YAML 1.1 and 1.2 read as a boolean or an integer, and that the renderer keeps typed.
const YAML_TYPED = /^(true|false|0|[1-9][0-9]*)$/;
// A plain value some YAML parser reads as something other than a string: booleans in any case (True, FALSE; only
// the lowercase forms pass, through YAML_TYPED), YAML 1.1's yes/no/on/off and nulls, and
// anything that starts like a number, date, time or special float (a digit, +, -, .).
const YAML_RETYPED = /^(true|false|yes|no|on|off|y|n|null|~|[-+.0-9].*)$/i;

function yamlScalarProblem(v) {
  if (YAML_UNPRINTABLE.test(v)) return 'holds a character outside YAML\'s printable set (or a U+2028/U+2029 line separator)';
  if (v.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(v)) return 'unterminated or malformed double-quoted value';
    for (let i = 1; i < v.length - 1; i++) {
      if (v[i] !== '\\') continue;
      YAML_DQ_ESCAPE.lastIndex = i;
      const m = YAML_DQ_ESCAPE.exec(v);
      if (!m) return `double-quoted value has an escape YAML does not allow: ${v.slice(i, i + 4)}`;
      i += m[0].length - 1;
    }
    return null;
  }
  if (v.startsWith("'")) return /^'(?:[^']|'')*'$/.test(v) ? null : 'unterminated or malformed single-quoted value';
  if (/^[[\]{}&*!|>%@`,#]/.test(v) || /^[-?:](\s|$)/.test(v)) return `plain value starts with a YAML indicator: ${v.slice(0, 40)}`;
  if (/:(\s|$)/.test(v)) return `plain value holds ": " (quote it): ${v.slice(0, 60)}`;
  if (/\s#/.test(v)) return `plain value holds " #", which YAML reads as a comment (quote it): ${v.slice(0, 60)}`;
  if (YAML_TYPED.test(v)) return null;
  if (YAML_RETYPED.test(v)) return `plain value some YAML parser reads as a boolean, null, number, date or time (quote it): ${v.slice(0, 40)}`;
  return null;
}

// Problems that keep a skill file's frontmatter from parsing, in a strict YAML parser, as a mapping of strings
// (with one level of nested string mappings, such as `metadata:`, and the plain values true, false and decimal
// integers). Antigravity (agy 1.6.0) refuses a SKILL.md whose frontmatter fails to parse and drops the skill
// (engsys#519). The check accepts a small subset of YAML and refuses what it knows a strict or YAML 1.1 parser
// refuses or retypes; it is no full YAML validator.
//   key: "double-quoted"   key: 'single-quoted'   key: plain text   key: | (or >), then indented lines
// Plain text may not start with a YAML indicator ([ { & * ! | > % @ ` , # " ' or "- ", "? ", ": "), hold ": " or
// " #", or start like a number, date or YAML 1.1 boolean. No key may repeat, and no line may hold a tab or a
// character outside YAML's printable set. A block scalar ends at the first line indented less than its first line.
function skillFrontmatterProblems(markdown) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(String(markdown));
  if (!m) return ['no frontmatter between --- lines at the top'];
  const problems = [];
  let openKey = null; // a top-level key with an empty value, whose nested lines follow
  let nested = 0;
  let nestedKeys = new Set();
  const topKeys = new Set();
  let blockIndent = -1; // inside a | or > block scalar: its content indent (0 until its first line is seen)
  const lines = m[1].split(/\r?\n/);
  lines.forEach((line, i) => {
    const where = `frontmatter line ${i + 1}`;
    if (!line.trim()) return;
    const indent = /^ */.exec(line)[0].length;
    if (blockIndent >= 0) {
      if (blockIndent === 0 && indent > 0) blockIndent = indent;
      if (blockIndent > 0 && indent >= blockIndent) {
        if (YAML_UNPRINTABLE.test(line)) problems.push(`${where}: character outside YAML's printable set`);
        return;
      }
      blockIndent = -1;
    }
    if (/\t/.test(line)) { problems.push(`${where}: tab character`); return; }
    const kv = /^ *([A-Za-z][A-Za-z0-9_.-]*):(?:[ ]([\s\S]*))?$/.exec(line);
    if (!kv) { problems.push(`${where}: not "key: value": ${line.slice(0, 60)}`); return; }
    const v = (kv[2] || '').trim();
    if (indent > 0) {
      if (!openKey) { problems.push(`${where}: indented line outside a nested mapping`); return; }
      if (nestedKeys.has(kv[1])) problems.push(`${where}: ${openKey}.${kv[1]} repeats a key`);
      nestedKeys.add(kv[1]);
      nested++;
      if (!v) { problems.push(`${where}: ${kv[1]} has no value`); return; }
    } else {
      if (openKey && !nested) problems.push(`frontmatter: ${openKey} has no value`);
      openKey = null; nested = 0; nestedKeys = new Set();
      if (topKeys.has(kv[1])) problems.push(`${where}: ${kv[1]} repeats a key`);
      topKeys.add(kv[1]);
      if (!v) { openKey = kv[1]; return; }
      if (/^[|>][-+]?$/.test(v)) {
        if (!/^ /.test(lines[i + 1] || '')) problems.push(`${where} (${kv[1]}): block scalar with no indented text`);
        blockIndent = 0;
        return;
      }
    }
    const p = yamlScalarProblem(v);
    if (p) problems.push(`${where} (${kv[1]}): ${p}`);
  });
  if (openKey && !nested) problems.push(`frontmatter: ${openKey} has no value`);
  return problems;
}

// `v` as a quoted YAML scalar that reads back as the string `v`: "double-quoted" when that needs no escape,
// 'single-quoted' when `v` holds a double quote or backslash but no single quote and nothing unprintable, else
// double-quoted with escapes, where anything outside YAML's printable set (C0 and C1 controls, tab, NEL, U+2028,
// U+2029) is written as \uXXXX.
function yamlQuote(v) {
  const str = String(v);
  const unprintable = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\uFFFE\uFFFF]/;
  if (!/["\\]/.test(str) && !unprintable.test(str)) return `"${str}"`;
  if (!str.includes("'") && !unprintable.test(str)) return `'${str}'`;
  return '"' + str.replace(/[\\"]/g, (c) => `\\${c}`).replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\uFFFE\uFFFF]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) + '"';
}

// Convert a core slash command (core/commands/<cmd>.md) into an Antigravity skill
// (.agents/skills/<cmd>/SKILL.md) with valid name + description YAML frontmatter. Every value is written quoted
// (yamlQuote), so the frontmatter parses as a mapping of strings whatever the source holds (engsys#519: agy 1.6.0
// refused promote and spike, whose unquoted `argument-hint: [...]` is a YAML flow sequence). A plain true, false
// or decimal integer stays typed. The renderer carries one `key: value` per line and throws on anything else (a
// block scalar, a nested mapping or list, an indented continuation), so no value is lost or cut short.
function renderCommandSkillMd(cmdFileName, cmdMarkdown) {
  const stem = cmdFileName.replace(/\.md$/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(cmdMarkdown);
  const lines = [`name: ${yamlQuote(stem)}`];
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      if (!line.trim() || /^#/.test(line)) continue;
      const kv = /^([A-Za-z][A-Za-z0-9_-]*)\s*:([\s\S]*)$/.exec(line);
      const raw = kv ? kv[2].trim() : '';
      if (!kv || !raw || /^[|>][-+0-9]*$/.test(raw)) {
        throw new Error(`${cmdFileName}: frontmatter line '${line.trim().slice(0, 60)}' is not a one-line 'key: value'; the Antigravity skill renderer carries only those`);
      }
      if (kv[1] === 'name') continue;
      lines.push(`${kv[1]}: ${YAML_TYPED.test(raw) ? raw : yamlQuote(frontmatterText(raw))}`);
    }
    return `---\n${lines.join('\n')}\n---\n${m[2]}`;
  }
  lines.push(`description: ${yamlQuote(`engsys /${stem} workflow skill.`)}`);
  return `---\n${lines.join('\n')}\n---\n\n${cmdMarkdown}`;
}

// An engsys workflow doc as Antigravity reads it from .agents/workflows/ (engsys#521). agy loads that directory as
// its own workflows, each of which must open with YAML frontmatter; engsys's docs open with a `#` heading, so agy
// refused all of them, and read a later `---` rule as a frontmatter fence. This puts a quoted `description` (the
// first heading) ahead of the unchanged body. A doc that already opens with valid frontmatter is left as it is.
function renderAntigravityWorkflow(markdown) {
  const md = String(markdown);
  if (/^---\r?\n/.test(md) && skillFrontmatterProblems(md).length === 0) return md;
  const heading = /^#\s+(.+?)\s*$/m.exec(md);
  const description = heading ? heading[1].replace(/`/g, '') : 'engsys workflow';
  return `---\ndescription: ${yamlQuote(description)}\n---\n\n${md}`;
}

// agy 1.6.0 cuts a rule file (GEMINI.md, AGENTS.md) at this many bytes, on a line boundary, and the cut lands on
// the PROJECT-FACTS region at the end (agy-customizations/docs/rules.md; engsys#522).
const AGY_RULE_FILE_LIMIT = 24000;

// The `## Slash commands` section as Antigravity reads it: the command names only. Each command is also an
// Antigravity skill whose SKILL.md frontmatter carries the same description, which agy already lists, so the
// per-command lines only repeat it and push the rule file past AGY_RULE_FILE_LIMIT (engsys#522).
function agyCommandsSection(out, { claudeCommands = true } = {}) {
  return out.replace(/## Slash commands\n[\s\S]*?(?=\n## )/, (section) => {
    const names = [...section.matchAll(/^- `(\/[A-Za-z0-9_-]+)`/gm)].map((m) => `\`${m[1]}\``);
    if (!names.length) return section;
    const where = claudeCommands ? '; under Claude Code it is `.claude/commands/<name>.md`' : '';
    return [
      '## Slash commands',
      '',
      `engsys commands: ${names.join(', ')}. Under Antigravity each one is a skill, invoked as \`/<name>\`, with its description in \`.agents/skills/<name>/SKILL.md\`${where}.`,
      '',
    ].join('\n');
  });
}

// The stack-pack sections as Antigravity workspace rule files (.agents/rules/<name>.md, `trigger: always_on`),
// which agy loads beside GEMINI.md and AGENTS.md (agy-customizations/SKILL.md; engsys#522). Each file stays far
// under the per-file limit. All always-on rules share agy's 20,000-token rules budget; agy demotes rules over it
// to file-path pointers the agent reads on demand, so a project with many packs keeps every rule reachable.
function agyStackRuleFiles(stackFragments = []) {
  return stackFragments.map((f) => ({
    name: `engsys-stack-${String(f.pack).replace(/[^A-Za-z0-9_-]+/g, '-')}.md`,
    content: `---\ntrigger: always_on\n---\n\n${String(f.text).trim()}\n`,
  }));
}

// Where the stack-pack sections are in a rendered file: the joined fragment text renderClaudeMd wrote.
function stackBlockSpan(out, stackFragments) {
  if (!stackFragments || !stackFragments.length) return null;
  const block = stackFragments.map((f) => f.text).join('\n\n');
  const start = out.indexOf(block);
  return start < 0 ? null : { start, end: start + block.length, block };
}

// What agy's per-file cut drops from a rendered rule file, or null when the file fits. Names the part the
// 24,000th byte falls in (`kind`): a stack-pack section ('stack'), the PROJECT-FACTS region ('facts'), or a core
// section ('core'). A cut after the region's END marker leaves the region whole: when the stack-pack sections
// follow the region (a shared AGENTS.md), such a cut drops only them and the comment before them ('stack').
// Every offset is in bytes, as the limit is (engsys#535).
function agyRuleFileOverflow(text, stackFragments = []) {
  const s = String(text);
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= AGY_RULE_FILE_LIMIT) return null;
  const cut = AGY_RULE_FILE_LIMIT;
  const byteAt = (charIndex) => Buffer.byteLength(s.slice(0, charIndex), 'utf8');
  const startAt = s.indexOf(PF_START);
  const endAt = startAt < 0 ? -1 : s.indexOf(PF_END, startAt);
  const facts = startAt < 0 ? null : { start: byteAt(startAt), end: endAt < 0 ? buf.length : byteAt(endAt + PF_END.length) };
  const charSpan = stackBlockSpan(s, stackFragments);
  const span = charSpan ? { start: byteAt(charSpan.start), end: byteAt(charSpan.end) } : null;
  let cause;
  let kind;
  if (span && cut >= span.start && cut < span.end) kind = 'stack';
  else if (facts && cut >= facts.start && cut < facts.end) kind = 'facts';
  else if (facts && span && cut >= facts.end && span.start >= facts.end) kind = 'stack';
  else kind = 'core';
  if (kind === 'stack') cause = 'part of the stack-pack sections (Antigravity also loads them from .agents/rules/)';
  else if (kind === 'facts') cause = 'part of the PROJECT-FACTS region; shorten the project facts';
  else {
    const heads = buf.subarray(0, cut).toString('utf8').match(/^## .*$/gm) || [];
    cause = `engsys rules from the ${heads.length ? heads[heads.length - 1].slice(3) : 'top'} section on`;
  }
  return { bytes: buf.length, cause, kind };
}

// The body of the Model strategy section as Antigravity reads it: each engsys tier as an agy model id.
function agyModelStrategyLines(config = {}) {
  const tiers = resolveModelTiers(config, 'antigravity');
  return [
    `Google Antigravity runs each engsys tier on an agy model id whose last part is the thinking effort (\`-low\`, \`-medium\`, \`-high\`, \`-xhigh\`); \`agy models\` lists the ids your account offers. Subagents take \`Model: "pro" | "inherit"\` on \`invoke_subagent\`. Override a tier with \`models:\` in \`engsys.config.yaml\`:`,
    '',
    `- **Execution roles** (\`isabelle\`, \`bert\`, \`aaron\`, \`patricia\`, \`jos\`, \`sandy\`): \`model: ${tiers.execution}\`, \`effort: ${agyEffortOf(tiers.execution, 'medium')}\`.`,
    `- **Judgement & architecture roles** (\`melvin\`, \`jody\`, \`leith\`, \`gary\`, \`otto\`, \`marcelo\`, \`deandre\`): \`model: ${tiers.judgement}\`, \`effort: ${agyEffortOf(tiers.judgement, 'high')}\`.`,
    `- **Security role** (\`nyx\` and every \`security: true\` agent): **unsupported on Antigravity**. It runs only on Claude Opus 4.8 (\`${SECURITY_MODEL}\`), which Antigravity cannot run, so \`.agents/agents/nyx.md\` is a refusal stub; escalate security work to a Claude Code session.`,
    `- **Fast research & probes** (\`steve\`, \`research\` subagent): \`model: ${tiers.fast}\` (\`effort: ${agyEffortOf(tiers.fast, 'low')}\`) for quick read-only file/codebase searches; escalate to \`${tiers.escalation}\` for deep synthesis.`,
  ];
}

// Worker providers whose CLI reads AGENTS.md from the worktree it runs in: Codex CLI loads it natively
// (docs/harness-adaptation-guide.md, Phase 3), and the copilot adapter runs GitHub Copilot CLI, which reads it.
const AGENTS_MD_PROVIDERS = ['codex', 'copilot'];

// What besides Antigravity reads AGENTS.md in an install: GitHub Copilot CLI when it is a harness, and each
// enabled worker provider in AGENTS_MD_PROVIDERS. agy loads both GEMINI.md and AGENTS.md as always-on rules
// (agy-customizations/docs/rules.md), so an Antigravity install writes the rules into one of them (engsys#527).
function agentsMdReaders(harnesses = [], providerNames = []) {
  const readers = [];
  if (harnesses.includes('copilot')) readers.push('GitHub Copilot CLI');
  for (const p of AGENTS_MD_PROVIDERS) if (providerNames.includes(p)) readers.push(`the ${p} worker provider`);
  return readers;
}

// GEMINI.md when AGENTS.md holds the rules (engsys#527). agy loads both files as always-on rules in one shared
// budget, so this one points at AGENTS.md and repeats none of it: no core rules, no PROJECT-FACTS region, no
// stack sections. `agyModels` adds agy's model ids, for an AGENTS.md written for Claude Code or Copilot CLI.
function renderGeminiPointer(claudeMdContent, config = {}, { readers = [], agyModels = false } = {}) {
  const title = /^# (.*?) — Claude Code working notes/m.exec(claudeMdContent);
  const why = readers.length ? ` It is kept whole in \`AGENTS.md\` because ${readers.length > 1 ? `${readers.slice(0, -1).join(', ')} and ${readers[readers.length - 1]}` : readers[0]} read${readers.length > 1 ? '' : 's'} that file too.` : '';
  const lines = [
    `# ${title ? title[1] : 'Project'} — Antigravity working notes`,
    '',
    `Antigravity loads \`AGENTS.md\` beside this file as always-on rules. The engsys rules and this project's facts (the PROJECT-FACTS region) are there, and this file does not repeat them, so they count once against Antigravity's rules budget.${why}`,
  ];
  if (agyModels) lines.push('', '## Model strategy under Antigravity', '', ...agyModelStrategyLines(config));
  return `${lines.join('\n')}\n`;
}

// Render the Claude Code working notes for another harness. `agyRules` (default: harness is antigravity) keeps
// the file under Antigravity's rule-file limit; pass it for AGENTS.md in any install that includes Antigravity,
// since agy loads AGENTS.md as a rule file too.
// `stackFragments` (renderClaudeMd's plan.claudeFragments) lets it move the stack-pack sections: under
// Antigravity alone they become .agents/rules/ files (agyStackRuleFiles) and the notes keep a pointer; in an
// AGENTS.md shared with Claude Code or Copilot CLI they move after PROJECT-FACTS, so agy's cut drops only stack
// detail it also loads from .agents/rules/. `stackLast` gives an Antigravity-only AGENTS.md the shared layout too,
// for the worker providers that read it and not .agents/rules/ (engsys#527).
function renderAgentsMd(claudeMdContent, harness, config = {}, { agyRules = harness === 'antigravity', stackFragments = [], stackLast = false } = {}) {
  let out = claudeMdContent.replace(
    /^# (.*?) — Claude Code working notes/m,
    '# $1 — Agent working notes'
  );
  if (agyRules) out = agyCommandsSection(out, { claudeCommands: harness !== 'antigravity' });
  const span = agyRules ? stackBlockSpan(out, stackFragments) : null;
  if (span) {
    const rest = out.slice(0, span.start) + out.slice(span.end).replace(/^\n+/, '');
    if (harness === 'antigravity' && !stackLast) {
      const packs = stackFragments.map((f) => `\`${f.pack}\``).join(', ');
      const pointer = `## Stack\n\nAntigravity loads the conventions of this project's stack packs (${packs}) as always-on rules from \`.agents/rules/engsys-stack-*.md\`.\n\n`;
      out = out.slice(0, span.start) + pointer + out.slice(span.end).replace(/^\n+/, '');
    } else {
      out = `${rest.replace(/\s*$/, '')}\n\n<!-- engsys: stack-pack sections, last so Antigravity's 24,000-byte cut drops only these (it also loads them from .agents/rules/) -->\n\n${span.block}\n`;
    }
  }
  if (agyRules && harness !== 'antigravity') {
    // AGENTS.md shared by Claude Code or Copilot CLI with Antigravity: name each harness's hooks briefly.
    const claudeHooks = harness === 'copilot'
      ? 'Claude Code runs the engsys hooks wired in `.claude/settings.json`, and GitHub Copilot CLI the same set from `.github/copilot/settings.json`'
      : 'Claude Code runs the engsys hooks wired in `.claude/settings.json`';
    out = out.replace(/## Hooks\n\n[^\n]*\n/, [
      '## Hooks',
      '',
      `${claudeHooks}: post-edit reminders after edits to sensitive files, and re-ground hooks after a context compaction (\`compact\`) and after \`/clear\`, \`--continue\` or \`--resume\` (\`clear|resume\`), which re-inject the § Subagent orchestration discipline. Antigravity runs two, from \`.agents/hooks.json\`: the fleet relay inbox and the Fleet Health Desk weather check. Run \`/fleet-prime\` to re-ground on demand.`,
      '',
    ].join('\n'));
  }
  if (harness === 'antigravity') {
    out = out.replace(
      '`<engsys-root>` = `.claude/`',
      '`<engsys-root>` = `.agents/` (or `.claude/` when dual-installed)'
    );
    const agyStrategy = ['## Model strategy', '', ...agyModelStrategyLines(config)].join('\n');
    out = out.replace(/## Model strategy[\s\S]*?(?=\n## Worker providers)/, agyStrategy + '\n');
    // The Claude Code hooks paragraph names hooks that do not run under Antigravity (engsys#485).
    out = out.replace(/## Hooks\n\n[^\n]*\n/, [
      '## Hooks',
      '',
      'Under Antigravity, `.agents/hooks.json` runs two engsys hooks, at session start and before each model call: the fleet relay inbox (`.agents/hooks/fleet-inbox.mjs`) and the Fleet Health Desk weather check (`.agents/hooks/weather-check.mjs`). The other Claude Code hooks have no Antigravity equivalent; engsys\'s `docs/harness-adaptation-guide.md` lists them. Run `/fleet-prime` to re-ground on demand.',
      '',
    ].join('\n'));
    out = out.replace(
      /End commit messages with the harness-matched `Co-Authored-By` trailer[^\n]*\./,
      'End commit messages with the `Co-Authored-By: Google Antigravity <noreply@google.com>` trailer.'
    );
  } else if (harness === 'copilot') {
    const tiers = resolveModelTiers(config, 'copilot');
    const copilotNote = [
      '',
      `**GitHub Copilot CLI Tier Mapping (\`models:\` in \`engsys.config.yaml\`):**`,
      `- **Judgement / Architecture (\`opus\` personas):** \`${tiers.judgement}\` (\`--reasoning-effort high\`)`,
      `- **Execution (\`sonnet\` personas):** \`${tiers.execution}\` (\`--reasoning-effort medium\`)`,
      `- **Security (\`nyx\`, every \`security: true\` agent):** \`${tiers.security}\` (Claude Opus 4.8, \`--reasoning-effort high\`); not overridable`,
      `- **Fast / Probes (\`haiku\`):** \`${tiers.fast}\` (\`--reasoning-effort low\`)`,
      '- Override any tier except security in `engsys.config.yaml` under `models:` (e.g. `claude-opus-5.5`, `claude-sonnet-5.5`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-luna`).',
    ].join('\n');
    out = out.replace(/(?=\n## Worker providers)/, '\n' + copilotNote + '\n');
    // Antigravity reads a shared AGENTS.md too, so it keeps the line that names each harness's trailer (engsys#527).
    if (!agyRules) {
      out = out.replace(
        /End commit messages with the harness-matched `Co-Authored-By` trailer[^\n]*\./,
        'End commit messages with the `Co-Authored-By: GitHub Copilot <noreply@github.com>` trailer.'
      );
    }
  }
  return out;
}

function renderCopilotSettings(engsysRoot, plan, existingSettings, oldEngsysPermissions, backupSettings) {
  return renderSettings(engsysRoot, plan, existingSettings, oldEngsysPermissions, backupSettings);
}

// Antigravity's .agents/hooks.json (agy 1.6.0; its built-in agy-customizations/docs/hooks.md) is an object of
// named hooks, each mapping agy events to handlers. SessionStart, PreInvocation, PostInvocation and Stop take a
// flat list of { type, command, timeout } handlers; PreToolUse and PostToolUse take { matcher, hooks: [...] }
// groups whose matcher is a regex over the tool names hooks receive. Those are agy's step names, which are not
// always the names in the model's tool list: the W4 hook logs (agy 1.6.0) record run_command, read_file,
// write_file, edit_file and invoke_subagent where the tool list says write_to_file, replace_file_content and
// multi_replace_file_content. A matcher written now should name both.
// agy runs each command with `sh -c` in the directory holding hooks.json (.agents/), parses its stdout strictly
// as JSON, and rejects the whole file when one entry is malformed.
//
// The Claude hooks in core/templates/settings.json.tmpl map as follows. Only these run under Antigravity:
//   SessionStart (fleet-inbox session-start, weather-check session-start) stays SessionStart.
//   UserPromptSubmit (fleet-inbox prompt, weather-check prompt) becomes PreInvocation.
// PreInvocation fires before every model call in a turn, including the one after each tool call, so the
// fleet-inbox prompt hook also delivers what Claude's PostToolUse fleet-inbox hook delivers mid-turn; both
// scripts inject only what changed since they last ran. Left out, with the reason:
//   SubagentStart, SubagentStop   agy has no such events (memory brief, subagent hand-back guard).
//   Stop (handback-guard stop)    acts only on hand-backs its SubagentStop half recorded.
//   PreToolUse Agent|Task         subagent-memory-inject pre-agent only feeds SubagentStart and SubagentStop.
//   PostToolUse                   agy's PostToolUse output can replace a tool result but cannot add context,
//                                 so post-edit-reminders and the fleet-inbox post-tool-use hook have no output.
//   SessionStart compact, clear|resume   agy's SessionStart has no source to match; it reloads GEMINI.md and
//                                 AGENTS.md as rules in every session, which is what the re-ground hooks restore.
const AGY_HOOK_EVENTS = { SessionStart: 'SessionStart', UserPromptSubmit: 'PreInvocation' };
// The only engsys hook scripts an Antigravity install copies to .agents/hooks/ (engsys#527).
const AGY_HOOK_SCRIPTS = ['fleet-inbox', 'weather-check'];

function renderAntigravityHooksJson(engsysRoot) {
  const base = JSON.parse(readText(path.join(engsysRoot, 'core', 'templates', 'settings.json.tmpl')));
  const named = {};
  for (const [claudeEvent, agyEvent] of Object.entries(AGY_HOOK_EVENTS)) {
    for (const group of (base.hooks && base.hooks[claudeEvent]) || []) {
      if (group.matcher) continue; // a matched SessionStart group (compact, clear|resume) has no agy equivalent
      for (const h of group.hooks || []) {
        const m = /\.claude\/hooks\/([a-z0-9-]+)\.mjs\b/.exec(h.command || '');
        if (!m || !AGY_HOOK_SCRIPTS.includes(m[1])) continue;
        let command = h.command.replace(/\.claude\/hooks\//g, 'hooks/');
        // weather-check reads only FLEET_STATE's cache, and PreInvocation runs before every model call: start
        // node only in a fleet session, as the fleet-inbox command's grep does.
        if (m[1] === 'weather-check' && !/FLEET_STATE/.test(command)) command = `[ -n "\${FLEET_STATE:-}" ] && ${command}; exit 0`;
        const entry = { type: 'command', command };
        if (h.timeout) entry.timeout = h.timeout;
        const name = `engsys-${m[1]}`;
        named[name] = named[name] || {};
        (named[name][agyEvent] = named[name][agyEvent] || []).push(entry);
      }
    }
  }
  for (const script of AGY_HOOK_SCRIPTS) {
    if (!named[`engsys-${script}`]) throw new Error(`renderAntigravityHooksJson: settings.json.tmpl has no SessionStart or UserPromptSubmit hook for ${script}`);
  }
  return JSON.stringify(named, null, 2) + '\n';
}

const AGY_FLAT_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'];
const AGY_TOOL_EVENTS = ['PreToolUse', 'PostToolUse'];
const CLAUDE_TOOL_NAMES = ['Agent', 'Task', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'];

// Problems that would make agy 1.6.0 reject a parsed .agents/hooks.json, or that leave a hook unable to run:
// a top-level key that is not a named hook object, an unknown event, a flat event given Claude's nested groups,
// a tool event without groups, a Claude tool name in a matcher, a handler with no command, or a command that
// points at .claude/ or .agents/ (agy already runs it inside .agents/). Returns [] for a valid file.
function antigravityHooksProblems(obj) {
  const problems = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ['hooks.json is not a JSON object of named hooks'];
  const handler = (where, h) => {
    if (!h || typeof h !== 'object' || typeof h.command !== 'string' || !h.command.trim()) problems.push(`${where}: no command`);
    else if (/(^|[\s/])\.(claude|agents)\//.test(h.command)) problems.push(`${where}: command path is not relative to .agents/: ${h.command}`);
    if (h && h.type !== undefined && h.type !== 'command') problems.push(`${where}: type must be "command"`);
    if (h && 'hooks' in h) problems.push(`${where}: nested hooks array in a flat event`);
  };
  for (const [name, spec] of Object.entries(obj)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { problems.push(`${name}: not a named hook object`); continue; }
    for (const [event, list] of Object.entries(spec)) {
      if (event === 'enabled') continue;
      const where = `${name}.${event}`;
      if (!AGY_FLAT_EVENTS.includes(event) && !AGY_TOOL_EVENTS.includes(event)) { problems.push(`${where}: not an agy event`); continue; }
      if (!Array.isArray(list)) { problems.push(`${where}: not a list`); continue; }
      list.forEach((item, i) => {
        if (AGY_FLAT_EVENTS.includes(event)) return handler(`${where}[${i}]`, item);
        if (!item || !Array.isArray(item.hooks)) { problems.push(`${where}[${i}]: tool event needs { matcher, hooks: [...] }`); return; }
        const words = String(item.matcher || '').split(/[^A-Za-z_]+/);
        const claude = words.filter((w) => CLAUDE_TOOL_NAMES.includes(w));
        if (claude.length) problems.push(`${where}[${i}]: Claude tool name in matcher: ${claude.join(', ')}`);
        item.hooks.forEach((h, j) => handler(`${where}[${i}].hooks[${j}]`, h));
      });
    }
  }
  return problems;
}

module.exports = {
  renderClaudeMd, computeEngsysPermissions, renderSettings, renderSettingsLocal, unmergeSettingsLocal, settingsLocalOwnedKeys,
  resolveMessagingConfig, resolveModelTiers, validateModelsConfig, renderAgentForHarness,
  SECURITY_MODEL, SECURITY_MODEL_BY_HARNESS, isSecurityPersona, isSecurityFrontmatterLine,
  ANTIGRAVITY_MODELS, ANTIGRAVITY_MODEL_LEVELS, ANTIGRAVITY_MODELS_FILE, parseAntigravityModels, parseAntigravityModelMap, agyModelLevel, agyEffortOf,
  renderMcpJson, hasActiveMcpServers, renderHook, validateHookPatterns,
  renderProvidersJson, renderProviderRouting, normalizeProviders, providersBlock, WORKER_SANDBOX,
  normalizeHarness, normalizeHarnesses, renderAntigravityAgent, renderCommandSkillMd, skillFrontmatterProblems, frontmatterText,
  renderAgentsMd, renderGeminiPointer, agentsMdReaders, AGENTS_MD_PROVIDERS, renderCopilotSettings, renderAntigravityHooksJson, antigravityHooksProblems, AGY_RULE_FILE_LIMIT, agyStackRuleFiles, agyRuleFileOverflow,
  renderAntigravityWorkflow, AGY_HOOK_SCRIPTS,
  PF_START, PF_END,
};

