import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hermeticGit } from '../core/lib/git-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CORE_AGENTS_DIR = path.join(ROOT, 'core/agents');
const OPTIONAL_AGENTS_DIR = path.join(ROOT, 'optional-agents');
const CORE_SKILLS_DIR = path.join(ROOT, 'core/skills');
const STACKS_DIR = path.join(ROOT, 'stacks');

function listMarkdownFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results.sort();
}

function parseFrontmatter(content) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(content);
  if (!match) return { frontmatter: null, body: content };
  const fm = {};
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const rawVal = line.slice(idx + 1).trim();
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const inner = rawVal.slice(1, -1).trim();
      fm[key] = inner ? inner.split(',').map((s) => s.trim()) : [];
    } else if (key === 'tools' || key === 'skills') {
      fm[key] = rawVal ? rawVal.split(',').map((s) => s.trim()) : [];
    } else {
      fm[key] = rawVal.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return { frontmatter: fm, body: match[2] };
}

// ---------------------------------------------------------------------------------------------
// CT-IG-14 link resolution (SPEC-2026-INTENT-GRADIENT Implementation Notes). CT-PS-05 is only a
// name denylist; this resolves every link against the files git tracks, so an ignored local copy
// (a worktree, a build output) can never make a dead link look alive.

// The prompt and doc files a model or a reader follows links from.
const LINK_SCAN_PATHSPECS = [
  'core/commands', 'core/workflows', 'core/agents', 'core/skills', 'stacks',
  'core/templates/CLAUDE.md.tmpl', 'README.md',
];

// Links in `.tmpl` files that resolve only in an installed project, never in this repo. Each entry
// is one file + target pair; nothing else is exempt.
const LINK_EXEMPTIONS = [
  // CLAUDE.md.tmpl renders to the installed project's CLAUDE.md, which sits beside these.
  { file: 'core/templates/CLAUDE.md.tmpl', target: '.mcp.json' },
  { file: 'core/templates/CLAUDE.md.tmpl', target: '.claude/commands/' },
  { file: 'core/templates/CLAUDE.md.tmpl', target: '.claude/settings.json' },
];

function trackedFiles() {
  return hermeticGit(ROOT, ['ls-files', '-z']).split('\0').filter(Boolean);
}

function trackedIndex(files) {
  const dirs = new Set();
  for (const f of files) {
    for (let d = path.posix.dirname(f); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
  }
  return { files: new Set(files), dirs };
}

// `a/{b,c}/d{e,f}` -> the four alternatives; every one must exist. Braces do not nest here.
// Expansion is a product of the group sizes, so a target with more than MAX_BRACE_ALTERNATIVES
// alternatives is not expanded at all (expandBracesCapped returns null and the link is dead).
const MAX_BRACE_ALTERNATIVES = 64;
function expandBracesCapped(target) {
  let total = 1;
  for (const m of target.matchAll(/\{([^{}]*)\}/g)) {
    total *= m[1].split(',').length;
    if (total > MAX_BRACE_ALTERNATIVES) return null;
  }
  return expandBraces(target);
}
function expandBraces(target) {
  const open = target.indexOf('{');
  const close = open === -1 ? -1 : target.indexOf('}', open);
  if (close === -1) return [target];
  const head = target.slice(0, open);
  const tail = target.slice(close + 1);
  return target.slice(open + 1, close).split(',').flatMap((alt) => expandBraces(head + alt + tail));
}

// `*` matches within one path segment; matched by plain indexOf so no regex can backtrack.
function globMatches(pattern, name) {
  const parts = pattern.split('*');
  if (!name.startsWith(parts[0]) || !name.endsWith(parts.at(-1))) return false;
  let at = parts[0].length;
  for (const mid of parts.slice(1, -1)) {
    const found = name.indexOf(mid, at);
    if (found === -1) return false;
    at = found + mid.length;
  }
  return at <= name.length - parts.at(-1).length;
}

// Drop trailing sentence punctuation with a loop: `/[.,]+$/` backtracks quadratically on a long run
// of `.`/`,` followed by another character.
function trimTrailingPunctuation(s) {
  let end = s.length;
  while (end > 0 && (s[end - 1] === '.' || s[end - 1] === ',')) end--;
  return s.slice(0, end);
}

// Whether a repo-relative POSIX path (possibly with one `*` segment at the end) is tracked.
function resolvesTracked(rel, index) {
  if (rel === '' || rel.startsWith('../') || rel === '..' || path.posix.isAbsolute(rel)) return false;
  const clean = rel.replace(/\/+$/, '');
  if (!clean.includes('*')) return index.files.has(clean) || index.dirs.has(clean);
  const dir = path.posix.dirname(clean);
  const base = path.posix.basename(clean);
  if (dir.includes('*')) return false;
  for (const f of index.files) {
    if (path.posix.dirname(f) === dir && globMatches(base, path.posix.basename(f))) return true;
  }
  return false;
}

// A line with each inline code span's content blanked to spaces (CommonMark: a run of n backticks closes at the next
// run of exactly n; an opener with no closer is literal text), so link syntax inside a code span, such as the regex
// `[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})` quoted in a prompt, is not read as a Markdown link (#507).
function blankCodeSpans(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      const j = line.indexOf('`', i);
      const end = j === -1 ? line.length : j;
      out += line.slice(i, end);
      i = end;
      continue;
    }
    let n = 0;
    while (line[i + n] === '`') n++;
    const run = '`'.repeat(n);
    let k = i + n;
    let close = -1;
    while ((k = line.indexOf(run, k)) !== -1) {
      let m = 0;
      while (line[k + m] === '`') m++;
      if (m === n) { close = k; break; }
      k += m;
    }
    if (close === -1) {
      out += run;
      i += n;
      continue;
    }
    out += run + ' '.repeat(close - i - n) + run;
    i = close + n;
  }
  return out;
}

