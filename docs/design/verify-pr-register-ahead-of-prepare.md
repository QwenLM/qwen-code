# verify-pr: register the watch round ahead of prepare (R17-2 liveness)

Language: English | [中文](verify-pr-register-ahead-of-prepare.zh-CN.md)

Tracking issue: #17371 (residual risks accepted by #17185's land-with-residual-risk
decision). This closes **R17-2**, the last open item in the issue's
"report integrity / local correctness / docs / liveness" tier. The core trust
boundary residual R17-1 was already closed by #17375 (root-aware containment +
hard-link alias check + sha256 content binding, witnessed by the
`R17-1 / R2-1 trust-boundary witnesses` suite); R16-1/R16-2/R16-4 and D17-1…3
were closed by #17440. R17-2 is a liveness/availability gap, not attacker-controlled.

## Problem statement and current state

The watch contract registers a round **after** prepare. The prompt
(`.qwen/skills/verify-pr/SKILL.md`) says "Run prepare first (trusted host
metadata), then register the round with `verify-pr-watch-state.mjs <n> --start
--head <headSha> --round <r> --artifact-dir <dir> --repo <owner>/<repo>`", where
`<dir>` is the artifact directory **prepare printed**. `parseArgs` enforces this
ordering: `--start` without `--artifact-dir` is a usage error
(`scripts/verify-pr-watch-state.mjs`, `if (out.start && !out.artifactDir)`).

The probe's cursor (`autofix-pr snapshot --gate`) advances when the head-move
event is **delivered** to the model — before prepare runs. So the sequence is:

1. cursor advances (head delivered);
2. prepare runs (host metadata, creates the artifact dir);
3. `--start` registers the head in flight;
4. battery;
5. `--complete` files the verdict.

A session **killed inside the prepare window** (after step 1, before step 3)
leaves the delivered head in **no state**: the cursor already advanced past it,
so no second event arrives, and no in-flight marker records that the head was
delivered. The head is silently dropped — even the next head move cannot recover
it, because `--start` for the new head sees no blocker and the dropped head
leaves no trace. This fails toward not-certifying (a head never gets a round),
which is the liveness gap R17-2 names.

## Proposed changes

Register the round **ahead of prepare**, so a kill in the prepare window leaves
a recoverable in-flight marker rather than a silent drop.

### watch-state helper (`scripts/verify-pr-watch-state.mjs`)

- `parseArgs`: drop the `--start requires --artifact-dir` usage error.
  `--artifact-dir` becomes **optional on `--start`** (stored when given, `null`
  otherwise). The empty/valueless rejection stays. `--start --artifact-dir <dir>`
  remains accepted, so existing callers are unaffected.
- `completeRound`'s directory resolution is unchanged
  (`dir = artifactDir ?? ownFlight?.artifactDir ?? prior?.artifactDir ?? null` —
  the marker first, then an earlier verdict, then none), but the PR **adds
  `artifactDir: dir` to its return value** so the CLI can disclose a null one,
  and **adds a warning branch in `main()`** that fires when a non-inconclusive
  completion resolves to no directory (R1-3). `--complete --artifact-dir <dir>`
  records the dir prepare printed; an omitted dir falls back to the marker's
  (when the start carried one) or an earlier verdict's.
- HELP: the `--start` synopsis marks `--artifact-dir` optional and states that
  registration precedes prepare and the directory is recorded at `--complete`;
  the fallback paragraph names the full chain (marker → earlier verdict → none).

An in-flight entry with a `null` artifact directory is already a valid shape
(the legacy `inFlightHead` migration produces one), so dedup, deferral, release
and the resting-view guard are unchanged.

### Skill contract (`.qwen/skills/verify-pr/SKILL.md`)

