// Test helper (engsys#371 review round 2 N1): forge a repository's commit-graph so git reads a parent that the commit
// object does not have. git trusts the graph's parent lists without checking them against the objects, so a worker
// who can write `.git/objects/info/commit-graph` can move a merge base, as a graft can. Only the gate's own
// `core.commitGraph=false` stops that.
//
// forgeCommitGraph(repo, gitC, { commit, under }) rewrites history as git reads it from the graph, without a cycle:
// `commit` takes `under`'s first parent (or none), and `under` takes `commit` as its first parent, so `commit` becomes
// an ancestor of every descendant of `under`. git reads the parents of a commit named on the command line from its
// object, so `under` must be a proper ancestor of the ref the gate names (the base tip's parent, say), not the tip.
// Every generation number is zeroed, which tells git the graph has none, so no walk is cut short by a stale one.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const NONE = 0x70000000;

/** Write the graph, let `edit(d, index, entry)` rewrite it, zero every generation number and fix the checksum. */
function rewriteGraph(repo, gitC, edit) {
  gitC(repo, ['-c', 'commitGraph.generationVersion=1', 'commit-graph', 'write', '--reachable']);
  const gitDir = gitC(repo, ['rev-parse', '--absolute-git-dir']).trim();
  const file = path.join(gitDir, 'objects', 'info', 'commit-graph');
  const d = fs.readFileSync(file);
  if (d.toString('latin1', 0, 4) !== 'CGPH') throw new Error('not a commit-graph file');
  const chunks = new Map();
  for (let i = 0; i <= d[6]; i++) chunks.set(d.toString('latin1', 8 + 12 * i, 12 + 12 * i), Number(d.readBigUInt64BE(12 + 12 * i)));
  const oidl = chunks.get('OIDL');
  const cdat = chunks.get('CDAT');
  const count = (cdat - oidl) / 20;
  const index = (sha) => {
    for (let i = 0; i < count; i++) if (d.toString('hex', oidl + 20 * i, oidl + 20 * i + 20) === sha) return i;
    throw new Error(`${sha} is not in the commit-graph`);
  };
  const entry = (i) => cdat + 36 * i;
  edit(d, index, entry);
  for (let i = 0; i < count; i++) d.writeUInt32BE(d.readUInt32BE(entry(i) + 28) & 3, entry(i) + 28); // no generation numbers
  crypto.createHash('sha1').update(d.subarray(0, d.length - 20)).digest().copy(d, d.length - 20);
  fs.chmodSync(file, 0o644); // git writes it read-only
  fs.writeFileSync(file, d);
}

export function forgeCommitGraph(repo, gitC, { commit, under }) {
  rewriteGraph(repo, gitC, (d, index, entry) => {
    const c = index(commit);
    const u = index(under);
    d.writeUInt32BE(d.readUInt32BE(entry(u) + 20), entry(c) + 20); // commit's first parent := under's first parent
    d.writeUInt32BE(NONE, entry(c) + 24);
    d.writeUInt32BE(c, entry(u) + 20); // under's first parent := commit
  });
}

/**
 * forgeFirstParent(repo, gitC, { commit, parent }) (#442): git reads `commit`'s one parent as `parent`, whatever the
 * object says, as `git rev-list --parents` and `git diff-tree <commit>` see it. No cycle when `parent` is not a
 * descendant of `commit`.
 */
export function forgeFirstParent(repo, gitC, { commit, parent }) {
  rewriteGraph(repo, gitC, (d, index, entry) => {
    const c = index(commit);
    d.writeUInt32BE(index(parent), entry(c) + 20);
    d.writeUInt32BE(NONE, entry(c) + 24);
  });
}
