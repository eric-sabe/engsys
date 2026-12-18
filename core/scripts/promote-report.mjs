#!/usr/bin/env node
// promote-report.mjs — prints P1 (a promoted prototype) or P1b (a promoted `go` spike) from the concluded spec, for
// /promote keep (#491).
//
// Zero-dependency ESM, Node >= 20. Design: docs/specs/intent-gradient-universal-specs.md, Product § 8 (keep) and § 9 (P1,
// P1b). In the W6 walkthrough, and in a headless rerun of its step 11, /promote sessions went from the keep path into
// /spec without printing P1. This script prints it, and core/.claude-plugin/explore-relay.mjs shows it to the operator as
// a systemMessage, so it no longer depends on the session composing it.
//
//   node promote-report.mjs --repo-root <dir> docs/specs/<slug>.md --pr <p> --fired <TW-n,...|none> --path <rebuild|harden>
//
// It reads the spec's frontmatter: a tier P spec must be `status: concluded`, `outcome: promoted` (P1); a tier X spec
// must be `status: concluded`, `outcome: go` (P1b, whose #<p> is the spike's merged spec PR and whose branch is
// deletable 14 days after concluded_on). `branch` and `final_sha` come from it too. `--fired` lists the tripwires the
// session judged fired; `--path harden` is refused unless none fired. Nothing is written.
//
// Exit codes: 0 printed; 1 refused (the spec is not a promotable concluded spec, or the arguments disagree); 2 usage.

import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainEntry } from '../lib/is-main.mjs';
import { BRANCH_RE, SLUG_RE, inspectSpecLifecycle, parseSpecFrontmatter } from '../lib/spec-slice.mjs';
import { readSpecFile, slugOfSpecPath } from './land-spec.mjs';

export const EXIT = Object.freeze({ OK: 0, REFUSED: 1, USAGE: 2 });
export const TRIPWIRES = Object.freeze(['TW-1', 'TW-2', 'TW-3', 'TW-4', 'TW-5', 'TW-6']);
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const USAGE = `usage:
  promote-report.mjs --repo-root <dir> docs/specs/<slug>.md --pr <p> --fired <TW-n,...|none> --path <rebuild|harden>
      Prints P1 for a concluded, promoted prototype, or P1b for a concluded go spike, from the spec's frontmatter.
exit codes: 0 printed; 1 refused; 2 usage.
`;

/**
 * The P1 or P1b lines (Product § 9). `r` = { slug, fired: [TW-n], path: 'rebuild'|'harden', pr, branch, sha, deletable }:
 * `deletable` (YYYY-MM-DD) makes it P1b. explore-relay.mjs rebuilds the same text from parsed fields; its test pins the two.
 */
export function formatP1(r) {
  const rows = TRIPWIRES.map((tw) => `| ${tw} | ${r.fired.includes(tw) ? 'fires' : 'does not fire'} |`);
  const verdict = r.path === 'harden' ? 'Harden in place (0 tripwires)' : `Rebuild (${r.fired.length} tripwires fire)`;
  const code = r.deletable
    ? `Spike spec #${r.pr} is merged. Code: ${r.branch} @ ${r.sha.slice(0, 12)}, deletable after ${r.deletable}.`
    : `Brief PR #${r.pr}. Code: ${r.branch} @ ${r.sha.slice(0, 12)}, kept until the product spec ships.`;
  const next = r.deletable ? 'Next: Starting /spec...' : `Next: merge #${r.pr}. Starting /spec...`;
  return [`Promoted ${r.slug}.`, '| Tripwire | Status |', '| --- | --- |', ...rows, verdict, code, next].join('\n');
}

class ReportError extends Error {
  constructor(code, token, detail) { super(`${token}: ${detail}`); this.exitCode = code; this.token = token; this.detail = detail; }
}
const refuse = (token, detail) => new ReportError(EXIT.REFUSED, token, detail);

/** Parse `--fired`: `none`, or a comma list of distinct TW-1..TW-6. */
export function parseFired(value) {
  if (value === 'none') return [];
  const list = String(value ?? '').split(',').map((s) => s.trim());
  if (list.some((t) => !TRIPWIRES.includes(t)) || new Set(list).size !== list.length) throw new ReportError(EXIT.USAGE, 'invalid_fired', `--fired must be "none" or a comma list of distinct ${TRIPWIRES.join(', ')}`);
  return TRIPWIRES.filter((t) => list.includes(t));
}

