# Verify-PR Fidelity-Transform Protocol, Container UID Visibility, and Mechanical Blocking-Review Coverage Gate

[English](2026-11-28-verify-pr-fidelity-and-blocking-gates.md) | [简体中文](2026-11-28-verify-pr-fidelity-and-blocking-gates.zh-CN.md)

- **Status**: Proposed
- **Date**: 2026-11-28

## Problem Statement

Across three `/verify-pr` rounds on PR #18581 (`ad5531c0`, `bfc396ee`, `253c0ae1`
plus mid-round delta `2490bb3f`), Round 3 certified `88/88` `merge-ready`
(`#issuecomment-7239662950`), yet a manual review 28 minutes later
(`#issuecomment-7239998370`) reproduced both a P1 and a P2 defect directly against
the certified head `2490bb3f` using real `e2fsprogs`:

1. **Silent fidelity loss on extract-repack transforms (P1)**: `debugfs rdump` +
   `mkfs.ext4 -d` silently dropped FIFOs, split hard links into independent
   inodes (`nlink=1`), and stripped extended attributes (`xattrs`). Even after
   `2490bb3f` added an ownership check, it iterated `extractTree` (the lossy
   extracted directory) instead of the source image, so omitted objects were
   invisible. Across all three verification rounds, the real-`e2fsprogs` harness
   only spot-checked one plain text file.
2. **Root-only container runs blinding non-root ownership code paths (P2)**:
   All three rounds ran their real-`e2fsprogs` harnesses as `uid=0` (`root`)
   inside Docker rather than `--user "$(id -u):$(id -g)"`. Because `debugfs rdump`
   never emits `Operation not permitted` ownership warnings as root, the rounds
   never exercised the non-root ownership path — missing both an earlier P1
   (`#issuecomment-7239376491`) and the P2 introduced by `2490bb3f` (where a
   symlink-only UID mismatch emits zero `rdump` warnings, skips
   `restoreOutputOwnership`, and leaves both the symlink and newly injected
   `/opt/poc/init` owned by the build user instead of `14001:14002` and `0:0`).
3. **Mid-round delta re-check re-running only prior probes**: Commit `2490bb3f`
   added 164 lines of new non-root ownership capture/restoration logic mid-round,
   yet the delta re-check only re-ran prior root-only probes, old 7-guard
   mutations, and fake-binary unit suites — zero new probes or mutations targeted
   the new delta logic or its proxy-signal gate (`hasOwnershipWarnings`).
4. **No mechanical check enforcing blocking review coverage**: Even though
   `#18549` extended `review-threads.json` to capture maintainer top-level
   comments (`OWNER`, `MEMBER`, `COLLABORATOR`), `verify-pr-check.mjs` did not
   mechanically verify that open blocking threads, standing change requests, or
   maintainer/trusted-bot `P0`/`P1`/`Critical`/`Blocker` review comments were
   accounted for in `assertions.json` and `report.md` before `merge-ready`.

## Goals and Scope Boundaries

### Goals

- Record the container process `uid` in `boundary-gate.json` during
  `verify-pr-prepare.mjs --require-isolation` (and CI `publish-verify`), reject
  malformed `uid` values in `verify-pr-check.mjs`, emit an explicit warning when
  a `container` round ran as `uid=0` (`root`), and require structured
  `notCovered` `{ kind: "root-only", axis: "metadata", detail }` disclosure
  before `merge-ready`.
- Enforce host-bound five-axis fidelity measurement via
  `scripts/verify-pr-fidelity-probe.mjs` + `--fidelity-probe` /
  `--fidelity-probe-sha256` whenever a PR touches extract-repack/image-derivation
  paths (`fidelityTriggerPaths` computed from trusted diff paths) or declares
  `transform: "extract-repack"` / `"full-differential-oracle"`.
- Bind `review-threads.json` with a SHA-256 digest (`reviewSha256` inside host
  `pr.json`, printed as `review-sha256` by `verify-pr-prepare.mjs`) and enforce
  blocking review coverage mechanically in `verify-pr-check.mjs` through a
  **pure structural contract** (each visible blocking label is one blocking
  item keyed by canonical GitHub URL, authoritative disposition in structured
  `assertions.json reviewCoverage`, and deterministic URL/anchor checks in
  `report.md` / `comment.md`).
