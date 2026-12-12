# Active-First Session PR Ordering and Multi-PR Summary in Web Shell

[English](2026-12-11-web-shell-active-pr-priority.md) | [简体中文](2026-12-11-web-shell-active-pr-priority.zh-CN.md)

**Status:** Implemented
**Date:** 2026-12-11

## Problem and current state

A session sidecar (`<chatsDir>/<sessionId>.pr.json`) stores bound pull requests in ascending binding order (oldest first, newest last). Web Shell previously projected that list strictly by position:

1. Compact summary badges (`SessionPrBadge` on sidebar session rows, `SessionOverviewPanel` cards, and `SessionRow` picker dialogs) always selected the last openable entry (`openable[openable.length - 1]`).
2. When the newest bound PR became `merged` or `closed` while an earlier PR in the same session was still open, the badge switched to the merged/closed PR, hid all attention signals (because `derivePrAttention` clears signals on terminal states), suppressed the autofix watch indicator (guarded by `isPrOpenForAutofix(latest.state)`), and opened the already-finished PR on click.
3. The badge hover tooltip displayed only the selected PR and did not summarize the other bound PRs when `multiple` was true.
4. `SessionDetailsContent` (shared by the desktop details popover and the mobile `SessionActionSheet`) and the sidebar autofix PR menu simply reversed `session.prs`, placing finished PRs above open PRs and forcing users—especially on mobile screens—to scroll past terminal PRs before reaching active work.

## Goals

1. Keep sidecar persistence order unchanged (oldest-first binding order remains the storage contract).
2. Promote active (non-terminal) bound PRs ahead of terminal (`merged` / `closed`) PRs across Web Shell summary badges, details popovers/sheets, and sidebar autofix menus via one shared ordering helper.
3. Restore visibility of attention signals, watch indicators, and direct click-through for remaining open PRs once the latest bound PR merges or closes.
4. Keep multi-PR inspection concise: summarize other PRs inside the badge tooltip and collapse multiple terminal PRs in `SessionDetailsContent` when active PRs are present.

## Non-goals

- No change to `session-pr-service.ts` sidecar storage order, cap eviction, or daemon catalog serialization.
- No dynamic reordering by attention severity (avoiding unpredictable badge number jumps as checks or comment acknowledgements change).
- No change to `ChangeOverviewPanel` (`useChangeOverview.ts`), which represents chronological delivery artifacts rather than active PR monitoring.
- No clickable links inside the Radix badge tooltip (it remains a read-only summary; interactive links, refresh, and autofix controls live in `SessionDetailsContent`).

## Proposed behavior

### 1. Shared display ordering and primary PR selection

Export three pure helpers from `packages/web-shell/client/components/SessionPrBadge.tsx`:

- `isTerminalSessionPr(pr)`: implemented as `!isPrOpenForAutofix(pr.state)`, keeping the partition predicate an exact complement of the autofix launch gate. Both `'open'` (including drafts, whose draft bit lives in `activity.isDraft`) and `undefined` (newly bound, not yet refreshed) are treated as active. A `satisfies Record<NonNullable<DaemonSessionPrInfo['state']>, boolean>` test table pins `open: false`, `merged: true`, `closed: true`, plus `undefined: false`; it does not compare the function against its own negation.
- `partitionSessionPrsForDisplay(prs)`: filters via `openableSessionPrs`, traverses in reverse binding order, and partitions into `{ active, terminal }`, preserving newest-bound-first order inside each group.
- `orderSessionPrsForDisplay(prs)`: returns `[...active, ...terminal]`, so index `0` is always the newest active PR when any exists, or the newest terminal PR otherwise.

Why newest-bound-first inside the active group: when a session with an open PR `#101` creates a new PR `#102`, the badge immediately reflects `#102` as expected; once `#102` merges, the badge automatically falls back to `#101`.

### 2. Compact PR badge and hover tooltip summary

