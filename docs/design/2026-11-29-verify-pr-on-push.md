# Run `/verify-pr` on Every Push to a Maintainer's PR

Date: 2026-11-29
Scope: `.github/workflows/qwen-triage.yml` (trigger surface, `authorize`, `verify`, `publish-verify`), `.github/actionlint.yaml`, `.github/workflows/.size-baseline`, `scripts/tests/qwen-triage-workflow.test.js`, `.github/scripts/qwen-triage-workflow.test.mjs`, `scripts/tests/qwen-runner-checkout-workflow.test.js`, this design.

## Problem

`/verify-pr` executes the PR's code and reports what actually happened. It ran only when someone asked: an `@qwen-code /verify` comment, or a `/triage` comment on a PR that piggybacks the lane. A maintainer who pushed a fix had to ask again, and the report on the PR described a head that no longer existed.

The workflow said why it was not automatic, and the reason was **agent budget, not capacity**: a round is up to 260 minutes of model time (120 when this lane was designed; the calculus is unchanged), and every `synchronize` would spend one, including the ones that fix a typo.

Two things changed that calculus:

- A dedicated verify pool exists — `ecs-verify-pr`, 60 runners across hz14/hz15/hz16 — so a round no longer competes with triage, tmux or review for a slot.
- The audience can be narrowed instead of the budget. A round on a **write-permission author's** PR is the same trust decision a maintainer already makes when sponsoring `/verify`; a round on an external contributor's PR is not, and stays sponsored.

## Decision

Open an automatic verify lane on `pull_request_target` `opened`, `synchronize`, `reopened` and `ready_for_review`, gated on the **PR author** holding write permission, and run it on the dedicated pool.

The gate is the author (plus, on a personal fork head, the event sender): this lane executes the author's code. On a same-repo head the pusher must already hold write, so the author check is the binding one — and it still covers a permission revoked after the PR opened, and bot authors that cannot push at all. On a personal fork head, fork-write does not imply repository-write, so condition 5 also checks the event sender and `authorize` snapshots `verify_head_oid` to the event head SHA; if the fork head moves while queued, `verify` keeps the supersede policy intact by running that round under the `external` control set (pre-execution risk screen plus pre- and post-run workspace wipes) instead of executing an unapproved commit as trusted.

### What does not change

- **Triage keeps its original surface.** `opened` and `ready_for_review` only. A push must not re-run the static pass. `should_run` continues to carry the triage decision; the verify lane reads `verify_lane`, which `authorize` emits separately.
- **The manual `/verify` path is untouched**, including its sponsorship model: a write commenter may sponsor a non-write author's code, which selects the `external` control set (pinned head OID, pre-execution risk screen, pre- and post-run workspace wipes).
- **`publish-verify` stays on `ubuntu-latest`.** It holds `CI_BOT_PAT` and the OSS key pair and must not share a machine class with the code it reports.
- **Execution-time re-authorization stays.** The `verify` job re-checks the author's write permission after it starts, so a revocation while the round queued still refuses the run. For automatic fork rounds (`AUTOMATIC_FORK_ROUND=true`), it also re-verifies via `pulls/{N}` that the live head repository is still `QwenLM/qwen-code` or an author-owned personal `User` fork (failing the step on an unreadable or malformed response, skipping cleanly if the fork was deleted or transferred) and compares the live `headRefOid` against `verify_head_oid` from `authorize`, downgrading `effective_trust` to `external` (risk screen + pre/post workspace wipes) if the head moved or `verify_head_oid` is unset.

### Lane conditions

`authorize` emits `verify_lane=true` and `verify_trust=trusted` only when all of these hold:

1. the action is one of the four above;
2. `vars.QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`;
3. the PR is not a draft;
4. the head repository is either `QwenLM/qwen-code` or a personal `User` fork owned by the PR author (`head.repo.owner.type == 'User'`, case-insensitive `head.repo.owner.login == pull_request.user.login`, and `head.repo.full_name` prefixed by `<owner>/`; organization forks, third-party forks, and deleted forks are rejected);
5. the author's collaborator permission is `admin`, `maintain` or `write` — and for a personal fork PR, the event sender (`github.event.sender.login`) must also be resolvable and hold `admin`, `maintain` or `write` (checked via API whenever the sender differs from the author, preventing a non-write collaborator on a maintainer's fork from triggering automatic verification on push);
6. the PR is not docs/assets-only. `.qwen/`, `.github/workflows/` and `scripts/` stay exempt because they are executable instructions, and `previous_filename` counts, so renaming a code or workflow file to `.md` still opens the lane.

