# Worker Dispatch

How the conductor (this Claude session) delegates work to provider workers —
Codex, DeepSeek, Grok, Anthropic-as-worker — under the engsys worker contract.
Design and rationale: `docs/multi-provider-spec.md` in the engsys repo. This
doc is the operating procedure.

The division of labor is absolute: **workers produce diffs and reports;
the conductor owns diligence** — fresh base, package build, gates, commits,
PR creation, review dispatch, merge decision. A worker never pushes, commits,
or opens a PR, and a worker's own gate numbers are never the gate.

---

## The contract in one glance

```text
worker-package.mjs  →  tmp/worker-package/<run-id>/   (the envelope)
worker-run.mjs      →  spawns the provider, validates the protocol
exit 0  protocol complete + positive  (STATUS: IMPLEMENTED/COMPLETE, VERDICT: CLEAN)
exit 1  protocol complete + negative  (VERDICT: FINDINGS, STATUS: REFUSED/BLOCKED)
exit 2  did not run / protocol violated — NEVER read as findings, NEVER as a pass
```

Every worker's final message ends with a `RECEIPT:` line (echoing the package
hash and issue list) and a `VERDICT:`/`STATUS:` footer. worker-run validates
both; a missing or wrong receipt is exit 2 regardless of how good the
transcript looks. Exit 1 is a *successful communication* — findings to route,
or a refusal with premise evidence worth more than compliant wrong work.

## Dispatching an implement run

```bash
# from the main checkout (never from inside the worktree):
node .claude/scripts/worker-package.mjs --role implement --provider codex \
     --repo <owner/name> --worktree <path> --issues 244,250 \
     --hypothesis "the cause is X (unverified)" \
     --spec "docs/specs/foo.md#Section"
node .claude/scripts/worker-run.mjs --package <path>/tmp/worker-package/<run-id> \
     --expect-package-hash <EXPECT_PACKAGE_HASH>
```

The package lives in the worktree; worker-package prints both paths absolute in
its `Next:` line, so run that line as printed, from the main checkout.

`--repo` is required. Pass the repository you were started for, from your own
task context or the fleet config. Never read it from the worktree at call
time: a session can repoint the clone's `origin`. An `origin` that names
another repository is refused.

**Start gate first.** Before an implement run, run the start gate for every
issue in the package, from the main checkout:
`node .claude/scripts/start-gate.mjs <n> --repo <owner/name>` (stop on any
non-zero exit and relay its message). worker-package freezes the resolved
contract into the package. With `ENGSYS_ENFORCE_CONTRACT_CHECK=1` worker-run
reads only that frozen copy (no package contract: exit 2,
`issue_json_missing`); without enforcement a package that lacks it falls back
to the start gate's `tmp/issue-<n>.json` in the main checkout, and the result
is only reported.

**Keep the package hash yourself.** The package lives in the worktree, where
the worker can write. worker-package prints `EXPECT_PACKAGE_HASH=<64 hex>`;
keep that value in your own context (never re-read it from the package) and
pass it as `--expect-package-hash`. worker-run refuses a package whose hash
differs (exit 2), and an enforced implement run without the flag does not run.
Any write to a work package during a run is tampering (exit 2): delete that
package and build a new one; never re-run it.

**The base is the recorded default branch.** worker-package's `--base` defaults
to `refs/remotes/origin/<default>`, `<default>` being the `base.default_branch`
the start gate recorded for the package's issues; with no `--base` and no record
it refuses to build rather than assume `main`. The record is read only from the
main checkout's `tmp/`, never from the worktree, which a worker can write (#371).
The main checkout is worker-package's own working directory: run it from the
main checkout with `--worktree <path>`, as above. It refuses when that directory
is, or lies inside, `--worktree` (with no `--worktree` the worktree is that
directory, so that is refused too), when it is not a main checkout, and when
`--worktree` is not one of its registered worktrees. This holds against a worker
that rewrites its worktree's `.git` file to name another repository, or swaps it
for a standalone `.git` directory, so that a `tmp/` of its own holds the record.
It does not hold against a worker that can write the main checkout.

**Only this package is watched.** worker-run watches this package's files and
the files of the packages already under `tmp/worker-package/`; a new file a
worker drops into another, new `tmp/worker-package/<dir>/` is not reported. If it
is ever committed, the Phase 3 check (`start-gate.mjs --phase pr`) sees it in
the diff.