- `SessionPrBadge` partitions via `partitionSessionPrsForDisplay(prs)`, forms `ordered = [...active, ...terminal]`, and selects `primary = ordered[0]`.
- Link target, icon, `#N (+M)` label, `aria-label`, click acknowledgement, attention signals, and the `isPrOpenForAutofix(primary.state)` watch guard all bind to `primary`. When all bound PRs are terminal, `isPrOpenForAutofix(primary.state)` remains `false`, preventing stale watches from ever announcing a merged/closed PR as watching.
- When `ordered.length > 1`, the tooltip appends an "Other PRs" section listing `otherPrs = ordered.slice(1)`:
  - Every remaining active PR is listed individually with its state icon, `#number`, and its highest-priority signal (`selectPrimaryPrAttentionItem(described) ?? described.items[0]`) or state label (such as `Draft`).
  - Remaining terminal PRs are listed individually when there are at most 2 (`TOOLTIP_MAX_INDIVIDUAL_TERMINAL_PRS = 2`), and otherwise collapsed into one count line (`Merged / closed PRs (N)`).

### 3. Session details popover / mobile sheet ordering and terminal collapse

- `SessionDetailsContent` calls `openableSessionPrs(session.prs ?? []).reverse()` and pairs each openable catalog PR with its resolved refresh override (`{ catalogPr, pr }`) before partitioning into `activeEntries` and `terminalEntries` via `isTerminalSessionPr(entry.pr)`. Reversal happens after canonical-URL deduplication, so the newest occurrence of a repeated binding wins.
- Keeping `{ catalogPr, pr }` paired prevents index misalignment when an active PR moves ahead of a terminal PR and is refreshed in place.
- Closing-issue deduplication continues to iterate `newestFirstEntries` (newest binding first) so a newer terminal PR's `completed` issue status is not shadowed by an older active PR's stale `open` snapshot, and issues closed by collapsed terminal PRs stay visible.
- `shouldCollapseTerminalPrs = activeEntries.length > 0 && terminalEntries.length > 1`:
  - A single terminal PR alongside active PRs stays inline at the bottom (1 row), avoiding replacing one link row with a one-row toggle button that adds an extra tap without saving vertical space.
  - Two or more terminal PRs alongside active PRs collapse by default behind a toggle button (`aria-expanded`, `min-height: 44px` in `variant="sheet"`), expanding in place without closing the popover/sheet.
  - All-terminal sessions never collapse.
  - Expansion state resets whenever `session.sessionId` or `resetSignal` changes.
- `WebShellSidebar` reuses `orderSessionPrsForDisplay` for the session action menu's autofix PR entries. Its row action-width reservation asks only whether any binding is openable (`hasPrBadge`): deduplication cannot empty a non-empty set, so it calls neither helper.

### 4. Localization

Add `sidebar.sessionPrOtherHeading` and `sidebar.sessionPrCompletedCount` across all five supported locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) while keeping `pr-attention-messages.transcript-stub.ts` empty.

## Validation plan and acceptance criteria

- Unit tests in `SessionPrBadge.test.tsx`, `SessionDetailsTooltip.test.tsx`, and `i18n.test.ts` cover:
  - active-first partitioning, newest-within-group order, draft/stateless handling, all-terminal fallback, and invalid-URL filtering;
  - badge promotion, signal visibility, and autofix watch dot behavior when the latest PR merges vs. when all PRs are terminal;
  - tooltip "Other PRs" listing for 0, 1–2, and 3+ other terminal PRs plus active signal tones;
  - details ordering, `terminal === 1` inline vs. `terminal >= 2` collapsed toggle, all-terminal non-collapse, reopen/session-switch reset, issue deduplication precedence, and post-reorder single-PR refresh pairing;
  - five-locale parity and `zh-TW` glyph checks.
- Typecheck, lint, format check, `ts-file-size-ratchet.mjs`, and full `packages/web-shell` unit + Playwright mobile/desktop verification pass.

## Follow-up: review items landed after the first merge

The first slice merged as `ba2942d2881`. Five review items were still open against it and are resolved by this follow-up, all verified on that merge commit before changing anything.

