'use strict';

// Tiny zero-dep test harness for lib/. Run: npm test
const assert = require('assert');
const path = require('path');
const { parseYaml } = require('./yaml');
const render = require('./render');

const ENGSYS_ROOT = path.join(__dirname, '..');

let pass = 0;
function check(name, fn) { fn(); pass++; console.log(`  ok ${name}`); }

check('stack-tagged lessons seed only with a matching pack', () => {
  const { lessonAppliesToPacks: applies } = require('./commands');
  const prisma = '# X\n\n**Stack:** prisma (PostgreSQL). Skip if…\n';
  const react = '# X\n**Stack:** react. Skip if…\n';
  const plain = '# X\n\nGeneric.\n';
  if (!applies(plain, [])) throw new Error('untagged lesson must seed everywhere');
  if (applies(prisma, ['platform/web'])) throw new Error('prisma lesson seeded without the prisma pack');
  if (!applies(prisma, ['db/prisma', 'lang/typescript'])) throw new Error('prisma lesson not seeded with the prisma pack');
  if (!applies(react, ['platform/web'])) throw new Error('react lesson not seeded with the web pack');
  if (applies(react, [])) throw new Error('react lesson seeded without any pack');
});

check('scalars and inline lists', () => {
  const c = parseYaml(`
project:
  name: Acme Widgets
  description: A one-liner.
stack:
  cloud: aws
  iac: none
  lang: [typescript, python]
  db: none
commands: all
`);
  assert.strictEqual(c.project.name, 'Acme Widgets');
  assert.strictEqual(c.project.description, 'A one-liner.');
  assert.strictEqual(c.stack.cloud, 'aws');
  assert.deepStrictEqual(c.stack.lang, ['typescript', 'python']);
  assert.strictEqual(c.commands, 'all');
});

check('quoted strings keep punctuation', () => {
  const c = parseYaml(`
naturalize:
  model_strategy: "Opus for judgement; Sonnet for execution."
`);
  assert.strictEqual(c.naturalize.model_strategy, 'Opus for judgement; Sonnet for execution.');
});

check('block list of maps (hook_patterns)', () => {
  const c = parseYaml(`
naturalize:
  hook_patterns:
    - glob: "*/schema.prisma"
      reminder: "Regenerate the client."
    - glob: "docs/spec.md"
      reminder: "Bump the version header."
  invariants: []
`);
  assert.strictEqual(c.naturalize.hook_patterns.length, 2);
  assert.strictEqual(c.naturalize.hook_patterns[0].glob, '*/schema.prisma');
  assert.strictEqual(c.naturalize.hook_patterns[0].reminder, 'Regenerate the client.');
  assert.strictEqual(c.naturalize.hook_patterns[1].glob, 'docs/spec.md');
  assert.deepStrictEqual(c.naturalize.invariants, []);
});

check('agents block with extra list', () => {
  const c = parseYaml(`
agents:
  core: all
  extra: [sandy, gary]
`);
  assert.strictEqual(c.agents.core, 'all');
  assert.deepStrictEqual(c.agents.extra, ['sandy', 'gary']);
});

check('comments and bools', () => {
  const c = parseYaml(`
# a comment
stack:
  cloud: azure   # trailing comment
flag: true
empty: ~
`);
  assert.strictEqual(c.stack.cloud, 'azure');
  assert.strictEqual(c.flag, true);
  assert.strictEqual(c.empty, null);
});

check('block scalar (project_facts: |)', () => {
  const c = parseYaml(`
naturalize:
  project_facts: |
    - Serve with \`python3 -m http.server 8517\`.
    - Architecture: \`data.js\` is the read-only baseline.
  model_strategy: "after the block"
`);
  assert.strictEqual(
    c.naturalize.project_facts,
    '- Serve with `python3 -m http.server 8517`.\n- Architecture: `data.js` is the read-only baseline.\n'
  );
  assert.strictEqual(c.naturalize.model_strategy, 'after the block');
});

check('block scalar nested under a block-list map (hook_patterns reminder)', () => {
  const c = parseYaml(`
naturalize:
  hook_patterns:
    - glob: "docs/spec.md"
      reminder: |
        Bump the version header.
        Keep cross-refs in sync.
`);
  assert.strictEqual(
    c.naturalize.hook_patterns[0].reminder,
    'Bump the version header.\nKeep cross-refs in sync.\n'
  );
});

check('block scalar chomp indicators (strip/keep)', () => {
  const c = parseYaml(`
a: |-
  no trailing newline
b: |+
  keep trailing newline
c: >
  folded into
  one line
`);
  assert.strictEqual(c.a, 'no trailing newline');
  assert.strictEqual(c.b, 'keep trailing newline\n');
  assert.strictEqual(c.c, 'folded into one line\n');
});

check('inline flow maps (single-line stack/lessons)', () => {
  const c = parseYaml(`
project: {name: SeedTest, description: x}
stack: {cloud: aws, lang: [typescript, python], platform: [web]}
lessons: {seed: false}
`);
  assert.strictEqual(c.project.name, 'SeedTest');
  assert.strictEqual(c.stack.cloud, 'aws');
  assert.deepStrictEqual(c.stack.lang, ['typescript', 'python']);
  assert.deepStrictEqual(c.stack.platform, ['web']);
  assert.strictEqual(c.lessons.seed, false);
});

check('renderClaudeMd appends naturalize.invariants to project facts', () => {
  const config = {
    project: { name: 'Acme', description: 'desc' },
    naturalize: {
      project_facts: 'Base facts.',
      invariants: ['Never commit *.secret files.', 'Always run tests before push.'],
    },
  };
  const plan = { claudeFragments: [], mcpServers: {}, commands: [] };
  const out = render.renderClaudeMd(ENGSYS_ROOT, config, plan, null, null);
  assert.ok(out.includes('Base facts.'));
  assert.ok(out.includes('**Invariants (hard rules).**'));
  assert.ok(out.includes('- Never commit *.secret files.'));
  assert.ok(out.includes('- Always run tests before push.'));
});

check('renderClaudeMd omits the invariants heading when none are configured', () => {
  const config = { project: {}, naturalize: { project_facts: 'Base facts.' } };
  const plan = { claudeFragments: [], mcpServers: {}, commands: [] };
  const out = render.renderClaudeMd(ENGSYS_ROOT, config, plan, null, null);
  assert.ok(!out.includes('Invariants (hard rules)'));
});

check('renderMcpJson preserves naturalized values, refreshes unfilled placeholders', () => {
  const plan = {
    mcpServers: {
      xcodebuildmcp: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'xcodebuildmcp@latest', 'mcp'],
        env: {
          XCODEBUILDMCP_PROJECT_PATH: '<naturalize: path/to/App.xcodeproj>',
          XCODEBUILDMCP_SCHEME: '<naturalize: scheme>',
          XCODEBUILDMCP_PLATFORM: 'iOS Simulator',
        },
      },
    },
  };
  const existing = {
    mcpServers: {
      xcodebuildmcp: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'xcodebuildmcp@latest', 'mcp'],
        env: {
          XCODEBUILDMCP_PROJECT_PATH: 'App/App.xcodeproj',
          XCODEBUILDMCP_SCHEME: 'App',
          XCODEBUILDMCP_PLATFORM: 'iOS Simulator',
        },
      },
      custom: { type: 'stdio', command: 'my-own-server' },
    },
  };
  const out = JSON.parse(render.renderMcpJson(plan, existing));
  assert.strictEqual(out.mcpServers.xcodebuildmcp.env.XCODEBUILDMCP_PROJECT_PATH, 'App/App.xcodeproj');
  assert.strictEqual(out.mcpServers.xcodebuildmcp.env.XCODEBUILDMCP_SCHEME, 'App');
  assert.strictEqual(out.mcpServers.xcodebuildmcp.env.XCODEBUILDMCP_PLATFORM, 'iOS Simulator');
  assert.strictEqual(out.mcpServers.custom.command, 'my-own-server');
});

check('Antigravity hooks.json: the rendered file is in agy\'s schema; the Claude-shaped one is not (engsys#485)', () => {
  const rendered = JSON.parse(render.renderAntigravityHooksJson(ENGSYS_ROOT));
  assert.deepStrictEqual(render.antigravityHooksProblems(rendered), []);
  for (const [name, spec] of Object.entries(rendered)) {
    assert.ok(/^engsys-[a-z-]+$/.test(name), `named hook ${name}`);
    for (const event of Object.keys(spec)) {
      assert.ok(['SessionStart', 'PreInvocation'].includes(event), `${name}.${event}`);
      // the template's 5 s, not agy's 30 s default: each runs on the critical path of a session start or model call
      for (const h of spec[event]) assert.strictEqual(h.timeout, 5, `${name}.${event} timeout`);
    }
  }
  // weather-check starts node only in a fleet session (FLEET_STATE set), as fleet-inbox's grep does
  for (const h of Object.values(rendered['engsys-weather-check']).flat()) {
    assert.match(h.command, /^\[ -n "\$\{FLEET_STATE:-\}" \] && node hooks\/weather-check\.mjs (session-start|prompt); exit 0$/, h.command);
  }
  // The pre-#485 renderer wrapped the Claude hooks under one "hooks" key: agy took "hooks" as a hook name and
  // refused its nested SessionStart entries ("command hook must specify 'command'").
  const base = JSON.parse(require('fs').readFileSync(path.join(ENGSYS_ROOT, 'core', 'templates', 'settings.json.tmpl'), 'utf8'));
  const old = { hooks: JSON.parse(JSON.stringify(base.hooks).replace(/\.claude\/hooks\//g, '.agents/hooks/')) };
  const problems = render.antigravityHooksProblems(old).join('\n');
  assert.match(problems, /hooks\.SessionStart\[0\]: no command/);
  assert.match(problems, /hooks\.Stop\[0\]: no command/);
  assert.match(problems, /Claude tool name in matcher: Agent, Task/);
  assert.match(problems, /hooks\.SubagentStop: not an agy event/);
});

check('skill frontmatter: every skill source and rendered command parses as strings; the old unquoted hints do not (engsys#519)', () => {
  const fs = require('fs');
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) walk(p);
      else if (e.name === 'SKILL.md') files.push(p);
    }
  };
  for (const d of ['core', 'stacks', 'optional-agents']) walk(path.join(ENGSYS_ROOT, d));
  assert.ok(files.length > 20, `found ${files.length} SKILL.md files`);
  for (const f of files) assert.deepStrictEqual(render.skillFrontmatterProblems(fs.readFileSync(f, 'utf8')), [], path.relative(ENGSYS_ROOT, f));
  const cmdDir = path.join(ENGSYS_ROOT, 'core', 'commands');
  for (const c of fs.readdirSync(cmdDir).filter((n) => n.endsWith('.md'))) {
    const src = fs.readFileSync(path.join(cmdDir, c), 'utf8');
    // the source itself, which Claude Code reads with its own YAML parser
    assert.deepStrictEqual(render.skillFrontmatterProblems(src), [], `core/commands/${c}`);
    const out = render.renderCommandSkillMd(c, src);
    assert.deepStrictEqual(render.skillFrontmatterProblems(out), [], `rendered ${c}`);
    // each value reads back, through the YAML parser, as the source's own value
    const inFm = parseYaml(/^---\r?\n([\s\S]*?)\r?\n---/.exec(src)[1]);
    const outFm = parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(out)[1]);
    for (const [k, v] of Object.entries(inFm)) {
      if (k !== 'name') assert.deepStrictEqual(outFm[k], v, `rendered ${c}: ${k} reads back as the source's value`);
    }
    assert.strictEqual(outFm.name, c.replace(/\.md$/, ''));
  }
  // Each of these is a value agy 1.6.0 refused (promote, spike) or a strict or YAML 1.1 parser refuses or retypes.
  for (const bad of ['argument-hint: [slug] [keep|kill|iterate]', 'argument-hint: [a question ending in "?", or the slug]',
    'argument-hint: <slug> [--channel #name]', 'description: Run it: now', 'description: yes', "description: 'open",
    'description: "bad \\q escape"', 'description: 2026-12-18', 'description: 1:20', 'description: 0b101', 'description: -.inf',
    'description: +1', 'description: .5', 'description: 010', 'description: a\u0007b', 'description: a\u2028b',
    'description: x\nname: z', 'metadata:\n  a: "1"\n  a: "2"', 'description: True', 'description: FALSE', 'flag: True']) {
    assert.notDeepStrictEqual(render.skillFrontmatterProblems(`---\nname: x\n${bad}\n---\n`), [], JSON.stringify(bad));
  }
  for (const good of ['description: "a \\"b\\" \\u00e9 \\x41"', 'disable-model-invocation: true', 'max: 3', "description: 'it''s'",
    'description: >\n  folded\n  text\nnext: "x"', 'metadata:\n  version: "1.0"']) {
    assert.deepStrictEqual(render.skillFrontmatterProblems(`---\nname: x\n${good}\n---\n`), [], JSON.stringify(good));
  }
  // a block scalar ends at a line indented less than its first line
  assert.notDeepStrictEqual(render.skillFrontmatterProblems('---\nname: x\ndescription: |\n    deep\n  shallow: x\n---\n'), []);
  // The renderer quotes values whatever the source holds, keeps true, false and integers typed, writes
  // unprintable characters as \u escapes, and throws on what it cannot carry on one line.
  const odd = render.renderCommandSkillMd('odd.md', '---\ndescription: Run it: now\nargument-hint: [slug] [keep|kill|iterate]\nflag: true\nother: True\ntext: a\u2028b\u0085c\n---\nbody\n');
  assert.deepStrictEqual(render.skillFrontmatterProblems(odd), []);
  assert.match(odd, /^argument-hint: "\[slug\] \[keep\|kill\|iterate\]"$/m);
  assert.match(odd, /^flag: true$/m);
  assert.match(odd, /^other: "True"$/m, 'only lowercase true and false stay typed');
  assert.match(odd, /^text: "a\\u2028b\\u0085c"$/m);
  for (const multi of ['description: >\n  folded\n', 'description: |\n  literal\n', 'allowed-tools:\n  - Read\n', 'description: a\n  continued\n']) {
    assert.throws(() => render.renderCommandSkillMd('multi.md', `---\n${multi}---\nbody\n`), /not a one-line 'key: value'/, JSON.stringify(multi));
  }
});