Condition 6 is decided twice from the same path and extension rules: in `authorize`, before the verify container and the `ubuntu-latest` publisher are spawned, and again in `verify`'s `Resolve PR` step, which reports `n/a` for a manual `/verify` on such a PR. Both read `pulls/{N}/files` with `--paginate`. The `authorize` read is bounded by its own 30s timeout (`DOCS_PRESCREEN_TIMEOUT`), well under that job's 5-minute cap, and any API error, timeout, empty listing or GitHub's 3,000-file cap **fails open** to `verify_lane=true`, so an incomplete listing never decides.

Every failure closes **the lane**, never triage: an unreadable permission or an unresolvable author or sender must not take the static pass down with it, and must never let code execute unclassified. No trust level is emitted on a denial.

The fork precheck (`precheck-pr`) runs on `opened`/`ready_for_review` for all fork PRs (serving automatic triage and verifying maintainer write access), and on `synchronize`/`reopened` **only** when `vars.QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`, the PR is non-draft, the head is an author-owned personal `User` fork, and `author_association` is one of `OWNER`, `MEMBER`, or `COLLABORATOR`. That association check is purely a zero-cost pre-filter so external contributors' pushes still skip `precheck-pr` and `authorize` completely; it is never used for authorization or ECS runner routing. On `synchronize`/`reopened`, `authorize` admits a fork PR only when `needs.precheck-pr.outputs.verified_write_permission == 'true'` (API-verified by `precheck-pr`, keeping `authorize` on `ecs-qwen` without spending hosted runners on read-only collaborators). On `qwen-verify-cancel-on-close.yml`, Source 1 scans `pull_request_target` verify runs pinned by exact `display_title` whenever `SOURCE1_ELIGIBLE` is true (same-repo PRs and `OWNER`/`MEMBER`/`COLLABORATOR` author-owned personal `User` forks), cancelling queued automatic fork rounds on close/merge while keeping external contributor and non-personal forks off Source 1's four paginated run listings.

### Supersede policy

Same as `qwen-code-pr-review.yml`'s: the per-PR concurrency group keeps `cancel-in-progress: false`, so a push queues behind the in-flight round instead of discarding a report that may be minutes from posting. A group holds one running plus one pending job and a newer pending replaces the older one, so a burst of pushes leaves exactly one queued round.

**"Newer" means newer to the group, not newer as a push.** Every push runs its own `authorize` job, so verify jobs enter the group in authorize-completion order. With A running and pushes B then C, C's authorize can finish first and queue first; B's then finishes and replaces the pending C. B gets the runner while the live head is already C.

An earlier revision of this PR skipped a round whose event head was stale, on the theory that "a newer round owns that head". Under the ordering above that is false — C's round was the one replaced — and the newest head ended up with **no round at all**, leaving only A's report on the PR.

So an automatic round targets the **live head**, not its event head. `Resolve PR and snapshot metadata` snapshots `headRefOid` live, the checkout takes `refs/pull/N/merge`, the pin step checks the checkout against that snapshot, and the author's write is re-checked against the same live state. Whichever round reaches a runner verifies what is on the PR now, so queue order cannot lose a head. Accepted cost: a superseded round can verify the newest head redundantly with a later round.

### Report noise

Each round keeps its own comment (the existing per-run marker discipline), so an active PR accumulates one report per round — the same shape `/review` produces.

`publish-verify` stays silent for an automatic round in exactly two situations — and **both** run after the bot-identity + run-marker ownership lookup and require `OWN_LOOKUP_OK = true`, `OWN_RUNNING != true`, and `FLAKE_VERDICT != flaky`:

1. **Nothing to verify, and the job succeeded** — result `success` _and_ verdict `skipped` or `n/a` (draft, conflicts, docs-only, uncomputed merge ref, an author who no longer holds write). The `success` conjunct is load-bearing: a docs-only round writes `verdict=n/a` and _then_ still runs the `always()` cleanup steps on the persistent pool. If one of those fails, the job is red while the verdict stays `n/a` — without the conjunct that real failure was silenced and the PR showed nothing.
2. **Superseded before it started** — result `cancelled` _and_ `needs.verify.outputs.head_oid` empty. A pending job replaced by a newer push runs no step; without this arm every push in a burst left an "incomplete — cancelled" notice on a PR where nothing failed.

