// Tests for run-tests.mjs (engsys#233): worker count, per-suite TMPDIR, serial suites — run by `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticGit } from "../core/lib/git-env.mjs";
import { SUITES, cleanEnv, jobCount, parallelOrder, runSuites, suiteList } from "./run-tests.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = () => mkdtempSync(join(tmpdir(), "run-tests-test-"));
const quiet = { write: () => {} };

// The test files that no SUITES command names. A file counts as registered only when it is a whole
// whitespace-separated token of some command, so `foo.test.mjs` is not satisfied by `x/foo.test.mjs`.
function unregistered(files, suites) {
  const tokens = new Set(suites.flatMap(([cmd]) => cmd.split(/\s+/)));
  return files.filter((f) => !tokens.has(f));
}

test("CT-IG-10: every tracked *.test.mjs / *.test.sh is registered in SUITES (no exemption list)", () => {
  const files = hermeticGit(ROOT, ["ls-files", "-z", "--", "*.test.mjs", "*.test.sh"]).split("\0").filter(Boolean);
  assert.ok(files.length > 0, "git ls-files found no test files");
  for (const orphan of ["core/lib/harness-io.test.mjs", "core/lib/mm-config.test.mjs", "core/fleet/lib/plugin-list-from-files.test.mjs"]) {
    assert.ok(files.includes(orphan), `${orphan} is tracked`);
  }
  assert.deepEqual(unregistered(files, SUITES), [], "add one SUITES line per unregistered test file in scripts/run-tests.mjs");
});

test("CT-IG-10 control: an unregistered name in the file list fails the check and names the file", () => {
  const extra = "core/lib/not-registered-anywhere.test.mjs";
  const files = ["core/lib/spec-slice.test.mjs", "core/lib/harness-io.test.mjs", extra];
  assert.deepEqual(unregistered(files, SUITES), [extra]);
  assert.throws(() => assert.deepEqual(unregistered(files, SUITES), []), (e) => e.message.includes(extra));
  assert.deepEqual(unregistered(["lib/spec-slice.test.mjs"], SUITES), ["lib/spec-slice.test.mjs"], "a path suffix is not a match");
});

test("jobCount: min(cores - 1, 6), at least 1; ENGSYS_TEST_JOBS overrides; junk is refused", () => {
  assert.equal(jobCount({}, 12), 6);
  assert.equal(jobCount({}, 4), 3);
  assert.equal(jobCount({}, 1), 1);
  assert.equal(jobCount({ ENGSYS_TEST_JOBS: "" }, 4), 3);
  assert.equal(jobCount({ ENGSYS_TEST_JOBS: "1" }, 12), 1);
  assert.equal(jobCount({ ENGSYS_TEST_JOBS: "20" }, 2), 20);
  for (const bad of ["0", "-1", "2.5", "two", " 3"]) assert.throws(() => jobCount({ ENGSYS_TEST_JOBS: bad }, 4), /positive integer/, bad);
});

test("cleanEnv drops the fleet's variables, including ENGSYS_TEST_JOBS, and keeps the rest", () => {
  assert.deepEqual(cleanEnv({ PATH: "/bin", ENGSYS_TEST_JOBS: "3", FLEET_ID: "x", GH_TOKEN: "t", HOME: "/h" }), { PATH: "/bin", HOME: "/h" });
});

for (const jobs of [1, 4]) {
  test(`jobs=${jobs}: each suite gets its own TMPDIR, removed on pass, kept on failure; results keep list order`, async () => {
    const base = sandbox();
    const seen = sandbox();
    try {
      const suites = [
        { cmd: `echo "$TMPDIR" > "${seen}/a"; touch "$TMPDIR/junk"` },
        { cmd: `echo "$TMPDIR" > "${seen}/b"; touch "$TMPDIR/evidence"; exit 3` },
        { cmd: `echo "$TMPDIR" > "${seen}/c"; node -e 'process.stdout.write(require("os").tmpdir())' > "${seen}/c-node"` },
      ];
      const r = await runSuites(suites, { jobs, env: { PATH: process.env.PATH }, base, ...quiet });
      assert.deepEqual(r.map((x) => x.code), [0, 3, 0]);
      assert.deepEqual(r.map((x) => x.cmd), suites.map((s) => s.cmd));
      const dirs = ["a", "b", "c"].map((k) => readFileSync(join(seen, k), "utf8").trim());
      assert.equal(new Set(dirs).size, 3, "three distinct TMPDIRs");
      for (const d of dirs) assert.ok(d.startsWith(join(base, "engsys-test-")), d);
      assert.equal(readFileSync(join(seen, "c-node"), "utf8"), dirs[2], "node's os.tmpdir() follows it");
      assert.ok(!existsSync(dirs[0]) && !existsSync(dirs[2]), "passing suites' TMPDIRs are removed");
      assert.equal(r[1].tmp, dirs[1]);
      assert.ok(existsSync(join(dirs[1], "evidence")), "the failing suite's TMPDIR is kept, contents and all");
      assert.deepEqual(readdirSync(base), [dirs[1].slice(base.length + 1)]);
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(seen, { recursive: true, force: true });
    }
  });
}