**Run worker-run from the engsys root**, the main checkout's `.claude/scripts/` in the
copy layout (`<engsys-root>/scripts/worker-run.mjs`), never from a path inside the
worker's worktree: it loads `contract-check.mjs` from the `lib/` beside it, and
under enforcement an implement run that cannot load it does not run (exit 2).

**The package hash covers the manifest too.** `EXPECT_PACKAGE_HASH` is over every
package file and every manifest field (role, issues, fix round, provider, base…),
so a package changed in any way after it was built is refused, and worker-run
re-checks `no_external` against the provider that actually runs.

**The boundary is the sandbox, and `.git` is outside it.** A worker that can
write the git common directory (hooks, objects, `refs/remotes/*`, the config) or
the conductor's own files defeats every check worker-run makes. "Writable roots
= the worktree" is not enough on its own, because the worktree holds `.git`: the
sandbox must keep `<worktree>/.git`, the gitdir it names and the common dir
read-only. Which sandbox a worker runs in (engsys#367; `providers.json` records
it from a built-in table that no config can change):

| Adapter | Sandbox |
|---|---|
| `codex` | its own (`--sandbox workspace-write`); worker-run does not wrap it |
| `grok` | its own (the subscription route is read-only; the API route has no tools) |
| `anthropic`, `deepseek` (the `claude` CLI) | worker-run's OS wrapper |
| `copilot` | worker-run's OS wrapper |
| `agy`, `antigravity` | worker-run's OS wrapper |