// Every dead link in `text` (tracked at repo-relative `file`): [{ file, line, target }].
// Rules: Markdown inline links and `[ref]: target` definitions outside code fences and inline code spans, and every
// `<engsys-root>/<path>` anywhere (it is an instruction to read or run that path). URLs and pure
// `#anchor`s are skipped, `#anchor` is stripped, `<engsys-root>/` maps to `core/`, a target
// containing `<` is a placeholder and skipped, a brace group needs every alternative, and a target
// that escapes the repo (or `core/`, for `<engsys-root>/`) is dead.
function deadLinks(file, text, index, exemptions = LINK_EXEMPTIONS) {
  const dead = [];
  const fileDir = path.posix.dirname(file);
  const exempt = (target) => exemptions.some((e) => e.file === file && e.target === target);
  let inFence = false;
  text.split('\n').forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    const check = (raw, base) => {
      if (exempt(raw)) return;
      let target = raw.replace(/#.*$/, '');
      if (target === '' || target.includes('<')) return;
      try {
        target = decodeURI(target);
      } catch {
        // a malformed escape is checked as written
      }
      const rel = path.posix.normalize(path.posix.join(base, target));
      const escapes = base === 'core' && !(rel === 'core' || rel.startsWith('core/'));
      const alternatives = escapes ? null : expandBracesCapped(rel);
      const ok = alternatives !== null && alternatives.every((alt) => resolvesTracked(alt, index));
      if (!ok) dead.push({ file, line: i + 1, target: raw });
    };
    if (!inFence) {
      const prose = blankCodeSpans(line);
      const links = [...prose.matchAll(/\]\(([^()\s]+)/g)].map((m) => m[1]);
      const def = prose.match(/^\s{0,3}\[[^\[\]\n]+\]:\s+(\S+)/);
      if (def) links.push(def[1]);
      for (const raw of links) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('#')) continue;
        check(raw, fileDir);
      }
    }
    for (const m of line.matchAll(/<engsys-root>\/([A-Za-z0-9_.{},*\/-]*)/g)) {
      if (line[m.index + m[0].length] === '<') continue; // `<engsys-root>/agents/<name>.md`
      const raw = trimTrailingPunctuation(m[1]);
      if (raw) check(raw, 'core');
    }
  });
  return dead;
}

function collectAllSkillNames() {
  const names = new Set();
  for (const entry of fs.readdirSync(CORE_SKILLS_DIR, { withFileTypes: true })) {
    if (entry.isDirectory() && fs.existsSync(path.join(CORE_SKILLS_DIR, entry.name, 'SKILL.md'))) {
      names.add(entry.name);
    }
  }
  for (const file of listMarkdownFiles(STACKS_DIR)) {
    if (path.basename(file) === 'SKILL.md') {
      names.add(path.basename(path.dirname(file)));
    }
  }
  return names;
}