1. **Row identity must not depend on display group.** Group-prefixed row keys (`active-0-402` → `terminal-0-402`) made React unmount a PR row when a background catalog update flipped its state, dropping the keyboard focus resting on it — a regression against the pre-change single-array rendering. Rows are now keyed by the catalog URL, which is already this component's unique binding identity, and the non-collapsing case renders from **one** array slot. Both mechanisms are load-bearing independently: restoring a state-dependent key, or splitting the rows back into two sibling JSX slots while keeping the URL key, each turns the focus witness red. Because the key is now the URL rather than an index composite, the entry list also collapses repeated binding URLs to their newest occurrence — the reader validates shape, not uniqueness, so a hand-edited sidecar repeating one binding must render one row instead of emitting duplicate keys.
2. **Other-PR attention is derived only while the tooltip is mounted.** The section moved into its own component so the per-row derivation no longer runs in the badge body on every sidebar re-render while the portal is closed. The witness counts derivations rather than timing them, with a positive control proving the spy observes the primary PR.
3. **Per-row state icons are pinned.** The row label comes from the signal/state text, so a regression drawing the primary PR's glyph on every row previously left text, attributes and tone classes untouched. The tooltip test now asserts each row's icon class, including a draft active row.
4. **One source of truth for the terminal-state set.** `isTerminalSessionPr` is defined as the complement of the autofix launch gate instead of re-declaring the same two literals, so both predicates move together when a new state is introduced. A `satisfies Record<NonNullable<DaemonSessionPrInfo['state']>, boolean>` table pins classification for every real SDK state, including `undefined` as active; the table is not a self-comparison against the same implementation.
5. **The badge-width boolean stops building arrays.** Neither ordering nor deduplication can turn a non-empty binding list empty, so the row action-width reservation only asks whether any binding is openable; the ordering helper stays only where the order is consumed.

Verification for this follow-up: 9 Web Shell unit files 289/289, six targeted mutations all killed (state-dependent key, two JSX slots, constant row icon, divergent terminal literal plus a new gate state, eager derivation in the badge body, removed duplicate-URL collapse), typecheck, lint, format check and the file-size ratchet all pass with `WebShellSidebar.tsx` held at its existing ceiling. Item 5 is an allocation-only cleanup with identical semantics, so it has no behavioral mutation; it is covered by the unchanged sidebar suites.

## Follow-up round 2: merge, test-size gate, and the triage escalation

Merging `main` brought a diff-scoped test-file size guard. Run through its own evaluator, appending the new suites to the two existing test files was **blocking**: the details suite is above the 2,500-line hard ceiling and grew by more than the allowed +30 net lines, and the badge suite drew an advisory. The new coverage therefore lives in two topic siblings — one for PR row identity, one for the badge's other-PR summary — and the two original files return to their pre-change content. The guard's evaluator now reports no red and no yellow. No bypass label is used.

The triage review escalated three points to a maintainer. Two do not hold against the code, and both are now pinned by assertions rather than argued in prose:

- **The all-terminal DOM did not lose a container.** The collapse-list wrapper only ever existed inside the expanded collapse branch; the non-collapse branch rendered terminal rows directly, both before and after this change. A test now pins that an all-terminal session renders inline rows with no toggle, no collapse list and no section wrapper.
- **State-less bindings are not terminal.** The launch gate returns `true` for `undefined`, so its complement is `false`. The complement test asserts `isTerminalSessionPr({}) === false` alongside the rest of the state domain, so the partition is unchanged rather than widened.

The third point was a genuine coverage gap and is now closed: an open tooltip must pick up a background catalog update to a non-primary PR. A test opens the tooltip, changes that PR's activity through the catalog (not an acknowledgement) and asserts the open row updates. Freezing the summary rows at first mount turns it red.

Residual boundary, unchanged by this PR: the row-identity guarantee covers the **non-collapse** branch only. In that branch a state flip keeps the row in one JSX children slot, preserving its DOM node and keyboard focus. Once the terminal group is active, terminal rows live in a separate collapse-list slot. If activating the collapse removes the focused row from view, focus falls back to the document body; if the user has already expanded that list, the row remains visible but is remounted. The same is true of a row moving between the active list and an expanded terminal list. A control arm restoring the previous two-slot rendering produces the identical outcome, so this is inherent to the collapse feature rather than a regression from the identity change.

An undirected audit pass then caught a cross-surface drift this PR had introduced: collapsing repeated URLs only in the details list left the badge counting a binding the list no longer rendered (`#902 +2` / "3 total" against two rows). A control arm with the collapse removed restored three rows against the same badge, confirming the drift came from the local dedupe rather than the badge. The collapse therefore moved into the shared openable-binding helper, so the badge count, the details rows, the autofix menu and the row-width reservation all read one set (the reservation stopped reading that set in the seventh round, when it became a boolean — see below); the details list keeps no second dedupe. A cross-surface test pins the badge overflow against the row count, and removing the shared collapse turns it red.