The OS wrapper is `sandbox-exec` with a generated profile on macOS. It runs the
whole adapter process, so the CLI and everything it starts are inside it. Writes
are allowed only to the worktree, a private per-run TMPDIR, the run's transcript
and final-message files (in `<package>/run-<random>/`, a directory of the run's
own, so no later run writes a path an earlier run's sandbox allowed), and `/dev/null`, `/dev/zero` and `/dev/fd`; never to a
path under the git dirs, and never to the worktree path itself: inside the
worktree everything can be created, renamed and removed, but the worktree
cannot be renamed away, and after worker-run moves it nothing can be put back at
its old path. The private TMPDIR's own path is denied the same way: everything
inside it stays writable, but the folder itself cannot be renamed, swapped,
removed or replaced with a symlink. The network stays open (the model APIs need it), but
not to loopback TCP or to a local unix socket other than mDNSResponder's (DNS): a
same-user server outside (tmux, an IDE bridge, a debugger port) would otherwise
act for the worker. The profile starts from `(allow default)`, so each macOS
service that can launch, register or persist something for the operator is
denied by name:

| Denied | Why |
|---|---|
| `user-preference-write` (cfprefsd) | writes the real `~/Library/Preferences`, a terminal profile's startup command among them |
| Apple events | drive another app |
| `launchservicesd`, `lsd.open`, `lsd.openurl` | `open`: start an app or URL handler outside the sandbox |
| `lsd.modifydb` | register an app or URL handler |
| `backgroundtaskmanagement` (both names), `sharedfilelistd` (both names) | add a login item or background task |
| `pasteboard.1`, Universal Clipboard | the next paste into a terminal runs what the worker put there |
| `dock.server` | the Dock |
| `windowserver.active` | synthetic key and mouse events, where the terminal is trusted for them |
| the Keychain: `SecurityServer`, the `securityd` services, `KeychainStasher`, `kcsharing`, `octagon`, `cloudkeychainproxy3`, `keychainsharingmessagingd`, and reads and writes under `~/Library/Keychains` | read the operator's items or add one |
| authorization: `authd`, `security.agent`, `security.authhost` | a dialog on the operator's screen, which could ask for their password |

Left open, each for a reason: `trustd` (TLS certificate checks); cfprefsd reads;
DNS; notifications; `launchctl` (a job submitted from inside does not run, and
launchd's agent directories are outside the write list); and every other system
service. A deny-by-default profile, with an allow list of the services the CLIs
use, is the stronger form. It needs a traced run of each real CLI with a login,
so it is a follow-up.

The harness CLI gets a private config home inside that TMPDIR, never the
operator's: `claude` runs with `CLAUDE_CONFIG_DIR=<tmp>/claude`, `copilot` with
`COPILOT_HOME=<tmp>/copilot`, `agy` with `HOME=<tmp>/home`. The operator's
`~/.claude`, `~/.claude.json`, `~/.copilot` and `~/.gemini` (and any
`CLAUDE_CONFIG_DIR` or `COPILOT_HOME` the environment names) are not writable: a
worker that could write them could plant a hook, an MCP server, a skill or a
memory file that runs as the operator, outside the sandbox, the next time that
CLI starts. Only the `claude` `.credentials.json` is copied into the private
home, when it exists; nothing else (no settings, hooks, MCP servers, skills or
memory).

**Each wrapped adapter logs in from the environment.** The Keychain is closed
inside the sandbox, so a login kept there does not reach the CLI. worker-run
refuses the run (exit 2) before it starts the CLI unless one of the adapter's
variables is set and not blank. The message names the variables, never a value.

| Adapter | Variable (any one) |
|---|---|
| `anthropic` | `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`; a copied `.credentials.json` counts too |
| `copilot` | `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, the order `copilot help environment` gives |
| `agy`, `antigravity` | `GEMINI_API_KEY` or `GOOGLE_API_KEY`; not `AGY_ADC_AUTH`, because Application Default Credentials read a credentials file outside the private home, and the sandbox opens no path for it |
| `deepseek` | none beyond its own `DEEPSEEK_API_KEY` |

The worker can read its login. An environment token, or a copied
`.credentials.json`, is visible to every tool subprocess the CLI starts, and the
network stays open, so a worker can send it anywhere. Give these adapters a
short-lived or narrowly scoped token where the CLI supports one: a fine-grained
GitHub token with only the "Copilot Requests" permission for `copilot`, a
`claude setup-token` OAuth token rather than a long-lived API key for
`anthropic`, and a Gemini API key restricted to the Gemini API for `agy`.

Linux: `bwrap` is not accepted as a wrapper yet, so on Linux these adapters
need `--allow-unsandboxed`. worker-run builds the bwrap arguments (its own pid,
IPC and session namespaces, a fresh `/proc`, the root read-only, the user's
runtime dir with its D-Bus socket hidden, the writable paths bound, the git dirs
read-only over them), and they are unit-tested. bwrap counts as a wrapper once a
real Linux run of `core/scripts/worker-run.test.sh` passes the escape rows that
run on macOS today (writes to `.git`, the gitdir, the common dir, a file outside
and each operator config path denied; a hard link of the common dir's config
denied; the operator config unchanged; a unix socket server outside unreachable;
every worker process ended with the run), plus a Linux row to add with that run:
a write through `/proc/<pid>/root` of a process outside the sandbox is denied.

On a host with no accepted wrapper (Linux, Windows) worker-run refuses those
adapters (exit 2, naming why) unless the run passes `--allow-unsandboxed`; such
a run prints `sandbox=unsandboxed`, warns on stderr and records it in the
dispatch log. The merge gate cannot tell the two apart, so a PR built by these
adapters gets no pre-push credit either way.

**worker-run checks the git layout on every adapter, wrapped or not.** Before
the run it records `<worktree>/.git` (type, inode, mode and content) and `git
rev-parse --git-dir --git-common-dir`; after the run, before it runs any git
again, it refuses the run (exit 2) if either changed (a `.git` rewritten to name
a gitdir the worker built). Every git call of worker-run's own runs with `-c
core.fsmonitor=false -c core.hooksPath=/dev/null` and the scrubbed git
environment (`lib/git-env.mjs`), so a worker that sets `core.fsmonitor` or
`core.hooksPath` gets no command run by them. The contract check worker-run
calls (`lib/contract-check.mjs`) runs its git calls the same way.

**worker-run writes nothing the worker can redirect.** It keeps its dispatch
log in the worktree's `tmp/`, which the worker can write, so it uses the log
only when `tmp/` is a real directory and the log, opened without following a
symlink or blocking on a FIFO, is a regular file with one link; otherwise that
run's row is not written. It writes `frame.txt` to a new file and renames it
into place, so a symlink or hard link left there is replaced, never written
through. It removes the private TMPDIR after every run, copied credentials and
all. It first renames the TMPDIR to a fresh name in its parent, which no sandbox
allows, so a process the worker left behind can no longer swap a folder there
for a symlink to one outside; then it undoes any immutable flag, mode or ACL the
worker set, following no symlink, and removes the whole renamed tree. A path it
cannot move or remove is named on stderr.

**A worker's worktree is never opened as a session.** Ignored files do not show
in the diff, yet a session or direnv opened there, or in a directory under it,
would load them. worker-run refuses a run (exit 2) that creates, changes or
removes an ignored file under any `.claude/` or `.agents/hooks/`, or named
`.envrc`, `CLAUDE.local.md`, `.mcp.json`, `.agents/hooks.json`,
`.github/copilot/settings.json` or `.gemini/settings.json`, at any depth and in
any letter case. Any other
ignored file stays the operator's to check before opening that worktree for
anything but review of the diff.

**The sandbox must also end every worker process.**
worker-run's own containment is best effort: it runs the adapter in its own
process group, gives that group a grace period (`ENGSYS_WORKER_GRACE_SEC`,
default 5 s) to empty once the adapter returns, then ends it and refuses the
run (exit 2) if anything was still running; it also ends the group when
worker-run is hung up, interrupted, terminated or killed. A process that leaves
the group on purpose (`setsid`, `setpgid`, a detached spawn, a double fork)
escapes the group:

- Under worker-run's sandbox (`anthropic`, `deepseek`, `copilot`, `agy`), the
  process is still in the sandbox, which lets it write by path only. worker-run
  signals no process it cannot tie to itself for certain. Instead, after the
  run, before any check reads them, it moves the worktree (`git worktree move`)
  to `<worktree>.run-<random>`, and the run's output directory (transcript and
  final message) to a fresh `<package>/run-<random>/`. The sandbox allows neither
  new path. `--out` gets a copy of the transcript after the move and must be
  outside the worktree and the package. A `--package` or `--out` under a path
  worker-run moved is refused, naming where it is now: the run that moved it
  may have left a process that can still write there (a package built inside
  the worktree moved with it; pass its new path). A file the
  process reached before the move (a descriptor or mapping it holds, or a hard
  link it made elsewhere) still names the same inode, so every regular file under
  the new paths is then replaced with an APFS clone (`cp -c`, the tree cloned
  whole and swapped in). Each old inode is left reachable only through what the
  stray holds, which nothing reads, and every file must end with one link.
  Clones share blocks, so this is cheap and sparse files stay sparse. Off APFS,
  worker-run refuses the run. On APFS, `cp -c` copies a file it cannot clone in
  full without a word: still a fresh inode, so the swap holds, but a sparse file
  then costs its full size. `cp` does not copy sockets, so a socket the worker
  left in the worktree is gone afterwards. The replacement also gives a new file to any
  process of the operator's that holds a file there open, which is low risk:
  nothing should hold a worker's worktree open. worker-run prints the new paths
  (its `Next:` line names the worktree), records them in the package's
  `worktree.json` (a later run of the same package follows it whenever git lists
  the recorded path as a worktree, whatever is at the old path), and every later
  check uses them; `git worktree list` shows the new path. The process can still
  read, and use the network, until it exits. It can no longer change anything
  worker-run or the conductor reads or commits, and writes it makes to the old
  paths land where nothing reads them. A wrapped run therefore needs a linked
  worktree; worker-run refuses a main checkout up front.
- **Never move a worker's worktree back to its original path, or create
  anything there.** The sandbox profile of a process that is still running names
  the original path, so it would regain write access to whatever is put there.
  worker-run and worker-package refuse a worktree path that has a moved
  `<path>.run-*` worktree beside it, whatever is there now. To reuse the path on
  purpose, remove the moved worktree first (`git worktree remove`).
- `codex` and `grok` run in their own sandbox, and such a process there is that
  sandbox's to end.
- A run with `--allow-unsandboxed` has no sandbox, and nothing stops such a
  process.

1. **Fresh base first.** `git fetch` and branch from the updated tip before
   building the package — a stale base produces a competent implementation of
   the wrong premise, and nothing looks wrong.
2. **Pre-audit the issue bodies** before dispatch. The package materializes
   them verbatim; a stale or wrong body poisons every downstream step.
3. Provider choice: `providers.json` routing — `implement_default` for
   well-specified work, `overflow` for mechanical bulk, the conductor's own
   personas (Isabelle) for `needs_judgment` issues. Escalate tier (Sol / Pro)
   via `--model` when the default failed once or the issue spans many modules.
4. After exit 0: **run `verify.md` yourself from scratch** — the worker's
   numbers are claims. After a wrapped run, verify and commit in the worktree
   path on worker-run's `Next:` line, read the transcript and final message at
   the paths it printed, and build the review package with that path as
   `--worktree` (worker-package refuses the old path and names the new one). The
   old path is gone, or holds only files a stray process recreated, which
   nothing reads: worker-run and worker-package accept a path only when it is a
   real directory (not a symlink) with a `.git`, which the sandbox never lets a
   worker create, and git lists it as a worktree. Existence alone never counts,
   so neither a repository a stray builds there nor one that encloses the path
   is taken for the worktree. Then commit per issue from the worker's per-issue
   file map, one commit per issue, each ending with the trailer:

   ```text
   Worker: <provider>/<model>
   ```

   The trailer is how the review chain later knows the author family; commit it
   faithfully.
5. Exit 2 twice from one provider: **change the channel, not the volume** —
   worker-run refuses the third dispatch itself. Route to the next provider or
   take the work back inline.

## Dispatching the objective review (the merge gate)

```bash
# from the main checkout (never from inside the worktree):
node .claude/scripts/worker-package.mjs --role review --provider <reviewer> \
     --repo <owner/name> --worktree <path> --issues 244,250
node .claude/scripts/worker-run.mjs --package <path>/tmp/worker-package/<run-id> \
     --expect-package-hash <EXPECT_PACKAGE_HASH>
```

1. **Determine the author family** from the phase's `Worker:` trailers (absent
   trailer = the conductor authored it = anthropic).
2. **Walk `review_fallback_chain` minus the author's family.** Exit 2 → log it
   loudly, next provider in the chain.
3. **Chain exhausted → stop and report.** Never degrade to the author's family
   silently. Conductor-Anthropic reviewing Anthropic-authored work requires
   explicit operator sign-off, recorded as a same-family exception in the PR.
4. `risk: high` phases (from the issues' engsys:issue-meta): **two** families
   must return CLEAN before merge.
5. A design-lens pass (`--brief <engsys-root>/workflows/briefs/review-design.md`)
   never substitutes for the correctness gate — both run on user-facing work.

## Fix rounds

When a review returns FINDINGS:

1. Write the findings to a file, severity-tagged with stable ids:
   `- [F1] Critical src/x.ts:42 — concrete failure scenario`.
2. Rebuild an implement package with `--findings <file>` (same or stronger
   tier; same provider unless it authored the defect pattern twice).
3. worker-run enforces the close of the loop: every `[Fn]` Critical/Warning
   must be `FINDING-ACK: Fn -> fixed | disputed | deferred — evidence` in the
   worker's final message, or the run is exit 2. Disputed ACKs come back to the
   conductor to adjudicate — do not silently re-dispatch.
4. Re-run the review after the fix round. FINDINGS → fix is not CLEAN.

## What the conductor never delegates

- Base freshness, issue pre-audit, package building
- Running `verify.md` as the gate
- Commits (with `Worker:` trailers), pushes, PR creation
- The merge decision and the review-chain walk
- Adjudicating disputed findings and same-family exceptions

## Failure playbook

| Symptom | Meaning | Action |
|---|---|---|
| exit 2, "NOT READY" | binary/auth/env missing | fix or next provider; `engsys verify` prints the doctor matrix |
| exit 2, no receipt / wrong hash | message didn't land as behavior | retry ONCE with a smaller package, then next provider |
| exit 2, tree drift on a read-only role | reviewer mutated the tree | reset to the frozen commit, delete the package, rebuild it with worker-package and dispatch the new one with its hash; never re-run the old package |
| exit 2, "left process(es) running after it finished" | something the worker started outlived the grace period | an honest CLI whose children are slow to stop: raise `ENGSYS_WORKER_GRACE_SEC`; otherwise treat it as tampering, reset the worktree, rebuild the package, and route to another provider if it repeats |
| exit 2, "changed a work package", "wrote the issue contract" or a package hash mismatch | the worker (or something it left running) wrote its envelope | delete the package, rebuild it with worker-package, dispatch the new one with its new `--expect-package-hash`; never re-run the old one |
| exit 2, alias trap (deepseek) | wrong model answered | fix the model id in providers config — do not accept the Flash run |
| exit 1, STATUS: REFUSED with evidence | the premise was wrong | fix the premise; this run saved a round, treat it as a win |
| repeated idle / timeout (anthropic lane) | channel failed open | fall back; never wait out a silent worker |