// engsys#527: what an Antigravity install must hold. Every file under .agents/hooks/ is one .agents/hooks.json runs
// (a stack pack's git pre-push hook template excepted), and the core rules and the PROJECT-FACTS region reach agy
// once: exactly one of the rule files agy loads (GEMINI.md, AGENTS.md) holds them, and the two share no core
// section. Returns the rule file that holds them.
function assertAgyLoadsRulesOnce(target, label) {
  const fs = require('fs');
  const hooksJson = fs.readFileSync(path.join(target, '.agents/hooks.json'), 'utf8');
  const hooksDir = path.join(target, '.agents/hooks');
  const hookFiles = fs.readdirSync(hooksDir, { recursive: true }).map(String).filter((n) => fs.statSync(path.join(hooksDir, n)).isFile());
  for (const n of hookFiles) {
    if (/^pre-push-[A-Za-z0-9_-]+\.sh$/.test(n)) continue;
    assert.ok(hooksJson.includes(`hooks/${n}`), `${label}: .agents/hooks/${n} is a file .agents/hooks.json does not run`);
  }
  assert.deepStrictEqual(hookFiles.filter((n) => n.endsWith('.mjs')).sort(), ['fleet-inbox.mjs', 'weather-check.mjs'], `${label}: the hooks agy runs are in .agents/hooks/`);
  for (const n of ['post-edit-reminders.sh', 'post-compact-reground.sh', 'post-clear-reground.sh', 'handback-guard.mjs', 'subagent-memory-inject.mjs', 'session-transcript.mjs', 'explore-relay.mjs']) {
    assert.ok(!fs.existsSync(path.join(hooksDir, n)), `${label}: .agents/hooks/${n} is written`);
  }
  const loaded = ['GEMINI.md', 'AGENTS.md'].filter((f) => fs.existsSync(path.join(target, f)));
  assert.ok(loaded.includes('GEMINI.md'), `${label}: GEMINI.md is written`);
  const text = (f) => fs.readFileSync(path.join(target, f), 'utf8');
  const holders = loaded.filter((f) => text(f).includes(render.PF_START));
  assert.strictEqual(holders.length, 1, `${label}: PROJECT-FACTS is in ${holders.join(' and ') || 'neither file'}`);
  const stackHeads = new Set(fs.readdirSync(path.join(target, '.agents/rules')).flatMap((n) => text(path.join('.agents/rules', n)).split('\n').filter((l) => l.startsWith('## '))));
  const heads = (f) => text(f).split('\n').filter((l) => l.startsWith('## ') && !stackHeads.has(l));
  if (loaded.length === 2) {
    const other = loaded.find((f) => f !== holders[0]);
    const shared = heads(other).filter((h) => heads(holders[0]).includes(h));
    assert.deepStrictEqual(shared, [], `${label}: ${other} repeats core sections of ${holders[0]}`);
    assert.ok(Buffer.byteLength(text(other)) < 4000, `${label}: ${other} is a pointer, not a copy (${Buffer.byteLength(text(other))} bytes)`);
    assert.match(text(other), /^Antigravity loads `AGENTS\.md` beside this file as always-on rules\./m, `${label}: ${other} points at AGENTS.md`);
  }
  for (const h of ['## Git / PR conventions', '## Subagent orchestration', '## Memory & rules']) {
    assert.ok(heads(holders[0]).includes(h), `${label}: ${holders[0]} has ${h}`);
  }
  return holders[0];
}