Verification for round 2: the two topic siblings plus the restored originals and the neighbouring suites pass 223/223 before the extra witnesses; after adding the open-tooltip refresh, all-terminal shape and cross-surface cases the nine related files pass 277/277 and the overview/picker suites 198/198. Three new witnesses are mutation-killed (frozen summary snapshot, all-terminal rows wrapped in a collapse list, shared URL collapse removed). Full repository build exits 0.

Real-environment verification, no mock daemon: the packaged CLI served a throwaway runtime and workspace, sessions were created through the real session route and bindings written through the real metadata route, and a real browser drove the served Web Shell. Twelve assertions passed: the badge promoted the open PR over a merged tail with a matching overflow count and details order; a real metadata flip delivered the merged state to an already-open **non-collapse** popover while the focused row kept the same DOM node and the keyboard focus, with a single terminal PR staying inline; and a hand-edited sidecar repeating a binding URL produced agreeing badge and row counts. The daemon collapses a repeated same-number binding **only when a live-matched entry exists in the catalog merge**; its persisted-only reader preserves every valid entry, so the client-side canonical-URL collapse is the only guard for those sessions. The standalone `/pr` command output and `ChangeOverviewPanel` intentionally keep their own projections and may still show a repeated binding; changing those surfaces and deduplicating the core reader are outside this PR's scope.

## Follow-up round 3: canonical binding identity and evidence hardening

The re-review found seven items in the first follow-up. The binding helper now deduplicates by `canonicalSessionPrUrl(pr.url)` **only for comparison**, keeping the selected entry's own raw catalog URL for row identity, click-through and per-URL refresh overrides. Trailing-slash variants therefore collapse without changing that identity. The newest occurrence still wins; a separate test pins the surviving merged glyph as well as the single row and the absence of badge overflow.

The terminal-state witness now uses a `satisfies Record<NonNullable<DaemonSessionPrInfo['state']>, boolean>` table. It pins `open: false`, `merged: true`, `closed: true` and separately `undefined: false`; draft PRs remain described by `activity.isDraft`, not a nonexistent `state: 'draft'`. The lazy-tooltip absence check queries `document`, because tooltip content is portaled outside the badge mount container. The corrected call order in the details view is `openableSessionPrs(...).reverse()`, so deduplication occurs before choosing the newest binding.

Two guarantees were narrowed to their actual code boundaries rather than silently extended. A repeated same-number binding collapses in the daemon catalog merge only when a matching live entry is present; the persisted-only reader preserves all valid entries, so the client canonical collapse protects those sessions. The standalone `/pr` list and change-overview projection may still show that repeat. The row/focus identity guarantee is explicitly limited to the non-collapse branch: a row entering an already-expanded terminal list is still visible but remounts, matching the old behavior instead of being described as not rendered.

Verification for this round (measured at commit `9ca8a066db9`): eleven related Web Shell unit files 491/491, covering the changed surfaces rather than the entire repository suite; all four targeted mutations killed (raw-URL comparison, oldest-copy retention, flipped open classification, and dropped closed classification). The production file-size ratchet, typecheck, lint and Prettier checks pass. Desktop and mobile Chromium E2E pass 8/8. Real CLI daemon and browser scenarios pass 17/17, covering active-first selection, non-collapse row identity/focus, a canonical trailing-slash duplicate in a persisted session, and the disclosed expanded-list remount. Both daemon exits were confirmed by exit events.

## Follow-up round 4: ChatPane binding order and session-tree coexistence

The second review found that `ChatPane` pre-reversed its input before calling the deduplicating helper, so the helper's newest-wins rule retained the oldest copy. The caller now uses `openableSessionPrs(prs).at(-1)`, and the helper documents its binding-order precondition (oldest first). The focused pane test repeats one canonical binding with the merged copy last: the old call renders `#602` and fails; the new call renders `#601` with the merged glyph and passes.