- Extend `.qwen/skills/verify-pr/SKILL.md` with:
  - a diff-triggered five-axis adversarial protocol for extract-repack and
    fidelity-preserving transform diffs,
  - a fresh-round adversarial verification bar for new production logic
    introduced in follow-up or mid-round deltas,
  - proxy-signal gating false-negative counterexamples and real-binary coverage
    for newly fixed external-tool semantics,
  - container `uid=0` non-root coverage rules and `--review-threads` /
    `--fidelity-probe` publish gate wiring.

### Non-Goals

- Do not implement full natural-language prose negation parsers, full
  CommonMark/GFM status-table reasoning, or bilingual translation-pairing
  heuristics inside `verify-pr-check.mjs` (only the bounded citation-context
  denial check below): structured `assertions.json` fields (`transform`,
  `transformRecord`, `fidelityAxes`, `reviewCoverage`, `notCovered`) are the
  sole authoritative contract, keeping the gate deterministic and compact.
- Do not make `uid=0` an unconditional error on non-`merge-ready` rounds:
  containers that install packages as root may still run, while the warning,
  `root-only` `notCovered` gate, and probe `uid=0` refusal prevent silently
  certifying non-root permission paths as `merge-ready`.
- Do not auto-exclude PR authors from top-level blocking review detection:
  maintainers frequently post independent review comments under the same account
  that opened the PR (as occurred on `#18581` comments `7239376491` and
  `7239998370`).
- Do not infer the whole disposition from prose: `reviewCoverage.evidence` and
  the structured `reviewCoverage` fields stay authoritative, while the
  published citation check is bounded to URL/anchor presence and rejects a
  governing clause that denies verification, review, or citation (for example
  `We have not verified <url>` or `does not restate findings ... of <url>`).
  It does not implement general natural-language negation parsing.
- Do not claim the `metadata` axis witnesses cross-owner preservation on a
  lane where both trees are builder-owned: a non-root process cannot create
  an entry owned by another uid, and a `uid=0` probe is refused, so
  `uid`/`gid` comparison can pass with zero ownership variation. Closing
  this needs a fixture whose owners are planted by a root-capable setup step
  and then probed after dropping to the non-root uid, plus a probe field
  recording whether variation was observed; until then the axis attests
  mode/xattr/sparse preservation only.
- Do not author-gate the corroborated `/verify-pr` header exemption: a
  leading verify header plus a leading metadata marker, a visible lead line
  naming `Sandboxed verification:` or `Verdict:`, or the exact last-line
  footer exempts any author, because all three channels are author-writable
  by design and prior verify findings are carried by `previous-report.md`.

## Proposed Solution

### 1. Container Execution UID Recording and Root Gate

- **`scripts/verify-pr-prepare.mjs` (`requireBoundary`) and CI `publish-verify`**:
  Record non-negative integer `uid` in `boundary-gate.json` on POSIX platforms
  (and `container_uid` from the non-root `node` battery user on the CI lane).
- **`scripts/verify-pr-check.mjs` (`gateRecordErrors`, `checkArtifacts`)**:
  - Fail closed if any `boundary-gate.json` record (including `ci-lane`) carries
    a malformed `uid` (non-integer, negative, or beyond
    `Number.MAX_SAFE_INTEGER`).
  - Emit a warning whenever `boundary.mode === 'container'` and
    `boundary-gate.json` reports `uid === 0`.
  - Under `merge-ready` with `uid === 0`, require structured
    `assertions.json notCovered` entries `{ kind: "root-only", axis, detail }`
    covering `metadata` (plus `file-type` / `inode-topology` when affected;
    `content` and `sparse-layout` are refused). On every uid/lane, enforce
    mutual exclusion so no axis may simultaneously be `measured: true` in
    `fidelityAxes` and `kind: "root-only"` in `notCovered`.

### 2. Five-Axis Fidelity Transform Protocol and Host Probe Binding