describe('Personas & Skills Contract Suite (CT-PS-01..CT-PS-09)', () => {
  const personaFiles = [
    ...listMarkdownFiles(CORE_AGENTS_DIR),
    ...listMarkdownFiles(OPTIONAL_AGENTS_DIR),
  ];

  test('CT-PS-01: All 15 persona files define frontmatter (name, description, model, skills; tools except full-tool personas), least-privilege critic tools, and Handback Protocol', () => {
    assert.equal(personaFiles.length, 15, 'Expected exactly 15 persona markdown files');
    const allSkills = collectAllSkillNames();
    // Read-only design/critic personas per #150 (NA-PS-1). nyx and marcelo are NOT read-only: nyx runs
    // repros and posts review comments through Bash `gh`, marcelo runs suites. Both carry an explicit
    // allowlist with Bash and without MCP or other send-capable tools.
    const readOnlyCritics = new Set([
      'gary',
      'melvin',
      'leith',
      'otto',
      'jos',
      'sandy',
      'deandre',
      'steve',
    ]);
    const fullToolPersonas = new Set();

    for (const file of personaFiles) {
      const stem = path.basename(file, '.md');
      const content = fs.readFileSync(file, 'utf8');
      const { frontmatter, body } = parseFrontmatter(content);

      assert.ok(frontmatter, `${file} is missing YAML frontmatter`);
      assert.equal(frontmatter.name, stem, `${file} frontmatter name must match filename stem`);
      assert.ok(frontmatter.description && frontmatter.description.length > 10, `${file} must have a non-empty description`);
      assert.ok(frontmatter.model, `${file} must define model`);
      if (fullToolPersonas.has(stem)) {
        assert.equal(frontmatter.tools, undefined, `${file} must not narrow its tool set with a tools: line`);
      } else {
        assert.ok(Array.isArray(frontmatter.tools) && frontmatter.tools.length > 0, `${file} must define tools allowlist`);
      }
      assert.ok(Array.isArray(frontmatter.skills), `${file} must define skills array`);

      for (const skill of frontmatter.skills) {
        assert.ok(allSkills.has(skill), `${file} binds nonexistent skill '${skill}'`);
      }

      if (readOnlyCritics.has(stem)) {
        assert.ok(
          !frontmatter.tools.includes('Bash') && !frontmatter.tools.includes('Edit'),
          `NA-PS-1 violation: Read-only critic ${stem} must not list Bash or Edit in tools (${frontmatter.tools.join(', ')})`
        );
      }

      if (stem === 'steve') {
        assert.equal(frontmatter.model, 'haiku', 'steve.md must use model: haiku');
        assert.deepEqual(frontmatter.tools, ['Read'], 'steve.md must only have Read tool');
      }

      if (stem === 'marcelo') {
        assert.deepEqual(frontmatter.tools, ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'], 'marcelo tool set');
      }

      if (stem === 'nyx') {
        assert.deepEqual(frontmatter.tools, ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'WebFetch', 'WebSearch'], 'nyx tool set');
        assert.match(frontmatter.model, /^claude-opus-/, 'nyx.md must pin full security model ID');
        assert.equal(frontmatter.security, 'true', 'nyx.md must keep security: true');
      }

      assert.match(body, /## Handback Protocol/, `${file} must include ## Handback Protocol`);
      assert.match(body, /STATUS: COMPLETE/, `${file} must document STATUS: COMPLETE`);
      assert.match(body, /STATUS: INCOMPLETE/, `${file} must document STATUS: INCOMPLETE`);
    }
  });

  test('CT-PS-02: Isabelle, Jody, Bert, Otto, Marcelo, Nyx, Aaron, and Patricia carry 2026 SDD & fleet wiring', () => {
    const isabelle = fs.readFileSync(path.join(CORE_AGENTS_DIR, 'isabelle.md'), 'utf8');
    assert.match(isabelle, /origin\/main/, 'isabelle.md must branch worktrees from origin/main');
    assert.match(isabelle, /Co-commit exception|co-commit/i, 'isabelle.md must document file-overlap co-commit rule');
    assert.match(isabelle, /claim\.mjs release/, 'isabelle.md must document claim.mjs release');
    assert.match(isabelle, /mm:ready/, 'isabelle.md must document mm:ready handoff');
    assert.match(isabelle, /spec-slice\.mjs/, 'isabelle.md must reference spec-slice.mjs');
    assert.match(isabelle, /contract-check\.mjs/, 'isabelle.md must reference contract-check.mjs');

    const jody = fs.readFileSync(path.join(CORE_AGENTS_DIR, 'jody.md'), 'utf8');
    assert.match(jody, /<!-- engsys:issue-meta/, 'jody.md must require <!-- engsys:issue-meta -->');
    assert.match(jody, /Part of \[.*\] · spec:/, 'jody.md must require Part of [...] · spec: context line');
    assert.match(jody, /issue-tracker-/, 'jody.md must reference issue-tracker-* abstraction');
    assert.match(jody, /📄 Content:/, 'jody.md must include 📄 Content: title format');

    const bert = fs.readFileSync(path.join(CORE_AGENTS_DIR, 'bert.md'), 'utf8');
    assert.match(bert, /<!-- engsys:issue-meta/, 'bert.md must require <!-- engsys:issue-meta -->');
    assert.match(bert, /issue-tracker-/, 'bert.md must reference issue-tracker-* abstraction');
    assert.match(bert, /📄 Content:/, 'bert.md must use 📄 Content: emoji');

    const otto = fs.readFileSync(path.join(CORE_AGENTS_DIR, 'otto.md'), 'utf8');
    assert.match(otto, /llm-structured-outputs/, 'otto.md must reference llm-structured-outputs');
    assert.match(otto, /agentic-eval/, 'otto.md must reference agentic-eval');
    assert.doesNotMatch(otto, /claude-api/, 'otto.md must not reference nonexistent claude-api skill');

    const marcelo = fs.readFileSync(path.join(CORE_AGENTS_DIR, 'marcelo.md'), 'utf8');
    assert.ok(marcelo.split('\n').length <= 150, `marcelo.md should be <= 150 lines (got ${marcelo.split('\n').length})`);
    assert.doesNotMatch(marcelo, /docs\/\{sprint\}\/testing-strategy\.md/, 'marcelo.md must not use legacy sprint path');
    assert.doesNotMatch(marcelo, /"Honey,/, 'marcelo.md must not contain copy-pasted Honey typo');
    assert.match(marcelo, /Contract Test Table/i, 'marcelo.md must require Contract Test Table');

    const nyx = fs.readFileSync(path.join(CORE_AGENTS_DIR, 'nyx.md'), 'utf8');
    assert.match(nyx, /untrusted_input/, 'nyx.md must cover <untrusted_input> boundary security');
    assert.match(nyx, /Negative Security Assertions/i, 'nyx.md must require Negative Security Assertions (NA-*)');
  });

  test('CT-PS-03: Zero $(cat << subshell HEREDOC patterns across all skills and personas (NA-PS-2)', () => {
    const allMd = [
      ...personaFiles,
      ...listMarkdownFiles(CORE_SKILLS_DIR),
      ...listMarkdownFiles(STACKS_DIR),
    ];
    for (const file of allMd) {
      const content = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(
        content,
        /\$\(cat <</,
        `NA-PS-2 violation: ${path.relative(ROOT, file)} contains $(cat << subshell HEREDOC`
      );
    }
  });

  test('CT-PS-04: Zero mcp__github__ fallback recommendations across all skills and personas (NA-PS-3)', () => {
    const allMd = [
      ...personaFiles,
      ...listMarkdownFiles(CORE_SKILLS_DIR),
      ...listMarkdownFiles(STACKS_DIR),
    ];
    for (const file of allMd) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, idx) => {
        if (line.includes('mcp__github__')) {
          assert.match(
            line,
            /never|no GitHub MCP|prohibit|ban|Don't|do not/i,
            `NA-PS-3 violation at ${path.relative(ROOT, file)}:${idx + 1}: ${line}`
          );
        }
      });
    }
  });

  test('CT-PS-05: Zero nonexistent skill references or broken reference links across personas, core/skills, core/commands, and stacks/', () => {
    const forbiddenSkillPatterns = [
      /\bclaude-api\b/,
      /\brepo-rebuilder\b/,
      /\bdesign-review\b(?!er)/,
      /\bswiftui-navigation\b/,
      /\bswiftui-layout-components\b/,
      /\bswiftui-animation\b/,
      /\bsosumi\.ai\b/,
      /\bgithub-issues\b/,
      /\bterraform-conventions\b/,
    ];
    const filesToCheck = [
      ...personaFiles,
      ...listMarkdownFiles(CORE_SKILLS_DIR),
      ...listMarkdownFiles(path.join(ROOT, 'core/commands')),
      ...listMarkdownFiles(STACKS_DIR),
    ];
    for (const file of filesToCheck) {
      const content = fs.readFileSync(file, 'utf8');
      for (const bad of forbiddenSkillPatterns) {
        assert.doesNotMatch(
          content,
          bad,
          `${path.relative(ROOT, file)} references nonexistent skill or URL matching ${bad}`
        );
      }
      if (file.endsWith('design-critique.md') || file.endsWith('design-audit.md')) {
        assert.match(content, /web-design-reviewer/, `${path.basename(file)} must reference web-design-reviewer`);
        assert.doesNotMatch(content, /Use the \*\*`design-critique`\*\* skill/, `${path.basename(file)} must not reference design-critique skill`);
      }
    }
  });

  test('CT-PS-06: Progressive disclosure line budgets on core/skills/*/SKILL.md', () => {
    const budgets = {
      'gh-cli': 140,
      'merge-monster': 200,
      'maintenance-monster': 200,
      'refactor': 140,
      'git-workflow-agents': 160,
    };
    for (const [skill, maxLines] of Object.entries(budgets)) {
      const skillFile = path.join(CORE_SKILLS_DIR, skill, 'SKILL.md');
      const lineCount = fs.readFileSync(skillFile, 'utf8').split('\n').length;
      assert.ok(
        lineCount <= maxLines,
        `${skill}/SKILL.md exceeds line budget: ${lineCount} > ${maxLines}`
      );
    }
    assert.ok(!fs.existsSync(path.join(CORE_SKILLS_DIR, 'git-commit')), 'git-commit must be retired');
    assert.ok(!fs.existsSync(path.join(CORE_SKILLS_DIR, 'github-issues')), 'github-issues must be retired');
    assert.ok(!fs.existsSync(path.join(STACKS_DIR, 'iac/terraform/skills/terraform-conventions')), 'terraform-conventions must be retired');
  });

  test('CT-PS-07: Zero Keystone monorepo leakage across stacks/**/*.md', () => {
    const forbiddenLeakage = [
      /@keystone\//,
      /feedfrwd/i,
      /backend-api/,
      /apps\/web\/Dockerfile/,
      /packages\/database\/generated\/prisma/,
      /app\.feedfrwd\.com/,
      /keystone-prod/,
      /keystone-staging/,
    ];
    for (const file of listMarkdownFiles(STACKS_DIR)) {
      const content = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenLeakage) {
        assert.doesNotMatch(
          content,
          pattern,
          `Monorepo leakage in ${path.relative(ROOT, file)} matching ${pattern}`
        );
      }
    }
  });

  test('CT-PS-08: All 24 stack packs have claude.fragment.md, list their skills, and pass build-plugins.mjs --check', () => {
    let packCount = 0;
    for (const cat of fs.readdirSync(STACKS_DIR).sort()) {
      const catDir = path.join(STACKS_DIR, cat);
      if (!fs.statSync(catDir).isDirectory()) continue;
      for (const val of fs.readdirSync(catDir).sort()) {
        const packDir = path.join(catDir, val);
        if (!fs.statSync(packDir).isDirectory()) continue;
        packCount++;
        const fragPath = path.join(packDir, 'claude.fragment.md');
        assert.ok(fs.existsSync(fragPath), `Missing claude.fragment.md in stacks/${cat}/${val}`);
        const fragContent = fs.readFileSync(fragPath, 'utf8');
        const skillsDir = path.join(packDir, 'skills');
        if (fs.existsSync(skillsDir)) {
          for (const skillEntry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
            if (skillEntry.isDirectory() && fs.existsSync(path.join(skillsDir, skillEntry.name, 'SKILL.md'))) {
              assert.ok(
                fragContent.includes(skillEntry.name),
                `stacks/${cat}/${val}/claude.fragment.md must reference its skill '${skillEntry.name}'`
              );
            }
          }
        }
      }
    }
    assert.equal(packCount, 24, `Expected 24 stack packs, found ${packCount}`);

    execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-plugins.mjs'), '--check'], {
      cwd: ROOT,
      stdio: 'pipe',
    });
  });

  test('CT-PS-09: llm-structured-outputs includes October 2026 model catalog and output_config.format', () => {
    const skillMd = fs.readFileSync(path.join(CORE_SKILLS_DIR, 'llm-structured-outputs/SKILL.md'), 'utf8');
    const providerDetails = fs.readFileSync(
      path.join(CORE_SKILLS_DIR, 'llm-structured-outputs/references/provider-details.md'),
      'utf8'
    );
    for (const modelId of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-8', 'claude-fable-5-2', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gemini-4-argon', 'gemini-3.8-flash', 'deepseek-v4-pro', 'deepseek-flash', 'grok-4.7']) {
      assert.ok(skillMd.includes(modelId), `llm-structured-outputs/SKILL.md missing ${modelId}`);
      assert.ok(providerDetails.includes(modelId), `provider-details.md missing ${modelId}`);
    }
    assert.match(skillMd, /output_config:\s*\{\s*format:/);
    assert.doesNotMatch(skillMd, /output_format:\s*zodOutputFormat/);
    assert.doesNotMatch(providerDetails, /output_format:\s*zodOutputFormat/);
  });

  test('CT-PS-10: Conditional skill manifest pruning (RETIRED_CORE_SKILLS and includeGhCli on issue_tracker: linear)', async () => {
    const manifestMod = await import(path.join(ROOT, 'lib/manifest.js'));
    const { buildManifest, RETIRED_CORE_SKILLS, includeGhCli } = manifestMod.default || manifestMod;
    assert.deepEqual([...RETIRED_CORE_SKILLS], ['git-commit', 'github-issues', 'terraform-conventions']);
    assert.equal(includeGhCli({ issue_tracker: 'linear', stacks: ['tooling/linear'] }), false);
    assert.equal(includeGhCli({ issue_tracker: 'linear', stacks: ['tooling/linear', 'tooling/github'] }), true);

    const plan = buildManifest(ROOT, { issue_tracker: 'linear', stacks: ['tooling/linear'] });
    const skillNames = plan.skillDirs.map((s) => s.name);
    for (const retired of RETIRED_CORE_SKILLS) {
      assert.ok(!skillNames.includes(retired), `Retired skill '${retired}' must be absent from manifest`);
    }
    assert.ok(!skillNames.includes('gh-cli'), 'gh-cli must be omitted when issue_tracker is linear without github pack');
    assert.ok(skillNames.includes('issue-tracker-linear'), 'issue-tracker-linear must be present');
  });
});

