// issue-contract.test.mjs — SPEC-2026-INTENT-GRADIENT Architecture § 7 (NA-IG-7). Test titles carry their CT-IG id.
// No network: `gh` is a PATH stub (tests/fixtures/issue-contract/gh-stub.mjs) serving canned JSON and logging argv.
// Marker literals are built from fragments.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermeticGit } from './git-env.mjs';
import { authorTrust, loadOperatorConfig, mayCarryContract } from './issue-contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IC = path.join(HERE, 'issue-contract.mjs');
const STUB = path.resolve(HERE, '..', '..', 'tests', 'fixtures', 'issue-contract', 'gh-stub.mjs');
const META_OPEN = ['<', '!-- engsys:', 'issue-meta'].join('');
const meta = (lines = ['schema: 1', 'touches: [src/a/**]']) => `${META_OPEN}\n${lines.join('\n')}\n-->`;
const BASE = Date.parse('2026-11-01T00:00:00Z');

// --- fixture builders --------------------------------------------------------------------------
const user = (login, id) => ({ __typename: 'User', login, databaseId: id });
const bot = (login, id = 900) => ({ __typename: 'Bot', login, databaseId: id });
const edits = (...editors) => ({ totalCount: editors.length, nodes: editors.map((editor, i) => ({ editedAt: new Date(BASE + 3600000 + i * 60000).toISOString(), editor })) });
function comment(i, { author = user('carol', 3), body = `comment ${i}`, edits: e = edits(), createdAt, association = 'NONE' } = {}) {
  return {
    id: `IC_${i}`, databaseId: 1000 + i, url: `https://github.com/acme/widget/issues/12#issuecomment-${1000 + i}`,
    createdAt: createdAt ?? new Date(BASE + i * 60000).toISOString(), body, authorAssociation: association,
    lastEditedAt: e?.totalCount ? e.nodes[e.nodes.length - 1].editedAt : null, author, userContentEdits: e,
  };
}
function issueNode({ author = user('alice', 1), body = `${meta()}\n\nDo the thing.`, edits: e = edits(), association = 'OWNER' } = {}) {
  return {
    number: 12, title: 'Test issue', url: 'https://github.com/acme/widget/issues/12', state: 'OPEN', createdAt: new Date(BASE).toISOString(),
    body, authorAssociation: association, lastEditedAt: e?.totalCount ? e.nodes[e.nodes.length - 1].editedAt : null, author, userContentEdits: e,
  };
}
/** Comment pages of `size`, cursors c1, c2, ... */
function pages(comments, size = 100) {
  const out = {};
  const n = Math.max(1, Math.ceil(comments.length / size));
  for (let p = 0; p < n; p++) {
    out[p === 0 ? 'comments:first' : `comments:c${p}`] = {
      totalCount: comments.length,
      pageInfo: { hasNextPage: p < n - 1, endCursor: p < n - 1 ? `c${p + 1}` : null },
      nodes: comments.slice(p * size, (p + 1) * size),
    };
  }
  return out;
}