- **`scripts/lib/verify-pr-review-state.js` and `scripts/verify-pr-prepare.mjs`**:
  Compute host-verifiable `fidelityTriggerPaths` from trusted changed-path lists
  (three-dot merge-base `git diff --raw --no-renames -z base...head` on host
  prepare so commits landed on `base` after branching do not trigger untouched
  PRs, falling back to the two-dot superset when the shallow CI lane holds
  both tips without a merge base, or GitHub GraphQL PR `files` plus REST
  `previous_filename` lookup when
  `changeType` is `RENAMED` on CI `publish-verify`; `null` fail-closed when
  paths cannot be computed or exceed the 100-file window) and embed it alongside
  `commits` and `reviewSha256` inside the host-held `pr.json` snapshot before
  hashing `pr.sha256`. Trigger keywords match per-segment tokens split on
  punctuation, camelCase boundaries, and Unix `mk`/`un` prefixes
  (`vmRootfs.mjs`, `packImage.mjs`, `mkrootfs.sh`, `mkinitramfs.sh`), never as
  arbitrary basename substrings. Any `Dockerfile`, `Containerfile`, or
  `Makefile` (prefix, suffix, or extension form such as
  `scripts/verify-pr-vm-rootfs.Dockerfile` or `Makefile`) bypasses the
  script-extension gate — as does a build or publish/release image workflow
  YAML such as `.github/workflows/build-and-publish-image.yml` or
  `.github/workflows/publish-image.yml` — extensionless builders under
  `docker/`/`sandbox/` trigger, plural and compound extraction forms
  (`images`, `zip`, `archive`, `decompress`, `create`, `genimage`, `mkdosfs`)
  are recognized, and image verbs compound with image nouns across script
  segments (`scripts/build_sandbox.js`, `scripts/rootfs/build.go`,
  `scripts/bake-image.sh`). Generic pipeline verbs (`prepare`, `publish`,
  `release`) qualify only across segments of a build directory (including
  `.github/workflows`; e.g. `sandbox/image/prepare.sh`), never inside one
  camelCase identifier, so an unrelated `imagePrepare.ts` hook stays
  untriggered; bare `tar`/`tarball` tokens no longer flag ordinary utilities.
  The vocabulary is consulted regardless of file extension (fail-closed for
  build languages like `.java`/`.nix`), image derivation directories
  (`image`/`images`/`imagebuild`/`image-tools`/`rootfs`/`vm`/docker/container/
  disk) trigger, root build files `justfile`/`Earthfile` are named triggers,
  and `.github/actions` plus nested package `scripts/`/`tools/` directories
  join the build-directory prefixes.
  On the publish lane the metadata fetch runs at
  publish time while the context stamps the round's pinned head, so the query
  also requests `headRefOid` and writes `fidelityTriggerPaths: null` (with
  `commits` omitted) whenever they disagree.
- **`scripts/verify-pr-fidelity-probe.mjs`**:
  Standalone five-axis probe measuring two distinct non-overlapping directories
  (entries/tree keys are byte-exact `rel` path buffers so non-UTF-8 filenames
  never alias onto a decoy; `file-type` requiring `symlink`, `dangling-symlink`,
  and `fifo` whose capability is measured by creating a probe FIFO beside the
  corpus with `mkfifo` or a `python3 os.mkfifo` fallback and failing closed when
  unmeasurable; `inode-topology` bidirectional hardlink equivalence classes,
  `metadata` mode/uid/gid/`mtime`/`rdev` + Linux extended attributes via
  `python3 os.listxattr`/`os.getxattr` and explicit `ownershipVariationObserved`
  reporting, `content` 64-hex SHA-256 manifest, and `sparse-layout` enforcing
  both `0 <= allocatedBytes < logicalBytes` and source-anchored block tolerance
  so partial hole materialization fails closed), writing
  `schema: "verify-pr-fidelity-probe-v1"` with a canonical `manifestSha256` via
  an atomic `O_NOFOLLOW` write that refuses FIFOs, symlinks, and hardlinks. The
  probe refuses any cross-tree `(dev, ino)` overlap, including the two roots,
  before measuring; intra-tree hardlink grouping is unaffected.
