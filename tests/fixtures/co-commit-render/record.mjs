#!/usr/bin/env node
// record.mjs — render PR bodies through GitHub once and keep the HTML as test fixtures (#422).
//
// The co-commit check reads GitHub's rendering of a PR body, so its tests need that rendering for every body they pass.
// This calls the same endpoint start-gate.mjs uses, once per body not yet recorded:
//
//   gh api -X POST markdown --input -     with {"text": <body>, "mode": "gfm", "context": "eric-sabe/engsys"}
//
// Usage: node tests/fixtures/co-commit-render/record.mjs <bodies.jsonl>...
//   Each input line is a JSON string, one body. contract-check.test.mjs writes the bodies it has no rendering for to
//   the file named by CO_COMMIT_RENDER_MISSES. Every new rendering is merged into renders.json beside this file;
//   recorded ones are kept as they are. Synthetic bodies only: never record a real PR's text here.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const FILE = new URL('./renders.json', import.meta.url);
const store = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : { renders: {} };
let added = 0;
for (const f of process.argv.slice(2)) {
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const md = JSON.parse(line);
    if (Object.prototype.hasOwnProperty.call(store.renders, md)) continue;
    store.renders[md] = execFileSync('gh', ['api', '-X', 'POST', 'markdown', '--input', '-'], { input: JSON.stringify({ text: md, mode: 'gfm', context: 'eric-sabe/engsys' }), encoding: 'utf8' });
    added += 1;
  }
}
const sorted = Object.fromEntries(Object.entries(store.renders).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
fs.writeFileSync(FILE, `${JSON.stringify({ ...store, renders: sorted }, null, 1)}\n`);
console.log(`record.mjs: ${added} new rendering(s), ${Object.keys(sorted).length} in all`);