// --- sandbox -----------------------------------------------------------------------------------
function sandbox() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'issue-contract-')));
  const bin = path.join(dir, 'bin');
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  for (const d of [bin, repo, path.join(repo, '.claude'), home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, IC_STUB: path.join(dir, 'fx.json'), IC_LOG: path.join(dir, 'gh.log') };
  return {
    dir, repo, env,
    fixture(fx) { fs.writeFileSync(env.IC_STUB, JSON.stringify(fx)); },
    file(rel, text) { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); },
    log() { return fs.existsSync(env.IC_LOG) ? fs.readFileSync(env.IC_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; },
    cli(args, extraEnv = {}, cwd = repo) {
      const r = spawnSync(process.execPath, [IC, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 30000 });
      return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    doc(n = 12) { return JSON.parse(fs.readFileSync(path.join(repo, 'tmp', `issue-${n}.json`), 'utf8')); },
    done() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const rest = (status, json) => ({ status, json });
const OK_USER = { '/user': rest(200, { login: 'solo', id: 42, type: 'User' }) };

// --- CT-IG-17 -------------------------------------------------------------------------------------
describe('CT-IG-17: issue-contract fetch reads everything or fails closed (#323)', () => {
  function bigIssue() {
    const comments = [];
    for (let i = 1; i <= 130; i++) {
      if (i === 5) comments.push(comment(i, { author: user('alice', 1), body: meta(['touches: [x/**]']), edits: edits(user('alice', 1), user('bob', 2)) }));
      else if (i === 6) comments.push(comment(i, { author: bot('fleet-app'), body: meta() }));
      else if (i === 7) comments.push(comment(i, { author: user('dave', 4), body: `see the ${'engsys:issue-meta'.toUpperCase()} block` }));
      else if (i === 8) comments.push(comment(i, { author: null, body: 'from a deleted account' }));
      else if (i === 9) comments.push(comment(i, { author: { __typename: 'Mannequin', login: 'm1' }, body: 'imported' }));
      else comments.push(comment(i, { author: user(`u${i}`, 5000 + i) }));
    }
    return comments;
  }
  const TEAM = {
    '/orgs/acme/teams/ops': rest(200, { slug: 'ops' }),
    '/orgs/acme/teams/ops/memberships/alice': rest(200, { state: 'active' }),
    '/orgs/acme/teams/ops/memberships/bob': rest(200, { state: 'pending' }),
    '/orgs/acme/teams/ops/memberships/dave': rest(404, { message: 'Not Found' }),
  };

  test('CT-IG-17: 130 comments on 2 pages, authors with id and type, the full edit history and membership land in tmp/issue-<n>.json', () => {
    const sb = sandbox();
    try {
      sb.file('.claude/engsys-operators.yml', 'operators_team: acme/ops\n');
      const comments = bigIssue();
      sb.fixture({ graphql: { issue: issueNode({ edits: edits(user('alice', 1)) }), ...pages(comments) }, rest: TEAM });
      const r = sb.cli(['fetch', '12', '--repo', 'acme/widget']);
      assert.equal(r.code, 0, r.stderr);
      const doc = sb.doc();
      assert.deepEqual(doc.unreadable, []);
      assert.equal(doc.comments.length, 130);
      assert.equal(doc.commentsComplete, true);
      assert.deepEqual(doc.comments.map((c) => c.databaseId), comments.map((c) => c.databaseId), 'every comment, in order');
      assert.deepEqual(doc.comments[4].author, { type: 'User', login: 'alice', id: 1 });
      assert.deepEqual(doc.comments[5].author, { type: 'Bot', login: 'fleet-app', id: 900 });
      assert.equal(doc.comments[7].author, null, 'a deleted author stays null, never dropped');
      assert.deepEqual(doc.comments[8].author, { type: 'Mannequin', login: 'm1', id: null });
      assert.equal(doc.comments[129].author.id, 5130);
      assert.deepEqual(doc.comments[4].edits.nodes.map((e) => e.editor.login), ['alice', 'bob'], 'the full edit history');
      assert.equal(doc.comments[4].edits.totalCount, 2);
      assert.equal(doc.issue.edits.nodes[0].editor.id, 1);
      assert.equal(doc.issue.authorAssociation, 'OWNER', 'recorded');
      // Membership is read for every User who wrote or edited a text carrying a contract token, and only them.
      assert.deepEqual(doc.membership, { alice: 'active', bob: 'pending', dave: 'none' });
      assert.equal(doc.operatorSource.team.readable, true);
      // Both comment pages were read, the second with the first page's cursor.
      const gql = sb.log().filter((a) => a[1] === 'graphql');
      assert.equal(gql.filter((a) => a.some((x) => /comments\(first:/.test(x))).length, 2);
      assert.ok(gql.some((a) => a.includes('after=c1')));
    } finally {
      sb.done();
    }
  });

  test('CT-IG-17: a 502 comment page marks the comment list unreadable and keeps the page that was read', () => {
    const sb = sandbox();
    try {
      sb.file('.claude/engsys-operators.yml', 'operators: [alice:1]\n');
      const p = pages(bigIssue());
      p['comments:c1'] = { __status: 502 };
      sb.fixture({ graphql: { issue: issueNode(), ...p }, rest: {} });
      const r = sb.cli(['fetch', '12', '--repo', 'acme/widget']);
      assert.equal(r.code, 0, r.stderr);
      const doc = sb.doc();
      assert.equal(doc.commentsComplete, false);
      assert.equal(doc.comments.length, 100, 'the first page is kept, not dropped');
      const u = doc.unreadable.find((x) => x.where === 'comments');
      assert.match(u?.detail ?? '', /page 2.*502/);
      assert.match(r.stderr, /unreadable comments: .*502/);
    } finally {
      sb.done();
    }
  });

  test('CT-IG-17: a 403 team read marks the team unreadable, and a team-dependent author is unreadable, never trusted', () => {
    const sb = sandbox();
    try {
      sb.file('.claude/engsys-operators.yml', 'operators_team: acme/ops\n');
      sb.fixture({ graphql: { issue: issueNode(), ...pages(bigIssue()) }, rest: { ...TEAM, '/orgs/acme/teams/ops': rest(403, { message: 'Must have admin rights' }) } });
      const r = sb.cli(['fetch', '12', '--repo', 'acme/widget']);
      assert.equal(r.code, 0, r.stderr);
      const doc = sb.doc();
      assert.equal(doc.operatorSource.team.readable, false);
      assert.match(doc.unreadable.find((x) => x.where === 'team')?.detail ?? '', /403/);
      assert.deepEqual(doc.membership, {}, 'no membership is guessed');
      const a = authorTrust({ type: 'User', login: 'alice', id: 1 }, doc.operatorSource, doc.membership);
      assert.deepEqual([a.trusted, a.reason], [false, 'unreadable']);
    } finally {
      sb.done();
    }
  });

  test('CT-IG-17: an unreadable membership read, a missing edit history and a failed issue read are each recorded, never dropped', () => {
    const sb = sandbox();
    try {
      sb.file('.claude/engsys-operators.yml', 'operators_team: acme/ops\n');
      const comments = bigIssue();
      comments[10] = { ...comment(11), userContentEdits: null };
      sb.fixture({ graphql: { issue: issueNode(), ...pages(comments) }, rest: { ...TEAM, '/orgs/acme/teams/ops/memberships/bob': rest(500, { message: 'oops' }) } });
      assert.equal(sb.cli(['fetch', '12', '--repo', 'acme/widget']).code, 0);
      const doc = sb.doc();
      assert.equal(doc.membership.bob, 'unreadable');
      assert.ok(doc.unreadable.some((x) => x.where === 'membership:bob'));
      assert.equal(doc.comments.length, 130);
      assert.match(doc.comments[10].unreadable, /edit history/);
      assert.ok(doc.unreadable.some((x) => x.where === 'comment:1011'));
      assert.deepEqual(authorTrust({ type: 'User', login: 'bob', id: 2 }, doc.operatorSource, doc.membership).reason, 'unreadable');

      sb.fixture({ graphql: { issue: { __status: 502 } }, rest: {} });
      const r = sb.cli(['fetch', '12', '--repo', 'acme/widget']);
      assert.equal(r.code, 1, 'the issue itself unreadable is a failed fetch');
      const d2 = sb.doc();
      assert.equal(d2.issue.body, null);
      assert.match(d2.unreadable[0].detail, /502/);
    } finally {
      sb.done();
    }
  });

  test('CT-IG-17 control: a comment total that disagrees with the pages read is unreadable', () => {
    const sb = sandbox();
    try {
      sb.file('.claude/engsys-operators.yml', 'operators: [alice:1]\n');
      const p = pages([comment(1), comment(2)]);
      p['comments:first'].totalCount = 3;
      sb.fixture({ graphql: { issue: issueNode(), ...p }, rest: {} });
      sb.cli(['fetch', '12', '--repo', 'acme/widget']);
      const doc = sb.doc();
      assert.equal(doc.commentsComplete, false);
      assert.match(doc.unreadable.find((x) => x.where === 'comments').detail, /read 2 comments but the issue has 3/);
    } finally {
      sb.done();
    }
  });
});

// --- CT-IG-18 -------------------------------------------------------------------------------------
describe('CT-IG-18: operator source and its fallback (#323)', () => {
  const ISSUE = (author) => ({ graphql: { issue: issueNode({ author }), ...pages([]) }, rest: OK_USER });

  test('CT-IG-18: the Merge Monster config wins over .claude/engsys-operators.yml', () => {
    const sb = sandbox();
    try {
      sb.file('.claude/merge-monster.yml', 'repo: acme/widget\noperators: [mm:7]\ntrusted_apps: [mm-app]\n');
      sb.file('.claude/engsys-operators.yml', 'operators: [yml:8]\n');
      sb.fixture(ISSUE(user('mm', 7)));
      assert.equal(sb.cli(['fetch', '12', '--repo', 'acme/widget']).code, 0);
      const src = sb.doc().operatorSource;
      assert.equal(src.source, 'merge_monster');
      assert.deepEqual([src.operators, src.trustedApps], [['mm:7'], ['mm-app']]);
      assert.equal(authorTrust({ type: 'User', login: 'yml', id: 8 }, src).reason, 'untrusted_author');
      assert.equal(authorTrust({ type: 'User', login: 'mm', id: 7 }, src).trusted, true);
      assert.ok(!sb.log().some((a) => a.includes('/user')), 'no gh-user fallback when a config exists');
      // The same merge config through $ENGSYS_MM_CONFIG (outside the repo) counts too.
      fs.rmSync(path.join(sb.repo, '.claude', 'merge-monster.yml'));
      const ext = path.join(sb.dir, 'mm.yml');
      fs.writeFileSync(ext, 'operators: [ext:9]\n');
      sb.cli(['fetch', '12', '--repo', 'acme/widget'], { ENGSYS_MM_CONFIG: ext });
      assert.deepEqual(sb.doc().operatorSource.operators, ['ext:9']);
    } finally {
      sb.done();
    }
  });

  test('CT-IG-18: with no Merge Monster config, .claude/engsys-operators.yml supplies operators_team and trusted_apps', () => {
    const sb = sandbox();
    try {
      sb.file('.claude/engsys-operators.yml', 'operators_team: acme/ops\ntrusted_apps: [my-fleet]\n');
      sb.fixture({ ...ISSUE(user('alice', 1)), rest: { ...OK_USER, '/orgs/acme/teams/ops': rest(200, {}), '/orgs/acme/teams/ops/memberships/alice': rest(200, { state: 'active' }) } });
      assert.equal(sb.cli(['fetch', '12', '--repo', 'acme/widget']).code, 0);
      const doc = sb.doc();
      assert.equal(doc.operatorSource.source, 'engsys_operators');
      assert.equal(doc.operatorSource.operatorsTeam, 'acme/ops');
      assert.deepEqual(doc.operatorSource.trustedApps, ['my-fleet']);
      assert.deepEqual(doc.warnings, []);
      assert.equal(authorTrust({ type: 'User', login: 'alice', id: 1 }, doc.operatorSource, doc.membership).trusted, true);
      assert.equal(authorTrust({ type: 'Bot', login: 'my-fleet', id: 77 }, doc.operatorSource).trusted, true);
      assert.equal(authorTrust({ type: 'Bot', login: 'other-app', id: 78 }, doc.operatorSource).reason, 'untrusted_author');
    } finally {
      sb.done();
    }
  });

  test('CT-IG-18: with neither file the gh user (id 42) is the sole operator, 43 is untrusted_author, and the result says operator_source_default', () => {
    const sb = sandbox();
    try {
      sb.fixture(ISSUE(user('solo', 42)));
      const r = sb.cli(['fetch', '12', '--repo', 'acme/widget']);
      assert.equal(r.code, 0, r.stderr);
      const doc = sb.doc();
      assert.equal(doc.operatorSource.source, 'gh_user');
      assert.deepEqual(doc.operatorSource.operators, ['solo:42']);
      assert.deepEqual(doc.warnings, ['operator_source_default']);
      assert.match(r.stderr, /warning: operator_source_default/);
      assert.equal(authorTrust({ type: 'User', login: 'solo', id: 42 }, doc.operatorSource).trusted, true);
      const other = authorTrust({ type: 'User', login: 'other', id: 43 }, doc.operatorSource);
      assert.deepEqual([other.trusted, other.reason], [false, 'untrusted_author']);
      // Matched by id, not login: the operator's login with a different id is not the operator.
      assert.equal(authorTrust({ type: 'User', login: 'solo', id: 43 }, doc.operatorSource).reason, 'untrusted_author');
    } finally {
      sb.done();
    }
  });

  test('CT-IG-18: an unreadable gh user (no auth, or an App token) is operator_source_unreadable, and every author is unreadable', () => {
    for (const r of [rest(401, { message: 'Requires authentication' }), rest(403, { message: 'Resource not accessible by integration' }), rest(200, { login: 'x[bot]', id: 5, type: 'Bot' })]) {
      const sb = sandbox();
      try {
        sb.fixture({ graphql: { issue: issueNode({ author: user('solo', 42) }), ...pages([]) }, rest: { '/user': r } });
        const out = sb.cli(['fetch', '12', '--repo', 'acme/widget']);
        assert.equal(out.code, 0);
        const doc = sb.doc();
        assert.equal(doc.status, 'operator_source_unreadable');
        assert.equal(doc.operatorSource.status, 'operator_source_unreadable');
        assert.match(out.stderr, /operator_source_unreadable/);
        assert.deepEqual(doc.operatorSource.operators, []);
        assert.equal(authorTrust({ type: 'User', login: 'solo', id: 42 }, doc.operatorSource).reason, 'unreadable');
      } finally {
        sb.done();
      }
    }
  });

  test('CT-IG-18: a malformed or contradictory operator config fails closed', async () => {
    const sb = sandbox();
    const api = { request: async () => ({ status: 200, json: { login: 'solo', id: 42, type: 'User' } }) };
    const env = { HOME: sb.env.HOME };
    try {
      sb.file('.claude/engsys-operators.yml', 'operators: [alice]\n');
      assert.equal((await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env, api })).status, 'operator_source_unreadable', 'a login without an id');
      sb.file('.claude/engsys-operators.yml', 'trusted_apps: [some-app[bot]]\n');
      assert.equal((await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env, api })).status, 'operator_source_unreadable', 'a bot login, not a slug');
      fs.rmSync(path.join(sb.repo, '.claude', 'engsys-operators.yml'));
      const ext = path.join(sb.dir, 'mm.yml');
      fs.writeFileSync(ext, 'operators: [a:1]\n');
      sb.file('.claude/merge-monster.yml', 'operators: [b:2]\n');
      const c = await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env: { ...env, ENGSYS_MM_CONFIG: ext }, api });
      assert.equal(c.status, 'operator_source_unreadable', 'two merge configs naming different operators');
      assert.match(c.detail, /different operators/);
      const same = await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env: { ...env, ENGSYS_MM_CONFIG: path.join(sb.dir, 'missing.yml') }, api });
      assert.equal(same.status, 'operator_source_unreadable', 'an unreadable ENGSYS_MM_CONFIG');
    } finally {
      sb.done();
    }
  });

  test('CT-IG-18: a fleet-managed repo with no merge config fails closed instead of falling back; its fleet copy is used when present', async () => {
    const sb = sandbox();
    const api = { request: async () => ({ status: 200, json: { login: 'solo', id: 42, type: 'User' } }) };
    try {
      const cfgDir = path.join(sb.dir, 'claude-config');
      const plugin = path.join(sb.dir, 'plugin');
      const repoDir = path.join(plugin, 'repos', 'acme', 'widget');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(path.join(cfgDir, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(cfgDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'f@m': [{ installPath: plugin }] } }));
      sb.file('.claude/engsys-operators.yml', 'operators: [yml:8]\n');
      const env = { HOME: sb.env.HOME, CLAUDE_CONFIG_DIR: cfgDir };
      const missing = await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env, api });
      assert.equal(missing.status, 'operator_source_unreadable');
      assert.match(missing.detail, /fleet-managed/);
      fs.writeFileSync(path.join(repoDir, 'merge-monster.yml'), 'operators: [fleetop:11]\n');
      const found = await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env, api });
      assert.deepEqual([found.source, found.operators], ['merge_monster', ['fleetop:11']]);
      // Control: with the plugin unregistered, the same repo is not fleet-managed and the yml applies.
      const plain = await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env: { HOME: sb.env.HOME }, api });
      assert.deepEqual([plain.source, plain.operators], ['engsys_operators', ['yml:8']]);
    } finally {
      sb.done();
    }
  });

  test('CT-IG-18: fleet App slugs come from the registry (enabled fleets only); an unreadable registry makes a bot unreadable', async () => {
    const sb = sandbox();
    const api = { request: async () => ({ status: 200, json: { login: 'solo', id: 42, type: 'User' } }) };
    try {
      sb.file('.claude/engsys-operators.yml', 'operators: [solo:42]\n');
      const fed = path.join(sb.dir, 'federation.yml');
      fs.writeFileSync(fed, 'version: 1\nfleets:\n  bob:\n    enabled: true\n    github_app: bob-fleet\n  old:\n    enabled: false\n    github_app: old-fleet\n');
      const cfg = await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env: { HOME: sb.env.HOME, FEDERATION_FILE: fed }, api });
      assert.deepEqual(cfg.fleetApps, ['bob-fleet']);
      assert.equal(authorTrust({ type: 'Bot', login: 'bob-fleet', id: 1 }, cfg).trusted, true);
      assert.equal(authorTrust({ type: 'Bot', login: 'bob-fleet[bot]', id: 1 }, cfg).trusted, true, 'the REST spelling too');
      assert.equal(authorTrust({ type: 'Bot', login: 'old-fleet', id: 2 }, cfg).reason, 'untrusted_author', 'a disabled fleet');
      assert.equal(authorTrust({ type: 'User', login: 'bob-fleet', id: 3 }, cfg).reason, 'untrusted_author', 'a User named like the App');
      fs.writeFileSync(fed, 'version: 1\nfleets: [not, a, map]\n');
      const bad = await loadOperatorConfig({ repo: 'acme/widget', root: sb.repo, env: { HOME: sb.env.HOME, FEDERATION_FILE: fed }, api });
      assert.equal(bad.fleetApps, null);
      assert.equal(authorTrust({ type: 'Bot', login: 'bob-fleet', id: 1 }, bad).reason, 'unreadable');
    } finally {
      sb.done();
    }
  });
});