- **`scripts/verify-pr-check.mjs`**:
  - Require every `merge-ready` round to declare matching
    `assertions.json transform` (`"none"` | `"extract-repack"` |
    `"full-differential-oracle"`) and visible `**Transform.** <value>` inside
    `report.md`'s `Methodology` section (derived from the `markdown-it` token
    stream so inline code such as `` `<details>` `` never opens a fold, folded
    headings never truncate `Methodology`, and inline `</details>` closes folds
    cleanly). A bare list entry opens a Methodology only when followed by
    `**Boundary.**`.
  - Refuse `transform: "none"` fail-closed when host `fidelityTriggerPaths` is
    non-empty, `null`, or omitted on a review-bound host context (preserving
    single-line `reviewSha256=null` error routing when review fetch failed), or
    when `fidelityAxes` is non-empty.
  - For both `extract-repack` and `full-differential-oracle`, require:
    - all five exact `fidelityAxes` entries bound to verified `headRefOid`,
    - `assertions.json transformRecord` (`{ sourcePath, targetPath }`) matching
      the probe's `sourceRealpath`/`targetRealpath`,
    - a host-held `--fidelity-probe` unconditionally paired with
      `--fidelity-probe-sha256` outside the PR-writable tree (refusing any
      `fidelity-probe.json` planted in the artifact directory),
    - valid `manifestSha256`, non-root `uid` matching `boundary-gate.json`
      (emitting a warning when `metadata` observed zero cross-owner uid/gid
      variation), `xattrsSupported === true` with `xattrsObservedCount >= 1`,
      `dangling-symlink` observation, true sparse allocation, and a visible
      12-hex `manifestSha256` prefix cited in `report.md` (HTML comments
      stripped).
  - CI `publish-verify` forwards `$pub_ctx_dir/fidelity-probe.json` + `.sha256`
    when present and otherwise refuses transform `merge-ready` fail-closed.
    Host-orchestrated `verify-pr-bwrap-host.mjs` and `verify-pr-vm-runner.mjs`
    both accept and forward `--fidelity-probe` + `--fidelity-probe-sha256` into
    `verify-pr-check.mjs`.

### 3. Pure Structural Blocking-Review Coverage Gate

- **`scripts/lib/verify-pr-review-state.js` and `.github/workflows/qwen-triage.yml`**:
  Share `REVIEW_STATE_QUERY`, `reviewState()`, `writePublishReviewContext()`,
  and `--advanced`/`--classify-refusal` state checks in a zero-install module
  materialized inside the CI `publish-verify` sparse checkout. `qwen-triage.yml`
  captures the initial `review-threads.json` and `review_sha256` AFTER
  posting/updating its `verify-state=running` status comment and confirming
  `live_state=OPEN`, so the bot's own running comment never triggers a spurious
  `review-state-advanced` reclassification at publish time. On CI
  `publish-verify`, enforce `VERIFY_REVIEW_SHA256` exclusively from the trusted
  host environment (never PR-writable `context.json`) and check exact refusal
  prefixes before downgrading a stale-snapshot race.
