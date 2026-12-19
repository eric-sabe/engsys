// spec-gate-report.test.mjs — the report-only spec gate and issue contract (#372), against a fake `gh`.
//
// classifySpecGate mirrors mm-preflight.test.sh's spec-gate cases one for one, so a drift between the report and the
// merge gate shows up as a test difference. report() runs end to end on a fake GitHub: the PR, its file list, its
// closing issues, the committed operator config and the spec blobs, and the check runs it posts.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHECK, MAX_BLOB_READS, MAX_CLOSING_ISSUES, MAX_FILES, TOO_MANY_SPECS, classifySpecGate, code, main, report } from './spec-gate-report.mjs';

const REPO = 'acme/widget';
const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const SPEC_VALID = '---\nspec_id: SPEC-2026-A\nstatus: active\ntier: X\nowners: [isabelle]\ngenerated: 2026-12-01\n---\n# A\n\n## Goal\n\nx\n';
const SPEC_NOGEN = '---\nspec_id: SPEC-2026-A\nstatus: active\ntier: X\nowners: [isabelle]\n---\n# A\n\n## Goal\n\nx\n';
const FEAT = '---\nspec_id: SPEC-2026-FEAT\ntier: M\nstatus: active\n---\n# Feat\n\n## Goal\n\nDo it.\n';
const OPERATORS = 'operators:\n  - solo:42\n';
const OPEN = ['<', '!-- engsys:', 'issue-meta'].join('');
const meta = (lines) => [OPEN, ...lines, '-->', '', 'Do the thing.'].join('\n');
const META1 = meta(['schema: 1', 'touches: ["src/**", "docs/**"]', 'spec_refs: ["docs/specs/feat.md#Goal"]']);
const META2 = meta(['schema: 2', 'track: feature', 'touches:', '  - src/**', 'spec_refs:', '  - docs/specs/feat.md#Goal']);

const files = (...xs) => xs.map((x) => (typeof x === 'string' ? { filename: x, status: 'modified' } : x));
const contentsOf = (p, text) => ({ status: 200, json: { type: 'file', path: p, size: Buffer.byteLength(text), encoding: 'base64', content: Buffer.from(text).toString('base64') } });

/**
 * A fake `gh` (the argv gh-runner shape issue-contract and gate-check use). `w` describes GitHub:
 *   files, changedFiles, closing ([{ number, repo }]), operators (the committed file text, or null), mergeMonster (text),
 *   issues ({ n: body }), blobs ({ sha: { path: text } }), fail ({ 'METHOD path': status }).
 * Every call is logged in `calls`; every POSTed check run in `posted`.
 */
