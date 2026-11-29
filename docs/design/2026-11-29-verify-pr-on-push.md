# Run `/verify-pr` on Every Push to a Maintainer's PR

Date: 2026-11-29
Scope: `.github/workflows/qwen-triage.yml` (trigger surface, `authorize`, `verify`, `publish-verify`), `.github/actionlint.yaml`, `.github/workflows/.size-baseline`, `scripts/tests/qwen-triage-workflow.test.js`, `.github/scripts/qwen-triage-workflow.test.mjs`, `scripts/tests/qwen-runner-checkout-workflow.test.js`, this design.

## Problem

`/verify-pr` executes the PR's code and reports what actually happened. It ran only when someone asked: an `@qwen-code /verify` comment, or a `/triage` comment on a PR that piggybacks the lane. A maintainer who pushed a fix had to ask again, and the report on the PR described a head that no longer existed.

The workflow said why it was not automatic, and the reason was **agent budget, not capacity**: a round is up to 120 minutes of model time, and every `synchronize` would spend one, including the ones that fix a typo.

Two things changed that calculus:

- A dedicated verify pool exists — `ecs-verify-pr`, 60 runners across hz14/hz15/hz16 — so a round no longer competes with triage, tmux or review for a slot.
- The audience can be narrowed instead of the budget. A round on a **write-permission author's** PR is the same trust decision a maintainer already makes when sponsoring `/verify`; a round on an external contributor's PR is not, and stays sponsored.

## Decision

Open an automatic verify lane on `pull_request_target` `opened`, `synchronize`, `reopened` and `ready_for_review`, gated on the **PR author** holding write permission, and run it on the dedicated pool.

The gate is the author, not the pusher and not a sponsor: this lane executes the author's code. On a same-repo head the pusher must already hold write, so the author check is the binding one — and it still covers a permission revoked after the PR opened, and bot authors that cannot push at all.

### What does not change

- **Triage keeps its original surface.** `opened` and `ready_for_review` only. A push must not re-run the static pass. `should_run` continues to carry the triage decision; the verify lane reads `verify_lane`, which `authorize` emits separately.
- **The manual `/verify` path is untouched**, including its sponsorship model: a write commenter may sponsor a non-write author's code, which selects the `external` control set (pinned head OID, pre-execution risk screen, pre- and post-run workspace wipes).
- **`publish-verify` stays on `ubuntu-latest`.** It holds `CI_BOT_PAT` and the OSS key pair and must not share a machine class with the code it reports.
- **Execution-time re-authorization stays.** The `verify` job re-checks the author's write permission after it starts, so a revocation while the round queued still refuses the run. The automatic lane inherits this unchanged.

### Lane conditions

`authorize` emits `verify_lane=true` and `verify_trust=trusted` only when all of these hold:

1. the action is one of the four above;
2. `vars.QWEN_VERIFY_ON_PUSH_DISABLED != 'true'`;
3. the PR is not a draft;
4. the head repository is `QwenLM/qwen-code`;
5. the author's collaborator permission is `admin`, `maintain` or `write`.

Every failure closes **the lane**, never triage: an unreadable permission or an unresolvable author must not take the static pass down with it, and must never let code execute unclassified. No trust level is emitted on a denial.

The fork precheck (`precheck-pr`) is scoped to `opened`/`ready_for_review`. The automatic lane never accepts a fork head, so an external push has no lane to screen; skipping the precheck there leaves `authorize`'s fork clause reading an empty decision, which denies, and the run skips without spending a screen on every external push.

### Supersede policy

Same as `qwen-code-pr-review.yml`'s: the per-PR concurrency group keeps `cancel-in-progress: false`, so a push queues behind the in-flight round instead of discarding a report that may be minutes from posting. A group holds one running plus one pending job and a newer pending replaces the older one, so a burst of pushes leaves exactly one queued round — the newest.

The queued round then compares `github.event.pull_request.head.sha` against the live head in `Resolve PR and snapshot metadata` and skips if it moved. This is a **freshness** guard, not a trust pin: it runs before the file list, the risk screen and the checkout, so a superseded round costs one API call. A trusted head may still move freely between the check and the checkout; the author's write permission is what authorizes it, and that is re-checked.