export function report({ repoRoot, specPath, pr, fired, path: route }) {
  const slug = slugOfSpecPath(specPath);
  if (!slug || !SLUG_RE.test(slug)) throw new ReportError(EXIT.USAGE, 'invalid_spec_path', `${JSON.stringify(String(specPath).slice(0, 120))} must be docs/specs/<slug>.md`);
  if (!/^[1-9]\d{0,8}$/.test(String(pr ?? ''))) throw new ReportError(EXIT.USAGE, 'invalid_pr', '--pr must be a pull request number');
  if (!['rebuild', 'harden'].includes(route)) throw new ReportError(EXIT.USAGE, 'invalid_path', '--path must be rebuild or harden');
  const tws = parseFired(fired);
  if (route === 'harden' && tws.length) throw refuse('harden_with_tripwires', `harden in place needs zero tripwires; ${tws.join(', ')} fired`);
  if (route === 'rebuild' && tws.length === 0) throw refuse('rebuild_without_tripwires', 'no tripwire fired: say --path harden, or name what fired');
  let fm;
  try {
    fm = parseSpecFrontmatter(readSpecFile(path.resolve(repoRoot), `docs/specs/${slug}.md`).bytes.toString('utf8')).frontmatter;
  } catch (e) {
    throw refuse('spec_unreadable', e?.detail ?? e?.message ?? String(e));
  }
  if (fm.status !== 'concluded') throw refuse('not_concluded', `docs/specs/${slug}.md is status ${JSON.stringify(fm.status)}; promote keep concludes it first`);
  const spike = fm.tier === 'X';
  if (spike ? fm.outcome !== 'go' : !(fm.tier === 'P' && fm.outcome === 'promoted')) {
    throw refuse('not_promotable', `docs/specs/${slug}.md is tier ${JSON.stringify(fm.tier)} with outcome ${JSON.stringify(fm.outcome)}; P1 is for a promoted prototype, P1b for a go spike`);
  }
  const branch = String(fm.branch ?? '');
  if (!BRANCH_RE.test(branch) || !branch.endsWith(`/${slug}`) || !branch.startsWith(spike ? 'spike/' : 'proto/')) throw refuse('invalid_branch', `branch ${JSON.stringify(branch)} is not this spec's contained branch`);
  const sha = String(fm.final_sha ?? '');
  if (!SHA_RE.test(sha)) throw refuse('no_final_sha', `docs/specs/${slug}.md has no final_sha; land-spec stamps it`);
  let deletable = null;
  if (spike) {
    deletable = inspectSpecLifecycle(fm).branchDeletableAfter;
    if (!deletable || !DATE_RE.test(deletable)) throw refuse('no_concluded_on', `docs/specs/${slug}.md has no concluded_on to date the branch's retention from`);
  }
  return formatP1({ slug, fired: tws, path: route, pr: String(pr), branch, sha, deletable });
}

export async function main(argv, { out = process.stdout, err = process.stderr } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
      'repo-root': { type: 'string' }, pr: { type: 'string' }, fired: { type: 'string' }, path: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
  } catch (e) {
    err.write(`usage: ${String(e.message).slice(0, 200)}\n${USAGE}`);
    return EXIT.USAGE;
  }
  const { values, positionals } = parsed;
  if (values.help) { out.write(USAGE); return EXIT.OK; }
  if (positionals.length !== 1 || !values['repo-root'] || values.pr === undefined || values.fired === undefined || values.path === undefined) {
    err.write(`usage: a spec path, --repo-root, --pr, --fired and --path are required\n${USAGE}`);
    return EXIT.USAGE;
  }
  try {
    out.write(`${report({ repoRoot: values['repo-root'], specPath: positionals[0], pr: values.pr, fired: values.fired, path: values.path })}\n`);
    return EXIT.OK;
  } catch (e) {
    if (e instanceof ReportError) { err.write(`${e.token}: ${e.detail}\n`); return e.exitCode; }
    err.write(`unexpected_error: ${String(e?.message ?? e).slice(0, 300)}\n`);
    return EXIT.REFUSED;
  }
}

if (isMainEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