test("parallel: output is buffered per suite and printed whole", async () => {
  const base = sandbox();
  try {
    let out = "";
    const suites = [1, 2, 3].map((n) => ({ cmd: `for i in 1 2 3; do echo s${n}-$i; sleep 0.05; done` }));
    await runSuites(suites, { jobs: 3, env: { PATH: process.env.PATH }, base, write: (s) => { out += s; } });
    for (const n of [1, 2, 3]) assert.match(out, new RegExp(`=== [^\\n]*s${n}[^\\n]*\\ns${n}-1\\ns${n}-2\\ns${n}-3\\n`), `suite ${n} printed as one block`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a serial suite runs alone, after the parallel ones", async () => {
  const base = sandbox();
  const log = sandbox();
  try {
    const span = (name, secs) => `echo "start ${name}" >> "${log}/log"; sleep ${secs}; echo "end ${name}" >> "${log}/log"`;
    const suites = [
      { cmd: span("p1", 0.3) },
      { cmd: span("s1", 0.1), serial: "test" },
      { cmd: span("p2", 0.3) },
      { cmd: span("s2", 0.1), serial: "test" },
    ];
    const r = await runSuites(suites, { jobs: 4, env: { PATH: process.env.PATH }, base, ...quiet });
    assert.ok(r.every((x) => x.code === 0));
    const lines = readFileSync(join(log, "log"), "utf8").trim().split("\n");
    assert.deepEqual(lines.slice(4), ["start s1", "end s1", "start s2", "end s2"], lines.join(" | "));
    assert.deepEqual(new Set(lines.slice(0, 2)), new Set(["start p1", "start p2"]), "the parallel ones overlap");
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(log, { recursive: true, force: true });
  }
});

test("the same command listed twice keeps a result per occurrence", async () => {
  const base = sandbox();
  const state = sandbox();
  try {
    const cmd = `if [ -e "${state}/ran" ]; then exit 0; else touch "${state}/ran"; exit 1; fi`;
    const r = await runSuites([{ cmd }, { cmd }], { jobs: 1, env: { PATH: process.env.PATH }, base, ...quiet });
    assert.deepEqual(r.map((x) => x.code), [1, 0]);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

// engsys#437: the suites that took over 60 s alone in CI (run 49645082927, macOS, 2 workers) are marked slow.
const SLOW_IN_CI = [
  "core/fleet/test/fleet.test.sh",
  "core/skills/merge-monster/scripts/mm-preflight.test.sh",
  "core/skills/merge-monster/scripts/monster-bus.test.sh",
  "lib/commands.test.mjs",
  "core/fleet/test/host-roles.test.sh",
  "core/skills/agent-sessions/scripts/fleet-supervisor.test.sh",
  "core/scripts/land-spec.test.mjs",
  "core/fleet/test/verify.test.sh",
  "core/templates/repo-gates/test/repo-gates.test.sh",
  "core/scripts/start-gate.test.mjs",
  "core/scripts/explore-checkpoint.test.mjs",
  "core/scripts/explore-start.test.mjs",
];

test("engsys#437: every suite that took over 60 s in CI is marked slow, with its seconds", () => {
  const unmarked = SLOW_IN_CI.filter((file) => {
    const entry = SUITES.find(([cmd]) => cmd.split(/\s+/).includes(file));
    assert.ok(entry, `${file} is in SUITES`);
    const slow = entry[1]?.slow;
    return !(typeof slow === "number" && slow > 60);
  });
  assert.deepEqual(unmarked, [], "each needs { slow: <its seconds alone in CI> }, a number over 60");
  const bad = SUITES.filter(([, opts]) => opts && "slow" in opts && !(Number.isFinite(opts.slow) && opts.slow > 0)).map(([cmd]) => cmd);
  assert.deepEqual(bad, [], "every slow mark is a positive number of seconds");
});

test("engsys#437: the real suite list starts fleet.test.sh, then mm-preflight.test.sh", () => {
  const order = parallelOrder(suiteList()).map((s) => s.cmd);
  assert.match(order[0], /core\/fleet\/test\/fleet\.test\.sh$/);
  assert.match(order[1], /core\/skills\/merge-monster\/scripts\/mm-preflight\.test\.sh$/);
  assert.deepEqual(suiteList(["mm-preflight"]).map((s) => s.slow), [351], "suiteList keeps the mark's seconds");
});

test("engsys#437: slow suites start before the others, the longest first", async () => {
  const base = sandbox();
  const log = sandbox();
  try {
    const span = (name, secs) => `echo "start ${name}" >> "${log}/log"; sleep ${secs}; echo "end ${name}" >> "${log}/log"`;
    // listed out of order on purpose: the scheduler, not the list, decides what starts first
    const suites = [
      { cmd: span("fast1", 0.05) },
      { cmd: span("slow10", 0.3), slow: 10 },
      { cmd: span("fast2", 0.05) },
      { cmd: span("slow50", 0.3), slow: 50 },
      { cmd: span("slow30", 0.3), slow: 30 },
    ];
    const r = await runSuites(suites, { jobs: 2, env: { PATH: process.env.PATH }, base, ...quiet });
    assert.ok(r.every((x) => x.code === 0));
    const starts = readFileSync(join(log, "log"), "utf8").trim().split("\n").filter((l) => l.startsWith("start ")).map((l) => l.slice(6));
    assert.deepEqual(new Set(starts.slice(0, 2)), new Set(["slow50", "slow30"]), `the two longest start first: ${starts.join(", ")}`);
    assert.equal(starts[2], "slow10", `then the next slow one: ${starts.join(", ")}`);
    assert.deepEqual(new Set(starts.slice(3)), new Set(["fast1", "fast2"]));
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(log, { recursive: true, force: true });
  }
});