- **`scripts/verify-pr-check.mjs`**:
  - Add `--review-threads <snapshot>` and `--review-threads-sha256 <64-hex>`
    with the same host-trust boundary as `--context` and `--guard` (refusing
    in-tree paths, filesystem roots, hardlinks, symlinks, non-regular files,
    digest mismatches, missing digest under `--require-guard`, planted
    `review-threads.json`, missing `trustClassification` outside
    `--publish-lane`, or missing host `--context` on `--publish-lane`).
  - Export `hasBlockingSeverityTag(body, { author })`,
    `extractBlockingReviewItems(reviewData, { coordinates })`,
    `checkReviewThreads(text, { coordinates })`, and
    `reportMentionsReviewUrl(reportText, url)`:
    - `hasBlockingSeverityTag` skips `/verify-pr` reports (exact attribution
      footer anchored on the last non-empty line, or leading
      `<!-- qwen-triage:verify -->` / `<!-- qwen-verify -->` header corroborated
      by a leading verify metadata marker or visible `Sandboxed verification:` /
      `Verdict:` / `判定：` lead line, since prior verify findings are tracked via
      `previous-report.md` rather than `reviewCoverage`) and bot-authored
      lifecycle headers (human maintainers adopting a lifecycle bot header, a
      bare uncorroborated verify marker, or quoting a verify footer mid-body
      remain in scope). For all remaining comments it reads machine-readable
      `<!-- qwen-review-ledger {...} -->` JSON blocks (outside fenced/indented
      code blocks, flagging Critical `sev: "C"`/`P0`/`P1`/`Critical`/`Blocker`
      findings), then strips HTML comments, fenced code blocks (tracking
      blockquote depth), CommonMark §4.4 indented code blocks, and inline code
      spans, normalizes fullwidth brackets/letters, and matches explicit
      `[P0]`/`[P1]`/`[Critical]`/`[Blocker]` markers (excluding Markdown links
      `[Tag](url)`), line-leading severity labels (`Critical: ...`,
      `- **P1:** ...`, `- **Critical** Data loss ...` — a closing bold
      marker is a label delimiter too), ATX severity headings
      (`## Critical`, `## P1 leaking fd in writer`, `## P1 (fail-open)`),
      or standalone Markdown pipe-table severity cells (`| P1 | ... |`,
      `| P1 fail-open | ... |`, `| P1 🔴 |`, `| Critical overflow | ... |`,
      `| **Critical:** Null deref |`), and the visible text of a raw HTML
      block (`<div>[P1] …</div>`, `<p>`, `<table>`, `<h3>`), which GitHub
      passes through. Comment masking comes from the parser's own
      CommonMark classification rather than a hand-rolled scanner: only a
      block-start unterminated `<!--` hides the remainder, while a
      mid-sentence or backticked opener is literal text. A closed `<details>`
      fold body and raw-text elements (`script`, `style`, …) stay invisible;
      the fold's direct `<summary>` child and an `open` fold remain visible,
      `<details>` inside a
      quoted attribute value is text rather than a tag, HTML comments are
      parsed lexically (quoted attributes and raw-text elements are opaque;
      `--!>` also closes a comment), container end tags close folds opened
      inside them, inline tags do not split words, and fold depth is attributed
      per source line by an HTML-aware tokenizer.
      Emphasis runs are
      matched by a single linear character class rather than a nested
      quantifier (a star-of-stars backtracks exponentially, so a
      36-character `## P1 ` plus 30 asterisks hung the publish-lane
      check). A label is discharged only by a complete zero-count or
      resolution assertion anchored at end of line (`**Critical:** 0`,
      `**P0:** none`, `Blocker: 无`, `## Critical (0)`,
      `## Critical — 0 issues`, `## P1 fixed in 91e4aa8d`, `## P1 已修复`);
      a description merely opening with such a token stays blocking
      (`## P1 0-click RCE`, `## P1 fixed-width overread`,
      `## Critical verified builds crash`,
      `## Critical none of the retry paths work`, `## P1 无法启动`), and a
      resolution claim carrying an open cue is not a discharge
      (`fixed in abc1234 but still crashes`, `已修复但仍崩溃`). An unbracketed
      prose `P0`/`P1` is judged per sentence: it is discharged only when
      the sentence opens with the resolution assertion and the label is
      that assertion's object (`Fixed P1 in commit abc1234.`). A verb
      elsewhere in the sentence describes the defect instead and stays
      blocking — `The P1 is in the closed-socket path.`,
      `Found a P1 in the verified-email flow.`, `P1 fixed-width overread`.
      Every
      severity word takes the same qualified form in any table column —
      there is no finding-noun allowlist and no severity-column-header
      requirement, both of which left `Critical overflow` invisible
      while `P1 overflow` blocked. A 2-column row whose other cell is a
      zero count or a numeric measurement with a unit is the positive
      evidence that the row reports a metric, not a finding
      (`| Critical path | 120ms |`, `| Critical | 0 |`), under any header
      name. A count column does not discharge, whether bare
      (`| Critical overflow | 3 |`) or spelled out
      (`| Critical regression | 1 regression |`, `3 issues`); only a zero
      count does (`0 issues`, `0 crashes`). A label also survives its
      decoration and its container: a task-list item
      (`- [ ] P1: worker leak`), an emoji-decorated heading
      (`## 🔴 P1 leaking fd`) and a multi-word description
      (`| Critical regression in auth |`) are the same label, while a fence
      that is the first child of a list item stays code and invents no
      phantom blocker — but only while the item actually continues it: a blank
      line then flush-left prose ends the item, and that prose is a real
      blocker. A Setext underline (`P1 leaking fd` over `===`) makes the line a
      heading, and a label may put its description on the following line
      (`**Critical:**` then `The collector leaks one fd per round.`); both reuse
      the same label rules and discharges, and a following line that is itself
      a label is a separate entry, not a description.
    - `extractBlockingReviewItems` enforces PR URL coordinate binding and
      counts each visible blocking label as its own item keyed by canonical
      GitHub URL (hidden bilingual mirrors do not duplicate items and no prose
      state-table inference is used):
      - every unresolved review thread (`resolved: false`),
      - every resolved review thread carrying a maintainer or trusted-bot
        blocking tag (`resolved: true`, except threads tied to a standing
        `CHANGES_REQUESTED` review, carrying a non-opening blocking reply, or
        followed by a later maintainer reply, which are structurally treated as
        `resolved: false`),
      - every standing `CHANGES_REQUESTED` review (`resolved: false`),
      - every non-`DISMISSED` maintainer or trusted-bot `reviewBody` or
        `issueComment` carrying explicit blocking tags (`resolved: false`, one
        item per visible blocking label, deduplicated by canonical URL across
        entries).
    - Refuse `merge-ready` on missing/null/legacy `reviewSha256`, omitted
      `--review-threads` when `reviewSha256` is present, a thread whose
      `comments` array is empty (its body was never fetched, so it cannot
      be classified), or hard truncations
      (`thread.commentCount > comments.length`, or `reviewCount > 100` with
      `reviewBodies.length >= 100`). For 100-item window truncations
      (`issueCommentCount > 100`, or `reviewCount > 100` with `< 100`
      `reviewBodies`), warn and require structured
      `{ kind: "issueComments" | "reviews", detail }` in
      `assertions.json notCovered` before `merge-ready` (prose under
      _Not covered_ / `**未覆盖**` is advisory only).
    - Validate `assertions.json reviewCoverage` entries
      `{ url, status, evidence | reason }` (`reproduced`, `not-reproduced`,
      `not-measured`, `no-defect-claimed`):
      - Omitting any blocking item or marking it `reproduced` or `not-measured`
        refuses `merge-ready`.
      - Open blocking items refuse `no-defect-claimed`; only `not-reproduced`
        with non-empty `evidence` and deterministic URL/anchor presence
        (`reportMentionsReviewUrl`, honoring `(?!\d)` boundary, ignoring
        HTML comments/code fences, and rejecting denial-governed citations) in
        both `report.md` and `comment.md` (when present) discharges them.
      - Resolved maintainer blocking threads accept either `not-reproduced`
        (with citations) or a structured `no-defect-claimed` disposition:
        `resolvedBy` (a 7-40 hex commit OID matching host `context.json`
        `commits`, failing closed when host commits are unavailable) plus
        `verifiedHead` equal to the verified head. `reason` stays required free
        text and is never parsed; prose or a report citation cannot substitute
        for the structured fields.