**Current contract / migration note (later preflight):** the numbered commands
below preserve the original proposal and its then-current CLI progression. When
registration uses an explicit external/trusted `--state-root`, current recovery
repeats that identical root on every later start, completion/replay, release and
restart. Genuine older default trusted-clone/container invocations keep the same
omission instead of acquiring a new required option. A nonce-bearing stored
entry requires the exact matching `--registration-nonce`; an old bare prompt
must recover the exact start output or read only the matching live/verified
entry in that root and pass it explicitly, never infer it from current state.
Only a genuinely legacy entry with no `registrationNonce` may omit the option
for that same head/round/root. Comment approval still requires a legacy
in-flight entry to be released/restarted for a new nonce and fresh marker.
Successful withheld/no-publish rounds complete with no comment ID and retain
`commentId: null` rather than being released.

The watch prompt and the manual re-verification step both change to (historical
proposal):

1. **Register first**: `verify-pr-watch-state.mjs <n> --start --head <H> --round
<r> --repo <owner>/<repo>` (no `--artifact-dir` — prepare has not run yet).
2. **Prepare**: run the trusted prepare block; it creates and prints the
   artifact dir `<dir>`.
3. **Battery** in `<dir>`.
4. **Complete**: `verify-pr-watch-state.mjs <n> --complete --head <H> --round
<r> --verdict <word> [--artifact-dir <dir>] [--comment-id <id>] --repo
<owner>/<repo>` — the directory is recorded here (optional: a replayed
   completion omits it to inherit the recorded directory).

**Current-contract correction to the historical “never reads” clause below:**
container-only prepare retains that original no-registration-read behavior, and
local-trust does not take a registration lock. Coordinated comment-approved
preparation now does perform a read-only live-registration check: after the
final network responses it takes the state lock, rechecks the same explicit
root's head/round/nonce, and refuses stale identity before any authority write.
A transient retry therefore preserves, rather than bypasses, that registration.