### Report noise

Each round keeps its own comment (the existing per-run marker discipline), so an active PR accumulates one report per round — the same shape `/review` produces.

What an automatic round must **not** do is leave a "not run" notice on every draft push, docs-only typo fix, conflict, or superseded head. `publish-verify` therefore exits silently when `AUTOMATIC_ROUND` is true and the verdict is `skipped` or `n/a`. A requested round still gets the reason, and an automatic round that **failed** or produced a real verdict still posts. None of the silenced outcomes wrote a live status comment (that is written only on `decision=run`), so silence cannot strand a "running" notice.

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

- `scripts/tests/qwen-triage-workflow.test.js`: **230 passed, 11 skipped**. Six new arms cover the trigger surface, the two-shape authorization and its concurrency group, PR-number threading, the gate matrix, the freshness guard and the publisher's silence rule.
- The gate matrix, the freshness guard and the silence rule **execute the real step scripts** against a stubbed `gh`, not a re-statement of them. The gate matrix holds a write commenter and a read author in one scenario, which is what proves the two lanes gate on different principals.
- **Whole-file revert arm**: restoring `qwen-triage.yml` from the base commit turns all six new arms red; the file was then restored byte-identically (`cmp`).
- **Single-point mutation**: disabling only the freshness guard (`if false`) is killed by `expected 'run' to be 'skip'` — the arm witnesses the guard itself, not just the stub's field list.
- `node scripts/lint.js --actionlint`: exit 0. `check-workflow-size.sh` and `check-ci-budget.mjs` both hold (no new jobs, no timeout change).
- `scripts/tests/qwen-runner-checkout-workflow.test.js`: 26 passed. Its pool derivation now reads the label list from `.github/actionlint.yaml` instead of matching one pool's name, so `verify` stays covered after the move and a future pool joins automatically.
- `.github/scripts/qwen-triage-workflow.test.mjs`: **498 passed, 42 failed — byte-identical to the base commit's result on this machine** (the 42 are the flakiness-gate harnesses, which need GNU tools the macOS scripts lane lacks). Zero new failures. Two pins were re-derived there:
  - the cache-version pin, same invariant as the vitest one;
  - `retires author_can_write`, which asserted `perm.env.PR_AUTHOR === undefined` as a proxy for "automatic triage does not gate on the author". `PR_AUTHOR` is back for the verify lane, so the proxy is replaced by the invariant itself: inside the PR branch, both triage decisions are emitted **before** the first author lookup and nothing after it writes `should_run`. The executed counterpart asserts `should_run` stays true for a read author and for an unreadable permission.

### Known limits

- `pull_request_target` resolves the workflow from the **base** branch, so this change cannot execute its own lane on its own PR. The first live round is post-merge; the pre-merge evidence is the executed step harnesses above.
- The pool's provisioning is not finished: hz15 has 19 of 20 runner units without the egress proxy drop-in, and all three hosts lack the apt-mirror drop-in and the `.env` npm mirror lines on the new units. A round landing there still works — the Docker daemon has its own proxy config — but installs run against the upstream registry instead of the mirror. `QWEN_VERIFY_ON_PUSH_DISABLED=true` is the brake if that needs to wait.

## Affected files

- `.github/workflows/qwen-triage.yml` — trigger types, `precheck-pr` action scope, `authorize` lane decision, `verify` `if`/concurrency/routing/PR number/freshness guard, `publish-verify` PR number and silence rule.
- `.github/actionlint.yaml` — declare `ecs-verify-pr`.
- `.github/workflows/.size-baseline` — bump `qwen-triage.yml` for the added rationale.
- `scripts/tests/qwen-triage-workflow.test.js` — two routing pins re-derived, six new arms.
- `.github/scripts/qwen-triage-workflow.test.mjs` — the cache-version pin and the `author_can_write` retirement pin re-derived.
- `scripts/tests/qwen-runner-checkout-workflow.test.js` — pool derivation reads the declared labels.
- `docs/design/2026-11-29-verify-pr-on-push.md` + `.zh-CN.md` — this design.