The session-tree merge keeps both features in one details view. Parent and child lineage rows appear before active and terminal PR rows; the sidebar's action-width reservation combines openable PRs, goal markers and tree child counts. A joint test pins the node order `parent → children → active PR → terminal PR` so neither feature can silently drop the other.

Verification for this round (measured at commit `3d42b3a1276`, under Node 22 as CI runs it; the commit that records this section changes documentation only): fifteen related Web Shell unit files pass 556/556 — the changed surfaces and their neighbours, not the whole repository suite. Three targeted mutations are killed at their assertions: restoring the pre-reversed pane call fails the pane fixture on `#602`, moving the PR rows ahead of the lineage rows fails the joint order fixture, and dropping the PR term from the action-width reservation fails the sidebar badge-row fixture. The repository build and typecheck, the Web Shell package lint (Oxlint and ESLint), Prettier for that package and these documents, the diff-scoped test-size evaluator (0 red, 0 yellow) and the file-size ratchet pass; this PR changes no ceiling.

Playwright passes 18/18 on Chromium (sixteen desktop, two mobile) and 2/2 on WebKit in a Debian 12 container for the mobile PR-decision spec. That spec's two touch-target assertions measure the rendered box again, with a 0.01px tolerance: WebKit reported a 44px box as 43.99997, which is float noise in its device-pixel geometry and not a smaller target. An earlier revision of this round read the declared CSS `min-height` instead; that was replaced because the declaration does not follow the rendered box — measured on both engines, a control with `min-height: 44px` still reports `44px` while its box is 22px under a half-scale ancestor and 19px when displayed inline. Lowering the two controls to 40px turns both assertions red (`Received: 40`).

Real-environment verification, no mock daemon: the packaged CLI served a throwaway runtime and workspace, the session was created through the real session route, two bindings were written through the real metadata route, and after a daemon restart a real browser drove the served Web Shell through Split View. Six assertions pass: the session route creates the session; the persisted reader returns all three bindings after a hand-edited sidecar appends a merged trailing-slash copy of the first PR; the live catalog returns two; the pane chip reads `#602`; its glyph matches the live open state; and the page reports no error. Both daemon exits are confirmed by exit events. This scenario is deliberately narrower than the defect. The daemon's catalog merge collapses a repeated same-number binding whenever the session's live entry holds that number, so the real path hands the pane two bindings and the old and the corrected call both select `#602` there. It verifies the live wiring of the corrected call only; which duplicate survives is pinned by the pane fixture above.

## Follow-up to the fourth review: canonical fallback parity and the row key's witness

The fourth review left three suggestions, all taken. The shared helper's doc now states its contract — the input is in binding order, a binding that a later entry repeats is one entry, and the newest occurrence is kept — instead of leaving it in a body comment, so the rule sits where every caller reads the signature. The client's canonical PR URL fallback now mirrors core: a URL that passes the scheme check but is rejected by the URL parser (an out-of-range port) is lowercased and stripped of trailing slashes, where the client used to return it only trimmed (from the ninth round on, that fallback also drops the query and the fragment — see below). Two same-numbered bindings from different repositories are now pinned as two rows.

Verification for this follow-up (measured at commit `f98f41f6150`, under Node 22): sixteen related Web Shell unit files pass 595/595. Two new tests pin the fallback — its value for a rejected URL, and the collapse of a rejected pair to its newest copy — and are red on the previous fallback. A third pins the two-repository pair: two groups that both carry the number, each with its own link, and no duplicate-key console error; keying rows by number fails it on that warning. The three earlier mutations are still killed. Playwright passes 18/18 on Chromium and 2/2 on WebKit in the container, and the real-daemon scenario passes 6/6, both re-run on this tree; neither reaches the fallback branch, since every URL there parses. One precision recorded for the fallback: the daemon matches a written binding by its own canonical key, so two rejected copies coexist only in a hand-edited sidecar.

## Follow-up to the fifth review: a behavioural witness for the row key

The fifth review pointed out that the two-repository case separated a URL key from a number key only through the text of React's development warning, which a reworded `react-dom` or a production build does not emit. The case now re-renders after a background update merges the newer binding, which moves that row behind the still-open one, and asserts that the link which showed the newer PR keeps showing it and carries the merged glyph, that the other row keeps its open glyph, and that nothing is logged to `console.error`. With rows keyed by number each updated row takes over the row at its position, so the link that showed the newer PR comes back showing the older one: the mutation fails at that link, with no dependence on a warning string.