- **`scripts/verify-pr-vm-runner.mjs` and `scripts/verify-pr-vm-local.mjs`**:
  Both accept and forward `--fidelity-probe` + `--fidelity-probe-sha256` so a
  transform round can certify in the local microVM flow exactly as in the
  bwrap host. Thread optional `--review-threads` (preferring sibling
  `pr<N>-review-threads.json` via the loaded snapshot and returning `null` when
  `reviewSha256` is `null`) and optional `--fidelity-probe` +
  `--fidelity-probe-sha256`, verify digests, and forward them into
  `verify-pr-check.mjs`.

### 4. Skill Protocol Hardening (`.qwen/skills/verify-pr/SKILL.md`)

- **Step 1, Step 7 & local check gates**: Capture
  `~/.cache/qwen-verify/pr<n>/review-threads.sha256` alongside `pr.sha256`,
  guard overview/container/VM checker recipes with
  `if [ -f …review-threads.json ] && [ -f …review-threads.sha256 ]`, and
  document host `--fidelity-probe` + `--fidelity-probe-sha256` on transform
  rounds.
- **Step 3**: Document container `uid` capture and the rule prohibiting
  root-only `merge-ready` certification on permission/ownership diffs.
- **Follow-up classification**: Require fresh-round adversarial probes
  (including gate false-negative counterexamples) and new mutations whenever
  `P..H` or a mid-round delta adds new production logic.
- **Scope selection**: Add the diff-triggered five-axis **extract-repack and
  fidelity-preserving transform** protocol.
- **Method & Report item 4**: Add proxy-signal gating false-negative attacks,
  real-binary verification of newly fixed external-tool semantics, and the
  1-URL-1-item `assertions.json` `reviewCoverage` schema contract.

## Design Decisions and Rationale