// --- argv only (NA-IG-10) and CLI ------------------------------------------------------------------
describe('issue-contract fetch: argv only, validated before any spawn (#323)', () => {
  test('a non-digit issue number or a bad --repo is refused before any gh or git call', () => {
    const sb = sandbox();
    try {
      sb.fixture({ graphql: {}, rest: OK_USER });
      for (const args of [['fetch', '12;rm'], ['fetch', '-1'], ['fetch', '012'], ['fetch', '$(id)'], ['fetch', '12', '--repo', 'acme/w;x'], ['fetch', '12', '--repo', 'acme/..'], ['fetch']]) {
        const r = sb.cli(args);
        assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
      }
      assert.deepEqual(sb.log(), [], 'gh was never called');
    } finally {
      sb.done();
    }
  });

  test('--help exits 0; gh receives the issue number only as a typed GraphQL variable', () => {
    const sb = sandbox();
    try {
      assert.equal(sb.cli(['--help']).code, 0);
      sb.fixture({ graphql: { issue: issueNode({ author: user('solo', 42) }), ...pages([comment(1)]) }, rest: OK_USER });
      assert.equal(sb.cli(['fetch', '12', '--repo', 'acme/widget']).code, 0);
      for (const a of sb.log().filter((x) => x[1] === 'graphql')) {
        assert.ok(a.includes('number=12') && a[a.indexOf('number=12') - 1] === '-F', JSON.stringify(a));
        assert.ok(a.includes('owner=acme') && a.includes('name=widget'));
      }
    } finally {
      sb.done();
    }
  });

  test('the repo comes from origin through scrubbed git, even with a decoy GIT_DIR in the environment', () => {
    const sb = sandbox();
    try {
      hermeticGit(sb.repo, ['init', '-q'], { isolateConfig: true });
      hermeticGit(sb.repo, ['remote', 'add', 'origin', 'git@github.com:acme/widget.git'], { isolateConfig: true });
      const decoy = path.join(sb.dir, 'decoy');
      hermeticGit(sb.dir, ['init', '-q', 'decoy'], { isolateConfig: true });
      hermeticGit(decoy, ['remote', 'add', 'origin', 'git@github.com:evil/other.git'], { isolateConfig: true });
      sb.fixture({ graphql: { issue: issueNode({ author: user('solo', 42) }), ...pages([]) }, rest: OK_USER });
      fs.mkdirSync(path.join(sb.repo, 'sub'));
      const r = (() => {
        try {
          return { code: 0, out: execFileSync(process.execPath, [IC, 'fetch', '12'], { cwd: path.join(sb.repo, 'sub'), env: { ...sb.env, GIT_DIR: path.join(decoy, '.git') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
        } catch (e) { return { code: e.status, out: String(e.stderr) }; }
      })();
      assert.equal(r.code, 0, r.out);
      const doc = sb.doc();
      assert.equal(doc.repo, 'acme/widget', 'not the decoy GIT_DIR repo');
      assert.ok(fs.existsSync(path.join(sb.repo, 'tmp', 'issue-12.json')), 'written at the repo root');
    } finally {
      sb.done();
    }
  });

  test('a symlinked tmp/ is refused, and an existing tmp/issue-<n>.json symlink is replaced, not followed', () => {
    const sb = sandbox();
    try {
      sb.fixture({ graphql: { issue: issueNode({ author: user('solo', 42) }), ...pages([]) }, rest: OK_USER });
      const outside = path.join(sb.dir, 'outside');
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(sb.repo, 'tmp'));
      assert.equal(sb.cli(['fetch', '12', '--repo', 'acme/widget']).code, 1);
      assert.deepEqual(fs.readdirSync(outside), []);
      fs.rmSync(path.join(sb.repo, 'tmp'));
      fs.mkdirSync(path.join(sb.repo, 'tmp'));
      const target = path.join(sb.dir, 'target.txt');
      fs.writeFileSync(target, 'keep');
      fs.symlinkSync(target, path.join(sb.repo, 'tmp', 'issue-12.json'));
      assert.equal(sb.cli(['fetch', '12', '--repo', 'acme/widget']).code, 0);
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
      assert.ok(!fs.lstatSync(path.join(sb.repo, 'tmp', 'issue-12.json')).isSymbolicLink());
    } finally {
      sb.done();
    }
  });

  test('mayCarryContract finds the tokens in any case and nothing else', () => {
    assert.equal(mayCarryContract(meta()), true);
    assert.equal(mayCarryContract('ENGSYS:ISSUE-META'), true);
    assert.equal(mayCarryContract(['engsys:', 'bug-spec'].join('')), true);
    assert.equal(mayCarryContract('plain text'), false);
    assert.equal(mayCarryContract(null), false);
  });
});