New responsibility: because the marker now exists before prepare, a **prepare
failure after `--start`** is recovered according to the round's state. A
_transient_ failure (the round still runs) leaves the marker intact — prepare
never reads the watch state — so retry prepare against it and complete at the
original round, with no release (round 7); releasing first would leave the head
unregistered between the release and a restart, re-opening the silent drop if
the round is killed in that window. A round that _died_ is recovered by
`--release --head <H> --round <r> --repo <owner>/<repo>` **and then start the
head again** (`--start --head <H> --round <r> --repo <owner>/<repo>`) and retry
prepare. The restart keeps the same round number; its new registrationNonce is
the freshness boundary. `<r+1>` remains an explicit alternative for comment
approval, but it must be registered and marked at `<r+1>`. A release alone is not a recovery: `releaseRound` files only a
`releasedHeads` push-order hint — explicitly not a deferral, and printed by no
verb — so the head is left unregistered, and the probe cursor already advanced
past it, so no fire delivers it again (R1-1 round 2). The release must be paired
with the restart, exactly as the file's dead-round paragraph pairs them.
`--repo` is required on both once `--start` recorded it; every verb refuses an
omitted `--repo` against a recorded repo. Use `--release` + restart, **not**
`--complete inconclusive`: inconclusive is the only verdict that increments the
head's retry counter, and the counter's cap is the terminal not-covered state,
so two transient prepare failures would retire a head no round ever examined
(R1-5). The restarted round's number (`<r>`) becomes this round's number, and
`--complete` must repeat that value (R3-2). The recovery has a non-transient
terminal case: if prepare refuses because the head it names is not the head
this round registered — moved forward or force-pushed; prepare re-resolves
`headRefOid` from a live `gh pr view`, tests exact equality and states no
ordering — the registered head can never prepare: `--release` it (with the
marker's `--round`) and do **not** restart it (R9-1 round 10 extends this from
"moved past / newer" to any differing head, so a force-push back to an ancestor
reaches the branch too). In the watch prompt the live head is delivered by the
next fire (the gate cursor tracks the live head, `next.headSha = pr.headRefOid`),
or is already in the deferred list the release prints, which you then start —
the started head is its own round, and `--complete` repeats its head and round,
not the released head's (round 7); in the ordinary moved-head case no fire ran
between registration and prepare, so the live head was never deferred and the
next fire delivers it (R4-1 round 5 restores this two-branch form). In the manual
path there is no fire, so re-resolve the live head (`gh pr view … --json
headRefOid`) and `--start` it; the restarted round is now `<live>` at `<next>`,
and `--complete` repeats those values, not the original `<H>` and `<r>` (round
6). Do not `git checkout` the named head under the old marker, which would file
the named head's evidence under the delivered head's verdict (R1-1 round 3,
R4-1). The comparison also runs when prepare **succeeds** (maintainer P1,
round 14): prepare checks the tree against the live PR head, not the registered
one, so a force-push back to a head the tree already sits at prepares
successfully while the round registered a different head — the refusal-handler
comparison never fires, and completing would file the other head's evidence
under the registered head. Both flows therefore compare the `head` prepare
printed (the trusted snapshot's `headRefOid`) with the registered head before
the battery; a differing head is the moved-head case (release this round's
marker; run neither the battery nor `--complete`). The prepare paragraph's
wrong-HEAD checkout remedy keys off identity, not recency (R5-1 round 8): if this round registered a
head, the plain checkout is the remedy only when the named head **is** that
head; a head that differs (moved or force-pushed — prepare tests exact equality
and states no ordering) is the moved-head case (release this round's marker;
never check out the named head under it). A round that registered nothing (a
fresh `/verify-pr <n>`, which never calls `--start`) has no marker of its own:
it reads the state file's in-flight entry first and, while another round's
marker is live, lets that round answer rather than checking out under it. The
round-7 "newer than this round's registered head" framing was ill-defined for a
fresh round and missed force-push, and its else arm endorsed checking out the
named head under another round's live marker — `completeRound` matches the
marker by head and round alone, so the named head's evidence would be filed
under the registered head's verdict and `duplicateHead` would refuse to
re-examine it. Both moved-head release forms pass `--round <r>` (this round's
own marker), like the sibling recovery form.
The completion form's `--artifact-dir` is optional: a replayed completion omits
it to inherit the directory already recorded for the head rather than
overwriting it. The dead-marker bullet's `--round` is the
blocking marker's round, read from the state file's in-flight entry and passed
(reading the state is allowed; only hand-writing the JSON is forbidden): an
omitted `--round` skips the match, so a retried release would delete a newer
round's live marker for the same head; omit it only for a legacy marker that
records no round (R2-1 round 4). The contract states this explicitly. The
existing dead-round recovery (`--release` for a round that died after
`--start`) now also covers a round that died during prepare.

### Pins and witnesses

- `scripts/tests/qwen-triage-workflow.test.js`: the `--start` command pin drops
  `--artifact-dir`; the `--complete` command pin gains `--artifact-dir <dir>`;
  a **positional** pin asserts the registration sentence precedes the
  `Then run prepare` sentence in each section (watch `<headSha>`, manual `<H>`);
  the prepare-failure recovery pin asserts the full `--release` form carries
  `--repo` **and the restart clause** (`--start … --round <r>`; removing
  either reds it); the watch prompt's exit-3 dead-marker bullet is pinned to the
  full `--release … --repo` form (R2-1). Round 6 adds slice-scoped pins so a
  shared sentence's copy in one section is not an alibi for the other: the
  no-`--artifact-dir` invariant and the replay-omission clause are pinned on
  each section's own slice, the wrong-HEAD exception (R5-1) and the
  moved-head completion re-binding are pinned, and the general entry-path
  bullet is pinned to the prepare block (registration is a watch/re-verification
  procedure) with the boundary section qualifying that registration precedes
  prepare. Round 7 makes the wrong-HEAD remedy registration-aware (replacing the
  round-6 three-state form whose in-flight arm wedged on this round's own
  marker), pins the transient retry-without-release recovery in each section and
  the watch moved-head completion re-binding, and documents the mistyped-`--repo`
  reset. Round 8 refines the remedy to identity (the plain checkout only when the
  named head IS this round's registered head; a differing head is the moved-head
  case; a fresh round reads the state's in-flight entry and defers to a live
  marker), pins that wording so reverting to "newer than" reds it, and adds the
  reset's re-register step. Round 10 carries the identity criterion into the watch and manual
  moved-head branches themselves (the watch prompt reads only the gate JSON, so
  the prepare-paragraph rule alone never reached them): the branch now fires on
  any head differing from the registered one — forward or force-pushed — the
  delivered head is the "live head" (`<live>`), the per-section moved-head pins
  move with the rewording, the this-round recovery release forms pass `--round`
  (no longer optional), the reset notes it also drops deferred heads, and the
  registration-order pins guard the `--start` command's position, not just the
  heading. Round 11 adds the fresh-round dead-marker branch (recover a dead
  round's marker, then check out) and presence guards on the order pins so a
  placeholder-spelling change cannot make them vacuous; round 12 makes the
  prepare-named-head vs registered-head comparison explicit and gates the reset
  on no live round (no in-flight marker, not merely not mid-battery); round 13
  corrects the re-create guidance — re-creating a pre-register-ahead watch
  through the standard install does not work, because step 3 is blocked by the
  probe cursor as well as the claim and `--release` clears only the claim, so
  such a watch keeps the old order until manually migrated (a residual), and
  another session's live watch must not be deleted to make room. Round 14
  (maintainer P1) adds the post-prepare-success head comparison to both flows
  and pins it on each section's slice (the shared release-without-complete
  sentence is pinned per slice so one section's copy is not the other's alibi).
  These prose clauses are pinned in the text-pin suite.
- `scripts/tests/verify-pr-watch-state.test.js`: new witnesses driven through
  the **CLI** (`run(root, …)`, exercising the helper code this PR changes — the
  `parseArgs` requirement, `completeRound`'s return field, and `main`'s
  warning) — `--start` without `--artifact-dir` registers in flight with a
  `null` dir (restoring the requirement reds it); `--complete --artifact-dir
  <dir>` records it **and prints no warning**; `--start --artifact-dir <dir>`
  still works and a dir-less `--complete` inherits the marker's dir **with no
  warning** (backward compatibility); a replayed completion inherits the prior
  verdict's dir; a non-inconclusive `--complete` with no resolved dir prints the
  no-evidence-directory warning (dropping the warning's directory conjunct reds
  the no-warning assertions, R2-3); a start-before-prepare round with no
  `--complete` (a prepare kill) then `--release` **and a restart** through the
  CLI recovers the head (no silent drop). The directory-chain CLI witnesses also
  live here (not in the text-pin file): an explicit completion directory overrides
  a different start directory (reordering the resolution chain reds it); a
  replayed completion with an explicit dir overrides the prior verdict's dir
  (prior-arm precedence); and a completion files the live head with whatever
  directory it is given, then refuses a re-start — the certifies-falsely harm the
  checkout remedy is the only guard against (the helper carries no tree/evidence
  check by design). A round-14 witness covers the prepare-success head mismatch:
  registering a head then releasing it (the moved-head recovery, never
  completing) leaves it with no verdict, and completing it with another head's
  evidence directory is refused — the registered head receives no verdict.

## Key design decisions

- **Optional, not required, at `--complete`.** The directory feeds the verdict's
  artifact link, not certification. Keeping it optional preserves the
  inconclusive/replay fallback paths; the contract instructs passing it. Making
  it required would break a replayed completion that inherits the prior dir.
  Because the register-ahead marker carries no directory, a non-inconclusive
  completion that resolves to no directory **warns** on stderr that the verdict
  has no evidence directory (R1-3) — disclosing the lost link without breaking
  the fallback. The HELP states the real fallback chain the code implements:
  the in-flight marker's directory when the start carried one, else an earlier
  verdict's directory for the same head, else none.
- **Backward compatible.** `--start --artifact-dir` still accepted; the change
  only removes a requirement and reorders the contract.
- **Scoped dedup/defer/release/restart semantics.** PR #17550 itself did not
  change dedup/defer/release semantics (a `null` dir does not affect dedup or
  recovery). The later #17371 follow-up adds `recordDelivery` (gate
  pre-delivery into `deferredHeads`) and `restartRound` (`--restart`, atomic
  dead-round replacement under one lock that enforces the replaced entry's
  `registrationNonce` when present and allocates and prints a fresh
  `registrationNonce`).