Verification for this follow-up (measured at commit `21f4a4d1807`, Node 22): the row-identity file passes 6/6, and the number-key mutation fails this case at the link assertion. The Web Shell package lint, Prettier and typecheck pass. No production code changed in this follow-up, so the Playwright and real-daemon results recorded for `f98f41f6150` still describe this tree.

## Follow-up: the second merge of `main`

Merging `main` at `f197feea1c4` brings in the two fixes that had kept `Linux unit tests (shard 2/2)` red for every pull request, neither of them part of this change: the broker-gate port case (#20056) and the four bridge shutdown cases aligned with the retry contract of #16771 (#20065). No file under `packages/web-shell` differs from `21f4a4d1807`, so the mutation results recorded above still describe this tree.

Verification (measured at merge commit `841c5c0e6a3`, Node 22): the repository build, the Web Shell package lint, Prettier and typecheck, the diff-scoped test-size evaluator (0 red, 0 yellow), the file-size ratchet, the CI budget and the workflow-size gate pass; the sixteen related Web Shell unit files pass 595/595; Playwright passes 18/18 on Chromium and 2/2 on WebKit in the container.

The real-daemon scenario passes 6/6, with one disclosure. Its first run answered the session create with `504`: a plain create that outruns the child's initialize budget is documented as `init_timeout` with `Retry-After` and `sideEffectPossible: false`, the machine was at a load average of about 42, and the rerun on the same tree created the session on the first attempt and passed all six assertions. The first run's response body was not captured, so the code is inferred from the status and the contract rather than read. The scenario now retries that status per the contract, as the repository's own process test does.

## Follow-up to the seventh review: a gated dedupe key and a cheaper reservation

The seventh review recorded two deferred suggestions in its body, outside any inline thread. Both were checked against the code and taken.

The shared helper computed a binding's canonical dedupe key before the openability gate. The daemon's reader refuses a sidecar entry whose URL is missing or malformed, so nothing reaches the client that way, but the merge-base helper filtered such a binding out while the new one threw: the key fell back to `url.toLowerCase()` on `undefined`. The gate now runs first, and a test pins that a binding without a URL is dropped rather than thrown. With the old order restored, that test fails with the `TypeError`.

The sidebar's action-width reservation called the deduplicating helper only to learn whether the badge would render, canonicalizing every binding's URL on every render. It now asks whether any binding is openable, which is the same boolean, since deduplication cannot empty a non-empty set. Measured on 100 rows carrying one to three bindings each, one pass costs 0.008 ms instead of 0.17 ms. The existing sidebar case still separates the wrong forms: ignoring the gate, dropping the term and treating any URL as openable each turn it red.

Verification for this follow-up (measured at commit `0c8209917c0`, Node 22): the sixteen related Web Shell unit files pass 596/596; the Web Shell package lint, Prettier and typecheck pass; the diff-scoped test-size evaluator reports 0 red and 0 yellow; the file-size ratchet, the CI budget and the workflow-size gate pass. Playwright passes 18/18 on Chromium and 2/2 on WebKit in the container; the real-daemon scenario passes 6/6, creating its session on the first attempt at a load average of about 20.

## Eighth round: merged `main` again; the eighth review's three deferred notes

`main` had moved thirty commits since the last merge, #19931 and #19883 among them, and this PR conflicted in two files. In the sidebar, #19931 had hoisted the badge boolean into `hasPrBadge`; the merge keeps that name and its three consumers, and only its definition differs from `main`: it asks whether any binding is openable rather than calling the ordering helper, which is the same boolean. In the mobile decision spec, #19931 already measures the touch targets as rendered boxes with its own tolerance, so this PR's copy of that assertion is dropped and the file now matches `main` exactly. On every other file the PR's delta is line-for-line what it was before the merge.

The eighth review recorded three deferred notes in its body, outside any inline thread. All three were checked against the code and taken.

**Stale wording, this PR's own miss.** Once the previous round stopped calling the deduplicating helper from the width reservation, the helper's JSDoc and this document still said the reservation used it. Both now say the reservation only asks whether any binding is openable.

**The badge deduplicated the same list twice.** It partitioned the bindings through the deduplicating helper on every render and deduplicated them again in the effect that baselines attention. The dedupe now runs once per binding list and is memoized on it; the partition and the baseline effect read that one set. A test counts URL constructions: a non-primary binding's URL is parsed once on mount and not again on a re-render with unchanged bindings. Restoring the second dedupe fails the first assertion (parsed twice on mount), and dropping the memoization fails the second (parsed again on the re-render).

**The row-identity witness could not fail for a remount.** It captured the newer PR's link before the catalog update and asserted the captured node's `href` afterwards. A remount leaves that node detached with its old `href`, so the assertion held for a remount as well — measured: with the row key made to change on a state flip, the old assertions pass. The case now also requires the captured link to still be connected and to be the node rendering that PR. With that key it fails at the connectedness assertion; keyed by the PR number, it still fails at the `href` assertion.

Verification for this round (measured at commit `c7cbb780ffc`, Node 22, on a machine whose one-minute load average stayed between 35 and 72): the repository build passes; the sixteen related Web Shell unit files pass 599/599 with the test timeout raised to 60 s for that local run. At the default 5 s, one to four cases of the overview panel's delete-batch family timed out in three of four runs; an interleaved A/B against the badge with this round's change reverted measured the same durations for both arms (medians of 7.4 / 3.9 / 4.2 / 4.5 s against 7.4 / 4.2 / 4.9 / 4.1 s), so those timeouts come from the load, not from this change. The Web Shell package lint, Prettier and typecheck pass; the diff-scoped test-size evaluator reports 0 red and 0 yellow; the file-size ratchet, the CI budget and the workflow-size gate pass. Playwright passes 18/18 on Chromium and mobile Chromium and 2/2 for the decision spec on WebKit in the Debian 12 container. The cases that were red in CI on the previous heads pass on the merged tree: the settings-mobile smoke case on WebKit and on mobile Chromium, and the files smoke case on Chromium. The real-daemon scenario passes 6/6, creating its session on the first attempt.

## Ninth round: `main` merged a fourth time; the ninth review's three deferred notes

`main` had moved again since the last merge, and `Linux unit tests (shard 2/2)` had gone red on it for a new reason: one case of `hosted-harness-telemetry.test.ts` had hung since #20093, and #20109 fixes it. On the previous head that shard failed with exactly that one case (`1 failed | 19313 passed`) and nothing in this PR's area. The merge brings in that fix and touches no file under `packages/web-shell`; on every file the PR's delta is line-for-line what it was before the merge.

The ninth review recorded three deferred notes in its body, outside any inline thread. All three were checked against the code and taken.

**The parser-refused key kept the query and the fragment.** The parse branch of the client's `canonicalSessionPrUrl` keys a URL by origin and path, but a URL the parser refuses was keyed by the whole lowercased string, so such a URL and its cache-buster counted as two PRs. The daemon's reader validator checks a binding URL's length, its `http(s)` prefix and the absence of control characters, and the client's openability gate checks the prefix alone, so that fallback is reachable from a hand-edited sidecar — the input class the dedupe exists for. The fallback now drops the query and the fragment like the parse branch. Two tests pin it: the key itself (`…/pull/42/?w=1#diff` becomes `…/pull/42`) and the dedupe (a binding repeated with and without a cache-buster collapses to its newest copy). Restoring the previous fallback fails exactly those two and leaves the trailing-slash case green, so each case has its own witness. Core's `canonicalSessionPrUrl` keeps the query and the fragment of a parser-refused URL; its key decides how the daemon's writers match a re-bind, so it is left as it is and the client's doc comment states the difference.

**The second-round section contradicted the rest of this document.** It still said the row-width reservation reads the shared deduplicated set, which stopped being true in the seventh round. The sentence now says when that changed and points forward.

**The autofix menu had no test for a repeated binding.** The menu reads the shared ordering helper, so it had silently gained the dedupe. A sidebar case now binds five entries in which #401 appears twice, its newer copy merged, and asserts that the menu offers autofix for the two active PRs only, once each, newest binding first. Skipping the dedupe and keeping the oldest copy each add the `#401` entry; a menu that reads the raw binding order fails the case alone — all three turn it red.

Verification for this round (measured at commit `a45060b9954`, Node 22, on a machine whose one-minute load average stayed between 5 and 44): the repository build passes; the sixteen related Web Shell unit files pass 601/601 with the test timeout raised to 60 s for that local run; the Web Shell package lint, Prettier and typecheck pass; the diff-scoped test-size evaluator reports 0 red and 0 yellow; the file-size ratchet, the CI budget and the workflow-size gate pass. Playwright passes 18/18 on Chromium and mobile Chromium, 2/2 for the decision spec and 2/2 for the settings-mobile smoke case on WebKit in the Debian 12 container, 2/2 for that smoke case on mobile Chromium, and 1/1 for the files smoke case on Chromium. The real-daemon scenario passes 6/6 against the daemon built from the merged tree, creating its session on the first attempt. Nine unit mutation witnesses and two touch-target CSS mutations are each killed at their target assertions: four of the unit ones are new this round (the previous fallback, a skipped dedupe, the oldest copy kept, the raw menu order), and the other seven are carried from earlier rounds.

## Tenth round: the tenth review's one deferred note

The tenth review recorded one deferred note in its body, outside any inline thread. It was checked against the code, measured, and taken, in code commit `f31521ae998`.

**The parser-refused key stopped ignoring surrounding whitespace.** Aligning the fallback with core in the fourth round replaced the merge base's `url.trim()` and dropped the trim. The parse branch is insensitive to padding, because the URL parser ignores surrounding whitespace, but the fallback then keyed a copy padded with a trailing space differently from its unpadded twin — measured: `…/pull/42  ` against `…/pull/42`. A trailing space does reach the fallback: it passes the daemon's validator, which refuses control characters but not a space, and the client gate trims only for its own prefix test. A leading space or a tab is refused by the daemon together with the whole list, so it is not reachable that way. The fallback now trims first. Two tests pin it: the key itself and the dedupe (a binding repeated with a trailing-space copy collapses to its newest copy). Removing only the trim fails exactly those two and leaves the query-only and trailing-slash cases green. Core's fallback keeps such a URL's whitespace as well; the client's doc comment states all three differences.

Verification for this round (measured at commit `f31521ae998`, Node 22, on a machine whose one-minute load average stayed between 38 and 61 for the gates and the chain, and between 60 and 103 for the rerun mentioned at the end of this paragraph): the Web Shell package build passes; the sixteen related Web Shell unit files pass 602/602 with the test timeout raised to 60 s for that local run; the Web Shell package lint, Prettier and typecheck pass; the diff-scoped test-size evaluator reports 0 red and 0 yellow; the file-size ratchet, the CI budget and the workflow-size gate pass. Playwright passes 18/18 on Chromium and mobile Chromium, 2/2 for the decision spec and 2/2 for the settings-mobile smoke case on WebKit in the Debian 12 container, and 1/1 for the files smoke case on Chromium. The real-daemon scenario passes 6/6, creating its session on the first attempt. Ten unit mutation witnesses and two touch-target CSS mutations are each killed at their target assertions; removing only the trim fails exactly the two new cases. One local arm is disclosed rather than counted as a first-run pass: the settings-mobile smoke case on mobile Chromium failed once inside the chain — the navigation had not rendered 20 s after a reload — and an unchanged rerun of the same command passed 2/2.

CI on `4885f7b4e0e`, the head before this round: every check the merge ruleset requires passes except `Approval gate`, which waits for a review. That includes `Test (ubuntu-latest, Node 22.x)` and with it `Linux unit tests (shard 2/2)`, red on earlier heads. The two shards of `web-shell E2E Smoke`, which the ruleset does not require, are red. Shard 2/2 reports three 60-second test timeouts, all in specs this change does not touch (`web-shell.standalone.spec.ts` and `web-shell.transcript-composer-alignment.spec.ts`), and those three cases pass on this tree locally (3/3). Shard 1/2 started all 446 of its tests and was stopped at the job's time limit before printing a summary, reporting no failed case. In the same window #19881's smoke shard reported the same timeout signature (one failed, three flaky, 1.2 h). Both shards are recorded as slow runners rather than as this change.
