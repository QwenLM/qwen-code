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
   mechanically verify that open blocking threads, blocking change-request bodies,
   or top-level `P0`/`P1`/`Critical`/`Blocker` comments were accounted for in
   `assertions.json` and `report.md` before `merge-ready`.

## Goals and Scope Boundaries

### Goals

- Record the container process `uid` in `boundary-gate.json` during
  `verify-pr-prepare.mjs --require-isolation`, reject malformed `uid` values in
  `verify-pr-check.mjs`, and emit an explicit warning whenever a `container`
  round ran as `uid=0` (`root`).
- Bind `review-threads.json` with a SHA-256 digest (`review-sha256` printed by
  `verify-pr-prepare.mjs`) and enforce open blocking review coverage mechanically
  in `verify-pr-check.mjs` via `--review-threads <snapshot>` and
  `--review-threads-sha256 <digest>` against `assertions.json` `reviewCoverage`
  and `report.md` citations.
- Extend `.qwen/skills/verify-pr/SKILL.md` with:
  - a diff-triggered five-axis adversarial protocol for extract-repack and
    fidelity-preserving transform diffs,
  - a fresh-round adversarial verification bar for new production logic introduced
    in follow-up or mid-round deltas,
  - proxy-signal gating false-negative counterexamples and real-binary coverage
    for newly fixed external-tool semantics,
  - container `uid=0` non-root coverage rules and `--review-threads` publish gate
    wiring.

### Non-Goals

- Do not make `uid=0` a hard error in `verify-pr-check.mjs`; container rounds
  that legitimately install packages as root may still run, while the warning and
  skill rules prevent silently certifying non-root permission paths as
  `merge-ready`.
- Do not break existing `verify-pr-check.mjs` invocations that omit
  `--review-threads`, and keep `verify-pr-check.mjs` self-contained for CI
  sparse-checkout publish lanes.
- Do not auto-exclude PR authors from top-level blocking review detection:
  maintainers frequently post independent review comments under the same account
  that opened the PR (as occurred on `#18581` comments `7239376491` and
  `7239998370`).

## Proposed Solution

### 1. Container Execution UID Recording and Root Warning

- **`scripts/verify-pr-prepare.mjs` (`requireBoundary`)**: On POSIX platforms
  (or when `options.uid` is injected in tests), include non-negative integer
  `uid` in `boundary-gate.json`.
- **`scripts/verify-pr-check.mjs` (`gateRecordErrors`, `checkArtifacts`)**:
  - Fail closed if any `boundary-gate.json` record (including `ci-lane`) carries
    a malformed `uid` (non-integer, negative, or beyond
    `Number.MAX_SAFE_INTEGER`).
  - Emit a warning whenever `boundary.mode === 'container'` and
    `boundary-gate.json` reports `uid === 0` on any lane, explaining that root
    bypasses non-root permission, `chown`, and ownership-warning code paths.

### 2. Mechanical Blocking-Review Coverage Gate

- **`scripts/verify-pr-prepare.mjs` and `.github/workflows/qwen-triage.yml`**:
  Extend `REVIEW_STATE_QUERY` and `reviewState()` (in exact parity with the
  workflow `jq` filter) to also query `reviews(last: 100) { totalCount nodes { ... } }`
  and emit `reviewCount` plus `reviewBodies` (non-empty maintainer formal review
  bodies across `COMMENTED`, `APPROVED`, `CHANGES_REQUESTED`, and `DISMISSED`).
  Compute `reviewSha256` over the exact serialized `review-threads.json` bytes
  written by `prepare` (or `null` when the GraphQL fetch fails), embed
  `reviewSha256` inside the host-held `pr.json` context snapshot before
  computing `contextSha256`, and print `  review-sha256  <64-hex>` alongside the
  `review` line (omitted when the GraphQL fetch fails and no file is written).
  Binding `reviewSha256` inside host `pr.json` prevents substituting another
  PR's byte-identical empty review snapshot and its matching digest.