Five properties make both silence rules safe, all surfaced by review:

- **Fallback-free output.** `head_oid` is `${{ steps.pr.outputs.head_oid }}` with no event fallback, so it is empty whenever the resolve step did not write it — under either behaviour GitHub might have for a queued-cancelled job's outputs. `pr_number` falls back to the event number, so it would read non-empty if outputs are evaluated, and the rule would never fire.
- **Key on `OWN_RUNNING`, not `OWN_ID` — and never before the lookup.** A runner force-killed after the cancellation timeout can leave an already-posted `running` comment while its job outputs never reach the API; similarly, a re-run whose prior attempt's publisher failed can leave a `running` comment even when this attempt finishes `success + n/a`. Checking `OWN_RUNNING` lets both fall through to the PATCH that finalizes that comment. Conversely, a re-run sharing the same `GITHUB_RUN_ID` whose prior attempt already published a terminal comment (such as a `flaky` failure warning, which has `verify-flaky` without `verify-substantive`) has `OWN_RUNNING != true`: keying on `OWN_ID` used to PATCH that prior comment with "cancelled", wiping out its verdict and `verify-flaky` marker. Keying on `OWN_RUNNING` leaves already-terminal comments untouched and exits silently.
- **Same selection order as the startup step: newest `running` first, then newest terminal.** When an earlier attempt's PATCH failed and fell back to POSTing a terminal comment, the PR holds `[old running, new terminal]` for the same run ID. A re-run's startup step selects and reuses the old `running` comment; taking a flat `last` in the publisher picked the newer terminal comment instead and left the `running` comment stranded across both silence and PATCH paths. Preferring this run's newest `running` comment (`($all | map(select(.running)) | last) // ($all | last)`) aligns both sides.
- **Confirmed absence only (`OWN_LOOKUP_OK`).** An empty `OWN_ID` / `OWN_RUNNING` is only an answer if the lookup answered. On a failed identity resolve or a failed listing nothing was found out, so neither the automatic silence nor the closed-PR guard may exit silently — both require `OWN_LOOKUP_OK = true`, preventing a stranded `running` comment on both open and closed PRs.
- **Flaky findings stay protected.** A plain notice (non-substantive, non-flaky) also clears `OWN_ID` when the prior comment carries `verify-flaky`, so even a non-silent re-run (manual `/verify` or mid-flight cancel) posts beside an earlier flaky warning rather than overwriting it. And a `flaky` verdict on the current attempt is never silenced by the automatic-round guard.

A requested `/verify` is never silenced by the automatic-round guard.

Silence must not swallow an infrastructure failure. An unreadable author permission at execution time therefore **fails the verify job** with no verdict, which routes to the existing infrastructure notice ("no report, see the run"). Exiting 0 with `verdict=skipped` — the previous behaviour — became invisible once (1) existed. The distinct case where the API _answered_ and the author has lost write stays a real skip.

### Runner routing

`runs-on: ['ecs-verify-pr']` — a single label, deliberately.

Those 60 runners carry **exactly one label**. The default `self-hosted`/`Linux`/`X64` set is not on them (verified through `gh api repos/QwenLM/qwen-code/actions/runners --paginate`), so the four-label form the other lanes use would match no runner and queue forever. The single-label form is also strictly more permissive: it matches any runner whose label set contains it, with or without the defaults.

The label is declared in `.github/actionlint.yaml`, which is what lets actionlint accept the literal.

### Cache compatibility

The `pnpm-store` and `verify-maven-repo` producers stay on `ecs-qwen`, and `tmux-testing` stays with them. `verify` moves alone.

That is safe because the pool label is **not** an input to a cache entry's version. `actions/toolkit`, `packages/cache/src/internal/cacheUtils.ts`:

```
getCacheVersion(paths, compressionMethod, enableCrossOsArchive)
  = sha256(paths | compressionMethod | [windows-only] | versionSalt)
```

`compressionMethod` is `zstd` when that binary is on PATH and `gzip` otherwise — a property of the **image**, and both sides run `node:22-bookworm`. `paths` is the literal `runner.temp` path, resolved inside the container on both sides. `versionSalt` is a constant of the pinned action revision, and both sides pin the same SHA. The shape that genuinely misses is a side leaving the container (host path, host compressor), and that stays pinned.