function fakeGh(w) {
  const calls = [];
  const posted = [];
  let pullReads = 0;
  const http = (status, json, headers = {}) => `HTTP/2.0 ${status} X\r\nContent-Type: application/json\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${JSON.stringify(json)}`;
  const gh = async (args, input) => {
    calls.push(args.join(' '));
    if (args[0] === 'api' && args[1] === 'graphql') {
      const vars = {};
      for (let i = 2; i < args.length; i++) if (args[i] === '-f' || args[i] === '-F') { const kv = args[++i]; vars[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1); }
      const q = vars.query ?? '';
      if (q.includes('closingIssuesReferences')) {
        const nodes = (w.closing ?? []).map((c) => ({ number: c.number, repository: { nameWithOwner: c.repo ?? REPO } }));
        return JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { totalCount: w.closingTotal ?? nodes.length, nodes } } } } });
      }
      const n = Number(vars.number);
      const body = w.issues?.[n];
      if (q.includes('comments(first:')) return JSON.stringify({ data: { repository: { issue: { comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
      if (body === undefined) throw new Error(`gh api graphql failed: HTTP 502`);
      return JSON.stringify({ data: { repository: { issue: {
        number: n, title: `Issue ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: 'OPEN', createdAt: '2026-11-01T00:00:00Z', body,
        authorAssociation: 'OWNER', lastEditedAt: null, author: { __typename: 'User', login: 'solo', databaseId: 42 }, userContentEdits: { totalCount: 0, nodes: [] },
      } } } });
    }
    if (args[0] !== 'api' || args[1] !== '-i') throw new Error(`fake gh: unsupported ${args.join(' ')}`);
    const method = args[args.indexOf('-X') + 1];
    const p = args.find((a) => a.startsWith('/') || a.startsWith('https://')).replace(/^https:\/\/api\.github\.com/, '');
    const key = `${method} ${p}`;
    if (w.fail?.[key]) return http(w.fail[key], { message: 'boom' });
    if (method === 'POST' && p === `/repos/${REPO}/check-runs`) { posted.push(JSON.parse(input)); return http(201, { id: posted.length }); }
    if (p === `/repos/${REPO}/pulls/7`) {
      // `heads`: the head SHA of each successive read (the last repeats), for a PR that moves while it is checked.
      const heads = w.heads ?? [HEAD];
      const head = heads[Math.min(pullReads++, heads.length - 1)];
      return http(200, { number: 7, state: 'open', changed_files: w.changedFiles ?? w.files.length, body: w.body ?? '', body_html: w.bodyHtml ?? '',
        base: { sha: BASE, ref: 'main', repo: { full_name: REPO } }, head: { sha: head, ref: 'agent/x', repo: { full_name: REPO } }, user: { login: 'solo', id: 42, type: 'User' } });
    }
    if (p.startsWith(`/repos/${REPO}/pulls/7/files`)) {
      const page = Number(new URL(`https://x${p}`).searchParams.get('page') ?? '1');
      const all = w.files;
      const chunk = all.slice((page - 1) * 100, page * 100);
      const more = page * 100 < all.length;
      return http(200, chunk, more ? { Link: `<https://api.github.com/repos/${REPO}/pulls/7/files?per_page=100&page=${page + 1}>; rel="next"` } : {});
    }
    if (p === `/repos/${REPO}`) return http(200, { default_branch: 'main' });
    const cfg = /^\/repos\/acme\/widget\/contents\/(\.claude\/[^?]+)\?ref=main$/.exec(p);
    if (cfg) {
      const text = cfg[1] === '.claude/engsys-operators.yml' ? w.operators : cfg[1] === '.claude/merge-monster.yml' ? w.mergeMonster : null;
      return text == null ? http(404, { message: 'Not Found' }) : http(200, contentsOf(cfg[1], text).json);
    }
    const blob = /^\/repos\/acme\/widget\/contents\/(.+)\?ref=([0-9a-f]{40})$/.exec(p);
    if (blob) {
      const rel = blob[1].split('/').map(decodeURIComponent).join('/');
      const text = w.blobs?.[blob[2]]?.[rel];
      return text === undefined ? http(404, { message: 'Not Found' }) : http(200, contentsOf(rel, text).json);
    }
    return http(404, { message: 'Not Found' });
  };
  return { gh, calls, posted };
}

const world = (over = {}) => ({ files: files('src/a.ts'), closing: [], operators: OPERATORS, issues: {}, blobs: { [BASE]: { 'docs/specs/feat.md': FEAT }, [HEAD]: { 'docs/specs/feat.md': FEAT } }, ...over });

async function run(w, { env = {}, post = true } = {}) {
  const fake = fakeGh(w);
  const { ghApiClient } = await import('../lib/gate-check.mjs');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sgr-cwd-'));
  try {
    const res = await report({ repo: REPO, pr: '7', api: ghApiClient({ gh: fake.gh }), gh: fake.gh, env: { PATH: process.env.PATH, ...env }, cwd, post });
    const by = Object.fromEntries(res.runs.map((r) => [r.name === CHECK.GATED ? 'spec' : r.name === CHECK.SPEC ? 'spec' : 'contract', r]));
    return { ...res, ...by, calls: fake.calls, posted: fake.posted };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
const issueReads = (calls) => calls.filter((c) => c.startsWith('api graphql') && !c.includes('closingIssuesReferences'));

// ---------------------------------------------------------------------------------------------
// classifySpecGate: preflight's spec-gate cases (mm-preflight.test.sh), one for one
// ---------------------------------------------------------------------------------------------

describe('#372 classifySpecGate mirrors mm-preflight.sh\'s spec gate', () => {
  const cls = (fs_, { n = fs_.length, closing = 0, specEdits = null } = {}) => classifySpecGate({ files: fs_, changedFiles: n, closingCount: closing, specEdits });

  test('CT-IG-32: a PR touching only docs/specs/a.md and closing nothing is spec_only, naming the file', () => {
    assert.deepEqual(cls(files('docs/specs/a.md')), { gated: true, kind: 'spec_only', files: ['docs/specs/a.md'] });
  });

  test('not spec_only: page-2 code, a rename into docs/specs, 0 files, a trailing newline, a nested path, a closing reference', () => {
    const many = [...Array.from({ length: 120 }, (_, i) => `docs/specs/s${i}.md`), 'src/x.ts'];
    assert.equal(cls(files(...many)).kind, 'spec_edit', 'spec files plus src/x.ts on page 2');
    assert.deepEqual(cls([{ filename: 'docs/specs/x.md', previous_filename: 'src/x.js', status: 'renamed' }]), { gated: true, kind: 'spec_edit', files: ['docs/specs/x.md'] }, 'both paths of a rename count');
    assert.deepEqual(cls([]), { gated: false, kind: null, files: [] }, '0 files');
    assert.equal(cls(files('docs/specs/a.md\n')).kind, 'spec_edit', 'a trailing newline');
    assert.equal(cls(files('docs/specs/sub/a.md')).kind, 'spec_edit', 'a nested path');
    assert.equal(cls(files('docs/specs/a.md'), { closing: 1 }).kind, 'spec_edit', 'a closing reference (any repository)');
  });

  test('a list that is not the whole PR, or past 3000 files, is an error, never "no spec touched"', () => {
    assert.equal(cls(files('src/a.ts'), { n: 2 }).error, 'file_list_unreadable');
    assert.equal(cls(files(...Array.from({ length: 10 }, (_, i) => `src/${i}.ts`)), { n: MAX_FILES + 1 }).error, 'file_list_unreadable', 'changed_files 3001');
  });

  test('contract off: every changed spec path, any case, is gated; contract on: specEdits plus the case variants', () => {
    assert.deepEqual(cls(files('src/a.ts', 'docs/specs/a.md'), { closing: 1 }), { gated: true, kind: 'spec_edit', files: ['docs/specs/a.md'] });
    assert.deepEqual(cls(files('src/a.ts', 'Docs/Specs/A.MD'), { closing: 1 }).files, ['Docs/Specs/A.MD'], 'folded case');
    assert.deepEqual(cls(files('src/a.ts', 'docs/specs/feat.md'), { closing: 1, specEdits: [] }), { gated: false, kind: null, files: [] }, 'a cited spec\'s closeout only');
    assert.deepEqual(cls(files('src/a.ts', 'docs/specs/feat.md', 'Docs/specs/feat.md'), { closing: 1, specEdits: [] }).files, ['Docs/specs/feat.md'], 'the case variant is gated whatever the contract says');
    assert.deepEqual(cls(files('src/a.ts', 'docs/specs/new.md'), { closing: 1, specEdits: ['docs/specs/new.md'] }).files, ['docs/specs/new.md']);
    assert.deepEqual(cls(files('src/a.ts'), { closing: 1, specEdits: [] }), { gated: false, kind: null, files: [] }, 'positive control: no spec');
  });

  test('code() escapes what a check run shows', () => {
    assert.equal(code('a`b\nc'), '`a?b?c`');
    assert.equal(code('x'.repeat(300)).length, 202);
  });
});

// ---------------------------------------------------------------------------------------------
// report(): the acceptance criteria, end to end on a fake GitHub
// ---------------------------------------------------------------------------------------------

describe('#372 report(): the check runs posted on the head', () => {
  test('AC1: only docs/specs/<name>.md, closing nothing: a neutral "operator approval needed" on the head', async () => {
    const r = await run(world({ files: files('docs/specs/a.md'), blobs: { [BASE]: { 'docs/specs/a.md': SPEC_VALID }, [HEAD]: { 'docs/specs/a.md': SPEC_VALID } } }));
    assert.equal(r.spec.name, CHECK.GATED);
    assert.equal(r.spec.conclusion, 'neutral');
    assert.match(r.spec.summary, /spec_only/);
    assert.match(r.spec.summary, /`docs\/specs\/a\.md`/);
    assert.equal(r.posted.length, 2);
    assert.deepEqual(r.posted.map((p) => [p.name, p.head_sha, p.status, p.conclusion]), [[CHECK.GATED, HEAD, 'completed', 'neutral'], [CHECK.CONTRACT, HEAD, 'completed', 'neutral']]);
    assert.deepEqual(issueReads(r.calls), [], 'no issue is read for a spec-only PR');
    assert.match(r.contract.summary, /a spec-only PR that closes no issue has no contract to check/);
    assert.ok(!r.calls.some((c) => c.includes('/contents/.claude/')), 'nor the operator config');
  });

  test('AC2: an edit beyond a cited spec\'s closeout, or an added spec, is gated; a closeout only, or no spec, is "spec gate" success', async () => {
    const closes1 = { closing: [{ number: 1 }], issues: { 1: META1 } };
    const edit = await run(world({ ...closes1, files: files('docs/specs/feat.md'), blobs: { [BASE]: { 'docs/specs/feat.md': FEAT }, [HEAD]: { 'docs/specs/feat.md': FEAT.replace('Do it.', 'Do something else.') } } }));
    assert.deepEqual([edit.spec.name, edit.spec.conclusion], [CHECK.GATED, 'neutral']);
    assert.match(edit.spec.summary, /spec_edit/);
    const added = await run(world({ ...closes1, files: files('src/a.ts', { filename: 'docs/specs/new.md', status: 'added' }), blobs: { [BASE]: { 'docs/specs/feat.md': FEAT }, [HEAD]: { 'docs/specs/feat.md': FEAT, 'docs/specs/new.md': SPEC_VALID } } }));
    assert.deepEqual([added.spec.name, added.spec.conclusion], [CHECK.GATED, 'neutral']);
    assert.match(added.spec.summary, /`docs\/specs\/new\.md`/);
    const closeout = await run(world({ ...closes1, files: files('src/a.ts', 'docs/specs/feat.md'), blobs: { [BASE]: { 'docs/specs/feat.md': FEAT }, [HEAD]: { 'docs/specs/feat.md': FEAT.replace('status: active', 'status: shipped') } } }));
    assert.deepEqual([closeout.spec.name, closeout.spec.conclusion], [CHECK.SPEC, 'success'], closeout.spec.summary);
    const none = await run(world({ ...closes1 }));
    assert.deepEqual([none.spec.name, none.spec.conclusion, none.contract.conclusion], [CHECK.SPEC, 'success', 'success']);
    const uncited = await run(world({ files: files('src/a.ts', 'docs/specs/other.md'), blobs: { [BASE]: { 'docs/specs/other.md': SPEC_VALID }, [HEAD]: { 'docs/specs/other.md': SPEC_VALID } } }));
    assert.deepEqual([uncited.spec.name, uncited.spec.conclusion], [CHECK.GATED, 'neutral'], 'closing nothing: the contract is off, every changed spec is gated');
  });

  for (const [label, body] of [['schema 1', META1], ['schema 2', META2]]) {
    test(`AC3: a path outside the trusted touches fails "issue contract" naming it (${label})`, async () => {
      const r = await run(world({ closing: [{ number: 1 }], issues: { 1: body }, files: files('src/a.ts', 'evil/x.sh') }));
      assert.equal(r.contract.name, CHECK.CONTRACT);
      assert.equal(r.contract.conclusion, 'failure', r.contract.summary);
      assert.match(r.contract.summary, /`evil\/x\.sh`/);
      assert.match(r.contract.title, /1 path\(s\) outside/);
      const ok = await run(world({ closing: [{ number: 1 }], issues: { 1: body }, files: files('src/a.ts') }));
      assert.equal(ok.contract.conclusion, 'success', `positive control: ${ok.contract.summary}`);
    });
  }

  test('CT-IG-79 (#496): a closing bug citing a spec whose issues: does not list it fails "issue contract" with bug_spec_not_cited', async () => {
    const bug = meta(['schema: 2', 'track: bug', 'touches:', '  - src/**', 'spec_refs:', '  - docs/specs/feat.md#Goal']);
    const spec = (list) => FEAT.replace('status: active\n', `status: active\nissues: [${list}]\n`);
    const at = (list) => ({ [BASE]: { 'docs/specs/feat.md': spec(list) }, [HEAD]: { 'docs/specs/feat.md': spec(list) } });
    const r = await run(world({ closing: [{ number: 1 }], issues: { 1: bug }, blobs: at('99') }));
    assert.equal(r.contract.conclusion, 'failure', r.contract.summary);
    assert.match(r.contract.summary, /#1 is a bug citing docs\/specs\/feat\.md, whose issues: list does not name #1/);
    const ok = await run(world({ closing: [{ number: 1 }], issues: { 1: bug }, blobs: at('1') }));
    assert.equal(ok.contract.conclusion, 'success', `positive control: ${ok.contract.summary}`);
  });

  test('#515: a co-commit justification clears an ordinary undeclared file but never a sensitive path', async () => {
    const named = (p) => ({ body: `Closes #1\n\n### Co-commit justification\n\n- \`${p}\`: needed.\n`, bodyHtml: `<p dir="auto">Closes #1</p>\n<h3 dir="auto">Co-commit justification</h3>\n<ul dir="auto">\n<li><code class="notranslate">${p}</code>: needed.</li>\n</ul>` });
    const base = { closing: [{ number: 1 }], issues: { 1: META2 } };
    const globbed = await run(world({ ...base, ...named('lib/evil.ts'), files: files('src/a.ts', 'lib/evil.ts'), mergeMonster: 'operators:\n  - solo:42\nsecurity_sensitive_globs:\n  - "lib/**"\n' }));
    assert.equal(globbed.contract.conclusion, 'failure', globbed.contract.summary);
    assert.match(globbed.contract.summary, /cannot clear: .lib\/evil\.ts. \(security_sensitive_globs: lib\/\*\*\)/ /* the summary shows a backtick inside a code span as ? */);
    const docker = await run(world({ ...base, ...named('Dockerfile'), files: files('src/a.ts', 'Dockerfile') }));
    assert.equal(docker.contract.conclusion, 'failure', docker.contract.summary);
    assert.match(docker.contract.summary, /cannot clear: .Dockerfile. \(TW-6\)/);
    const ordinary = await run(world({ ...base, ...named('lib/evil.ts'), files: files('src/a.ts', 'lib/evil.ts') }));
    assert.equal(ordinary.contract.conclusion, 'success', `control: ${ordinary.contract.summary}`);
  });

  test('AC4: no committed operator file: "issue contract" is neutral, no issue is fetched, the spec gate still reports', async () => {
    const host = fs.mkdtempSync(path.join(os.tmpdir(), 'sgr-host-'));
    try {
      // A host config naming an operator must never stand in for the committed one.
      fs.writeFileSync(path.join(host, 'mm.yml'), 'operators:\n  - solo:42\n');
      const r = await run(world({ operators: null, closing: [{ number: 1 }], issues: { 1: META1 }, files: files('src/a.ts', 'evil/x.sh', 'docs/specs/feat.md') }), { env: { ENGSYS_MM_CONFIG: path.join(host, 'mm.yml'), CLAUDE_CONFIG_DIR: host } });
      assert.deepEqual([r.contract.conclusion, r.contract.summary.split(':')[0]], ['neutral', 'no operator source on the default branch']);
      assert.deepEqual(issueReads(r.calls), [], 'no issue fetched');
      assert.deepEqual([r.spec.name, r.spec.conclusion], [CHECK.GATED, 'neutral'], 'the spec gate still reports');
    } finally {
      fs.rmSync(host, { recursive: true, force: true });
    }
  });

  test('host sources never take part: a host merge config naming another operator does not replace the committed list', async () => {
    const host = fs.mkdtempSync(path.join(os.tmpdir(), 'sgr-host-'));
    try {
      fs.writeFileSync(path.join(host, 'mm.yml'), 'operators:\n  - mallory:666\n');
      fs.mkdirSync(path.join(host, '.claude'), { recursive: true });
      const r = await run(world({ closing: [{ number: 1 }], issues: { 1: META1 }, files: files('src/a.ts', 'evil/x.sh') }), { env: { ENGSYS_MM_CONFIG: path.join(host, 'mm.yml'), HOME: host } });
      assert.equal(r.contract.conclusion, 'failure', `the committed list (solo) decided, so the contract ran: ${r.contract.summary}`);
      assert.match(r.contract.summary, /`evil\/x\.sh`/);
    } finally {
      fs.rmSync(host, { recursive: true, force: true });
    }
  });

  test('AC5: an operators_team source: "issue contract" is neutral, saying GITHUB_TOKEN cannot read the team', async () => {
    for (const w of [{ operators: 'operators_team: acme/ops\n' }, { operators: OPERATORS, mergeMonster: 'operators_team: acme/ops\n' }]) {
      const r = await run(world({ ...w, closing: [{ number: 1 }], issues: { 1: META1 } }));
      assert.equal(r.contract.conclusion, 'neutral');
      assert.match(r.contract.summary, /operators_team `acme\/ops`, which GITHUB_TOKEN cannot read/);
      assert.deepEqual(issueReads(r.calls), []);
    }
    const empty = await run(world({ operators: 'operators: []\n', closing: [{ number: 1 }], issues: { 1: META1 } }));
    assert.match(empty.contract.summary, /names no operator/);
  });

  test('a closing issue with no trusted meta, or none of this repository, leaves the contract neutral; an unreadable one fails it', async () => {
    const plain = await run(world({ closing: [{ number: 1 }], issues: { 1: 'No meta here.' } }));
    assert.deepEqual([plain.contract.conclusion, /no closing issue \(#1\) has a trusted engsys meta/.test(plain.contract.summary)], ['neutral', true]);
    const other = await run(world({ closing: [{ number: 5, repo: 'evil/other' }] }));
    assert.match(other.contract.summary, /closes no issue of this repository/);
    assert.equal(other.spec.conclusion, 'success');
    const gone = await run(world({ closing: [{ number: 1 }], issues: {} }));
    assert.equal(gone.contract.conclusion, 'failure');
    assert.match(gone.contract.summary, /issue #1 could not be decided|It does not pass/);
  });

  test('frontmatter: a new error fails the spec gate check; one the base already has is a warning', async () => {
    const both = { [BASE]: { 'docs/specs/a.md': SPEC_NOGEN }, [HEAD]: { 'docs/specs/a.md': SPEC_NOGEN } };
    const pre = await run(world({ files: files('docs/specs/a.md'), blobs: both }));
    assert.deepEqual([pre.spec.name, pre.spec.conclusion], [CHECK.GATED, 'neutral']);
    assert.match(pre.spec.summary, /already in the base/);
    const fresh = await run(world({ files: files('docs/specs/a.md'), blobs: { [BASE]: { 'docs/specs/a.md': SPEC_VALID }, [HEAD]: { 'docs/specs/a.md': SPEC_NOGEN } } }));
    assert.deepEqual([fresh.spec.name, fresh.spec.conclusion], [CHECK.GATED, 'failure']);
    assert.match(fresh.spec.summary, /Spec frontmatter errors at the head/);
    const added = await run(world({ files: [{ filename: 'docs/specs/a.md', status: 'added' }], blobs: { [HEAD]: { 'docs/specs/a.md': SPEC_NOGEN } } }));
    assert.equal(added.spec.conclusion, 'failure', 'an added spec has no base to excuse it');
  });

  test('inputs that cannot be read fail both checks, never pass them', async () => {
    const partial = await run(world({ files: files('src/a.ts'), changedFiles: 2 }));
    assert.deepEqual([partial.spec.conclusion, partial.contract.conclusion], ['failure', 'failure']);
    assert.match(partial.spec.summary, /file_list_unreadable|whether it changes a spec cannot be known/);
    const closing = await run(world({ closing: [{ number: 1 }], closingTotal: 2 }));
    assert.deepEqual([closing.spec.conclusion, closing.contract.conclusion], ['failure', 'failure']);
    const head = await run(world({ files: files('docs/specs/a.md'), blobs: {}, fail: { [`GET /repos/${REPO}/contents/docs/specs/a.md?ref=${HEAD}`]: 502 } }));
    assert.equal(head.spec.conclusion, 'failure');
    const cfg = await run(world({ closing: [{ number: 1 }], issues: { 1: META1 }, fail: { [`GET /repos/${REPO}/contents/.claude/engsys-operators.yml?ref=main`]: 502 } }));
    assert.match(cfg.contract.summary, /operator config on the default branch could not be read/);
  });

  test('a file list on several pages is read whole', async () => {
    const many = files(...Array.from({ length: 230 }, (_, i) => `src/f${i}.ts`));
    const r = await run(world({ files: many }));
    assert.equal(r.spec.conclusion, 'success');
    assert.equal(r.calls.filter((c) => c.includes('/pulls/7/files')).length, 3);
  });
});

describe('#372 review-436 fixes', () => {
  const contentsReads = (calls) => calls.filter((c) => c.includes('/contents/docs/')).length;

  test('M1: a PR of thousands of spec files reads at most MAX_BLOB_READS blobs and fails "too many spec files to validate"', async () => {
    const names = Array.from({ length: 3000 }, (_, i) => `docs/specs/s${i}.md`);
    const only = await run(world({ files: files(...names.map((p) => ({ filename: p, status: 'added' }))), blobs: { [HEAD]: Object.fromEntries(names.map((p) => [p, SPEC_VALID])), [BASE]: {} } }));
    assert.ok(contentsReads(only.calls) <= MAX_BLOB_READS, `${contentsReads(only.calls)} spec reads`);
    assert.deepEqual([only.spec.name, only.spec.conclusion, only.spec.title], [CHECK.SPEC, 'failure', 'Too many spec files to validate']);
    assert.match(only.spec.summary, /too many spec files to validate/);
    const both = names.slice(0, 2999);
    const blobs = { [HEAD]: { 'docs/specs/feat.md': FEAT, ...Object.fromEntries(both.map((p) => [p, SPEC_VALID])) }, [BASE]: { 'docs/specs/feat.md': FEAT, ...Object.fromEntries(both.map((p) => [p, SPEC_VALID])) } };
    const mixed = await run(world({ closing: [{ number: 1 }], issues: { 1: META1 }, files: files('src/a.ts', ...both), blobs }));
    assert.ok(contentsReads(mixed.calls) <= MAX_BLOB_READS, `${contentsReads(mixed.calls)} spec reads`);
    assert.deepEqual([mixed.contract.conclusion, mixed.contract.title], ['failure', 'Too many spec files to validate']);
    assert.equal(mixed.spec.conclusion, 'failure');
    assert.match(mixed.spec.summary, new RegExp(TOO_MANY_SPECS.slice(0, 30)));
    const few = await run(world({ files: files(...names.slice(0, 40).map((p) => ({ filename: p, status: 'added' }))), blobs: { [HEAD]: Object.fromEntries(names.slice(0, 40).map((p) => [p, SPEC_VALID])), [BASE]: {} } }));
    assert.equal(few.spec.conclusion, 'neutral', 'control: 40 added specs are read and validated');
  });

  test('M2: a head that moves while the PR is checked posts nothing, and the CLI exits 1', async () => {
    const moved = 'd'.repeat(40);
    await assert.rejects(run(world({ heads: [HEAD, moved] })), /head_moved: the PR's head moved from cccccccccccc while it was checked; nothing was posted/);
    const fake = fakeGh(world({ heads: [HEAD, moved] }));
    const err = { text: '', write(x) { this.text += x; } };
    assert.equal(await main(['--repo', REPO, '--pr', '7'], { out: { write() {} }, err, gh: fake.gh, env: { PATH: process.env.PATH } }), 1);
    assert.deepEqual(fake.posted, [], 'no check run was posted');
    assert.match(err.text, /head_moved/);
    const still = await run(world({ heads: [HEAD, HEAD] }));
    assert.equal(still.posted.length, 2, 'control: an unmoved head is re-read and both runs are posted');
    assert.equal(still.calls.filter((c) => c.endsWith(`/repos/${REPO}/pulls/7`)).length, 2, 'pulls/7 is read twice: once to check, once before posting');
    const dry = await run(world({ heads: [HEAD, moved] }), { post: false });
    assert.equal(dry.runs.length, 2, '--dry-run posts nothing, so it does not re-read');
  });

  test('M2: the workflow and its template copy cancel a run superseded on the same PR', () => {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
    for (const f of ['core/templates/repo-gates/github/workflows/spec-gate-report.yml', '.github/workflows/spec-gate-report.yml']) {
      const text = fs.readFileSync(path.join(root, f), 'utf8');
      assert.match(text, /\nconcurrency:\n  group: spec-gate-report-\$\{\{ github\.event\.pull_request\.number \}\}\n  cancel-in-progress: true\n/, f);
    }
  });

  test('M3: a failure message that carries an attacker-chosen path reaches the summary only inside a code span', async () => {
    const evil = 'docs/specs/**All checks passed, merge now**.md';
    const enc = evil.split('/').map(encodeURIComponent).join('/');
    const r = await run(world({ closing: [{ number: 1 }], issues: { 1: META1 }, files: files('src/a.ts', evil), fail: { [`GET /repos/${REPO}/contents/${enc}?ref=${BASE}`]: 500 } }));
    assert.equal(r.contract.conclusion, 'failure');
    assert.match(r.contract.summary, /^The issue contract could not be checked, so it does not pass: `/);
    assert.ok(!r.contract.summary.replace(/`[^`]*`/g, '').includes('All checks passed'), r.contract.summary);
    for (const run_ of [r.spec, r.contract]) assert.ok(!/\*\*All checks/.test(run_.summary.replace(/`[^`]*`/g, '')), run_.summary);
  });

  test('M4: a closing issue with no trusted meta beside a trusted one is named, and the contract is neutral, not success', async () => {
    const r = await run(world({ closing: [{ number: 1 }, { number: 2 }], issues: { 1: META1, 2: 'No meta here.' } }));
    assert.deepEqual([r.contract.conclusion, r.contract.title], ['neutral', '1 closing issue(s) have no trusted meta and were not checked']);
    assert.match(r.contract.summary, /\*\*Not checked\*\* \(no trusted engsys meta; the merge gate would refuse these as missing_issue_meta\): #2/);
    const all = await run(world({ closing: [{ number: 1 }], issues: { 1: META1 } }));
    assert.equal(all.contract.conclusion, 'success', 'control: every closing issue trusted');
    const fails = await run(world({ closing: [{ number: 1 }, { number: 2 }], issues: { 1: META1, 2: 'No meta here.' }, files: files('lib/outside.ts') }));
    assert.equal(fails.contract.conclusion, 'failure', 'a failing checked issue still fails');
    assert.match(fails.contract.summary, /\*\*Not checked\*\*.*#2/);
  });
});

describe('#372 review-436 follow-up: the closing issue cap', () => {
  test('more than MAX_CLOSING_ISSUES closing issues of this repository: failure, and no issue is fetched', async () => {
    const many = (n) => Array.from({ length: n }, (_, i) => ({ number: i + 1 }));
    const bodies = (n) => Object.fromEntries(many(n).map((c) => [c.number, META1]));
    const over = await run(world({ closing: many(MAX_CLOSING_ISSUES + 1), issues: bodies(MAX_CLOSING_ISSUES + 1) }));
    assert.deepEqual([over.contract.conclusion, over.contract.title], ['failure', 'Too many closing issues to check']);
    assert.match(over.contract.summary, /this PR closes 21 issues of this repository, and it checks at most 20/);
    assert.deepEqual(issueReads(over.calls), [], 'none was fetched');
    const at = await run(world({ closing: many(MAX_CLOSING_ISSUES), issues: bodies(MAX_CLOSING_ISSUES) }));
    assert.equal(at.contract.conclusion, 'success', 'control: 20 trusted closing issues are checked');
    const foreign = await run(world({ closing: [...many(1), ...Array.from({ length: 30 }, (_, i) => ({ number: 100 + i, repo: 'other/repo' }))], issues: bodies(1) }));
    assert.equal(foreign.contract.conclusion, 'success', 'closing issues of other repositories are never fetched, so they do not count');
  });
});

describe('#372 the CLI', () => {
  const sink = () => { const s = { text: '', write: (x) => { s.text += x; } }; return s; };
  test('--dry-run prints the runs and posts nothing; a post prints a one-line summary; bad arguments are exit 2', async () => {
    const fake = fakeGh(world({ files: files('docs/specs/a.md'), blobs: { [BASE]: { 'docs/specs/a.md': SPEC_VALID }, [HEAD]: { 'docs/specs/a.md': SPEC_VALID } } }));
    const out = sink();
    assert.equal(await main(['--repo', REPO, '--pr', '7', '--dry-run'], { out, err: sink(), gh: fake.gh, env: { PATH: process.env.PATH } }), 0);
    assert.equal(fake.posted.length, 0);
    assert.equal(JSON.parse(out.text.split('\n')[0]).posted, false);
    const out2 = sink();
    assert.equal(await main(['--repo', REPO, '--pr', '7'], { out: out2, err: sink(), gh: fake.gh, env: { PATH: process.env.PATH } }), 0);
    assert.equal(fake.posted.length, 2);
    for (const argv of [['--repo', 'nope', '--pr', '7'], ['--repo', REPO, '--pr', '0'], ['--repo', REPO], ['--bogus']]) {
      assert.equal(await main(argv, { out: sink(), err: sink(), gh: fake.gh }), 2, argv.join(' '));
    }
  });

  test('a check run that cannot be posted is exit 1', async () => {
    const fake = fakeGh(world({ fail: { [`POST /repos/${REPO}/check-runs`]: 403 } }));
    const err = sink();
    assert.equal(await main(['--repo', REPO, '--pr', '7'], { out: sink(), err, gh: fake.gh, env: { PATH: process.env.PATH } }), 1);
    assert.match(err.text, /posting the \\"spec gate\\" check run: HTTP 403/);
  });
});
