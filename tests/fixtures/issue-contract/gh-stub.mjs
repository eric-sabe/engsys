#!/usr/bin/env node
// gh-stub.mjs — a `gh` stand-in for issue-contract tests (no network). Put a `gh` wrapper that execs this on PATH.
//
//   IC_STUB  path of a JSON fixture:
//            { "graphql": { "issue": <data.repository.issue>, "comments:first": <comments connection>,
//                           "comments:<cursor>": <comments connection> },
//              "rest": { "/user": { "status": 200, "json": {...} }, "/orgs/o/teams/t": {...}, ... } }
//            A graphql value of { "__status": 502 } fails like gh does (stderr, exit 1, no stdout); a value of
//            { "__errors": ["..."] } answers 200 with a GraphQL `errors` array.
//   IC_LOG   every invocation's argv is appended as one JSON line.
import fs from 'node:fs';

const argv = process.argv.slice(2);
if (process.env.IC_LOG) fs.appendFileSync(process.env.IC_LOG, `${JSON.stringify(argv)}\n`);
const fx = JSON.parse(fs.readFileSync(process.env.IC_STUB, 'utf8'));

// Synchronous writes: process.stdout.write to a pipe is async, and process.exit would truncate it.
function out(s) {
  const buf = Buffer.from(s);
  for (let off = 0; off < buf.length;) {
    try { off += fs.writeSync(1, buf, off); } catch (e) { if (e.code !== 'EAGAIN') throw e; }
  }
}
function fail(msg, code = 1) { fs.writeSync(2, `${msg}\n`); process.exit(code); }

if (argv[0] === 'api' && argv[1] === 'graphql') {
  const vars = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '-f' || argv[i] === '-F') {
      const kv = argv[++i];
      const eq = kv.indexOf('=');
      vars[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else fail(`gh-stub: unexpected graphql argument ${argv[i]}`, 2);
  }
  const key = /comments\(first:/.test(vars.query ?? '') ? `comments:${vars.after ?? 'first'}` : 'issue';
  const v = fx.graphql?.[key];
  if (v === undefined) fail(`gh-stub: no graphql fixture for ${key}`);
  if (v && v.__status) fail(`gh: HTTP ${v.__status}: Bad Gateway (https://api.github.com/graphql)`);
  if (v && v.__errors) { out(JSON.stringify({ data: null, errors: v.__errors.map((message) => ({ message })) })); process.exit(0); }
  const data = { repository: { issue: key === 'issue' ? v : { comments: v } } };
  out(JSON.stringify({ data }));
  process.exit(0);
}

if (argv[0] === 'api' && argv[1] === '-i') {
  const p = argv[argv.length - 1];
  const r = fx.rest?.[p] ?? { status: 404, json: { message: 'Not Found' } };
  out(`HTTP/2.0 ${r.status} X\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(r.json ?? {})}`);
  process.exit(r.status >= 400 ? 1 : 0);
}

fail(`gh-stub: unsupported invocation: ${JSON.stringify(argv)}`, 2);