## Files affected

- `scripts/verify-pr-watch-state.mjs` — `parseArgs` requirement removed; HELP
  real fallback; `completeRound` returns the resolved dir; a non-inconclusive
  null-dir completion warns; later #17371 follow-up adds `recordDelivery` (gate
  pre-delivery into `deferredHeads`) and `restartRound` (`--restart`, atomic
  dead-round replacement requiring a strictly higher `--round`, enforcing the
  replaced entry's `registrationNonce` when present, and allocating and
  printing a fresh `registrationNonce`).
- `scripts/verify-pr-watch-gate.mjs` — later #17371 follow-up adds
  `deliverGateOutput` + `resolveDeliveryRoot` (pre-records `resync` `headSha`
  from the script's main git worktree without cwd fallback before stdout
  emission, requires the resolved probe root to match the repository's main
  git worktree top before spawning the probe child with `cwd` aligned to it
  while resolving caller-supplied relative `--cli` paths against caller cwd,
  requires an absolute `--state-root`, and fails open on state
  lock/corrupt/repo errors) and `resetWatchCursor`
  (`--release --reset-cursor [--repo <owner>/<repo>]`, cursor-first unlink with
  `headSha` reporting and ownership/`autofix-pr`/repository-identity guards).
- `scripts/verify-capture.mjs` — opt-in `--allow-cwd-modules` fallback when
  `@xterm/headless` or `sharp` is absent next to the script (refuses `cwd`
  resolution by default so isolated `/trusted-scripts` copies never execute
  PR-controlled `node_modules`).
