'use strict';

const { path, exists, fs } = require('./util');

const RETIRED_CORE_SKILLS = Object.freeze([
  'git-commit',
  'github-issues',
  'terraform-conventions',
]);

// Deprecated aliases of /spec, removed in v2.5.0 (SPEC-2026-INTENT-GRADIENT Product § 3).
const SPEC_ALIAS_COMMANDS = Object.freeze(['design-change', 'generate-project']);

// engsys#218: the monster commands were renamed start-<monster> so /<monster> reaches the skill of that name;
// engsys#529 did the same for pre-push. An explicit `commands:` list that still names an old command gets the
// start- command and a deprecation note naming the issue that renamed it.
const RENAMED_COMMANDS = Object.freeze({
  'merge-monster': 'start-merge-monster',
  'maintenance-monster': 'start-maintenance-monster',
  'resource-broker': 'start-resource-broker',
  'pre-push': 'start-pre-push',
});
const RENAMED_BY = Object.freeze({ 'pre-push': 'engsys#529' }); // every other rename is engsys#218

// #363: every name a config list contributes becomes part of a path (a file under .claude/ or a
// pack directory under stacks/). Only a plain lowercase slug may do that, so a name can never
// carry a separator, a dot segment, an absolute path or an empty string into a join.
const CONFIG_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
// A `stacks:` entry is <category>/<name>; a lock written on Windows joins it with a backslash.
const PACK_REL_RE = /^[a-z0-9][a-z0-9-]*[/\\][a-z0-9][a-z0-9-]*$/;

// Pack directories are lowercase; a stack, stacks or tracker value is matched case-insensitively.
const packValue = (v) => String(v).toLowerCase();

function badName(key, value) {
  return new Error(`engsys.config: ${key} entry ${JSON.stringify(value)} is not a valid name `
    + '(use lowercase letters, digits and hyphens, starting with a letter or digit). Nothing was installed.');
}

// Throws on the first config name that is not a plain slug. Runs before any planning, so a bad
// entry stops the install before a single file is written. Each check reads its key the way the
// planner below does, so it sees exactly the values that would reach a path join.
function validateConfigNames(config = {}) {
  const strict = (key, sel) => {
    // Every entry of an explicit commands or agents list becomes `<entry>.md`.
    for (const v of [].concat(sel)) if (typeof v !== 'string' || !CONFIG_NAME_RE.test(v)) throw badName(key, v);
  };
  const agents = config.agents || {};
  const coreSel = agents.core || 'all';
  if (coreSel !== 'all') strict('agents.core', coreSel);
  strict('agents.extra', agents.extra || []);
  const cmdSel = config.commands || 'all';
  if (cmdSel !== 'all') strict('commands', cmdSel);
  // Stack values, the tracker and worker names become pack directories; the planner skips an
  // empty value and 'none', so the check does too. The planner lowercases stack and tracker values
  // (`cloud: AWS` has always worked on a case-insensitive filesystem), so the check does too.
  const stack = config.stack || {};
  for (const dim of ['cloud', 'iac', 'db', 'lang', 'platform', 'domain', 'tooling']) {
    for (const v of [].concat(stack[dim] || [])) {
      if (v && v !== 'none' && !CONFIG_NAME_RE.test(packValue(v))) throw badName(`stack.${dim}`, v);
    }
  }
  if (Array.isArray(config.stacks)) {
    for (const v of config.stacks) if (v && typeof v === 'string' && !PACK_REL_RE.test(packValue(v))) throw badName('stacks', v);
  }
  for (const v of [].concat(config.issue_tracker || 'github')) {
    if (v && v !== 'none' && !CONFIG_NAME_RE.test(packValue(v))) throw badName('issue_tracker', v);
  }
  for (const v of Object.keys(enabledWorkers(config))) if (!CONFIG_NAME_RE.test(v)) throw badName('providers.workers', v);
}