check('Antigravity rule files: core rules and PROJECT-FACTS survive the 24,000-byte cut with many stack packs; the warning names the cause (engsys#522)', () => {
  const fs = require('fs');
  const os = require('os');
  const { runInstall } = require('./commands');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-522-'));
  const seven = 'stack:\n  cloud: aws\n  iac: terraform\n  lang: [typescript, python]\n  platform: [web, ios]\n  db: prisma\n';
  const every = 'stack:\n  cloud: [aws, azure, cloudflare, gcp]\n  iac: [bicep, cdk, terraform]\n  lang: [kotlin, python, shell, swift, typescript]\n  platform: [android, ios, web]\n  db: [mongo, prisma]\n  domain: [mobile-growth]\n';
  const install = (name, harness, extra) => {
    const target = path.join(tmp, name);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'engsys.config.yaml'), `project:\n  name: P\n  description: d\nharness: ${harness}\n${extra}issue_tracker: github\n`);
    return { target, res: runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode: 'install' }) };
  };
  try {
    for (const [label, stack] of [['seven packs', seven], ['every pack', every]]) {
      for (const harness of ['antigravity', 'all']) {
        const { target, res } = install(`${label.replace(' ', '-')}-${harness}`, harness, stack);
        const claudeHeads = harness === 'all' ? fs.readFileSync(path.join(target, 'CLAUDE.md'), 'utf8').split('\n').filter((l) => l.startsWith('## ')) : null;
        const ruleHeads = new Set(fs.readdirSync(path.join(target, '.agents/rules')).flatMap((n) => fs.readFileSync(path.join(target, '.agents/rules', n), 'utf8').split('\n').filter((l) => l.startsWith('## '))));
        assert.ok(ruleHeads.size >= 7, `${label}/${harness}: ${ruleHeads.size} stack sections in .agents/rules/`);
        // engsys#527: one file holds the rules: GEMINI.md alone, or AGENTS.md when Copilot CLI reads it too
        const ruleFile = assertAgyLoadsRulesOnce(target, `${label}/${harness}`);
        assert.strictEqual(ruleFile, harness === 'all' ? 'AGENTS.md' : 'GEMINI.md');
        // the ios and android packs' git pre-push hook templates stay: no agy hook, but not dead weight either
        if (label === 'every pack') assert.ok(fs.existsSync(path.join(target, '.agents/hooks/pre-push-xcodebuild.sh')), `${label}/${harness}: pre-push-xcodebuild.sh`);
        for (const f of [ruleFile]) {
          const kept = Buffer.from(fs.readFileSync(path.join(target, f))).subarray(0, render.AGY_RULE_FILE_LIMIT).toString('utf8');
          assert.ok(kept.includes(render.PF_END), `${label}/${harness}: ${f} keeps PROJECT-FACTS within agy's 24,000 bytes`);
          for (const h of ['## Git / PR conventions', '## Context compaction', '## Memory & rules', '## Lessons']) {
            assert.ok(kept.includes(`\n${h}`), `${label}/${harness}: ${f} keeps ${h} within agy's 24,000 bytes`);
          }
          if (claudeHeads) for (const h of claudeHeads.filter((x) => !ruleHeads.has(x))) assert.ok(kept.includes(`\n${h}\n`), `${label}/${harness}: ${f} keeps ${h}`);
        }
        // a cut that drops only stack sections (a shared AGENTS.md) is by design and not warned about
        const over = res.warnings.filter((w) => /Antigravity reads only the first/.test(w));
        assert.deepStrictEqual(over, [], `${label}/${harness}: ${over.join(' | ')}`);
        if (harness === 'all') {
          const o = render.agyRuleFileOverflow(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), res.plan ? res.plan.claudeFragments : undefined);
          assert.ok(fs.statSync(path.join(target, 'AGENTS.md')).size > render.AGY_RULE_FILE_LIMIT, `${label}/all: AGENTS.md is over the limit, so the silence is tested`);
          assert.strictEqual(o && o.kind, 'stack', `${label}/all: the overflow is in the stack sections`);
        }
      }
    }
    // Long project facts push the rule file over: the warning says so, for the file that holds them (engsys#527:
    // GEMINI.md alone under Antigravity, AGENTS.md beside Copilot CLI).
    const facts = `naturalize:\n  project_facts: |\n${Array.from({ length: 80 }, (_, i) => `    - Fact ${i}: ${'x'.repeat(80)}`).join('\n')}\n`;
    for (const [harness, f] of [['antigravity', 'GEMINI.md'], ['all', 'AGENTS.md']]) {
      const { res } = install(`long-facts-${harness}`, harness, `stack:\n  lang: [typescript]\n${facts}`);
      const over = res.warnings.filter((w) => /Antigravity reads only the first/.test(w));
      assert.strictEqual(over.length, 1, `${harness}: ${over.join(' | ')}`);
      assert.ok(over[0].startsWith(`${f} is `) && /drops part of the PROJECT-FACTS region; shorten the project facts/.test(over[0]), `${harness}: ${over[0]}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check('Antigravity installs: no unused hook scripts, core rules loaded once, AGENTS.md whole wherever another reader needs it, and upgrades remove only unchanged stale files (engsys#527)', () => {
  const fs = require('fs');
  const os = require('os');
  const { sha256 } = require('./util');
  const { runInstall, runVerify, runUninstall } = require('./commands');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-527-'));
  const install = (name, harness, extra = '', mode = 'install') => {
    const target = path.join(tmp, name);
    fs.mkdirSync(target, { recursive: true });
    if (mode === 'install') fs.writeFileSync(path.join(target, 'engsys.config.yaml'), `project:\n  name: P\n  description: d\nharness: ${harness}\nstack:\n  lang: [typescript]\n  db: prisma\nissue_tracker: github\n${extra}`);
    return { target, res: runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode }) };
  };
  const codex = render.providersBlock(['codex']);
  const read = (target, f) => fs.readFileSync(path.join(target, f), 'utf8');
  try {
    // Which file holds the rules, for each selection of harnesses and AGENTS.md readers.
    for (const [name, harness, extra, ruleFile, flavour] of [
      ['claude-agy', '[claude, antigravity]', '', 'GEMINI.md', null],
      ['copilot-agy', '[copilot, antigravity]', '', 'AGENTS.md', 'copilot'],
      ['agy-codex', 'antigravity', codex, 'AGENTS.md', 'antigravity'],
      ['claude-agy-codex', '[claude, antigravity]', codex, 'AGENTS.md', 'claude'],
    ]) {
      const { target, res } = install(name, harness, extra);
      assert.strictEqual(assertAgyLoadsRulesOnce(target, name), ruleFile, `${name}: the rules are in ${ruleFile}`);
      assert.ok(!fs.existsSync(path.join(target, '.agents/hooks/post-edit-reminders.prisma.sh')), `${name}: the prisma pack's reminder script is not copied to .agents/hooks/`);
      assert.deepStrictEqual(res.warnings.filter((w) => /Antigravity reads only the first/.test(w)), [], `${name}: no size warning`);
      if (ruleFile === 'GEMINI.md') {
        assert.ok(!fs.existsSync(path.join(target, 'AGENTS.md')), `${name}: nothing besides agy reads AGENTS.md, so it is not written`);
        continue;
      }
      const agents = read(target, 'AGENTS.md');
      const gem = read(target, 'GEMINI.md');
      assert.strictEqual(agents.includes('GitHub Copilot CLI Tier Mapping'), flavour === 'copilot', `${name}: Copilot's tier mapping only where Copilot CLI reads AGENTS.md`);
      assert.strictEqual(/^Claude Code runs the engsys hooks wired in `\.claude\/settings\.json`, and GitHub Copilot CLI/m.test(agents), flavour === 'copilot', `${name}: the hooks paragraph names Copilot CLI only where it runs`);
      assert.match(gem, new RegExp(`because ${flavour === 'copilot' ? 'GitHub Copilot CLI reads' : 'the codex worker provider reads'} that file too`), `${name}: GEMINI.md says why AGENTS.md holds the rules`);
      // agy's model ids reach agy once: from AGENTS.md when it is Antigravity's alone, from GEMINI.md otherwise
      const ids = Object.values(render.ANTIGRAVITY_MODELS);
      assert.strictEqual(ids.every((id) => gem.includes(id)), flavour !== 'antigravity', `${name}: GEMINI.md names agy's model ids`);
      assert.strictEqual(ids.every((id) => agents.includes(id)), flavour === 'antigravity', `${name}: AGENTS.md names agy's model ids`);
      // the readers of AGENTS.md do not read .agents/rules/, so the stack sections stay in it, after PROJECT-FACTS,
      // where agy's cut can drop only them
      const pfEndAt = agents.indexOf(render.PF_END);
      for (const h of ['## Language — TypeScript', '## Database — Prisma & Shared Database Package']) {
        assert.ok(agents.indexOf(`\n${h}`) > pfEndAt, `${name}: AGENTS.md keeps ${h} after PROJECT-FACTS`);
      }
      assert.ok(!/^## Stack\n\nAntigravity loads the conventions/m.test(agents), `${name}: AGENTS.md has the stack sections, not a pointer to .agents/rules/`);
      const o = render.agyRuleFileOverflow(agents, res.plan.claudeFragments);
      assert.ok(!o || o.kind === 'stack', `${name}: agy's cut drops only stack sections (${o && o.cause})`);
    }
    // When a link makes CLAUDE.md and AGENTS.md one file, either way round, agy loads the CLAUDE.md write as AGENTS.md:
    // GEMINI.md points there, and the shared file keeps its core rules and facts under agy's cut. Uninstall restores
    // the starting tree.
    for (const [link, existing] of [['CLAUDE.md', true], ['CLAUDE.md', false], ['AGENTS.md', true], ['AGENTS.md', false]]) {
      const other = link === 'CLAUDE.md' ? 'AGENTS.md' : 'CLAUDE.md';
      const label = `${link}-link${existing ? '' : '-dangling'}`;
      const target = path.join(tmp, label);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'engsys.config.yaml'), 'project:\n  name: P\n  description: d\nharness: [claude, antigravity]\nstack:\n  lang: [typescript]\n  db: prisma\nissue_tracker: github\n');
      if (existing) fs.writeFileSync(path.join(target, other), '# Our notes\n');
      fs.symlinkSync(other, path.join(target, link));
      const before = Object.fromEntries(fs.readdirSync(target).map((n) => [n, fs.lstatSync(path.join(target, n)).isSymbolicLink() ? `-> ${fs.readlinkSync(path.join(target, n))}` : read(target, n)]));
      const res = runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode: 'install' });
      assert.strictEqual(fs.readlinkSync(path.join(target, link)), other, `${label}: ${link} is still the link`);
      assert.strictEqual(assertAgyLoadsRulesOnce(target, label), 'AGENTS.md', `${label}: the rules reach agy from AGENTS.md`);
      const gem = read(target, 'GEMINI.md');
      assert.match(gem, /because Claude Code \(a link makes `CLAUDE\.md` and `AGENTS\.md` one file\) reads that file too/, `${label}: GEMINI.md says why`);
      assert.ok(Object.values(render.ANTIGRAVITY_MODELS).every((id) => gem.includes(id)), `${label}: GEMINI.md names agy's model ids`);
      const kept = Buffer.from(read(target, 'AGENTS.md')).subarray(0, render.AGY_RULE_FILE_LIMIT).toString('utf8');
      assert.ok(kept.includes(render.PF_END) && kept.includes('\n## Lessons\n'), `${label}: the core rules and facts are within agy's 24,000 bytes`);
      if (existing) assert.ok(read(target, 'AGENTS.md').includes('# Our notes'), `${label}: the project's own notes are folded into the facts`);
      assert.deepStrictEqual(res.warnings.filter((w) => /Antigravity reads only the first/.test(w)), [], `${label}: no size warning`);
      runUninstall({ into: target });
      const after = Object.fromEntries(fs.readdirSync(target).map((n) => [n, fs.lstatSync(path.join(target, n)).isSymbolicLink() ? `-> ${fs.readlinkSync(path.join(target, n))}` : read(target, n)]));
      assert.deepStrictEqual(after, before, `${label}: uninstall restores the starting tree`);
    }

    // A switch from copilot to antigravity through CLAUDE.md -> AGENTS.md: the update stops writing both, the link's
    // rollback puts the project's AGENTS.md back, and that file is the project's again, outside the lock, so
    // uninstall leaves it as it is.
    {
      const target = path.join(tmp, 'copilot-to-agy-link');
      fs.mkdirSync(target, { recursive: true });
      const cfg = (h) => fs.writeFileSync(path.join(target, 'engsys.config.yaml'), `project:\n  name: P\n  description: d\nharness: ${h}\nissue_tracker: github\n`);
      cfg('copilot');
      fs.writeFileSync(path.join(target, 'AGENTS.md'), '# Our agents\n');
      fs.symlinkSync('AGENTS.md', path.join(target, 'CLAUDE.md'));
      runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode: 'install' });
      assert.notStrictEqual(read(target, 'AGENTS.md'), '# Our agents\n');
      cfg('antigravity');
      runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode: 'update' });
      assert.strictEqual(read(target, 'AGENTS.md'), '# Our agents\n', 'switch: the project\'s AGENTS.md is back');
      const lock = JSON.parse(read(target, '.agents/engsys.lock'));
      assert.ok(!lock.generated.includes('AGENTS.md'), 'switch: AGENTS.md is the project\'s again, outside the lock');
      cfg('copilot');
      runUninstall({ into: target });
      assert.strictEqual(read(target, 'AGENTS.md'), '# Our agents\n', 'uninstall keeps the project\'s AGENTS.md');
      assert.strictEqual(fs.readlinkSync(path.join(target, 'CLAUDE.md')), 'AGENTS.md');
      assert.ok(!fs.existsSync(path.join(target, '.engsys-kept')), 'uninstall keeps no copy: nothing of engsys\'s was edited');
    }

    // Upgrade over a 2.4.1 Antigravity install: it wrote the three Claude Code hook scripts, the prisma pack's
    // reminder script and a full AGENTS.md. Plant them as that install left them, with their lock entries.
    const plantOld = (name, edit) => {
      const { target } = install(name, 'antigravity');
      const lockPath = path.join(target, '.agents/engsys.lock');
      const lock = JSON.parse(read(target, '.agents/engsys.lock'));
      const old = {
        '.agents/hooks/post-edit-reminders.sh': render.renderHook(ENGSYS_ROOT, {}),
        '.agents/hooks/post-compact-reground.sh': fs.readFileSync(path.join(ENGSYS_ROOT, 'core/templates/post-compact-reground.sh.tmpl'), 'utf8'),
        '.agents/hooks/post-clear-reground.sh': fs.readFileSync(path.join(ENGSYS_ROOT, 'core/templates/post-clear-reground.sh.tmpl'), 'utf8'),
        'AGENTS.md': read(target, 'GEMINI.md'),
      };
      for (const [rel, text] of Object.entries(old)) {
        fs.writeFileSync(path.join(target, rel), text);
        lock.generated.push(rel);
        lock.generatedHashes[rel] = sha256(text);
      }
      // and the managed copies: the prisma pack's reminder script and four Claude Code hooks agy never ran
      const managedOld = {
        '.agents/hooks/post-edit-reminders.prisma.sh': 'stacks/db/prisma/hooks/post-edit-reminders.prisma.sh',
        ...Object.fromEntries(['handback-guard', 'subagent-memory-inject', 'session-transcript', 'explore-relay']
          .map((n) => [`.agents/hooks/${n}.mjs`, `core/.claude-plugin/${n}.mjs`])),
      };
      for (const [rel, src] of Object.entries(managedOld)) {
        const text = fs.readFileSync(path.join(ENGSYS_ROOT, src), 'utf8');
        fs.writeFileSync(path.join(target, rel), text);
        lock.managed[rel] = sha256(text);
      }
      fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
      if (edit) for (const rel of edit) fs.appendFileSync(path.join(target, rel), '\nour own line\n');
      return { target, stale: [...Object.keys(old), ...Object.keys(managedOld)] };
    };
    {
      const { target, stale } = plantOld('upgrade-clean');
      const { res } = install('upgrade-clean', 'antigravity', '', 'update');
      for (const rel of stale) assert.ok(!fs.existsSync(path.join(target, rel)), `upgrade: engsys's unchanged ${rel} is removed`);
      for (const rel of stale) assert.ok(res.pruned.includes(rel), `upgrade: ${rel} is reported removed`);
      assert.deepStrictEqual(res.warnings.filter((w) => /no longer writes/.test(w)), []);
      assert.strictEqual(assertAgyLoadsRulesOnce(target, 'upgrade-clean'), 'GEMINI.md');
      const lock = JSON.parse(read(target, '.agents/engsys.lock'));
      for (const rel of stale) assert.ok(!lock.generated.includes(rel) && !(rel in lock.managed), `upgrade: ${rel} leaves the lock`);
    }
    {
      const edited = ['.agents/hooks/post-compact-reground.sh', '.agents/hooks/post-edit-reminders.prisma.sh', '.agents/hooks/explore-relay.mjs', 'AGENTS.md'];
      const { target, stale } = plantOld('upgrade-edited', edited);
      const before = Object.fromEntries(edited.map((rel) => [rel, read(target, rel)]));
      const { res } = install('upgrade-edited', 'antigravity', '', 'update');
      for (const rel of edited) {
        assert.strictEqual(read(target, rel), before[rel], `upgrade: the changed ${rel} is left as it is`);
        assert.ok(res.warnings.includes(`left ${rel} in place: engsys no longer writes it, and it has changed since engsys wrote it; delete it once you no longer need those changes`), `upgrade: the run names ${rel}`);
      }
      for (const rel of stale.filter((r) => !edited.includes(r))) assert.ok(!fs.existsSync(path.join(target, rel)), `upgrade: the unchanged ${rel} is removed`);
      assert.ok(!fs.existsSync(path.join(target, '.agents/.engsys-backup/kept')), 'upgrade: nothing to keep a copy of, since nothing changed was removed');
      // the update read the facts from the AGENTS.md that held them, into GEMINI.md
      assert.ok(read(target, 'GEMINI.md').includes(render.PF_START));
      const lock = JSON.parse(read(target, '.agents/engsys.lock'));
      assert.ok(lock.generated.includes('AGENTS.md') && lock.generated.includes('.agents/hooks/post-compact-reground.sh'), 'upgrade: a changed file keeps its lock entry');
      for (const rel of ['.agents/hooks/post-edit-reminders.prisma.sh', '.agents/hooks/explore-relay.mjs']) assert.ok(rel in lock.managed, `upgrade: the changed managed ${rel} keeps its lock entry`);
      // a second update leaves them too, and uninstall still keeps a copy of each change before it removes the file
      const again = install('upgrade-edited', 'antigravity', '', 'update').res;
      for (const rel of edited) assert.ok(fs.existsSync(path.join(target, rel)) && again.warnings.some((w) => w.startsWith(`left ${rel} in place`)), `second update: ${rel}`);
      assert.deepStrictEqual(runVerify({ into: target, skipDoctor: true }).modified.sort(), ['.agents/hooks/explore-relay.mjs', '.agents/hooks/post-edit-reminders.prisma.sh']);
      runUninstall({ into: target });
      for (const rel of edited) assert.ok(!fs.existsSync(path.join(target, rel)), `uninstall removes ${rel}`);
      const kept = fs.readdirSync(path.join(target, '.engsys-kept'), { recursive: true }).map(String).filter((p) => p.endsWith('.1')).sort();
      assert.deepStrictEqual(kept, ['.agents/hooks/explore-relay.mjs.1', '.agents/hooks/post-compact-reground.sh.1', '.agents/hooks/post-edit-reminders.prisma.sh.1', 'AGENTS.md.1'].map((p) => p.split('/').join(path.sep)));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check('update carries forward the PROJECT-FACTS the user edited, from a 2.4.1 layout, and keeps both when two edited copies differ (engsys#527 review)', () => {
  const fs = require('fs');
  const os = require('os');
  const { sha256 } = require('./util');
  const { runInstall, runUninstall } = require('./commands');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-527-facts-'));
  const read = (target, f) => fs.readFileSync(path.join(target, f), 'utf8');
  const cfg = (target, harness, extra = '') => fs.writeFileSync(path.join(target, 'engsys.config.yaml'), `project:\n  name: P\n  description: d\nharness: ${harness}\nstack:\n  lang: [typescript]\nissue_tracker: github\n${extra}`);
  const run = (target, mode) => runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode });
  const region = new RegExp(`${render.PF_START}[\\s\\S]*?${render.PF_END}`);
  const withFacts = (text, line) => text.replace(region, `${render.PF_START}\n${line}\n${render.PF_END}`);
  const factsIn = (target, f) => region.exec(read(target, f))[0];
  // A 2.4.1 install wrote GEMINI.md and AGENTS.md in full under Antigravity: plant the file 2.4.2 no longer writes
  // in full, with the lock entry 2.4.1 recorded for it.
  const layout241 = (name, harness, extra = '') => {
    const target = path.join(tmp, name);
    fs.mkdirSync(target, { recursive: true });
    cfg(target, harness, extra);
    const res = run(target, 'install');
    const lockPath = path.join(target, '.agents/engsys.lock');
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const rel = harness === 'antigravity' ? 'AGENTS.md' : 'GEMINI.md';
    const text = harness === 'antigravity' ? read(target, 'GEMINI.md')
      : render.renderAgentsMd(read(target, 'CLAUDE.md'), 'antigravity', {}, { stackFragments: res.plan.claudeFragments });
    fs.writeFileSync(path.join(target, rel), text);
    if (!lock.generated.includes(rel)) lock.generated.push(rel);
    lock.generatedHashes[rel] = sha256(text);
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
    if (fs.existsSync(path.join(target, '.claude/engsys.lock'))) fs.writeFileSync(path.join(target, '.claude/engsys.lock'), JSON.stringify(lock, null, 2) + '\n');
    return target;
  };
  try {
    // The user filled the facts in GEMINI.md, as 2.4.1's DEPLOY.md said; every other copy is engsys's, untouched.
    for (const [name, from, to, holders] of [
      ['agy', 'antigravity', 'antigravity', ['GEMINI.md']],
      ['all', 'all', 'all', ['CLAUDE.md', 'AGENTS.md']],
      ['all-to-claude-agy', 'all', '[claude, antigravity]', ['CLAUDE.md', 'GEMINI.md']],
    ]) {
      const target = layout241(name, from);
      fs.writeFileSync(path.join(target, 'GEMINI.md'), withFacts(read(target, 'GEMINI.md'), '- ours: the facts we filled in'));
      cfg(target, to);
      const res = run(target, 'update');
      for (const f of holders) assert.match(factsIn(target, f), /- ours: the facts we filled in/, `${name}: ${f} carries the edited facts`);
      assert.deepStrictEqual(res.warnings.filter((w) => /PROJECT-FACTS in/.test(w)), [], `${name}: one edited copy is no conflict`);
      if (to === 'antigravity' || to === '[claude, antigravity]') assert.ok(!fs.existsSync(path.join(target, 'AGENTS.md')), `${name}: engsys's untouched AGENTS.md is gone`);
    }
    // Facts filled in GEMINI.md and a note added to CLAUDE.md outside the region: CLAUDE.md's facts are still the
    // placeholder, so GEMINI.md's win, with no warning and nothing kept for them.
    for (const to of ['[claude, antigravity]', 'all']) {
      const target = layout241(`note-outside-${to.replace(/\W+/g, '-')}`, 'all');
      fs.writeFileSync(path.join(target, 'GEMINI.md'), withFacts(read(target, 'GEMINI.md'), '- ours: the facts we filled in'));
      fs.appendFileSync(path.join(target, 'CLAUDE.md'), '\n## Our note\n\nOutside the facts region.\n');
      cfg(target, to);
      const res = run(target, 'update');
      for (const f of ['CLAUDE.md', to === 'all' ? 'AGENTS.md' : 'GEMINI.md']) assert.match(factsIn(target, f), /- ours: the facts we filled in/, `note outside (${to}): ${f} carries GEMINI.md's facts`);
      assert.deepStrictEqual(res.warnings.filter((w) => /PROJECT-FACTS/.test(w)), [], `note outside (${to}): ${res.warnings.join(' | ')}`);
    }
    // With naturalize.project_facts in the config, the default region is those facts, not the placeholder: CLAUDE.md
    // still holds them untouched (a note outside the region aside), so GEMINI.md's filled facts win, unwarned.
    {
      const facts = 'naturalize:\n  project_facts: |\n    - config: facts from engsys.config.yaml\n';
      const target = layout241('config-facts', 'all', facts);
      assert.match(factsIn(target, 'CLAUDE.md'), /- config: facts from engsys\.config\.yaml/, 'config facts: the install rendered them');
      fs.writeFileSync(path.join(target, 'GEMINI.md'), withFacts(read(target, 'GEMINI.md'), '- ours: the facts we filled in'));
      fs.appendFileSync(path.join(target, 'CLAUDE.md'), '\n## Our note\n\nOutside the facts region.\n');
      cfg(target, '[claude, antigravity]', facts);
      const res = run(target, 'update');
      for (const f of ['CLAUDE.md', 'GEMINI.md']) assert.match(factsIn(target, f), /- ours: the facts we filled in/, `config facts: ${f} carries GEMINI.md's facts`);
      assert.deepStrictEqual(res.warnings.filter((w) => /PROJECT-FACTS/.test(w)), [], `config facts: ${res.warnings.join(' | ')}`);
    }
    // A region that differs from the default only in the blank lines around it is not an edit: no conflict.
    {
      const target = layout241('whitespace-only', 'all');
      fs.writeFileSync(path.join(target, 'GEMINI.md'), withFacts(read(target, 'GEMINI.md'), '- ours: the facts we filled in'));
      const claude = read(target, 'CLAUDE.md');
      const inner = /<!-- ENGSYS:PROJECT-FACTS:START -->([\s\S]*?)<!-- ENGSYS:PROJECT-FACTS:END -->/.exec(claude)[1];
      fs.writeFileSync(path.join(target, 'CLAUDE.md'), claude.replace(inner, `\n\n   ${inner.trim()}  \n\n\n`));
      cfg(target, '[claude, antigravity]');
      const res = run(target, 'update');
      for (const f of ['CLAUDE.md', 'GEMINI.md']) assert.match(factsIn(target, f), /- ours: the facts we filled in/, `whitespace only: ${f} carries GEMINI.md's facts`);
      assert.deepStrictEqual(res.warnings.filter((w) => /PROJECT-FACTS/.test(w)), [], `whitespace only: ${res.warnings.join(' | ')}`);
    }
    // With no lock (a first install over fenced files), two regions that differ are named as differing, not as edits.
    {
      const target = path.join(tmp, 'no-lock');
      fs.mkdirSync(target, { recursive: true });
      cfg(target, '[claude, antigravity]');
      const fencedFile = (line) => `# Notes\n\n${render.PF_START}\n${line}\n${render.PF_END}\n`;
      fs.writeFileSync(path.join(target, 'CLAUDE.md'), fencedFile('- ours: in CLAUDE.md'));
      fs.writeFileSync(path.join(target, 'GEMINI.md'), fencedFile('- ours: in GEMINI.md'));
      const res = run(target, 'install');
      assert.ok(res.warnings.includes("the PROJECT-FACTS in CLAUDE.md and GEMINI.md differ; this run carries forward CLAUDE.md's"), res.warnings.join(' | '));
      assert.ok(res.warnings.some((w) => w.startsWith("kept GEMINI.md, whose PROJECT-FACTS differ from CLAUDE.md's, at ")), res.warnings.join(' | '));
      assert.match(factsIn(target, 'GEMINI.md'), /- ours: in CLAUDE\.md/);
    }
    // Two edited copies whose facts differ: the file that holds the rules wins, the run names both, and the other's
    // facts survive, in place or in kept/.
    {
      const target = layout241('agy-two-edits', 'antigravity');
      fs.writeFileSync(path.join(target, 'GEMINI.md'), withFacts(read(target, 'GEMINI.md'), '- ours: in GEMINI.md'));
      fs.writeFileSync(path.join(target, 'AGENTS.md'), withFacts(read(target, 'AGENTS.md'), '- ours: in AGENTS.md'));
      const res = run(target, 'update');
      assert.match(factsIn(target, 'GEMINI.md'), /- ours: in GEMINI\.md/, 'two edits: GEMINI.md, which holds the rules, keeps its facts');
      assert.ok(res.warnings.includes("the PROJECT-FACTS in GEMINI.md and AGENTS.md differ, and both were edited; this run carries forward GEMINI.md's"), res.warnings.join(' | '));
      const keptWarning = res.warnings.find((w) => w.startsWith("kept your edited AGENTS.md, whose PROJECT-FACTS differ from GEMINI.md's, at "));
      assert.ok(keptWarning, res.warnings.join(' | '));
      assert.match(read(target, keptWarning.slice(keptWarning.lastIndexOf(' at ') + 4)), /- ours: in AGENTS\.md/, 'two edits: the kept copy has the other facts');
      runUninstall({ into: target });
    }
    // CLAUDE.md edited and GEMINI.md edited, moving to [claude, antigravity]: CLAUDE.md comes first among the holders.
    {
      const target = layout241('claude-agy-two-edits', 'all');
      fs.writeFileSync(path.join(target, 'GEMINI.md'), withFacts(read(target, 'GEMINI.md'), '- ours: in GEMINI.md'));
      fs.writeFileSync(path.join(target, 'CLAUDE.md'), withFacts(read(target, 'CLAUDE.md'), '- ours: in CLAUDE.md'));
      cfg(target, '[claude, antigravity]');
      const res = run(target, 'update');
      for (const f of ['CLAUDE.md', 'GEMINI.md']) assert.match(factsIn(target, f), /- ours: in CLAUDE\.md/, `two edits: ${f} carries CLAUDE.md's facts`);
      const keptWarning = res.warnings.find((w) => w.startsWith("kept your edited GEMINI.md, whose PROJECT-FACTS differ from CLAUDE.md's, at "));
      assert.ok(keptWarning, res.warnings.join(' | '));
      assert.match(read(target, keptWarning.slice(keptWarning.lastIndexOf(' at ') + 4)), /- ours: in GEMINI\.md/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check('renderAntigravityWorkflow quotes the first heading as the description (engsys#521)', () => {
  const out = render.renderAntigravityWorkflow('# Odd: "quote" \\ back \'single\' `code`\n\nbody\n');
  assert.deepStrictEqual(render.skillFrontmatterProblems(out), []);
  const line = /^description: (.*)$/m.exec(out)[1];
  assert.strictEqual(JSON.parse(line), 'Odd: "quote" \\ back \'single\' code', 'the heading text, backticks dropped');
  assert.ok(out.endsWith('\n\n# Odd: "quote" \\ back \'single\' `code`\n\nbody\n'), 'the body follows unchanged');
  const already = '---\ndescription: "x"\n---\n\nbody\n';
  assert.strictEqual(render.renderAntigravityWorkflow(already), already, 'a doc with valid frontmatter is left as it is');
});

check('providers block (nested maps, per-role models)', () => {
  const c = parseYaml(`
providers:
  conductor: anthropic
  workers:
    codex:
      enabled: true
      models:
        implement: gpt-6.1-sol
        review: gpt-6-astra
    grok:
      enabled: false
  routing:
    implement_default: codex
    review_fallback_chain: [codex, grok, anthropic]
  parallel:
    enabled: false
    max_workers: 3
  timeouts:
    implement: 3600
`);
  assert.strictEqual(c.providers.conductor, 'anthropic');
  assert.strictEqual(c.providers.workers.codex.enabled, true);
  assert.strictEqual(c.providers.workers.codex.models.review, 'gpt-6-astra');
  assert.strictEqual(c.providers.workers.grok.enabled, false);
  assert.deepStrictEqual(c.providers.routing.review_fallback_chain, ['codex', 'grok', 'anthropic']);
  assert.strictEqual(c.providers.parallel.enabled, false);
  assert.strictEqual(c.providers.timeouts.implement, 3600);
});

check('normalizeProviders: defaults, families, disabled workers dropped', () => {
  const { normalizeProviders } = require('./render');
  const n = normalizeProviders({
    providers: {
      workers: {
        codex: { enabled: true, models: { implement: 'gpt-6.1-sol' } },
        grok: { enabled: false },
        deepseek: { enabled: true, models: { review: 'deepseek-v4-pro' } },
      },
    },
  });
  assert.deepStrictEqual(Object.keys(n.workers), ['codex', 'deepseek']);
  assert.strictEqual(n.workers.codex.family, 'openai');
  assert.strictEqual(n.workers.deepseek.family, 'deepseek');
  assert.strictEqual(n.routing.implement_default, 'codex');
  assert.strictEqual(n.routing.review, 'cross_family');
  // The chain contains only enabled workers — a disabled provider in the
  // fallback chain would be a dispatch that can never run.
  assert.deepStrictEqual(n.routing.review_fallback_chain, ['codex', 'deepseek']);
  assert.strictEqual(n.parallel.enabled, false);
  assert.strictEqual(n.timeouts.review, 2700);
});

check('normalizeProviders: the sandbox marking comes from the built-in table, never from config (engsys#367)', () => {
  const { normalizeProviders, renderProvidersJson } = require('./render');
  const names = ['codex', 'grok', 'anthropic', 'deepseek', 'copilot', 'agy', 'antigravity', 'thirdparty'];
  // every worker's config tries to set its own sandbox, the wrong way round
  const workers = {};
  for (const name of names) workers[name] = { enabled: true, sandbox: name === 'codex' || name === 'grok' ? 'none' : 'provider' };
  const n = normalizeProviders({ providers: { workers } });
  const got = Object.fromEntries(names.map((name) => [name, n.workers[name].sandbox]));
  assert.deepStrictEqual(got, {
    codex: 'provider', grok: 'provider',
    anthropic: 'none', deepseek: 'none', copilot: 'none', agy: 'none', antigravity: 'none',
    thirdparty: 'none',
  });
  const json = JSON.parse(renderProvidersJson({ providers: { workers } }));
  assert.strictEqual(json.workers.anthropic.sandbox, 'none', 'providers.json records the table, not the config');
  assert.strictEqual(json.workers.codex.sandbox, 'provider');
});

check('normalizeProviders: no providers block → empty workers', () => {
  const { normalizeProviders, renderProviderRouting } = require('./render');
  const n = normalizeProviders({});
  assert.deepStrictEqual(n.workers, {});
  assert.ok(/No external worker providers/.test(renderProviderRouting({})));
});

check('providersBlock: parses, normalizes, and refuses unknown names', () => {
  const { providersBlock, normalizeProviders } = require('./render');
  const block = providersBlock(['codex', 'grok']);
  const parsed = parseYaml(block);
  const n = normalizeProviders(parsed);
  assert.deepStrictEqual(Object.keys(n.workers), ['codex', 'grok']);
  assert.strictEqual(n.workers.codex.models.review, 'gpt-6-astra');
  assert.strictEqual(parsed.providers.workers.grok.via, 'auto');
  assert.throws(() => providersBlock(['codex', 'gemini']), /unknown provider/);
});

check('selectedPacks includes enabled provider packs only', () => {
  const { selectedPacks } = require('./manifest');
  const packs = selectedPacks({
    stack: { lang: ['typescript'] },
    providers: { workers: { codex: { enabled: true }, grok: { enabled: false } } },
  });
  assert.ok(packs.includes('tooling/provider-codex'), `missing provider-codex in ${packs}`);
  assert.ok(!packs.some((p) => p.includes('provider-grok')), 'disabled grok pack selected');
});

check('fleet init: scaffold renders, refuses to overwrite, --force regenerates', () => {
  const fs = require('fs');
  const os = require('os');
  const { runFleetInit } = require('./commands');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-fleet-init-'));
  try {
    const base = { engsysRoot: ENGSYS_ROOT, org: 'acme', namespace: 'acme', pinRepo: 'acme/app', pinDir: '/srv/app' };
    const min = path.join(tmp, 'min');
    const r = runFleetInit({ ...base, into: min });
    assert.ok(r.files.includes('fleet/fleet.conf') && r.files.includes('scripts/fleet'));
    assert.ok(r.files.includes('fleet/repos/acme/app/merge-monster.yml'), 'no marketplace → config dir in fleet/repos');
    assert.ok(!r.files.some((f) => f.startsWith('plugin/')), 'no marketplace → no plugin');
    for (const f of r.files) assert.ok(!fs.readFileSync(path.join(min, f), 'utf8').includes('{{'), `${f} has an unrendered token`);
    assert.ok(fs.readFileSync(path.join(min, 'fleet/roster.tmpl'), 'utf8').includes('__PIN_DIR__'), 'fleet-env tokens must pass through');
    assert.ok(fs.statSync(path.join(min, 'scripts/fleet')).mode & 0o100, 'shim is executable');
    assert.throws(() => runFleetInit({ ...base, into: min }), /refusing to overwrite/);
    fs.writeFileSync(path.join(min, 'README.md'), 'hand edited');
    runFleetInit({ ...base, into: min, force: true });
    assert.ok(!fs.readFileSync(path.join(min, 'README.md'), 'utf8').includes('hand edited'));
    const full = runFleetInit({ ...base, into: path.join(tmp, 'full'), instanceMarketplace: 'acme', identity: 'github-app', cloud: 'azure' });
    assert.ok(full.files.includes('plugin/hooks/fleet-context.sh') && full.files.includes('jobs/launchd/az-sp-login.plist.tmpl'));
    const rb = runFleetInit({ ...base, into: path.join(tmp, 'rb'), resourceBroker: true });
    assert.ok(rb.files.includes('fleet/repos/acme/app/resource-broker.yml') && rb.files.includes('fleet/repos/acme/app/acme-pool.json'), '--resource-broker adds the broker config and pool file');
    assert.ok(/^acme-broker\|__PIN_DIR__\|\/engsys:resource-broker/m.test(fs.readFileSync(path.join(tmp, 'rb/fleet/roster.tmpl'), 'utf8')), 'the broker roster line');
    assert.ok(!r.files.some((f) => f.includes('resource-broker')), 'no flag, no broker');
    assert.throws(() => runFleetInit({ ...base, into: path.join(tmp, 'x'), org: 'Not A Slug' }), /--org/);
    assert.throws(() => runFleetInit({ ...base, into: path.join(tmp, 'x'), pinRepo: 'nope' }), /--pin-repo/);
    assert.ok(!fs.existsSync(path.join(tmp, 'x')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check('CT-PS-10: conditional skill manifest pruning (RETIRED_CORE_SKILLS + includeGhCli)', () => {
  const { buildManifest, RETIRED_CORE_SKILLS, includeGhCli } = require('./manifest');
  assert.deepStrictEqual([...RETIRED_CORE_SKILLS], ['git-commit', 'github-issues', 'terraform-conventions']);
  assert.strictEqual(includeGhCli({ issue_tracker: 'linear', stacks: ['tooling/linear'] }), false);
  assert.strictEqual(includeGhCli({ issue_tracker: 'linear', stacks: ['tooling/linear', 'tooling/github'] }), true);
  assert.strictEqual(includeGhCli({ issue_tracker: 'github' }), true);

  const planLinear = buildManifest(ENGSYS_ROOT, { issue_tracker: 'linear', stacks: ['tooling/linear'] });
  const skillNamesLinear = planLinear.skillDirs.map((s) => s.name);
  for (const retired of RETIRED_CORE_SKILLS) {
    assert.ok(!skillNamesLinear.includes(retired), `retired skill ${retired} must not be in manifest`);
  }
  assert.ok(!skillNamesLinear.includes('gh-cli'), 'gh-cli must be omitted when issue_tracker is linear without github pack');
  assert.ok(skillNamesLinear.includes('issue-tracker-linear'), 'issue-tracker-linear must be included');

  const planGithub = buildManifest(ENGSYS_ROOT, { issue_tracker: 'github' });
  const skillNamesGithub = planGithub.skillDirs.map((s) => s.name);
  assert.ok(skillNamesGithub.includes('gh-cli'), 'gh-cli must be included when issue_tracker is github');
  assert.ok(skillNamesGithub.includes('issue-tracker-github'), 'issue-tracker-github must be included');
});

check('CT-R3-1 (engsys v2.0.1 round 3): the copy-layout install ships every core/lib/memory/*.mjs module (not a hardcoded subset) — the installed memory-brief.mjs actually runs end to end and produces a non-empty brief, with the seeded overlay AND a lesson at the default brief_bytes (#191)', () => {
  const fs = require('fs');
  const os = require('os');
  const { execFileSync } = require('child_process');
  const { runInstall } = require('./commands');
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-copylayout-brief-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b.c', '-C', target, ...args], { encoding: 'utf8' });
    git('init', '-q');
    fs.mkdirSync(path.join(target, 'docs', 'agent-lessons'), { recursive: true });
    fs.writeFileSync(
      path.join(target, 'docs', 'agent-lessons', 'r3-fixture-lesson.md'),
      '---\nglobs: []\nstacks: []\nroles: []\nkeywords: ["frobnicate"]\nsecurity: false\nsupersedes: []\n---\n\n# Frobnicate carefully\n\n**Trigger:** Whenever you frobnicate the widget registry.\n',
    );
    fs.writeFileSync(
      path.join(target, 'engsys.config.yaml'),
      'project:\n  name: CopyLayoutBrief\n  description: CT-R3-1 fixture\nharness: claude\nstack:\n  lang: [typescript]\nissue_tracker: github\n',
    );
    // No .claude/memory.yml at all — a fresh install runs on the DEFAULT brief_bytes (engsys#191).
    // `repos` is allowlisted via ENGSYS_MEMORY_REPOS below instead.
    git('remote', 'add', 'origin', 'https://github.com/acme/ct-r3-fixture.git');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');

    runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode: 'install' });
    assert.ok(fs.existsSync(path.join(target, '.claude', 'lib', 'memory', 'trust.mjs')), 'trust.mjs must be present in the installed copy layout, not just index-db.mjs/ref-store.mjs');
    // Review the seeded overlay onto origin/main too, so the brief really carries it (an
    // unreviewed overlay is never injected) and it competes with the lesson for the budget.
    git('add', '-A');
    git('commit', '-q', '-m', 'engsys install');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');

    const out = execFileSync(
      process.execPath,
      [path.join(target, '.claude', 'scripts', 'memory-brief.mjs'), `--repo-root=${target}`, '--json', '--prompt=please frobnicate the widget registry'],
      { encoding: 'utf8', cwd: target, env: { ...process.env, ENGSYS_MEMORY_REPOS: 'acme/ct-r3-fixture' } },
    );
    assert.ok(!/ERR_MODULE_NOT_FOUND/.test(out), 'installed memory-brief.mjs must not fail to resolve a sibling lib/memory module');
    const result = JSON.parse(out);
    assert.ok(typeof result.text === 'string' && result.text.length > 0, 'the installed memory-brief.mjs must produce a non-empty brief');
    assert.match(result.text, /[Ff]robnicate/, 'the brief must include the fixture lesson this prompt matches');
    assert.match(result.text, /^# Project brief overlay\n/, 'the brief carries the seeded overlay ahead of the lesson');
    assert.ok(!result.text.includes('[overlay truncated'), 'the seeded overlay template fits the default brief_bytes untrimmed');
    assert.ok(result.lessonKeys.length >= 1, 'engsys#191: the seeded overlay must not crowd every lesson out of the default brief_bytes');
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

check('CT-10: runInstall, runVerify, and zero-residue runUninstall across claude, copilot, antigravity, and all', () => {
  const fs = require('fs');
  const os = require('os');
  const { runInstall, runVerify, runUninstall } = require('./commands');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-multi-harness-'));

  function listTree(dir, root = dir) {
    const entries = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p);
      if (e.isDirectory()) {
        entries.push(`dir:${rel}`);
        entries.push(...listTree(p, root));
      } else {
        entries.push(`file:${rel}`);
      }
    }
    return entries.sort();
  }

  try {
    for (const harness of ['claude', 'copilot', 'antigravity', 'all']) {
      const target = path.join(tmp, harness);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(
        path.join(target, 'engsys.config.yaml'),
        `project:\n  name: Test-${harness}\n  description: Multi-harness test\nharness: ${harness}\nstack:\n  lang: [typescript]\nissue_tracker: github\n`
      );
      const beforeTree = listTree(target);
      const res = runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode: 'install' });
      assert.strictEqual(res.harness, harness);

      if (harness === 'claude' || harness === 'copilot' || harness === 'all') {
        assert.ok(fs.existsSync(path.join(target, 'CLAUDE.md')), `${harness}: missing CLAUDE.md`);
        assert.ok(fs.existsSync(path.join(target, '.claude/settings.json')), `${harness}: missing .claude/settings.json`);
        assert.ok(fs.existsSync(path.join(target, '.claude/hooks/handback-guard.mjs')), `${harness}: missing .claude/hooks/handback-guard.mjs`);
        assert.ok(fs.existsSync(path.join(target, '.claude/hooks/subagent-memory-inject.mjs')), `${harness}: missing .claude/hooks/subagent-memory-inject.mjs`);
        assert.ok(fs.existsSync(path.join(target, '.claude/hooks/weather-check.mjs')), `${harness}: missing .claude/hooks/weather-check.mjs`);
        assert.ok(fs.existsSync(path.join(target, '.claude/scripts/memory-sync.mjs')), `${harness}: missing .claude/scripts/memory-sync.mjs`);
        assert.ok(fs.existsSync(path.join(target, '.claude/scripts/memory-brief.mjs')), `${harness}: missing .claude/scripts/memory-brief.mjs`);
        assert.ok(fs.existsSync(path.join(target, '.claude/workflows/briefs/project-brief-overlay.md')), `${harness}: missing .claude/workflows/briefs/project-brief-overlay.md`);
        // /spec (SPEC-2026-INTENT-GRADIENT P1); its deprecated aliases stay installed until 2.5.0. /spike (P10),
        // /prototype and /promote (P11).
        for (const cmd of ['spec', 'design-change', 'generate-project', 'spike', 'prototype', 'promote']) {
          assert.ok(fs.existsSync(path.join(target, `.claude/commands/${cmd}.md`)), `${harness}: missing .claude/commands/${cmd}.md`);
        }
        assert.ok(fs.existsSync(path.join(target, '.claude/workflows/spec-workflow.md')), `${harness}: missing .claude/workflows/spec-workflow.md`);
        assert.ok(fs.existsSync(path.join(target, '.claude/workflows/explore-workflow.md')), `${harness}: missing .claude/workflows/explore-workflow.md`);
        assert.ok(fs.existsSync(path.join(target, '.claude/workflows/spec-tier-l-on-demand.md')), `${harness}: missing .claude/workflows/spec-tier-l-on-demand.md`);
      }
      if (harness === 'antigravity') {
        assert.ok(!fs.existsSync(path.join(target, '.claude')), 'antigravity-only install must not create .claude/');
      }
      if (harness === 'copilot' || harness === 'all') {
        assert.ok(fs.existsSync(path.join(target, '.github/copilot/settings.json')), `${harness}: missing .github/copilot/settings.json`);
        assert.ok(fs.existsSync(path.join(target, 'AGENTS.md')), `${harness}: missing AGENTS.md`);
        assert.ok(
          fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8').includes('GitHub Copilot CLI Tier Mapping'),
          `${harness}: AGENTS.md must include Copilot tier mapping note`
        );
        // engsys#527: Copilot CLI reads AGENTS.md, so it stays whole: the facts and every section of CLAUDE.md
        const agentsHeads = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8').split('\n').filter((l) => l.startsWith('## '));
        assert.ok(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8').includes(render.PF_START), `${harness}: AGENTS.md holds PROJECT-FACTS`);
        assert.deepStrictEqual([...agentsHeads].sort(), fs.readFileSync(path.join(target, 'CLAUDE.md'), 'utf8').split('\n').filter((l) => l.startsWith('## ')).sort(), `${harness}: AGENTS.md has all of CLAUDE.md's sections`);
      }
      if (harness === 'copilot') {
        const melvinCopilot = fs.readFileSync(path.join(target, '.claude/agents/melvin.md'), 'utf8');
        const isabelleCopilot = fs.readFileSync(path.join(target, '.claude/agents/isabelle.md'), 'utf8');
        const nyxCopilot = fs.readFileSync(path.join(target, '.claude/agents/nyx.md'), 'utf8');
        assert.ok(melvinCopilot.includes('model: claude-opus-5.5'), 'copilot melvin must map opus -> claude-opus-5.5');
        assert.ok(isabelleCopilot.includes('model: claude-sonnet-5.5'), 'copilot isabelle must map sonnet -> claude-sonnet-5.5');
        assert.ok(nyxCopilot.includes('model: claude-opus-4.8'), 'copilot nyx must map security -> claude-opus-4.8');
      }
      if (harness === 'antigravity' || harness === 'all') {
        assert.ok(fs.existsSync(path.join(target, '.agents/hooks.json')), `${harness}: missing .agents/hooks.json`);
        // engsys#485: agy 1.6.0 rejects the whole file for one malformed entry, so the rendered file must be in its
        // schema (named hooks, flat SessionStart/Stop handlers, agy tool names in matchers), and every script a
        // handler names must exist relative to .agents/, where agy runs it.
        const agyHooks = JSON.parse(fs.readFileSync(path.join(target, '.agents/hooks.json'), 'utf8'));
        const agyProblems = render.antigravityHooksProblems(agyHooks);
        assert.deepStrictEqual(agyProblems, [], `${harness}: .agents/hooks.json is not in Antigravity's schema: ${agyProblems.join('; ')}`);
        for (const spec of Object.values(agyHooks)) {
          for (const [event, list] of Object.entries(spec)) {
            if (!Array.isArray(list)) continue;
            for (const h of list.flatMap((x) => (Array.isArray(x.hooks) ? x.hooks : [x]))) {
              for (const rel of h.command.match(/\bhooks\/[A-Za-z0-9_.-]+/g) || []) {
                assert.ok(fs.existsSync(path.join(target, '.agents', rel)), `${harness}: .agents/hooks.json ${event} runs ${rel}, missing under .agents/`);
              }
            }
          }
        }
        assert.ok(Object.values(agyHooks).some((spec) => Array.isArray(spec.SessionStart) && spec.SessionStart.length), `${harness}: .agents/hooks.json has no SessionStart hook`);
        // engsys#519: agy drops a skill whose frontmatter fails to parse, so every installed skill's frontmatter must
        // be in the subset every YAML parser reads alike, and parse as a mapping of strings named for its directory.
        const agySkills = path.join(target, '.agents/skills');
        for (const d of fs.readdirSync(agySkills)) {
          const f = path.join(agySkills, d, 'SKILL.md');
          if (!fs.existsSync(f)) continue;
          const md = fs.readFileSync(f, 'utf8');
          const fmProblems = render.skillFrontmatterProblems(md);
          assert.deepStrictEqual(fmProblems, [], `${harness}: .agents/skills/${d}/SKILL.md frontmatter: ${fmProblems.join('; ')}`);
          const fm = parseYaml(/^---\r?\n([\s\S]*?)\r?\n---/.exec(md)[1]);
          for (const [k, v] of Object.entries(fm)) {
            // strings, the plain true, false and integers the renderer keeps typed, or one nested mapping of strings
            const scalar = (x) => ['string', 'boolean', 'number'].includes(typeof x);
            const ok = scalar(v) || (v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(scalar));
            assert.ok(ok, `${harness}: .agents/skills/${d}/SKILL.md frontmatter ${k} is not a string, boolean or number`);
          }
          assert.strictEqual(fm.name, d, `${harness}: .agents/skills/${d}/SKILL.md names itself ${fm.name}`);
        }
        // engsys#521: agy loads each top-level .agents/workflows/*.md as its own workflow, which must open with
        // frontmatter. The body after it is the source doc, unchanged; .claude/workflows/ copies stay byte-identical.
        const agyWf = path.join(target, '.agents/workflows');
        const wfNames = fs.readdirSync(agyWf).filter((n) => n.endsWith('.md'));
        assert.ok(wfNames.length >= 10, `${harness}: ${wfNames.length} workflow docs in .agents/workflows`);
        for (const n of wfNames) {
          const md = fs.readFileSync(path.join(agyWf, n), 'utf8');
          const wfProblems = render.skillFrontmatterProblems(md);
          assert.deepStrictEqual(wfProblems, [], `${harness}: .agents/workflows/${n} frontmatter: ${wfProblems.join('; ')}`);
          const parts = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(md);
          assert.ok(parts && typeof parseYaml(parts[1]).description === 'string' && parseYaml(parts[1]).description, `${harness}: .agents/workflows/${n} has a description`);
          assert.strictEqual(parts[2], fs.readFileSync(path.join(ENGSYS_ROOT, 'core', 'workflows', n), 'utf8'), `${harness}: .agents/workflows/${n} body is the source doc`);
          if (harness === 'all') {
            assert.strictEqual(fs.readFileSync(path.join(target, '.claude/workflows', n), 'utf8'), parts[2], `${harness}: .claude/workflows/${n} is unchanged`);
          }
        }
        // engsys#522: agy cuts a rule file at 24,000 bytes. The core rules and PROJECT-FACTS come first and keep 2,000
        // bytes of room for the project's facts; the stack-pack sections are .agents/rules/ files, and in an AGENTS.md
        // shared with Claude Code and Copilot CLI (harness all) they follow PROJECT-FACTS, where a cut drops only them.
        // engsys#527: the rules reach agy once, from GEMINI.md alone or (beside Copilot CLI) from AGENTS.md.
        const ruleFile = assertAgyLoadsRulesOnce(target, harness);
        assert.strictEqual(ruleFile, harness === 'all' ? 'AGENTS.md' : 'GEMINI.md', `${harness}: the rules are in ${ruleFile}`);
        const pfEnd = (f) => { const t = fs.readFileSync(path.join(target, f), 'utf8'); return Buffer.byteLength(t.slice(0, t.indexOf(render.PF_END) + render.PF_END.length)); };
        assert.ok(pfEnd(ruleFile) <= 22000, `${harness}: ${ruleFile} reaches the end of PROJECT-FACTS at byte ${pfEnd(ruleFile)}, past the 22,000-byte budget (agy's limit is ${render.AGY_RULE_FILE_LIMIT})`);
        if (harness === 'antigravity') {
          assert.match(fs.readFileSync(path.join(target, ruleFile), 'utf8'), /<!-- ENGSYS:PROJECT-FACTS:END -->\s*$/, `${harness}: ${ruleFile} ends with the PROJECT-FACTS region`);
        }
        const ruleFiles = fs.readdirSync(path.join(target, '.agents/rules')).filter((n) => n.endsWith('.md'));
        assert.ok(ruleFiles.includes('engsys-stack-lang-typescript.md'), `${harness}: the typescript pack is an agy rule file`);
        for (const n of ruleFiles) {
          const t = fs.readFileSync(path.join(target, '.agents/rules', n), 'utf8');
          assert.match(t, /^---\ntrigger: always_on\n---\n\n/, `${harness}: .agents/rules/${n} is an always-on rule`);
        }
        const gem = fs.readFileSync(path.join(target, 'GEMINI.md'), 'utf8');
        if (harness === 'antigravity') {
          assert.match(gem, /^## Stack\n\nAntigravity loads the conventions of this project's stack packs \(`lang\/typescript`/m, `${harness}: GEMINI.md points at the stack rule files`);
          // GEMINI.md's Hooks section names the hooks agy runs, not the Claude Code re-ground scripts
          const gemHooks = /## Hooks\n\n([^\n]*)\n/.exec(gem)[1];
          assert.match(gemHooks, /weather-check\.mjs/);
          assert.doesNotMatch(gemHooks, /post-compact-reground/);
          assert.doesNotMatch(/## Slash commands\n\n([^\n]*)\n/.exec(gem)[1], /\.claude\/commands/, `${harness}: GEMINI.md does not point at .claude/commands/`);
          // engsys#527: nothing else reads AGENTS.md here, so it is not written
          assert.ok(!fs.existsSync(path.join(target, 'AGENTS.md')), `${harness}: AGENTS.md is written`);
        }
        if (harness === 'all') {
          // No rule is dropped: CLAUDE.md's core and stack sections are all in AGENTS.md (the stack ones moved last,
          // and in .agents/rules/), and every command is still named. GEMINI.md adds only agy's model ids (engsys#527).
          const heads = (f) => fs.readFileSync(path.join(target, f), 'utf8').split('\n').filter((l) => l.startsWith('## '));
          assert.deepStrictEqual(heads('GEMINI.md'), ['## Model strategy under Antigravity'], `${harness}: GEMINI.md holds only agy's model strategy`);
          assert.deepStrictEqual([...heads('AGENTS.md')].sort(), [...heads('CLAUDE.md')].sort(), `${harness}: AGENTS.md has all of CLAUDE.md's sections`);
          assert.match(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), /^Claude Code runs the engsys hooks wired in `\.claude\/settings\.json`, and GitHub Copilot CLI the same set from `\.github\/copilot\/settings\.json`.*Antigravity runs two, from `\.agents\/hooks\.json`/m, `${harness}: AGENTS.md's shared hooks paragraph`);
          assert.match(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), /harness-matched `Co-Authored-By` trailer.*Google Antigravity/, `${harness}: AGENTS.md keeps the trailer line that names Antigravity's`);
          const text = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8');
          for (const c of fs.readdirSync(path.join(target, '.claude/commands')).filter((n) => n.endsWith('.md'))) {
            assert.ok(text.includes(`\`/${c.replace(/\.md$/, '')}\``), `${harness}: AGENTS.md names /${c.replace(/\.md$/, '')}`);
          }
        }
        assert.ok(fs.existsSync(path.join(target, '.agents/skills/design-change/SKILL.md')), `${harness}: missing .agents/skills/design-change/SKILL.md`);
        assert.ok(fs.existsSync(path.join(target, '.agents/skills/spec/SKILL.md')), `${harness}: missing .agents/skills/spec/SKILL.md`);
        for (const cmd of ['spike', 'prototype', 'promote']) {
          assert.ok(fs.existsSync(path.join(target, `.agents/skills/${cmd}/SKILL.md`)), `${harness}: missing .agents/skills/${cmd}/SKILL.md`);
        }
        assert.ok(fs.existsSync(path.join(target, '.agents/workflows/spec-workflow.md')), `${harness}: missing .agents/workflows/spec-workflow.md`);
        assert.ok(fs.existsSync(path.join(target, '.agents/workflows/spec-tier-l-on-demand.md')), `${harness}: missing .agents/workflows/spec-tier-l-on-demand.md`);
        assert.ok(fs.existsSync(path.join(target, 'GEMINI.md')), `${harness}: missing GEMINI.md`);
        const agyIds = render.ANTIGRAVITY_MODELS;
        const geminiMd = fs.readFileSync(path.join(target, 'GEMINI.md'), 'utf8');
        for (const t of ['judgement', 'execution', 'escalation', 'fast']) {
          assert.ok(geminiMd.includes(agyIds[t]), `${harness}: GEMINI.md model strategy must name the ${t} id ${agyIds[t]} (antigravity-models.conf)`);
        }
        assert.ok(fs.existsSync(path.join(target, '.agents/workflows/briefs/project-brief-overlay.md')), `${harness}: missing .agents/workflows/briefs/project-brief-overlay.md`);
        const melvinAgy = fs.readFileSync(path.join(target, '.agents/agents/melvin.md'), 'utf8');
        const isabelleAgy = fs.readFileSync(path.join(target, '.agents/agents/isabelle.md'), 'utf8');
        assert.ok(melvinAgy.includes('enable_write_tools: false'), 'critic melvin must have enable_write_tools: false in .agents');
        assert.ok(melvinAgy.includes(`model: ${agyIds.judgement}\n`) && melvinAgy.includes('tier: judgement') && melvinAgy.includes('effort: high'), `melvin in .agents must map to model: ${agyIds.judgement}, tier: judgement, effort: high`);
        assert.ok(isabelleAgy.includes('enable_write_tools: true'), 'implementer isabelle must have enable_write_tools: true in .agents');
        assert.ok(isabelleAgy.includes(`model: ${agyIds.execution}\n`) && isabelleAgy.includes('tier: execution') && isabelleAgy.includes('effort: medium'), `isabelle in .agents must map to model: ${agyIds.execution}, tier: execution, effort: medium`);
      }

      const ver = runVerify({ into: target, skipDoctor: true });
      assert.strictEqual(ver.ok, true, `${harness}: verify failed: missing=${ver.missing} modified=${ver.modified}`);

      const un = runUninstall({ into: target });
      assert.ok(un.removed.length > 0, `${harness}: uninstall should remove files`);
      const afterTree = listTree(target);
      assert.deepStrictEqual(afterTree, beforeTree, `${harness}: greenfield uninstall must leave zero leftover files or directories`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check('CT-11: multi-stage config evolution (harness switch, pack add/remove, enable-providers, foreign AI config) + byte-for-byte rollback', () => {
  const fs = require('fs');
  const os = require('os');
  const { sha256 } = require('./util');
  const { runInstall, runVerify, runEnableProviders, runUninstall } = require('./commands');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-rollback-matrix-'));

  function snapshotTree(dir, root = dir, map = {}) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p);
      if (e.isDirectory()) {
        map[`dir:${rel}`] = 'DIR';
        snapshotTree(p, root, map);
      } else {
        map[`file:${rel}`] = sha256(fs.readFileSync(p, 'utf8'));
      }
    }
    return map;
  }

  try {
    // 0. Seed a rich pre-existing repository before engsys ever runs.
    const write = (rel, content) => {
      const abs = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    };
    write('CLAUDE.md', '# Legacy Claude Guide\nAlways run legacy-check.\n');
    write('AGENTS.md', '# Legacy Agents Guide\nPre-existing agents doc.\n');
    write('GEMINI.md', '# Legacy Gemini Guide\nPre-existing gemini doc.\n');
    write('.claude/settings.json', JSON.stringify({
      permissions: { allow: ['Bash(legacy-preinstall:*)'], deny: ['Bash(legacy-deny:*)'] },
    }, null, 2) + '\n');
    write('.mcp.json', JSON.stringify({
      mcpServers: { 'legacy-mcp': { type: 'stdio', command: 'legacy-mcp-bin' } },
    }, null, 2) + '\n');
    write('.claude/agents/melvin.md', '# Pre-existing custom Melvin\n');
    write('.claude/agents/custom-bot.md', '# Project-owned custom agent\n');
    write('.agents/agents/agy-custom.md', '# Project-owned Antigravity agent\n');
    write('docs/agent-lessons/project-own-lesson.md', '# Project-owned lesson\n');
    write('.cursorrules', 'Always prefer functional style.\n');
    const initialConfig = [
      'project:',
      '  name: MatrixRepo',
      '  description: Rollback matrix test',
      'harness: claude',
      'stack:',
      '  cloud: aws',
      '  platform: [ios]',
      '  lang: [typescript]',
      'issue_tracker: github',
      '',
    ].join('\n');
    write('engsys.config.yaml', initialConfig);

    const baseline = snapshotTree(tmp);

    // 1. Initial install (harness: claude, cloud: aws, platform: [ios]).
    const r1 = runInstall({ engsysRoot: ENGSYS_ROOT, into: tmp, mode: 'install' });
    assert.strictEqual(r1.foldedClaude, true, 'must fold pre-existing CLAUDE.md');
    assert.strictEqual(r1.importedNow, true, 'must snapshot .cursorrules into docs/imported-ai-config');
    assert.ok(fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf8').includes('Always run legacy-check.'));
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8'), '# Legacy Agents Guide\nPre-existing agents doc.\n', 'AGENTS.md untouched when harness is claude');
    const s1 = JSON.parse(fs.readFileSync(path.join(tmp, '.claude/settings.json'), 'utf8'));
    assert.ok(s1.permissions.allow.includes('Bash(legacy-preinstall:*)'), 'pre-existing allow preserved');
    assert.ok(s1.permissions.allow.some((p) => p.includes('aws ')), 'aws pack permissions merged');
    const m1 = JSON.parse(fs.readFileSync(path.join(tmp, '.mcp.json'), 'utf8'));
    assert.ok(m1.mcpServers['legacy-mcp'] && m1.mcpServers.xcodebuildmcp, 'both legacy-mcp and ios xcodebuildmcp present');

    // Simulate user naturalizing overlay and hand-adding a permission in settings.json.
    s1.permissions.allow.push('Bash(hand-added-during-session:*)');
    write('.claude/settings.json', JSON.stringify(s1, null, 2) + '\n');
    const handEditedSettings = fs.readFileSync(path.join(tmp, '.claude/settings.json'), 'utf8');
    write('.claude/workflows/briefs/project-brief-overlay.md', '# Naturalized Overlay Content\n');

    // 2. Enable external worker providers (appends providers: to engsys.config.yaml + runs update).
    runEnableProviders({ engsysRoot: ENGSYS_ROOT, into: tmp, providers: ['codex', 'grok'] });
    assert.ok(fs.existsSync(path.join(tmp, '.claude/scripts/providers.json')), 'providers.json generated');
    assert.ok(fs.existsSync(path.join(tmp, '.claude/scripts/worker-run.mjs')), 'worker-run.mjs installed');
    // engsys#367: worker-run refuses to run without its OS sandbox module, so it ships beside the adapters
    assert.ok(fs.existsSync(path.join(tmp, '.claude/scripts/workers/_sandbox.mjs')), 'workers/_sandbox.mjs installed');
    const pj = JSON.parse(fs.readFileSync(path.join(tmp, '.claude/scripts/providers.json'), 'utf8'));
    assert.deepStrictEqual([pj.workers.codex.sandbox, pj.workers.grok.sandbox], ['provider', 'provider'], 'providers.json records the sandbox');
    assert.strictEqual(
      fs.readFileSync(path.join(tmp, '.claude/workflows/briefs/project-brief-overlay.md'), 'utf8'),
      '# Naturalized Overlay Content\n',
      'naturalized project-brief-overlay.md must survive enable-providers / update'
    );

    // 3. Evolve config: harness: all, switch cloud: aws -> gcp, platform: [ios] -> [web], issue_tracker: linear, drop providers:.
    write('engsys.config.yaml', [
      'project:',
      '  name: MatrixRepo',
      '  description: Rollback matrix test',
      'harness: all',
      'stack:',
      '  cloud: gcp',
      '  platform: [web]',
      '  lang: [typescript]',
      'issue_tracker: linear',
      'agents:',
      '  core: all',
      '  extra: [deandre, sandy]',
      'messaging:',
      '  enabled: true',
      '  namespace: matrix',
      '  inbound: accept',
      '',
    ].join('\n'));
    runInstall({ engsysRoot: ENGSYS_ROOT, into: tmp, mode: 'update' });
    const s3 = JSON.parse(fs.readFileSync(path.join(tmp, '.claude/settings.json'), 'utf8'));
    assert.ok(!s3.permissions.allow.some((p) => p.includes('aws ')), 'deselected aws pack permissions must be pruned on update');
    assert.ok(s3.permissions.allow.includes('Bash(legacy-preinstall:*)'), 'pre-existing allow still preserved');
    assert.ok(s3.permissions.allow.includes('Bash(hand-added-during-session:*)'), 'hand-added allow still preserved');
    const sl3 = JSON.parse(fs.readFileSync(path.join(tmp, '.claude/settings.local.json'), 'utf8'));
    assert.strictEqual(sl3.crossSessionInbound, 'accept', 'messaging.inbound rendered into .claude/settings.local.json');
    assert.ok(fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf8').includes('namespace `matrix-*`'), 'CLAUDE.md includes messaging namespace fence');
    assert.ok(fs.existsSync(path.join(tmp, '.claude/hooks/fleet-inbox.mjs')), 'fleet-inbox.mjs installed in .claude/hooks');
    assert.ok(fs.existsSync(path.join(tmp, '.agents/hooks/fleet-inbox.mjs')), 'fleet-inbox.mjs installed in .agents/hooks');
    const m3 = JSON.parse(fs.readFileSync(path.join(tmp, '.mcp.json'), 'utf8'));
    assert.ok(!m3.mcpServers.xcodebuildmcp, 'deselected ios xcodebuildmcp server must be pruned on update');
    assert.ok(m3.mcpServers['legacy-mcp'], 'pre-existing legacy-mcp server still preserved');
    assert.ok(!fs.existsSync(path.join(tmp, '.claude/scripts/providers.json')), 'providers.json must be pruned when providers: removed');
    assert.ok(!fs.existsSync(path.join(tmp, '.claude/scripts/worker-run.mjs')), 'worker-run.mjs must be pruned when providers: removed');
    assert.ok(!fs.existsSync(path.join(tmp, '.claude/skills/gh-cli')), 'gh-cli must be pruned when switched to linear');
    assert.strictEqual(runVerify({ into: tmp, skipDoctor: true }).ok, true, 'verify must pass after harness: all update');

    // 4. Evolve config to harness: antigravity only and lessons: { seed: false }.
    write('engsys.config.yaml', [
      'project:',
      '  name: MatrixRepo',
      '  description: Rollback matrix test',
      'harness: antigravity',
      'stack:',
      '  lang: [typescript]',
      'lessons:',
      '  seed: false',
      '',
    ].join('\n'));
    runInstall({ engsysRoot: ENGSYS_ROOT, into: tmp, mode: 'update' });
    assert.ok(!fs.existsSync(path.join(tmp, '.claude/engsys.lock')), '.claude/engsys.lock removed when switched to antigravity');
    assert.ok(fs.existsSync(path.join(tmp, '.agents/engsys.lock')), '.agents/engsys.lock present');
    assert.ok(fs.existsSync(path.join(tmp, '.agents/.engsys-backup/manifest.json')), 'backup migrated to .agents/.engsys-backup');
    assert.strictEqual(
      fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf8'),
      '# Legacy Claude Guide\nAlways run legacy-check.\n',
      'pre-existing CLAUDE.md restored immediately when claude harness deselected'
    );
    // engsys#527: nothing besides agy reads AGENTS.md now, so engsys stops writing it and puts the original back
    assert.strictEqual(
      fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8'),
      '# Legacy Agents Guide\nPre-existing agents doc.\n',
      'pre-existing AGENTS.md restored when an antigravity-only install stops writing it'
    );
    assert.strictEqual(
      fs.readFileSync(path.join(tmp, '.claude/agents/melvin.md'), 'utf8'),
      '# Pre-existing custom Melvin\n',
      'pre-existing .claude/agents/melvin.md restored when claude harness deselected'
    );
    assert.ok(!fs.existsSync(path.join(tmp, 'docs/agent-lessons/library')), 'seeded lesson library pruned when seed: false');
    assert.ok(fs.existsSync(path.join(tmp, 'docs/agent-lessons/project-own-lesson.md')), 'project-owned lesson preserved');
    assert.strictEqual(runVerify({ into: tmp, skipDoctor: true }).ok, true, 'verify must pass on antigravity-only update');

    // Restore initial config text (or let uninstall restore the pre-enable-providers snapshot) and run uninstall.
    const finalConfig = fs.readFileSync(path.join(tmp, 'engsys.config.yaml'), 'utf8');
    runUninstall({ into: tmp });
    const after = snapshotTree(tmp);
    // #426 (operator decision): uninstall keeps a copy of each edit engsys replaced, in .engsys-kept/.
    // Here they are the hand-added settings.json permission, the naturalized overlay, and the evolved
    // config. Everything else is restored byte-for-byte.
    const kept = Object.keys(after).filter((k) => k.includes('.engsys-kept'));
    assert.deepStrictEqual(kept.filter((k) => k.startsWith('file:')).sort(), [
      'file:.engsys-kept/.claude/settings.json.1',
      'file:.engsys-kept/.claude/workflows/briefs/project-brief-overlay.md.1',
      'file:.engsys-kept/engsys.config.yaml.1',
    ], 'the kept copies are exactly the edits engsys replaced');
    const keptText = (rel) => fs.readFileSync(path.join(tmp, '.engsys-kept', rel), 'utf8');
    assert.strictEqual(keptText('.claude/settings.json.1'), handEditedSettings, 'the hand-added permission is kept');
    assert.strictEqual(keptText('.claude/workflows/briefs/project-brief-overlay.md.1'), '# Naturalized Overlay Content\n', 'the naturalized overlay is kept');
    assert.strictEqual(keptText('engsys.config.yaml.1'), finalConfig, 'the last config is kept');
    for (const k of kept) delete after[k];
    assert.deepStrictEqual(after, baseline, 'uninstall after multi-stage evolution must restore the repo byte-for-byte');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check('CT-536: engsys output is never snapshotted as an original; uninstall after naturalize + enable-providers + update removes it', () => {
  const fs = require('fs');
  const os = require('os');
  const { runInstall, runEnableProviders, runUninstall, configFromTemplate } = require('./commands');
  const example = fs.readFileSync(path.join(ENGSYS_ROOT, 'engsys.config.example.yaml'), 'utf8');
  // `install init` writes this template; a config that still opens with its first line is engsys's own.
  assert.ok(configFromTemplate(example), 'engsys.config.example.yaml opens with the header configFromTemplate looks for');
  assert.ok(!configFromTemplate('project:\n  name: x\n'), 'a hand-written config does not');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-536-'));
  try {
    // What `install init` writes, edited to `harness: all` and without the example's `providers:` block.
    const cfg = example.replace(/^harness: claude$/m, 'harness: all').replace(/^providers:[\s\S]*?(?=^[a-z])/m, '');
    fs.writeFileSync(path.join(tmp, 'engsys.config.yaml'), cfg);
    runInstall({ engsysRoot: ENGSYS_ROOT, into: tmp, mode: 'install' });
    const start = '<!-- ENGSYS:PROJECT-FACTS:START -->';
    for (const f of ['CLAUDE.md', 'GEMINI.md', 'AGENTS.md']) {
      const p = path.join(tmp, f);
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(start, `${start}\nFact filled by naturalize.`));
    }
    const ep = runEnableProviders({ engsysRoot: ENGSYS_ROOT, into: tmp, providers: ['codex', 'anthropic'] });
    assert.deepStrictEqual(ep.result.snapshotted, [], 'enable-providers snapshots no engsys output and not the init config');
    const up = runInstall({ engsysRoot: ENGSYS_ROOT, into: tmp, mode: 'update' });
    assert.deepStrictEqual(up.snapshotted, [], 'update snapshots nothing either');
    const un = runUninstall({ into: tmp });
    assert.deepStrictEqual(un.restored, [], 'nothing to restore: the repo had none of these files');
    const left = fs.readdirSync(tmp).sort();
    assert.deepStrictEqual(left, ['.engsys-kept', 'engsys.config.yaml'], `uninstall leaves the config and the kept copies only: ${left}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// CT-IG-09 (SPEC-2026-INTENT-GRADIENT): the files each phase adds ship, managed, in both copy layouts.
// A growing table: a later phase adds its row in the commit that adds the file. A row whose source is not
// in core/ yet is skipped; P0 rows must exist. Scripts must also answer --help from the copy layout.
const INTENT_GRADIENT_FILES = [
  ...['spec-spike.md.tmpl', 'spec-proto.md.tmpl', 'spec-small.md.tmpl', 'spec-mini.md.tmpl', 'spec-full.md.tmpl', 'adr-template.md']
    .map((f) => ({ phase: 'P0', src: `core/templates/${f}`, dest: `templates/${f}` })),
  ...['bug.md', 'content.md', 'enhancement.md', 'feature.md', 'infrastructure.md']
    .map((f) => ({ phase: 'P0', src: `core/templates/gh-issue-templates/${f}`, dest: `templates/gh-issue-templates/${f}` })),
  { phase: 'P2', src: 'core/lib/issue-contract.mjs', dest: 'lib/issue-contract.mjs', script: true },
  { phase: 'P3', src: 'core/scripts/start-gate.mjs', dest: 'scripts/start-gate.mjs', script: true },
  { phase: 'P5', src: 'core/scripts/land-spec.mjs', dest: 'scripts/land-spec.mjs', script: true },
  { phase: 'P5', src: 'core/lib/security-verdict.mjs', dest: 'lib/security-verdict.mjs' },
  { phase: 'P6', src: 'core/lib/tripwire-paths.mjs', dest: 'lib/tripwire-paths.mjs' },
  // #447: contract-check (P6) runs the re-hash helper, so a copy layout without it fails every pr-phase check.
  { phase: 'P6', src: 'core/lib/git-verify-objects.sh', dest: 'lib/git-verify-objects.sh' },
  { phase: 'P9', src: 'core/scripts/git-prune-contained-branches.sh', dest: 'scripts/git-prune-contained-branches.sh', script: true },
  { phase: 'P10', src: 'core/scripts/explore-start.mjs', dest: 'scripts/explore-start.mjs', script: true },
  { phase: 'P10', src: 'core/scripts/explore-checkpoint.mjs', dest: 'scripts/explore-checkpoint.mjs', script: true },
  { phase: 'P10', src: 'core/scripts/proto-ledger.mjs', dest: 'scripts/proto-ledger.mjs', script: true },
  { phase: 'P10', src: 'core/scripts/promote-report.mjs', dest: 'scripts/promote-report.mjs', script: true },
];

// A phase that has landed is mandatory: its rows may no longer be skipped for a missing source (P1 and P4 add no file
// here; P7, P8 and P11 add none either). Removing core/scripts/land-spec.mjs must fail this check, not skip its row.
const MANDATORY_PHASES = ['P0', 'P2', 'P3', 'P5', 'P6', 'P9', 'P10'];
function missingMandatory(rows, exists) {
  return rows.filter((r) => MANDATORY_PHASES.includes(r.phase) && !exists(r.src)).map((r) => r.src);
}

check('CT-IG-09: every landed phase\'s source is present, and a missing land-spec.mjs is caught', () => {
  const fs = require('fs');
  assert.deepStrictEqual(missingMandatory(INTENT_GRADIENT_FILES, (src) => fs.existsSync(path.join(ENGSYS_ROOT, src))), [], 'a landed phase\'s source is missing');
  const control = missingMandatory(INTENT_GRADIENT_FILES, (src) => src !== 'core/scripts/land-spec.mjs');
  assert.deepStrictEqual(control, ['core/scripts/land-spec.mjs'], 'the check names a removed land-spec.mjs');
  assert.ok(INTENT_GRADIENT_FILES.some((r) => r.phase === 'P5' && r.src === 'core/scripts/land-spec.mjs' && r.script), 'the P5 row for land-spec.mjs runs it with --help');
});

check('CT-IG-09: spec templates (and each later phase\'s libs and scripts) install managed into .claude/ and .agents/', () => {
  const fs = require('fs');
  const os = require('os');
  const { execFileSync } = require('child_process');
  const { runInstall, runVerify, runUninstall } = require('./commands');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engsys-ig-files-')));
  const listTree = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();
  try {
    const rows = INTENT_GRADIENT_FILES.filter((r) => fs.existsSync(path.join(ENGSYS_ROOT, r.src)));
    for (const r of INTENT_GRADIENT_FILES.filter((x) => MANDATORY_PHASES.includes(x.phase))) assert.ok(rows.includes(r), `${r.phase} source missing: ${r.src}`);
    // The table covers every spec template on disk, so a new one cannot ship without a row.
    const tplRows = new Set(rows.map((r) => r.src));
    for (const f of fs.readdirSync(path.join(ENGSYS_ROOT, 'core', 'templates')).filter((f) => /^spec-.*\.md\.tmpl$/.test(f))) {
      assert.ok(tplRows.has(`core/templates/${f}`), `CT-IG-09 table is missing core/templates/${f}`);
    }
    for (const [harness, root] of [['claude', '.claude'], ['antigravity', '.agents']]) {
      const target = path.join(tmp, harness);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'engsys.config.yaml'), `project:\n  name: IG-${harness}\n  description: CT-IG-09\nharness: ${harness}\nstack:\n  lang: [typescript]\n`);
      const before = listTree(target);
      runInstall({ engsysRoot: ENGSYS_ROOT, into: target, mode: 'install' });
      const lock = JSON.parse(fs.readFileSync(path.join(target, root, 'engsys.lock'), 'utf8'));
      for (const r of rows) {
        const rel = path.join(root, r.dest);
        const dest = path.join(target, rel);
        assert.ok(fs.existsSync(dest), `${harness}: missing ${rel}`);
        assert.ok(rel in lock.managed, `${harness}: ${rel} is not managed`);
        assert.ok(fs.readFileSync(dest).equals(fs.readFileSync(path.join(ENGSYS_ROOT, r.src))), `${harness}: ${rel} differs from ${r.src}`);
        if (r.script) {
          const cmd = r.dest.endsWith('.sh') ? 'bash' : 'node';
          execFileSync(cmd, [dest, '--help'], { cwd: target, stdio: 'pipe', timeout: 10000 }); // throws on a non-zero exit
        }
      }
      for (const r of INTENT_GRADIENT_FILES.filter((x) => !rows.includes(x))) {
        assert.ok(!fs.existsSync(path.join(target, root, r.dest)), `${harness}: ${r.dest} installed with no source`);
      }
      const ver = runVerify({ into: target, skipDoctor: true });
      assert.strictEqual(ver.ok, true, `${harness}: verify failed: missing=${ver.missing} modified=${ver.modified}`);
      runUninstall({ into: target });
      assert.deepStrictEqual(listTree(target), before, `${harness}: uninstall must leave zero files`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${pass} checks passed.`);