- `.qwen/skills/verify-pr/SKILL.md` — watch prompt + manual re-verification
  ordering; prepare-failure-after-start recovery; `--restart`, stop/migration
  `--release --reset-cursor`, and host-clone capture guidance.
- `scripts/tests/qwen-triage-workflow.test.js` — command/ordering pins.
- `scripts/tests/verify-pr-model-proxy.test.js` — `SKILL.md` shell-invocation
  pins for `--restart`, `--release --reset-cursor`, and host-clone
  `verify-capture.mjs`.
- `scripts/tests/verify-pr-watch-state.test.js` — registration-ahead and
  `recordDelivery` / `--restart` witnesses.
- `scripts/tests/verify-pr-watch-gate.test.js` — pre-delivery, default root,
  and `--release --reset-cursor` witnesses.
- `scripts/tests/verify-capture.test.js` — isolated-mount cwd module
  refusal and opt-in `--allow-cwd-modules` test.
- `docs/design/verify-pr-register-ahead-of-prepare.md` + `.zh-CN.md` — this doc
  (`docs/design/verify-pr-watch.md` + `.zh-CN.md` synced alongside).

## Scope boundaries

- PR #17185 introduced `scripts/verify-pr-watch-state.mjs` and its watch-state
  dedup/defer/release semantics; PR #17550 added the registration-ahead-of-prepare
  ordering and `--start` argument relaxation while leaving watch-gate
  ownership/cursor and atomic restart unchanged. The follow-up recorded below
  extends `verify-pr-watch-gate.mjs` and `verify-pr-watch-state.mjs`
  specifically to address the three #17371 watch liveness residuals (and
  `verify-capture.mjs`'s opt-in cwd dependency resolution).