The meta-test that previously pinned producer/consumer `runs-on` equality now pins this invariant instead: container image on both sides, the exact routing of each consumer, and the shared action SHA. The key/path equality test is unchanged.

## Verification

- `scripts/tests/qwen-triage-workflow.test.js`: **231 passed, 11 skipped**. Seven arms cover the trigger surface, the two-shape authorization and its concurrency group, PR-number threading, the gate matrix, live-head targeting, the publisher's silence rule, and an end-to-end chain.
- **End-to-end chain** (`chains authorize -> resolve -> publish with real output handoff`): the three real step scripts run in sequence, each consuming the previous stage's actual `GITHUB_OUTPUT` rather than a hand-written literal. It walks the P1 scenario (authorize opens the lane → the surviving round carries a stale event head → it runs and pins the live head → the published notice carries `<!-- qwen-triage:verify-head=<live> -->`), the permission-API failure (resolve exits non-zero with no verdict → the publisher posts the infrastructure notice), the confirmed loss of write (automatic silent, requested posts), and the never-started supersede. Reverting the workflow to `61de6c7c` kills it with `expected 'skip' to be 'run'`.
- The gate matrix, the live-head arm and the silence rule **execute the real step scripts** against a stubbed `gh`, not a re-statement of them. The gate matrix holds a write commenter and a read author in one scenario, which is what proves the two lanes gate on different principals.
- The live-head arm supplies a **stale event head in the environment** as well as the live head, so an implementation that consults an event head is killed even though production no longer sets one. It also carries the two permission arms: an unreadable permission must exit non-zero with no verdict, while a confirmed loss of write exits 0 as a real skip.
- **Whole-file revert arm**: restoring `qwen-triage.yml` from the base commit turns all seven arms red; restoring it from this PR's _first_ revision (`61de6c7c`) turns exactly the three review-fix arms red — `expected 'skip' to be 'run'` (the lost-head bug), `expected 'POST …' to be ''` (the stray cancelled notice) and the event-head pin. The file was restored byte-identically (`cmp`) each time.
- **Single-point mutation**: reverting only the permission arm to `exit 0` + `verdict=skipped` is killed by `expected +0 not to be +0`, so that arm witnesses the infra routing itself rather than riding on an earlier assertion in the same test.
- **Second- and third-round mutations**, each killed by its own assertion: dropping `VERIFY_RESULT=success` from rule (1) → `skipped: expected '' to contain 'POST'`; reverting the workflow to `565fa64b` or dropping `OWN_LOOKUP_OK` from the closed-PR guard → `closed auto=true {"STUB_FAIL_LIST":"1"}: expected '' to contain 'POST'`; keying silence on `-z "$OWN_ID"` instead of `$OWN_RUNNING != true` → `expected 'PATCH …' to be ''` (real attempt-1 flaky warning overwritten by attempt-2 queued cancel); dropping `OWN_FLAKY` protection in the substantive check → `expected 'PATCH …' to contain 'POST'`; dropping `FLAKE_VERDICT != flaky` → `expected '' to contain 'POST'`; moving `skipped`/`n/a` back ahead of the lookup → `skipped {"STUB_FAIL_LIST":"1"}: expected '' to contain 'POST'` (and a dedicated arm asserts an owned `running` comment is PATCH-finalized on `success + skipped/n/a`). Foreign `running` comments and confirmed-absent closed PRs serve as control arms.
- **Fourth-round mutations** (`[old running, new terminal]` selection order): reverting to `9e9cfc48` (flat `last`) is killed by `plain-notice/cancel-no-head: expected '' to contain 'PATCH'`; changing `map(select(.running)) | last` to `first` is killed by `expected 'PATCH …/555' to contain '/issues/comments/557'` (two `running` comments with a terminal comment between them must pick the newest `running`).
- `node scripts/lint.js --actionlint`: exit 0. `check-workflow-size.sh` and `check-ci-budget.mjs` both hold: no new jobs; the close-sweep timeout is raised **5 → 20 minutes** with its `.ci-budget` entry re-pinned to `1 20 0` (covering a sequential multi-run burst at ~100–140s per stuck/throttled run plus receipt finalization), and `.size-baseline` re-pinned to the measured file size.
- `scripts/tests/qwen-runner-checkout-workflow.test.js`: 26 passed. Its pool derivation now reads the label list from `.github/actionlint.yaml` instead of matching one pool's name, so `verify` stays covered after the move and a future pool joins automatically.
- `.github/scripts/qwen-triage-workflow.test.mjs`: **498 passed, 42 failed — byte-identical to the base commit's result on this machine** (the 42 are the flakiness-gate harnesses, which need GNU tools the macOS scripts lane lacks). Zero new failures. Two pins were re-derived there:
  - the cache-version pin, same invariant as the vitest one;
  - `retires author_can_write`, which asserted `perm.env.PR_AUTHOR === undefined` as a proxy for "automatic triage does not gate on the author". `PR_AUTHOR` is back for the verify lane, so the proxy is replaced by the invariant itself: inside the PR branch, both triage decisions are emitted **before** the first author lookup and nothing after it writes `should_run`. The executed counterpart asserts `should_run` stays true for a read author and for an unreadable permission.