- **Pure structural contract instead of NLP prose heuristics**: Earlier
  iterations tried to parse English/Chinese negation grammar, GFM status tables,
  and bilingual translation pairs from free-form prose, growing the checker to
  ~9,700 lines with recurring edge-case regressions. Replacing those heuristics
  with a deterministic 1-URL-1-item schema backed by host digests
  (`reviewSha256`, `fidelityTriggerPaths`, `commits`, `manifestSha256`) cuts
  complexity roughly in half while keeping every security and fidelity boundary
  strictly fail-closed.
- **Fresh evidence on every open item rather than author exemptions**:
  Maintainers frequently post independent reviews from the PR author's own
  GitHub account, so open blocking items never accept `no-defect-claimed`.
  Bot lifecycle header exemptions bind to bot authors; `/verify-pr` reports
  (leading verify header or exact last-line attribution footer) are excluded so
  historical verification rounds are tracked by `previous-report.md` instead of
  accumulating unboundedly as open review comments.
- **Keep `reviewCoverage`, `transform`, `transformRecord`, and `fidelityAxes`
  inside `assertions.json`**: Avoids introducing extra mandatory artifact files
  across CI and local workflows while staying backwards-compatible with existing
  JSON consumers.

## Constraints and Risks

- `review-threads.json` captures the latest 100 top-level comments and latest
  100 formal reviews (`issueCommentCount` / `reviewCount` disclose truncation
  when `> 100`); items older than the 100-item GraphQL window are outside the
  mechanical check and must be disclosed via structured `notCovered`.
- Under `1 canonical URL = 1 blocking item`, the gate mechanically enforces
  coverage of **every blocking review URL**: a single maintainer review comment
  containing multiple `[P1]` items produces one `reviewCoverage` key, and the
  verifier's `evidence` string and report prose are responsible for addressing
  each point inside that comment.
- The fidelity probe verifies two distinct, non-overlapping directories across
  all five axes (`file-type`, `inode-topology`, `metadata`, `content`,
  `sparse-layout`), not the execution provenance of how the target directory
  was produced (for example, copying a tree via `cp -a` instead of invoking an
  extract-repack binary is outside what a post-hoc filesystem comparator can
  distinguish).
- `verify-pr-check.mjs` imports only `scripts/lib/entry-point.js` and
  `scripts/lib/verify-pr-markdown.mjs` (backed by the vendored
  `scripts/lib/vendor/markdown-it.esm.min.mjs`), while
  `scripts/verify-pr-fidelity-probe.mjs` imports only
  `scripts/lib/entry-point.js` and `.github/workflows/qwen-triage.yml` uses
  `scripts/lib/verify-pr-review-state.js` (all materialized in the CI
  `publish-verify` `scripts/lib/` sparse checkout, requiring zero `npm install`
  at publish time).

## Validation Plan and Acceptance Criteria

1. `scripts/tests/verify-pr-prepare.test.js`: verifies `review-sha256` and
   `fidelityTriggerPaths` in host `pr.json`, plus `requireBoundary()` container
   `uid` recording (`0`, `1000`, and POSIX `process.getuid()`).
2. `scripts/tests/verify-pr-check.test.js` (real Linux tree and CLI probe
   tests): verifies `scripts/verify-pr-fidelity-probe.mjs` five-axis
   measurement and per-axis degradation detection (`file-type`,
   `inode-topology`, `metadata` with real Linux xattrs, `content`,
   `sparse-layout`), `manifestSha256`, `uid=0` refusal, and CLI digest/planted
   file enforcement.
3. `scripts/tests/verify-pr-check.test.js`: verifies `uid=0` warning +
   `root-only` mutual exclusion, `transform` + `fidelityTriggerPaths`, pure
   structural `hasBlockingSeverityTag()`, 1-URL-1-item
   `extractBlockingReviewItems()`, `reportMentionsReviewUrl()`,
   `reviewCoverage`, hard/window truncations, and full CLI host-trust checks.
4. `scripts/tests/verify-pr-model-proxy.test.js`,
   `scripts/tests/qwen-triage-workflow.test.js`,
   `scripts/tests/verify-pr-vm-*.test.js`, `.github/scripts/qwen-triage-workflow.test.mjs`,
   ESLint, Prettier, `actionlint`, and workflow size budget all pass cleanly.