// Resolve which stack packs a config selects, as [category, value] paths
// under stacks/. Order matters only for display.
function selectedPacks(config = {}) {
  const stack = config.stack || {};
  const packs = [];
  const seen = new Set();
  const add = (cat, val) => {
    if (!val || packValue(val) === 'none') return;
    const rel = path.join(cat, packValue(val));
    if (seen.has(rel)) return;
    seen.add(rel);
    packs.push(rel);
  };
  // Every stack dimension accepts a scalar OR a list — mixed stacks compose.
  for (const c of [].concat(stack.cloud || [])) add('cloud', c);
  for (const i of [].concat(stack.iac || [])) add('iac', i);
  for (const d of [].concat(stack.db || [])) add('db', d);
  for (const l of [].concat(stack.lang || [])) add('lang', l);
  for (const p of [].concat(stack.platform || [])) add('platform', p);
  for (const d of [].concat(stack.domain || [])) add('domain', d);
  for (const t of [].concat(stack.tooling || [])) add('tooling', t);
  if (Array.isArray(config.stacks)) {
    for (const s of config.stacks) {
      if (!s || typeof s !== 'string') continue;
      const low = packValue(s);
      const norm = low === 'tooling/github' ? 'tooling/issue-tracker-github'
        : low === 'tooling/linear' ? 'tooling/issue-tracker-linear'
        : low;
      if (!seen.has(norm)) {
        seen.add(norm);
        packs.push(norm);
      }
    }
  }
  // Issue tracker resolves as a pack too. Defaults to github (zero-config keeps
  // today's behavior); set `issue_tracker: none` to opt out entirely.
  for (const t of [].concat(config.issue_tracker || 'github')) {
    if (t && packValue(t) !== 'none') add('tooling', `issue-tracker-${packValue(t)}`);
  }
  // Worker providers resolve as packs too (docs/multi-provider-spec.md § 6.1).
  // A provider listed under providers.workers is selected unless enabled: false —
  // no providers block means no worker layer, zero behavior change.
  for (const [name, w] of Object.entries(enabledWorkers(config))) {
    void w;
    add('tooling', `provider-${name}`);
  }
  return packs;
}

/**
 * Conditional gh-cli skill inclusion:
 * When issue_tracker === 'linear' and 'tooling/github' / 'tooling/issue-tracker-github'
 * is NOT explicitly in stacks, omit core/skills/gh-cli from managed install targets.
 */
function includeGhCli(config = {}) {
  const trackers = [].concat(config.issue_tracker || 'github').map((t) => String(t).toLowerCase());
  const isLinearOnly = trackers.includes('linear') && !trackers.includes('github');
  if (!isLinearOnly) return true;
  const rawStacks = (Array.isArray(config.stacks) ? config.stacks : []).map(packValue);
  const toolingList = [].concat((config.stack && config.stack.tooling) || []).map(packValue);
  const explicitGithub =
    rawStacks.includes('tooling/github') ||
    rawStacks.includes('tooling/issue-tracker-github') ||
    toolingList.includes('github') ||
    toolingList.includes('issue-tracker-github');
  return explicitGithub;
}

// providers.workers entries that are actually on. Shared with the renderer so
// the pack selection and the generated providers.json can never disagree.
function enabledWorkers(config = {}) {
  const out = {};
  const workers = (config.providers && config.providers.workers) || {};
  for (const [name, w] of Object.entries(workers)) {
    if (w && typeof w === 'object' && w.enabled !== false) out[name] = w;
  }
  return out;
}

function listMd(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
}