- **`scripts/verify-pr-check.mjs`**:
  - Add `--review-threads <snapshot>` and `--review-threads-sha256 <64-hex>`,
    enforcing the same host-trust boundary as `--context` and `--guard` (refuse
    in-tree paths, filesystem-root trust roots, hardlinks, symlinks, non-regular
    files, digest mismatches, missing digest under `--require-guard`, missing
    host `--context` or missing `reviewSha256` on `--context`, and any
    `review-threads.json` planted inside the PR-writable artifact directory).
    Refuse `merge-ready` whenever host `--context` carries a `reviewSha256`
    digest and `--review-threads` is omitted (even without `--require-guard`),
    whenever host `--context` predates `reviewSha256` or records
    `reviewSha256: null`, or whenever a hard review truncation occurs (a thread
    with `commentCount > comments.length` or maintainer `reviewBodies` filling
    the 100-item GraphQL window); for soft 100-item window truncations
    (`issueCommentCount > 100`, or `reviewCount > 100` with `< 100` maintainer
    `reviewBodies`), warn and require a structured `{ kind, detail }` entry in
    `assertions.json` `notCovered` before allowing `merge-ready` (prose under
    _Not covered_ is advisory only).
  - Export `extractBlockingFindings(body)`, `hasBlockingSeverityTag(body)`,
    `extractBlockingReviewItems(reviewData, { coordinates })`,
    `checkReviewThreads(text, { coordinates })`, and
    `reportMentionsReviewFinding(text, url, finding, findingCount, opts)`:
    - Fail closed on malformed payloads, missing `issueComments` array,
      missing comment/review `association`, or any review/comment URL
      targeting a different repo/PR than trusted `--context` coordinates
      (blocking cross-PR replay).
    - Use a single CommonMark-aware visibility and code-block scanner
      (`scanMarkdownVisibility`) so Type-2 HTML comment blocks end at the
      first `-->` even on fence-looking lines without leaking fence state,
      CommonMark §4.4 indented code blocks (4+ columns at top level or 4+
      columns beyond an active list item's content column) are skipped without
      interrupting paragraphs or misclassifying list continuations, inline
      code spans honor backslash escapes, and
      `<details><summary>中文说明</summary>` folds handle `> `-prefixed lines and
      one-line nested `<details>...</details>` tags cleanly.
    - Detect every distinct blocking finding (`P0`, `P1`, `Critical`,
      `Blocker`) across tables (any column header carrying a standalone
      severity cell, plus annotated severity cells like `P1 (critical)` /
      `P1（严重）` under severity/priority headers, while exempting pure
      count-summary rows such as `| Severity | Count |` with `| [P1] | 0 |`
      and confirmed historical finding-disposition table rows — requiring an
      unambiguous disposition column (`At <oid>`, `Disposition`,
      `Review resolution`, `处置`, `复核状态`, `修复状态`), an explicit
      `Previous finding`/`Prior finding`/ `历史发现` column, or a
      previous-finding/round section heading (anchored to the section title —
      `Previous findings`, `Previous round statuses`, `Earlier review items`,
      `Earlier findings`, `Previously addressed findings`, `历史发现`, `历史问题`,
      `已处理问题`, `上轮发现` — and reset at subsequent headings or thematic breaks) —
      never generic `#`/`ID`/`No.`/`编号` + `Status` or bare `Resolution`
      domain/account/DNS/defect tables — no inline blocking tag in other
      cells, terminal values on both the deciding `At <oid>` column and every
      non-blank general status column so an `At <oid>` cannot mask an open
      `Status`, and a narrow terminal disposition token (`fixed`, `resolved`,
      `verified`, `not-reproduced`, `superseded`, `declined-with-rationale`,
      `已修复`, `已解决`, `未复现`, `已被取代`, `已取代`, `已弃用`, excluding bare domain states
      like `declined`/`closed`/`passed`)), heading-led blocker lists
      (`### Blockers`, `### Blockers (2)`, intro paragraph + untagged bullets,
      CommonMark lazy continuations inside both unquoted and blockquoted
      lists, 4-column tab-stop sub-bullets, indented fenced code blocks, and
      inline `>` quotes within the section), and inline/heading declarations
      (`**Severity:** P1`, `**Priority:** P1`, `**Priority** P1`,
      `**优先级** P1`, `**P1** ...`, `**P1.** ...`, `- P1 ...`, `- P1. ...`,
      `- P1、...`, `### P1 ...`, `### P1. ...`, `1. P1（紧急）...`, fullwidth
      `Ｐ０`/`Ｐ１`, `### **P1** text`, intentionally failing closed on bold
      emphasis like `**Critical** thinking ...` while exempting
      `**Blockers:** None`, `1. None`, version numbers like `P1.2`/`P1.0`, and
      unbolded prose headings like `### Critical paths ...`).
    - Bind the deciding `At <oid>` column to the round's verified head rather
      than to column order: `extractBlockingFindings(body, { verifiedHead })`
      receives the host-bound head through `checkReviewThreads` /
      `extractBlockingReviewItems` and picks the column whose OID
      prefix-matches that head, in either column position. A lone `At <oid>`
      column has no ordering to disambiguate and still decides, so a
      historical table does not become permanent debt once the head advances.
      With several columns and no unique head match — head unknown, absent, or
      quoted twice — it fails closed and requires **every** `At <oid>` column
      terminal, so a parent commit's `fixed` can never mask a `reopened`
      recorded for the head.
    - Merge 1-to-1 bilingual translations inside
      `<details><summary>中文说明</summary>` using non-citation technical tokens
      only (stripping URLs, PR/comment anchors, body cross-reference finding
      IDs such as `see R1-1`/`另见 R1-1`, and bare numbers), rejecting merges
      when explicit item numbers or prefix-anchored leading finding IDs
      (`R1-1`, `R2-F1`, `F1`, `P-F1`, `R-1`, aligned with `ledger.ts`
      `LEDGER_ID_READBACK` except that the checker also terminates an id at
      `,` `，` `、` `;` `；` `:` with or without a following space — an extra
      identity only forbids a merge here, whereas the review CLI's readback
      must refuse prose lists like `R3-2, R3-4 were fixed`; a trailing `-` `—`
      `.` `)` `]` still needs space/end so `R1-1-extra` reads as no identity,
      and never merges two rows that each name technical subjects and share
      none of them, whatever their ids say.
      Two different repository paths are never the same subject — only a bare
      basename (no directory prefix in the original token) may match a
      spelled-out directory (`codec.ts` vs `src/codec.ts` or `./src/codec.ts`),
      while explicit root paths (`./package.json` vs
      `./packages/cli/package.json`) keep their path-ness before `./`
      normalisation and never emit bare basenames from inside paths.
      Parenthetical and inline references (`(see R1-8)`, `（另见 R1-8）`,
      `See also R1-8: fixed last round.`) are excised only up to their bracket
      or clause boundary and only when they name an earlier item, so mid-sentence
      parentheticals keep the following defect text and prose that merely uses
      the word (`cannot see …`) keeps its statement. Completed-fix predicates
      require a grammatical fix clause (auxiliary/completion marker or brief
      status modifier ending at a clause boundary), never an attributive
      adjective or bare verb (`R2-1: Closed sessions …`, `R2-1: 已关闭的会话…`).
      Table description cells and prose findings share the same
      `currentStatement` parser so a lead-in id never leaks back when a cell
      has no current id; both `### Blockers` lists and plain blocking lists
      retain ordinary indented continuations and bare severity annotations
      (`Severity: P1` with no deeper continuation) on the parent item while
      reusing the same standalone blocking-line start predicate to split any
      indented sub-item (including a bare tag line such as `[P1]` / `P1:` whose
      body continues on a deeper line), hard-break continuation, or
      multi-paragraph pre-list blocker under `### Blockers` while preserving
      heading scope for the list that follows. Bilingual pairing strips only
      repro/step/command/log/environment subtrees, explicit repro-run lines,
      and code fences — keeping non-repro nested bullets (`File: export.ts`,
      `文件：import.ts`) and failing commands stated in defect bodies
      (`npm run build` vs `npm test`) — and never merges two findings whose
      named source files are disjoint. Repro steps citing mid-sentence UI `[P1]`
      text stay attached to the parent, whereas `Observed: [P1] R2-2: …`,
      tag-leading `Repro: [P1] …`, and colon-ending business defect parents
      under `### Blockers` are never dropped; and blanking fold content
      preserves the blockquote prefix so a quoted history section still
      encloses its folds.
      Pairing evidence comes from the CURRENT defect only: a lead-in about an
      earlier item is stripped per cell and per prose line (its id, its files
      and its commit OID never pair), an id written `R2-1: …` is the current id
      while ids after it are "see also" references, and `src/codec.ts` and
      `codec.ts` name the same subject. The enclosing history heading is read
      from the body with fold content removed, so a heading inside one fold
      cannot decide another fold's state. This is a **positive-evidence
      default**: recognising "this id is only a historical note" is not
      required, because a shared fix-note (`R1-8 was fixed, but …`,
      `R1-8 已修复，但…`, `R1-8 (fixed last round)`, a backticked `9a77864b`)
      cannot outweigh `export.ts` vs `import.ts`. A bare commit OID is never
      defect evidence, and identity is the SET of ledger ids the row states —
      a lead-in about an earlier item cannot shadow the finding's own id, and
      `R1-1.5` is a decimal, not `R1-1`. The status-word vocabulary that used
      to classify these notes is deleted; supporting bold-wrapped colons
      `**[P1] R1-1:**`, Markdown link labels `[R1-1](url)`, and table
      `Finding ID`/`#`/`发现编号` columns in any column position while ignoring
      `Related`/`See also` cross-reference columns) conflict, and requiring
      positive identity evidence (a shared valid finding ID or a shared
      non-generic technical token) even on equal-length mirrors rather than
      collapsing token-less prose purely by list position.
      Identity is claimed **per source** (`explicit` finding-ID column,
      `generic` `#`/`ID` column, `description`-leading id) and two findings
      conflict when any source they both state disagrees, because no single
      precedence order serves both directions: a shared account id (`acct-42`)
      must not merge rows whose descriptions lead `R1-1`/`R1-2`, and a shared
      annotation must not merge rows whose explicit `Finding ID` cells read
      `BUG-1`/`BUG-2`. A numbered ID column (`#`, `ID`, `No.`, `编号`,
      `Finding ID`) supplies the row's item number as its generic claim, so
      rows `1` and `2` stay distinct, while bare row ordinals never supply
      positive pairing identity on their own without a shared technical token. An additional `idColumn` claim (`explicit`
      else `generic`) compares the current identifier across languages even
      when they name the column differently (`Finding ID` vs `编号`). Identifier
      and reference columns — explicit/generic ID, any other business
      `… ID`/`… 编号` header (`Account ID`, `账户编号`), `Related`/`关联`, and a
      `Prior finding`/`历史发现` column outside a disposition table or alongside a
      finding-ID column — neither yield a description id nor feed pairing
      tokens, so a shared business account (`acct-42`) or a referenced prior
      finding (`R1-8`) cannot merge two disjoint findings, and renaming `ID`
      to `Account ID` cannot change the defect count.
      `Bug ID`/`缺陷编号`/`finding_id`/`finding-id` are finding-ID headers in
      every separator spelling, not business ones. In a historical-findings
      section (`Previous findings (still open)` needs no status column; a
      translation fold is parsed separately and inherits the section it sits
      in unless it states its own heading, so one fold's heading never decides
      the next fold's state) or a **disposition** table, a lone
      `Previous finding` column states the item that row is about, so it IS
      the row identity and the two language lists are compared by that id
      rather than by row position; a generic `#` column or an explicit
      finding-ID column still outranks it. Pairing tokens come from a
      canonical ledger ID or from a custom id in an explicit finding-ID column
      (`BUG-102`), so a fold translating only some of the listed items matches
      its own item instead of being counted twice; a business identifier never
      pairs. Known residual: two findings in the same file with no
      distinguishing identifier and only shared file tokens still merge, since
      that shape is indistinguishable from a true translation; and a fold
      translating only some rows of a table numbered by a generic `#`/`编号`
      column over-counts (fail-closed), because a bare ordinal cannot be told
      apart from a business identifier.
    - Collect blocking findings from **all** comments in every inline thread
      (including resolved maintainer blocking threads with `resolved: true`,
      while reclassifying any resolved thread whose blocking comment belongs to
      a standing `CHANGES_REQUESTED` review as open), blocking standing
      `changeRequests`, blocking maintainer `reviewBodies` (including
      `COMMENTED` and `APPROVED` reviews), and blocking maintainer
      `issueComments`, while exempting only clean `Verdict: merge-ready` /
      `Sandboxed verification: ✅ passed` (without findings) `/verify-pr`
      reports (stripping leading `<!-- qwen-triage:verify* -->` comment blocks
      first; never exempting `blocked`, `findings`, or `inconclusive` reports)
      and leading bot lifecycle/status headers (including
      `qwen-triage:verify-state=running`).
  - Refuse `merge-ready` when a bound host `--context` snapshot omits
    `reviewSha256` (predates review binding), records `reviewSha256: null`, or
    has hard review truncation (a thread with `commentCount > comments.length`
    or `reviewBodies` filling the 100-item GraphQL window); for soft 100-item
    window truncations (`issueCommentCount > 100`, or `reviewCount > 100` with
    fewer than 100 maintainer `reviewBodies`), warn and require explicit
    subject+bound disclosure inside the `Not covered` section (including nested
    subheadings) or a matching `{ kind, detail }` entry in `assertions.json`
    `notCovered` before `merge-ready`.
  - Factor `REVIEW_STATE_QUERY` and `reviewState` into the zero-dependency
    module `scripts/lib/verify-pr-review-state.js` (re-exported by
    `scripts/verify-pr-prepare.mjs` and already materialized inside the CI
    `publish-verify` `scripts/lib/` sparse checkout without transitive
    watch-state/watch-gate imports), wire `publish-verify`
    (`.github/workflows/qwen-triage.yml`) to invoke it on the trusted publisher
    host and pass `--context` + `--review-threads` into `verify-pr-check.mjs
--publish-lane` (recording `reviewSha256: null` fail-closed on fetch
    failure), and thread optional `reviewThreadsPath` through
    `scripts/verify-pr-vm-runner.mjs` (`runHardwareRound` verifies bytes against
    `contextSnapshot.reviewSha256` and forwards `--review-threads` +
    `--review-threads-sha256` to the final checker). With `--context-out`,
    prepare writes that exact review byte string (`pr<N>-review-threads.json`)
    beside the full host snapshot (and refuses `--context-out` colliding with
    that filename) without creating an extra out-of-clone `context.json`; the
    round's own artifact `context.json` carries the head/base coordinates,
    `reviewSha256`, and validated `trustClassification` for
    `reviewStateAdvanced`. On the CI lane, `verify` canonicalizes its
    `review-threads.json` snapshot through Node `JSON.stringify` + JS `trim()`
    so `review_sha256` (passed via `VERIFY_REVIEW_SHA256` to `publish-verify`)
    is byte-identical to `writePublishReviewContext` even on `U+007F` or
    Unicode-whitespace-only bodies; both the normal success path and the
    recovered path in `publish-verify` invoke
    `verify-pr-review-state.js --advanced` using ONLY the trusted host-recorded
    64-hex `VERIFY_REVIEW_SHA256` (never falling back to PR-writable
    `roundDir/context.json`) and require every ` error` line in
    `verify-pr-check.log` to be a new-review omission or window-truncation
    refusal (failing closed on missing/empty log paths or security/artifact
    defects). Outside `--publish-lane`, the CLI rejects any
    `--context` carrying `reviewSha256` without `trustClassification` — adding
    extra decorative fields never bypasses execution-class enforcement — while
    CI `--publish-lane` keeps its 4-field live review context written after
    `authorize` already enforced trust routing.
  - Validate optional `assertions.json` `reviewCoverage` entries of shape
    `{ url, finding?, status, evidence | reason }` where `status` is one of
    `reproduced | not-reproduced | not-measured | no-defect-claimed`: - Require explicit per-finding `{ url, finding: 1..N }` coverage whenever a
    comment contains multiple blocking findings. - Allow honest `not-measured` entries for non-blocking closed threads when a
    review snapshot is present (while still refusing any `reproduced` entry or
    any `not-measured` entry matching a blocking item). - Treat a `DISMISSED` maintainer review body as snapshot context only, never
    as a blocking item: the maintainer withdrew it, so no `reviewCoverage` row
    is owed. `CHANGES_REQUESTED`, `COMMENTED` and `APPROVED` bodies still
    block. - Accept the structured `assertions.json notCovered: [{ kind, detail }]`
    entry as the **only** disclosure for a detected 100-item window
    truncation; prose under _Not covered_ is advisory and never satisfies the
    gate. - Refuse `merge-ready` on `--publish-lane` when no host `--context` was
    supplied at all (no review-coverage rule could run), or on any lane when
    `assertions.json notCovered` is present and non-array, when
    `boundary-gate.json` (including `ci-lane`) carries a non-integer `uid`, or
    when `boundary-gate.json` records `uid: 0` without valid per-axis
    `{ kind: "root-only", axis, detail }` entries naming root-affected axes
    only (`metadata` required; `file-type` and `inode-topology` allowed;
    `content` and `sparse-layout` refused — every `root-only` entry must be
    valid with non-empty detail, and no axis may simultaneously be marked
    `measured: true` in `fidelityAxes` and disclosed as `kind: "root-only"`).
    These declarations do not discharge the protocol's non-root requirement
    and cannot substitute for the `sparse-layout` measurement. - Require EVERY `merge-ready` round to explicitly declare the transform
    protocol through BOTH `assertions.json transform` (`"none"`,
    `"extract-repack"`, or `"full-differential-oracle"`, normalized via
    trim/lowercase/`_`→`-`) AND a matching structured `**Transform.** <value>`
    line in `report.md`'s `Methodology` section. Missing, conflicting, empty,
    non-string, unknown, or mismatched values are hard errors. When
    `transform === "none"`, non-empty `fidelityAxes` is a hard error while
    prose mentions of extract-repack/image derivation are demoted to an
    advisory warning (so honest denials never falsely refuse). A present
    `fidelityAxes` field is strictly validated element-by-element (rejecting
    non-arrays, empty arrays under `merge-ready`, non-objects,
    non-canonical/unknown axis names, and duplicate axes). Both
    `extract-repack` and `full-differential-oracle` require all five exact
    axes (`file-type`, `inode-topology`, `metadata`, `content`,
    `sparse-layout`) to be declared with
    `{ axis, measured: true, logicalBytes, measuredAt }` (or top-level
    `fidelityAxesHead`, 7–40 hex OID bound to the verified head, and
    `logicalBytes > 0`), and `sparse-layout` additionally requires
    `{ sparse: true, sparseBytes }` with `0 < sparseBytes < logicalBytes`.
    Neither transform label may waive the five-axis measurements or head
    binding. - Treat any visible `P0`, `P1`, `P0s`, `P1s`, `Critical`, `Blocker(s)`, or
    Chinese blocking label (`阻塞项：`, `严重缺陷：`, `关键漏洞：`) outside
    fenced code, HTML comments, URLs, and closed inline code spans as blocking
    by default unless a closed exemption predicate applies (explicit zero/none
    statement, immediate negation — never exempting missing-fix or zero-fixed
    statements like `No P1 fix landed`, `No P1 was fixed`, or `没有 P1 修复落地`
    — terminal zero count, resolved disposition row or Previous-findings item,
    zero-count summary, explicit doc-reference Markdown link `[P1](url)` with
    no active defect cue, decimal `P1.5` or hyphenated identifier `p1-compat`,
    benign compound noun `critical paths`/`P1 teams`, completed-fix
    confirmation clause with no negation and no contrastive non-P2/nit clause,
    or bare dotted heading); recognize count qualifiers on blocking headings
    (`### Blocking issues (2 open)`), count multiple distinct severity tags
    per line (`- **P1** A. **P0** B.`), split GFM table rows on unescaped `|`
    before inline code spans per GFM §4.10 while preserving literal `\``,
match `</details>`directly on the original string (avoiding`U+0130`lowercase offset shifts), and eliminate exponential blockquote ReDoS;
never collapse token-less bilingual rows or non-identity IDs by list
position without a shared valid finding ID or non-generic technical token,
restrict terse`closed`lead-in stripping to explicit resolution targets
(so`R2-1: Closed on the main thread; ...`keeps its ID), and reject
translation`<summary>`lines carrying standalone blocking tags. Never
exempt standing`CHANGES_REQUESTED`reviews as clean verify reports;
recognize`qwen-code-ci-bot`and`Verdict: ✅ merge-ready`(including bold
variants) only when the visible non-fenced headline declares a clean
verdict and neither a non-clean verdict anywhere in the body nor an open
blocking prose/table/heading defect appears; require every review-snapshot
entry to carry a string`body`. `fixed`, `resolved`, `closed`and`verified`count completed dispositions, not open findings; only an
explicitly named open column or a generic quantity column can establish a
zero-open summary without losing a defect description. A`None at this time`line under a blocking heading is filler: it does not
      delete a following real list, while an actually empty section still
      produces no finding.
    - Refuse`no-defect-claimed`on every open blocking item, irrespective of
      authorship, AND treat any blocking maintainer reply after a thread's
      opening comment (or any opening blocker followed by a maintainer reply
      re-asserting that the defect still reproduces) as OPEN regardless of
     `thread.resolved`: only fresh `not-reproduced` evidence on the verified
      head for that exact finding discharges it; a measurement attributed to
      another comment cannot close this one. On genuinely resolved first-comment
      maintainer blocking threads not tied to a standing change request and with
      no later maintainer re-assertion, require either a commit-introduced OID
      (`commit <7-40 hex>`or a full 40-hex SHA) in`reason`or a published
      citation in`report.md`.
    - Refuse `merge-ready`if any blocking finding marked`not-reproduced`lacks
      a matching visible citation (ignoring fenced/indented code blocks, pasted
      checker diagnostic lines, HTML comments, negated table status cells,
      preceding EN/ZH negated list intros, and inverted first-person/report
      negated citation clauses — refusing any negated action verb targeting a
      review/finding/anchor/pronoun except closed positive-verification verbs
      such as`reproduce`/`observe`/`find any bug`, without false-firing on bug
      descriptions or inverting coordinated `Verified A and did not verify B`or
      leaking`<B> findings 1 and 2`onto`<A> findings 3 and 4`— using a
      closed platform/mode allowlist for scoped caveats, respecting real
      thematic-break vs Setext heading boundaries, and enforcing a trailing
      non-digit boundary on anchor IDs) — plus explicit per-finding number
      disclosure (supporting atomic Markdown link labels`[finding 2](urlB)`,
      Oxford commas, findings-first comma clauses, immediately enclosing finding
      headings without crossing intervening paragraphs, real GFM table masks,
      and foreign anchor isolation across `#issuecomment-`, `#discussion_r`,
      `#pullrequestreview-`, `/files#r`, `/changes#r`, `/commits/<sha>#r`,
      query-string URLs, standalone 6+-digit `#r<id>`, and snapshot-known IDs
      rather than arbitrary dates or short `#r1`/`#r2`) — in **both `report.md`      and`comment.md` (when present)\*\*.

### 3. Skill Protocol Hardening (`.qwen/skills/verify-pr/SKILL.md`)

- **Step 1, Step 7 & local check gates**: Clear and capture
  `~/.cache/qwen-verify/pr<n>/review-threads.sha256` whenever `prepare` writes
  `pr<n>-review-threads.json`, and guard both overview commands, container step
  7, and both `--require-guard` publish recipes (container and runner-backed VM)
  with `if [ -f …review-threads.json ] && [ -f …review-threads.sha256 ]` so an
  absent digest never triggers a `$(cat …)` exit-2 usage error while every round
  with a captured snapshot binds `--review-threads` + `--review-threads-sha256`
  (updated in `scripts/tests/verify-pr-model-proxy.test.js` shell AST allowlist
  and `scripts/tests/qwen-triage-workflow.test.js`).
- **Step 3**: Document container `uid` capture and the rule prohibiting
  root-only `merge-ready` certification on permission/ownership diffs.
- **Follow-up classification**: Require fresh-round adversarial probes (including
  gate false-negative counterexamples) and new mutations whenever `P..H` or a
  mid-round delta adds new production logic.
- **Scope selection**: Add the diff-triggered five-axis **extract-repack and
  fidelity-preserving transform** protocol (source-anchored full differential
  oracle, file-type matrix including FIFOs, hard-link inode topology,
  metadata/ownership/xattrs including symlink-only mismatch and newly injected
  files, and unprivileged execution context).
- **Method & Report item 4**: Add proxy-signal gating false-negative attacks,
  real-binary verification of newly fixed external-tool semantics, and the
  `assertions.json` `reviewCoverage` schema contract.

## Design Decisions and Rationale

- **Fresh evidence on every open finding rather than author or ledger
  exemptions**: Maintainers post independent reviews from the PR author's own
  GitHub account, so neither `author !== pr.author` nor a `no-defect-claimed`
  reply can withdraw a finding. Even the author's `not-measured` reply needs
  evidence on that exact item at the verified head. `no-defect-claimed` remains
  limited to resolved threads with a resolving-commit OID or published citation.
  Bot lifecycle/header exemptions bind to the actual bot author; clean signed
  `/verify-pr` reports retain the separate report-form exemption.
- **Keep `reviewCoverage` inside `assertions.json`**: Avoids adding a new
  mandatory artifact file across CI and local workflows while remaining fully
  valid JSON and backwards compatible with existing consumers.
- **Keep `--review-threads` opt-in at the CLI level while pinning it in
  `SKILL.md` publish commands**: Preserves existing CI sparse-checkout and unit
  invocations while making local `--publish` checks mechanically fail-closed
  whenever `review-threads.json` is present.

## Constraints and Risks

- `review-threads.json` still captures the latest 100 top-level comments
  (`issueCommentCount` discloses truncation when `> 100`); comments beyond the
  100-comment window are outside the mechanical check.
- Prompt-level adherence to the five fidelity axes and mid-round delta probe bar
  still depends on agents following the explicit coverage / _Not covered_
  contract; the new `uid=0` warning and `--review-threads` gate mechanically
  catch the two silent bypasses that enabled `#18581`'s false `merge-ready`.
- `verify-pr-check.mjs` remains free of runtime imports from other repo scripts
  so sparse-checkout CI publish lanes continue to execute standalone.

## Validation Plan and Acceptance Criteria

1. `scripts/tests/verify-pr-prepare.test.js`: verifies `review-sha256` output
   matches `pr<n>-review-threads.json` bytes (and is omitted when fetch fails)
   and `requireBoundary()` records container `uid` (`0`, `1000`, and default
   POSIX `process.getuid()`).
2. `scripts/tests/verify-pr-check.test.js`: verifies `uid=0` warning vs non-root
   silence vs malformed `uid` error, blocking severity tag classification (tags,
   fences, zero/none headings), `#18581`-shaped `extractBlockingReviewItems()`
   cases, cross-PR URL refusal, `reviewCoverage` validation and `report.md`
   citation enforcement, and full CLI host-trust/digest/planted-file checks.
3. `scripts/tests/verify-pr-model-proxy.test.js`: shell AST allowlist passes for
   updated `SKILL.md`, rejects hostile mutations of `review-threads.sha256` and
   `--review-threads`, and pins the new fidelity protocol, mid-round delta bar,
   proxy-signal rule, container `uid` disclosure, and `--review-threads` /
   `reviewCoverage` wiring in `SKILL.md`.
4. ESLint and Prettier pass cleanly on all modified files, plus an isolated
   standalone run of `scripts/verify-pr-check.mjs` confirming zero extra
   dependencies.