describe('SPEC-2026-INTENT-GRADIENT links and prompt budgets (CT-IG-14, CT-IG-15)', () => {
  const tracked = trackedFiles();
  const index = trackedIndex(tracked);
  const FIXTURE = 'tests/fixtures/link-check/broken-link.md';

  test('CT-IG-14: every relative link and <engsys-root>/ path in tracked prompts and docs resolves', () => {
    const scan = hermeticGit(ROOT, ['ls-files', '-z', '--', ...LINK_SCAN_PATHSPECS])
      .split('\0')
      .filter(Boolean)
      .filter((f) => (f.startsWith('stacks/') ? f.endsWith('/SKILL.md') : /\.md(\.tmpl)?$/.test(f)));
    assert.ok(scan.length > 100, `the scan found only ${scan.length} files`);
    for (const must of ['README.md', 'core/templates/CLAUDE.md.tmpl', 'core/agents/marcelo.md']) {
      assert.ok(scan.includes(must), `${must} is in the scan`);
    }
    const dead = scan.flatMap((f) => deadLinks(f, fs.readFileSync(path.join(ROOT, f), 'utf8'), index));
    assert.deepEqual(dead.map((d) => `${d.file}:${d.line} ${d.target}`), [], 'dead links');
  });

  test('CT-IG-14: every exemption still names a link that exists (no stale exemptions)', () => {
    for (const e of LINK_EXEMPTIONS) {
      assert.ok(e.file.endsWith('.tmpl'), `${e.file}: only .tmpl links may be exempt`);
      const text = fs.readFileSync(path.join(ROOT, e.file), 'utf8');
      assert.ok(text.includes(`](${e.target})`), `${e.file} still links ${e.target}`);
      assert.equal(deadLinks(e.file, text, index, []).filter((d) => d.target === e.target).length > 0, true,
        `${e.file} -> ${e.target} is dead without its exemption`);
    }
  });

  test('CT-IG-14 control: the fixture with one broken link is reported, and only that link', () => {
    assert.ok(tracked.includes(FIXTURE), `${FIXTURE} is tracked`);
    const dead = deadLinks(FIXTURE, fs.readFileSync(path.join(ROOT, FIXTURE), 'utf8'), index);
    assert.deepEqual(dead, [{ file: FIXTURE, line: 12, target: '../../../core/workflows/no-such-workflow.md' }]);
  });

  test('CT-IG-14 control: brace groups, globs and escapes fail closed', () => {
    const cases = [
      ['`<engsys-root>/skills/merge-monster/scripts/mm-agent-{reg,nope}.sh`', true],
      ['`<engsys-root>/skills/merge-monster/scripts/mm-agent-{reg,watch}.sh`', false],
      ['`<engsys-root>/agents/*.nope`', true],
      [`\`<engsys-root>/agents/${'{a,b}'.repeat(30)}x.md\``, true],
      ['`<engsys-root>/agents/*.md`', false],
      ['`<engsys-root>/../README.md`', true],
      ['[x](../../../../README.md)', true],
      ['[x](../../README.md#anchor)', false],
      ['```\n[x](./inside-a-fence.md)\n```', false],
      ['[x](./not-tracked.md)', true],
      // #507: link syntax inside an inline code span is not a link; the same text outside one still is.
      ['`[x](./not-tracked.md)`', false],
      ['`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\\/[A-Za-z0-9._-]{1,100}$`', false],
      ['``a ` [x](./not-tracked.md) ``', false],
      ['`code` then [x](./not-tracked.md)', true],
      ['[x](./not-tracked.md) then `code`', true],
      ['`unclosed [x](./not-tracked.md)', true],
      ['``a` [x](./not-tracked.md)', true],
      ['`x`\n[ref]: ./not-tracked.md', true],
      ['`[ref]: ./not-tracked.md`', false],
    ];
    for (const [text, isDead] of cases) {
      assert.equal(deadLinks('tests/fixtures/x.md', text, index).length > 0, isDead, text);
    }
  });

  test('CT-IG-14 control: a 200k-character line is scanned in linear time', () => {
    // A quadratic pattern takes tens of seconds here; the linear scan takes milliseconds.
    for (const filler of [',', '.', '[', '](', '<engsys-root>/', '{a,b}', '`', '`[x](y)', '``a`']) {
      const line = `<engsys-root>/${filler.repeat(200000 / filler.length)}a`;
      const started = process.hrtime.bigint();
      deadLinks('tests/fixtures/x.md', line, index);
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(ms < 2000, `${JSON.stringify(filler)} x200k took ${ms.toFixed(0)} ms`);
    }
  });

  test('CT-IG-15: line budgets for the intent-gradient prompts (a file not present yet is skipped)', async (t) => {
    // SPEC-2026-INTENT-GRADIENT, AI section "Shape". Extends CT-PS-06.
    const budgets = {
      'core/workflows/spec-workflow.md': 342,
      'core/commands/design-change.md': 10,
      'core/commands/generate-project.md': 10,
      'core/commands/spike.md': 40,
      'core/commands/prototype.md': 40,
      'core/commands/promote.md': 40,
      'core/workflows/explore-workflow.md': 160,
    };
    for (const [file, max] of Object.entries(budgets)) {
      await t.test(`${file} <= ${max} lines`, (st) => {
        const abs = path.join(ROOT, file);
        if (!fs.existsSync(abs)) {
          st.skip(`${file} does not exist yet`);
          return;
        }
        const lines = fs.readFileSync(abs, 'utf8').replace(/\n$/, '').split('\n').length;
        assert.ok(lines <= max, `${file} exceeds its budget: ${lines} > ${max}`);
      });
    }
  });
});