// Build the full install plan: every copy operation + every fragment to merge.
function buildManifest(engsysRoot, config = {}) {
  validateConfigNames(config);
  const core = path.join(engsysRoot, 'core');
  const retiredSet = new Set(RETIRED_CORE_SKILLS);
  const keepGhCli = includeGhCli(config);
  const plan = {
    agents: [],      // { src, name }
    commands: [],    // { src, name, description }
    skillDirs: [],   // { src(dir), name }  -> copied into .claude/skills/<name>
    workflows: [],   // { src, name }
    packHooks: [],   // { src, name } -> copied verbatim into .claude/hooks/
    claudeFragments: [], // { pack, text }
    settingsFragments: [], // parsed json objects
    mcpServers: {},  // merged
    scripts: [],     // { src, name } -> copied into .claude/scripts/<name> (name may nest)
    libs: [],        // { src, name } -> copied into .claude/lib/<name> (skill scripts reach it as ../../../lib)
    briefAdapters: [], // { src, name } -> .claude/workflows/briefs/adapters/<name>.md
    templates: [],   // { src, name } -> .claude/templates/<name> and .agents/templates/<name> (name may nest)
    fleet: [],       // { src, name } -> .claude/fleet/<name> and .agents/fleet/<name> (name nests: lib/, health/)
    packs: selectedPacks(config),
    providers: enabledWorkers(config),
    warnings: [],
  };
  const hasProviders = Object.keys(plan.providers).length > 0;

  const seenAgent = new Set();
  const addAgent = (src, name) => {
    if (seenAgent.has(name)) { plan.warnings.push(`duplicate agent '${name}' skipped (${src})`); return; }
    seenAgent.add(name);
    plan.agents.push({ src, name });
  };

  // --- core agents ---
  const agentSel = (config.agents && config.agents.core) || 'all';
  const coreAgentsDir = path.join(core, 'agents');
  const coreAgentFiles = agentSel === 'all'
    ? listMd(coreAgentsDir)
    : [].concat(agentSel).map((n) => `${n}.md`);
  for (const f of coreAgentFiles) {
    const src = path.join(coreAgentsDir, f);
    if (!exists(src)) { plan.warnings.push(`core agent not found: ${f}`); continue; }
    addAgent(src, f);
  }

  // --- extra (optional) agents ---
  const extra = (config.agents && config.agents.extra) || [];
  for (const n of [].concat(extra)) {
    const src = path.join(engsysRoot, 'optional-agents', `${n}.md`);
    if (!exists(src)) { plan.warnings.push(`optional agent not found: ${n}`); continue; }
    addAgent(src, `${n}.md`);
  }

  // --- commands ---
  const cmdSel = config.commands || 'all';
  const coreCmdDir = path.join(core, 'commands');
  const cmdNames = cmdSel === 'all' ? null : [].concat(cmdSel);
  if (cmdNames) {
    // An explicit list naming a deprecated alias would never get /spec (SPEC-2026-INTENT-GRADIENT A § 9).
    const aliases = cmdNames.filter((n) => SPEC_ALIAS_COMMANDS.includes(n));
    for (const a of aliases) {
      plan.warnings.push(`commands: '${a}' is a deprecated alias of /spec (removed in v2.5.0); installing 'spec' as well — list 'spec' instead`);
    }
    if (aliases.length && !cmdNames.includes('spec')) cmdNames.push('spec');
    for (let i = cmdNames.length - 1; i >= 0; i--) {
      const to = Object.prototype.hasOwnProperty.call(RENAMED_COMMANDS, cmdNames[i]) ? RENAMED_COMMANDS[cmdNames[i]] : null;
      if (!to) continue;
      const by = Object.prototype.hasOwnProperty.call(RENAMED_BY, cmdNames[i]) ? RENAMED_BY[cmdNames[i]] : 'engsys#218';
      plan.warnings.push(`commands: '${cmdNames[i]}' was renamed '${to}' (${by}; /${cmdNames[i]} now runs the skill); installing '${to}' — list '${to}' instead`);
      if (cmdNames.includes(to)) cmdNames.splice(i, 1); else cmdNames[i] = to;
    }
  }
  const cmdFiles = cmdNames ? cmdNames.map((n) => `${n}.md`) : listMd(coreCmdDir);
  const { frontmatterDescription } = require('./util');
  for (const f of cmdFiles) {
    const src = path.join(coreCmdDir, f);
    if (!exists(src)) { plan.warnings.push(`command not found: ${f}`); continue; }
    plan.commands.push({ src, name: f, description: frontmatterDescription(src) });
  }

  // --- core skills (minus retired skills and conditional gh-cli) ---
  const coreSkillsDir = path.join(core, 'skills');
  if (exists(coreSkillsDir)) {
    for (const d of fs.readdirSync(coreSkillsDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (retiredSet.has(d.name)) continue;
      if (d.name === 'gh-cli' && !keepGhCli) continue;
      plan.skillDirs.push({ src: path.join(coreSkillsDir, d.name), name: d.name });
    }
  }

  // --- core workflows (briefs/ subdir installs alongside) ---
  const wfDir = path.join(core, 'workflows');
  for (const f of listMd(wfDir)) plan.workflows.push({ src: path.join(wfDir, f), name: f });
  const briefsDir = path.join(wfDir, 'briefs');
  for (const f of listMd(briefsDir)) {
    plan.workflows.push({ src: path.join(briefsDir, f), name: path.join('briefs', f) });
  }

  // --- spec, ADR and issue templates (SPEC-2026-INTENT-GRADIENT Architecture § 9): the workflows
  // name them as <engsys-root>/templates/<name>, which is .claude/ (or .agents/) in copy mode ---
  const tplDir = path.join(core, 'templates');
  if (exists(tplDir)) {
    for (const f of fs.readdirSync(tplDir).filter((f) => /^spec-[a-z0-9-]+\.md\.tmpl$/.test(f)).sort()) {
      plan.templates.push({ src: path.join(tplDir, f), name: f });
    }
    const adr = path.join(tplDir, 'adr-template.md');
    if (exists(adr)) plan.templates.push({ src: adr, name: 'adr-template.md' });
    const ghDir = path.join(tplDir, 'gh-issue-templates');
    for (const f of listMd(ghDir).sort()) {
      plan.templates.push({ src: path.join(ghDir, f), name: path.join('gh-issue-templates', f) });
    }
  }

  // --- core libs that skill scripts, memory tools, and hooks call ---
  for (const f of [
    'gate-check.mjs', 'untrusted.mjs', 'harness-io.mjs', 'spec-slice.mjs', 'contract-check.mjs', 'issue-contract.mjs',
    // tripwire-paths.mjs (P6): contract-check imports the one sensitive-path list.
    'tripwire-paths.mjs',
    // #447: contract-check runs git-verify-objects.sh to re-hash the objects its diff reads.
    'git-verify-objects.sh',
    // land-spec.mjs (P5) builds its refused-marker list from security-verdict's MARKER.
    'security-verdict.mjs',
    // explore-start.mjs (P10) reads a branch's path-review rules with ruleset-gates' reviewerRules and matchRules.
    'ruleset-gates.mjs',
    // #404: mm-preflight.sh and monster.sh run security-sensitive.mjs, which imports mm-config.mjs (and contract-check.mjs).
    'security-sensitive.mjs', 'mm-config.mjs',
    // #404: memory-sync.mjs imports exit-after-flush.mjs.
    'exit-after-flush.mjs',
    'yaml.cjs', 'git-env.mjs', 'operator-time.mjs', 'claim.mjs', 'is-main.mjs', 'monster.sh', 'fleet-gh.sh',
  ]) {
    const libSrc = path.join(core, 'lib', f);
    if (exists(libSrc)) plan.libs.push({ src: libSrc, name: f });
  }
  // The monsters' baton (mm-baton.sh -> lib/lease/baton.mjs over the github lease backend). Its
  // federation reader is loaded only in multi-fleet mode, which runs from the fleet kit, not copy mode.
  // #404: the durable-lease and resource-broker skills ship in copy mode and default to lib/lease/pool-cli.mjs
  // and lease-cli.mjs, which run over durable-lease.mjs (pool-cli also over pool.mjs).
  for (const f of ['baton.mjs', 'github-backend.mjs', 'durable-lease.mjs', 'pool.mjs', 'pool-cli.mjs', 'lease-cli.mjs']) {
    const lSrc = path.join(core, 'lib', 'lease', f);
    if (exists(lSrc)) plan.libs.push({ src: lSrc, name: path.join('lease', f) });
  }
  // engsys v2.0.1 round 3: scan the WHOLE core/lib/memory/ directory rather than a hardcoded
  // file list — a hardcoded list silently drops a new module (this is exactly how trust.mjs, a
  // hard runtime dependency of the installed memory-brief.mjs, went unshipped in the copy
  // layout: ERR_MODULE_NOT_FOUND the moment a project's own memory-brief.mjs tried to import it).
  // Ships every *.mjs except *.test.mjs.
  const memoryLibDir = path.join(core, 'lib', 'memory');
  if (exists(memoryLibDir)) {
    for (const f of fs.readdirSync(memoryLibDir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs')).sort()) {
      plan.libs.push({ src: path.join(memoryLibDir, f), name: path.join('memory', f) });
    }
  }

  // --- fleet modules that copy-mode code imports statically (#404): claim.mjs and mm-security-stale.mjs import
  // fleet/lib/federation.mjs, mnt-security-review.mjs imports fleet/lib/handoff.mjs (over route.mjs and
  // fleet-msg.mjs), and the weather-check hook imports fleet/health/board.mjs. Their own imports are core libs.
  // board.mjs also defaults a notify script to ../notify.mjs, a run-time path that copy mode does not ship:
  // only the fleet health desk sends notifications, and weather-check only reads the cached board.
  for (const rel of [['lib', 'federation.mjs'], ['lib', 'handoff.mjs'], ['lib', 'route.mjs'], ['lib', 'fleet-msg.mjs'], ['health', 'board.mjs']]) {
    const fSrc = path.join(core, 'fleet', ...rel);
    if (exists(fSrc)) plan.fleet.push({ src: fSrc, name: path.join(...rel) });
  }

  // --- core memory & lesson scripts (always installed so copy-mode projects can run
  // memory-sync, memory-brief, harvest-findings, and validate-lessons directly) ---
  const scriptsDir = path.join(core, 'scripts');
  for (const f of ['memory-brief.mjs', 'memory-sync.mjs', 'harvest-findings.mjs', 'validate-lessons.mjs', 'git-prune-merged-branches.sh',
    // #404: memory-sync.mjs and harvest-findings.mjs import review-bakeoff.mjs.
    'review-bakeoff.mjs',
    // The /implement-issue start gate (intent-gradient P3). Each later phase adds its own script here.
    'start-gate.mjs',
    // The product-spec lander (intent-gradient P5): the only thing that pushes a spec/ branch.
    'land-spec.mjs',
    // Retention of concluded spike/ and proto/ branches (intent-gradient P9): compare-and-swap deletes only.
    'git-prune-contained-branches.sh',
    // The spec-first commit and resume of a spike or prototype (intent-gradient P10), its checkpoint, and the
    // prototype's shortcut ledger.
    'explore-start.mjs', 'explore-checkpoint.mjs', 'proto-ledger.mjs',
    // /promote keep's P1 and P1b (#491), relayed to the operator by the explore-relay hook.
    'promote-report.mjs',
    // The report-only spec gate and issue contract (#372): spec-gate-report.yml runs it from the committed install.
    'spec-gate-report.mjs']) {
    const sSrc = path.join(scriptsDir, f);
    if (exists(sSrc)) plan.scripts.push({ src: sSrc, name: f });
  }

  // --- core worker scripts (only when a provider pack is selected — projects
  // without a providers: block see zero worker-layer files) ---
  if (hasProviders) {
    plan.scripts.push({ src: path.join(scriptsDir, 'worker-run.mjs'), name: 'worker-run.mjs' });
    plan.scripts.push({ src: path.join(scriptsDir, 'worker-package.mjs'), name: 'worker-package.mjs' });
    plan.scripts.push({ src: path.join(scriptsDir, '_env.mjs'), name: '_env.mjs' });
    // _sandbox.mjs: the OS sandbox worker-run wraps the unsandboxed adapters in (engsys#367); worker-run refuses to run without it.
    for (const wHelper of ['_claude-cli.mjs', '_copilot-cli.mjs', '_agy-cli.mjs', '_sandbox.mjs']) {
      const wSrc = path.join(scriptsDir, 'workers', wHelper);
      if (exists(wSrc)) plan.scripts.push({ src: wSrc, name: path.join('workers', wHelper) });
    }
  }

  // --- stack packs ---
  const seenSkill = new Set(plan.skillDirs.map((s) => s.name));
  for (const rel of plan.packs) {
    const packDir = path.join(engsysRoot, 'stacks', rel);
    if (!exists(packDir)) { plan.warnings.push(`pack not found: ${rel}`); continue; }

    const skillsDir = path.join(packDir, 'skills');
    if (exists(skillsDir)) {
      for (const d of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        if (retiredSet.has(d.name)) continue;
        if (seenSkill.has(d.name)) { plan.warnings.push(`duplicate skill '${d.name}' from ${rel} skipped`); continue; }
        seenSkill.add(d.name);
        plan.skillDirs.push({ src: path.join(skillsDir, d.name), name: d.name });
      }
    }

    const agentsDir = path.join(packDir, 'agents');
    for (const f of listMd(agentsDir)) addAgent(path.join(agentsDir, f), f);

    const hooksDir = path.join(packDir, 'hooks');
    if (exists(hooksDir)) {
      for (const f of fs.readdirSync(hooksDir)) {
        plan.packHooks.push({ src: path.join(hooksDir, f), name: f });
      }
    }

    // Provider packs additionally ship an adapter script, a capabilities
    // declaration, and a brief adapter note (spec § 6.1).
    const provMatch = rel.match(/^tooling[/\\]provider-([a-z0-9-]+)$/);
    if (provMatch) {
      const provider = provMatch[1];
      const packScriptsDir = path.join(packDir, 'scripts');
      if (exists(packScriptsDir)) {
        for (const f of fs.readdirSync(packScriptsDir)) {
          if (f.endsWith('.mjs')) plan.scripts.push({ src: path.join(packScriptsDir, f), name: path.join('workers', f) });
        }
      }
      const caps = path.join(packDir, 'capabilities.json');
      if (exists(caps)) {
        plan.scripts.push({ src: caps, name: path.join('workers', `${provider}.capabilities.json`) });
      }
      const note = path.join(packDir, 'briefs', 'adapter-note.md');
      if (exists(note)) plan.briefAdapters.push({ src: note, name: `${provider}.md` });
    }

    const frag = path.join(packDir, 'claude.fragment.md');
    if (exists(frag)) plan.claudeFragments.push({ pack: rel, text: require('./util').readText(frag).trim() });

    const sfrag = path.join(packDir, 'settings.fragment.json');
    if (exists(sfrag)) {
      try {
        const obj = JSON.parse(require('./util').readText(sfrag));
        plan.settingsFragments.push(obj);
        Object.assign(plan.mcpServers, obj.mcpServers || {});
      } catch (e) {
        plan.warnings.push(`invalid settings.fragment.json in ${rel}: ${e.message}`);
      }
    }
  }

  // Merge any MCP servers declared directly in naturalize config.
  if (config.naturalize && config.naturalize.mcp_servers) {
    Object.assign(plan.mcpServers, config.naturalize.mcp_servers);
  }

  return plan;
}

module.exports = { buildManifest, selectedPacks, validateConfigNames, PACK_REL_RE, RETIRED_CORE_SKILLS, SPEC_ALIAS_COMMANDS, RENAMED_COMMANDS, includeGhCli };