- Trust-boundary checks (R17-1, closed by #17375) and the remaining
  below-Critical deferred items (D17-4…14, R5-2, round-7/8 deferred) stay
  out of scope here.

## Open questions

- None blocking. The liveness gain is observability/recoverability: a head
  delivered then killed in prepare now leaves an in-flight marker an operator
  or the next head move can recover, instead of vanishing. The three residuals
  formerly tracked in #17371 are addressed as follows (residual 1 is narrowed
  rather than completely closed):
  1. `scripts/verify-pr-watch-gate.mjs` (`deliverGateOutput` + `resolveDeliveryRoot`
     → `recordDelivery` in `scripts/verify-pr-watch-state.mjs`) proves the
     resolved root is the repository's **main** git worktree top (realpath
     match against the first `git worktree list --porcelain` entry) before
     spawning the probe child — refusing with exit 2 and never spawning inside
     caller `cwd` when the default copy has no git worktree root (e.g.
     `/trusted-scripts`) or when an explicit `--state-root` is non-git, a
     worktree subdirectory, or a linked worktree — aligns the probe child's
     `cwd` to that resolved main worktree (so cursor, claim, and state share the
     same tree, while resolving caller-supplied relative `--cli` paths against
     caller `cwd` so pinning child `cwd` does not shift their base), and
     pre-records a delivered `resync` `headSha` into `deferredHeads` before
     writing stdout to wake the model (`startRound` promotes that entry at its
     preserved `seq`). Because the probe writes its gate cursor before exiting
     to `deliverGateOutput`, this **narrows** the silent-drop window to the
     probe-cursor-write → pre-record hop rather than closing it outright (full
     closure requires writing the marker before the cursor advances). By design,
     `deliverGateOutput` itself stays **fail-open** so a transient state failure
     never suppresses an already-consumed cursor event: when the state lock is
     held, on a `repo` mismatch, or on a corrupt state file, it logs a warning
     on stderr and still emits the event unrecorded.
  2. `scripts/verify-pr-watch-gate.mjs --release --reset-cursor [--repo <owner>/<repo>]`
     (`resetWatchCursor`) reads and reports the probe cursor's last `headSha`,
     unlinks `autofix-pr-<n>-gate.json` **before** removing the `verify-pr`
     ownership claim (so a failed unlink preserves ownership for retry), and
     refuses with exit 3 whenever `autofix-pr-<n>-state.json` exists — pointing
     the caller at plain `--release` to drop only `verify-pr`'s claim while
     preserving the shared cursor for `autofix-pr` — when the cursor's
     `owner/repo` or recorded watch-state `repo` disagrees with `--repo` or
     recorded state, when repository identity cannot be verified (cursor names a
     repo with no `--repo` or readable watch-state repo, or watch state is
     unreadable with no `--repo` while a cursor is present; pointing to
     `--repo <owner>/<repo>` or plain `--release` and leaving both cursor and
     claim intact), or when the cursor lacks a `verify-pr` claim, enabling
     clean stop teardown and in-place migration of existing `verify-pr` watches
     without allowing cross-consumer or cross-repository cursor removal. All
     gate verbs (`--check`/`--claim`/`--release`/`--release --reset-cursor`, the
     probe spawn `cwd`, and pre-delivery) resolve their default root from
     `SCRIPT_CLONE`'s main git worktree rather than `process.cwd()` (requiring an
     absolute `--state-root`; exiting 2 outside a git worktree on `--check` and
     `--release` while continuing to accept any explicit directory for them, and
     exiting 2 on any probe tick whose root is not the main git worktree top).
  3. `scripts/verify-pr-watch-state.mjs --restart --head <oid> [--from-round <r>] --round <r+1> [--registration-nonce <nonce>]`
     (`restartRound`) atomically replaces a dead round's in-flight marker under
     one state lock, requires the matching `--registration-nonce` whenever the
     replaced marker carries one (allowing omission only for legacy no-nonce
     markers), allocates and prints a fresh `registrationNonce` (so any
     comment-backed retry still needs a fresh marked approval carrying that new
     value), preserves other deferred heads (including a force-pushed-back head
     redelivered at its preserved lower `seq` while the restarted round was in
     flight) and other `retiredSeqs` tombstones, and rejects any
     `--round <= entry.round` (while still upgrading legacy `round: null`
     markers), eliminating the unregistered window between `--release` and
     `--start`. (`--release` followed by `--start --round <r>` or `<r+1>`
     remains supported, and a watch only wakes on head moves, so a killed round
     on the _last_ head still awaits a new move or a manual `--restart` /
     `--release` + `--start`.)