### Cross-workflow surfaces checked

A `Qwen Triage` run on every push touches five consumers of this workflow's runs and comments. All five were read; the first four are unaffected, the fifth is the close-time cancel workflow added alongside this lane:

- `qwen-autofix.yml`'s `LOOP_OWNED_LANES` lists `Qwen Triage` and is used as an **exclusion** (`IN($looplanes[]) | not`), so the new runs are ignored by the loop's red/green accounting — they cannot hold it pending or wake it.
- The loop's trusted-feedback scan excludes comments by bot login. Verify reports are posted by `qwen-code-review-bot` (measured on that account's report comments on PR #18614), which is the `REVIEW_BOT` it filters on. Note the `<!-- qwen-triage:verify -->` marker does **not** match its `qwen-triage ` (space-terminated) pattern — the login filter is what does the work, so a change of publishing identity would turn every report into "trusted human feedback".
- `ci-flaky-rerun.mjs` targets `Qwen Code CI` only.
- `qwen-triage-finalize.yml` fires on a `workflow_run` list that does not include `Qwen Triage`.
- **`qwen-verify-cancel-on-close.yml`** (`pull_request_target: closed`, `actions: write`, and a finalize step running on the review bot's PAT) reads two things this workflow produces **and writes a third**: it replaces the round's `running` receipt whenever the round has **terminated** — cancelled by this sweep (which also cancels `publish-verify`), or already `completed` by other means (a hand cancel, a dead runner, an earlier sweep that died). It never touches a receipt whose round is still live, because that marker is Source 2's only attribution key. That finalize step is a third parser of the same header grammar. Source 1 matches the run's `display_title` against the whole `run-name` shape `Qwen Triage — PR/Issue #N`, so changing that template — including inserting a space after `#` — makes queued rounds invisible to the sweep. Source 2 reads the `verify-state=running` / `verify-run=` header lines of bot-owned comments, using the same "markers only before the first blank line" grammar as the publisher, so reordering that header disables comment-run cancellation. The publisher — and the close-time finalizer's replacement receipt in `qwen-verify-cancel-on-close.yml` (which stamps `incomplete:cancelled`) — terminate that header with a closed-enum `<!-- qwen-triage:verify-verdict=<status>:<reason> -->` line, always the last header line before the blank line and never present on a `running` receipt, so consumers route on the verdict instead of scraping the English headline. Its status set (`passed`, `passed_with_findings`, `failed`, `inconclusive`, `incomplete`), reason set (`merge_ready`, `findings`, `blocked`, `flaky`, `build_failed`, `cancelled`, `timeout`, `infra_error`, `skipped`, `unavailable`, `inconclusive`) and four deliberate reason collapses (`unavailable` covers both an agent-run failure and an artifact-download failure; `skipped` covers both `skipped` and the docs-only `n/a`; `cancelled` covers both a cancelled verification job and the close-time finalizer replacing a lingering running receipt after confirming the run is `completed`, including rounds that finished without publishing; `build_failed` covers build failures, non-`infra-error` `pnpm install` failures, and any unrecognized `PREPARE_FAILURE_PHASE`) are pinned in `scripts/tests/verify-publish-harness.js`; splitting any collapsed pair once consumers exist is a wire-format break. Its test feeds the body `Resolve PR` actually emits through the consumer's own filter, and pins the `run-name` composition, so both bindings fail loudly rather than silently.

Source 1 deliberately has no legacy fallback. `pull_requests[].number` or a matching `head_branch` cannot distinguish two PRs sharing one head: the array can contain both, or become empty after close. Unpinned pre-`run-name` rounds therefore finish naturally rather than risking cancellation of another PR's live round. The sweep and the finalizer report operational failures (listing/inspection, unconfirmed termination, unreadable receipts, live/restarted runs still blocking finalization, and failed PATCHes) with a non-zero step instead of a false green; ordinary non-verify/post-close skips, confirmed reopen, and rounds without a running receipt (never started or already finalized) are not failures. Attempted cancels whose termination is still unconfirmed at the end of Step 1's bounded poll are still handed off to `FINALIZE_IDS`: Step 2's own `run_now == completed` re-read closes out late-landing cancels while leaving genuinely live runs untouched. Finalize uses the **same `CI_BOT_PAT`** as Resolve PR and the publisher, and re-reads the live receipt header, the exact run status, and the PR's closed state immediately before each PATCH. Retry ladders are bounded, check `gh api`'s real exit code (never swallowing non-2xx error bodies on stdout), use a category-specific throttle backoff, and apply to reads and writes alike. The committed test suite executes both actual `run:` blocks with a stateful fake `gh`, explicit expected exit codes, per-run call traces, duplicate receipts, re-open sequences, client-error-then-completed outcomes, late-landing cancels, live re-runs, and inline/header control arms; offline adversarial mutation runs additionally verify every guard against single-point regressions.

Registration of that status comment is therefore **mandatory**, not best-effort: `Resolve PR` retries the POST/PATCH three times, requires it to succeed, and then requires a confirmed `OPEN` from a post-registration state re-read (the Dekker interlock with the sweep). A committed-but-failed POST is adopted rather than re-posted, because the publisher finalizes only the newest `running` comment for a run id. Three failed API calls, or an unreadable state, write **no verdict** and exit non-zero so `publish-verify` posts its infrastructure notice; only a _confirmed_ non-`OPEN` answer is a `verdict=skipped` decision. With no resolvable bot login there is nothing to adopt by, so the POST is not retried at all.

### Known limits

- `pull_request_target` resolves the workflow from the **base** branch, so this change cannot execute its own lane on its own PR. The first live round is post-merge; the pre-merge evidence is the executed step harnesses above.
- **A queued manual `/verify` can be displaced by a later push.** Both shapes share the per-PR group, and a newer pending job replaces the older one regardless of which was requested. The displaced request gets an "incomplete — cancelled" notice (it is not an automatic round, so it is not silenced) and must be re-commented. Giving explicit requests priority would need a second group, which would let two rounds share one workspace — not acceptable.
- **A push landing inside a round's own resolve→checkout window fails that round.** `Pin agent inputs from base` compares `HEAD^2` against the head the resolve step snapshotted and exits 1 on a mismatch, so the round posts the infrastructure notice rather than executing code nobody checked. That check is deliberate and stays. More rounds means more such windows, so a rapid push sequence can produce one spurious "infrastructure failure" notice; the following round verifies the newest head normally.
- The pool's provisioning is not finished: hz15 has 19 of 20 runner units without the egress proxy drop-in, and all three hosts lack the apt-mirror drop-in and the `.env` npm mirror lines on the new units. A round landing there still works — the Docker daemon has its own proxy config — but installs run against the upstream registry instead of the mirror. `QWEN_VERIFY_ON_PUSH_DISABLED=true` is the brake if that needs to wait.

## Affected files

- `.github/workflows/qwen-triage.yml` — trigger types, `precheck-pr` action scope, `authorize` lane decision, `verify` `if`/concurrency/routing/PR number/live-head targeting, the execution-time permission arm's infra routing, `publish-verify` PR number and the two silence rules.
- `.github/actionlint.yaml` — declare `ecs-verify-pr`.
- `.github/workflows/.size-baseline` — bump `qwen-triage.yml` for the added rationale.
- `scripts/tests/qwen-triage-workflow.test.js` — two routing pins re-derived, seven new arms including the end-to-end chain.
- `.github/scripts/qwen-triage-workflow.test.mjs` — the cache-version pin and the `author_can_write` retirement pin re-derived.
- `scripts/tests/qwen-runner-checkout-workflow.test.js` — pool derivation reads the declared labels.
- `docs/design/2026-11-29-verify-pr-on-push.md` + `.zh-CN.md` — this design.
