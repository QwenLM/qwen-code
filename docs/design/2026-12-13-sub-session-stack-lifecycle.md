# Sub-session stack lifecycle signals and confirmed cascade sync

[English](2026-12-13-sub-session-stack-lifecycle.md) | [简体中文](2026-12-13-sub-session-stack-lifecycle.zh-CN.md)

Status: implemented in the Web Shell client. Local verification only. No PR.

## Problem

Sub-sessions can each own a worktree and a pull request. These delivery units
form a stack: the base of PR B is the head branch of PR A. The Web Shell shows
each PR on its own. It does not show the relation between them.

Two events break a stack silently:

1. The upstream PR merges. The downstream PR now targets a branch that no
   longer carries the work.
2. The upstream PR's observed head differs from the downstream's recorded
   creation base; the snapshot alone cannot establish ancestry.

A person sees neither event. An agent that rebases without a check can also
force-push over review work.

## Current state

- Worktree isolation records `worktree.branch`, `worktree.baseBranch`, and
  `worktree.baseCommit` on `DaemonSessionSummary`.
- PR bindings record `state` and `activity` on `DaemonSessionPrInfo`.
- The sidebar session tree links a sub-session to its parent. It does not model
  a stack edge between siblings.
- `POST /session/:id/sub-sessions` delivers a prompt to another session. The
  launcher refuses a send from a session to itself
  (`packages/cli/src/serve/create-sub-session.ts`, "A session cannot send a
  message to itself.").

## Goals

- Derive a deterministic lifecycle state for a downstream session.
- Show a compact signal only when the evidence supports one.
- Send a structured sync prompt to the downstream session after a person
  confirms it.

## Non-goals

- No backend, daemon protocol, or SDK change.
- No automatic rebase, push, or PR retarget.
- No scheduler for execution order. The parent session and its tools own that.

## Shared contract consumption

Two adjacent slices add fields to the shared types. This slice reads them
through local optional interfaces, so it compiles and runs before, during, and
after those slices land:

```ts
export interface StackPrInfo extends DaemonSessionPrInfo {
  headRefName?: string;
  baseRefName?: string;
}

export interface StackSession extends DaemonSessionSummary {
  dependsOnSessionIds?: readonly string[];
}
```

An absent field removes one evidence tier. It never produces a warning.

## Upstream resolution

`resolveStackUpstream(sessions, target)` examines sessions in the same
workspace, excluding the target itself. It applies three tiers in order:

1. **PR refs.** The target's base comes from its latest delivered binding that
   actually publishes a `baseRefName`, regardless of state — an open-first pick
   can be a newer binding with no base at all. It is matched against every
   delivered binding of the candidate, not just its open-first pick: a session
   holding a merged PR on the branch the target builds on plus a newer open PR
   on another branch still owns that edge, and the lifecycle is decided on the
   binding that named it. Both PR URLs must resolve to the same repository. The
   repository key is `host/owner/repo` from a `/pull/<n>` URL, HTTP and HTTPS
   spellings name the same repository, and a trailing `/files` or `/commits`
   subpath is accepted while malformed suffixes are rejected. Both selection
   rules share the same repository key and URL spelling rules, so same-workspace
   PR bindings resolve consistently. A branch name that exists in two
   repositories never matches across them.
2. **Git base.** `worktree.baseBranch` or `branch.baseBranch` of the target
   equals `worktree.branch` or `branch.name` of the candidate.
3. **Explicit dependency.** `dependsOnSessionIds` contains the candidate id.
   For a unique declared upstream (after deduplicating ids and dropping self),
   its sole delivery binding supplies blockers when that delivery is not a
   review/verify binding and its valid repository agrees with every downstream
   delivery. Ambiguous or missing siblings expose no PR or session blockers.
   Dependency-only edges never trigger stale, retarget, or sync prompts. See
   [Web Shell: single session dependency (A1)](web-shell-stack-a1.md) for the
   terminal-PR, legacy-state, and repository rules.

A leading `origin/` is dropped from both sides of a branch comparison, so a
base recorded from a remote-tracking ref names the same branch as the
upstream's short head. Only that prefix is dropped: a local branch legitimately
contains slashes (`feat/lower`).

Ties inside one tier resolve by the lowest session id. The answer does not
depend on catalog ordering.

A binding with `source === 'review'` never defines an edge. That binding is a
PR the session reviewed, not its own work.

### Cycle guard

`collectStackDownstream` follows all PR, Git and explicit dependency edges
within the anchor's workspace before the sidebar breaks cycles for display.
Every reachable upstream is excluded from the sync queue. This also covers
cycles that mix evidence types, regardless of session ID ordering.

## Lifecycle states

`deriveStackLifecycle` returns one state. The order below is the precedence
order. For both ends of a branch edge, an existing legacy binding with no
recorded state counts as `open`.

| State                      | Evidence                                                                                                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `upstream-merged-retarget` | The upstream PR is `merged`, the downstream is still in flight, and its PR still targets the upstream branch (or publishes no base).                                                                                           |
| `upstream-updated-stale`   | The downstream is in flight, the upstream PR is `open`, both the upstream `activity.headSha` and the downstream base commit are valid ids, and they differ.                                                                    |
| `upstream-blocked`         | The downstream is in flight and the upstream reports `checks === 'failing'`, `reviewDecision === 'changes_requested'`, `mergeable === 'conflicting'`, `hasTurnError`, `isWaitingForPermission`, or `isWaitingForUserQuestion`. |
| `up-to-date`               | The upstream PR is `open`, both ids are valid and equal, and no blocker is present.                                                                                                                                            |
| `unknown`                  | Anything else.                                                                                                                                                                                                                 |

Three rules keep the signal honest:

- **No fabricated stale.** A missing or malformed id yields `unknown`. The
  accepted id shape is 7 to 64 lowercase hex characters. A prefix of the other
  id counts as the same commit, because Git accepts abbreviated ids.
- **Blockers stay visible.** `blockedReasons` is populated in every state. PR
  activity contributes only while the binding is open or legacy state-less;
  merged or closed PRs never contribute stale check or review blockers. A
  stale verdict therefore still lists the upstream blockers in the panel.
- **Every actionable state requires work in flight.** "In flight" means an
  `open` downstream PR (or a legacy binding without state), or no PR at all
  but a checkout still on the upstream branch. On a dependency-only edge, a
  declared upstream whose sole delivery contributes blockers can also produce
  `upstream-blocked` without a downstream PR or branch; that state offers no
  sync action. A landed or closed downstream is finished, so it never gets a
  stale warning or another sync offer; it keeps only the non-actionable
  verdicts (`up-to-date` or `unknown`). A retarget request is likewise
  satisfied once the downstream PR targets a different base.

The base is the downstream's **creation** commit: `worktree.baseCommit`, then
`branch.baseCommit`, then the top-level `baseCommit` a plain session carries.
That plain field is live-only per the SDK contract (not restored across a
daemon restart), so a cold plain row has none and reports `unknown` until the
session is live again; persisting it is a follow-up. The plain field comes
last, so it can never override a meta value. Only a
worktree creation or reset rewrites the base. A confirmed sync rebases the
checkout but does not rewrite that sidecar, so `upstream-updated-stale` is
creation-base-relative and can outlive a successful rebase. Clearing it on send would hide a genuinely
stale base whenever the agent's rebase failed, so the signal stays until the
recorded base advances.

## Sync prompt

`buildStackSyncFollowUpPrompt` returns text for `upstream-merged-retarget` and
`upstream-updated-stale` only. It returns `undefined` for the other states.

The prompt is English in every UI locale. Commands, refs, and stop conditions
must read the same way for every operator. It names the upstream session, the
PR number, the branch, and the commit ids. It then gives five ordered steps:

1. Run `git status`. Stop and report on a dirty worktree.
2. Run `git fetch origin`. When a stale prompt names a safe branch, use
   `git fetch origin refs/heads/<branch>` so a same-named tag cannot supply
   the tip. Stop and report if fetch fails.
3. For a merged upstream, rebase onto the merged base and retarget the PR. For
   a stale upstream, first check that the clone is not shallow. When the prompt
   names a branch, verify `FETCH_HEAD` and the observed upstream commit resolve
   to the same commit id (stop on failure or mismatch); then check that the
   upstream commit is not already an ancestor of `HEAD`; only exit 1 permits a
   rebase onto that verified commit.
4. Run the targeted checks for the changed files.
5. Report. No force-push without explicit human approval. No skipped conflict
   checks. Stop and list conflicting files on a conflict.

Every interpolated token passes one sanitizer. It replaces C0 and C1 control
characters and backticks with a space, collapses whitespace, and trims. A
session title is then cut at 80 characters.

A ref gets one extra rule. Git accepts `$`, `;`, `(` and friends in a ref name,
and the prompt puts refs in a command position. A ref outside
`[A-Za-z0-9._/+-]` is dropped, not escaped, so the instruction falls back to
"read the base branch of upstream PR #N". An over-long ref is dropped too:
cutting it would name a different, wrong ref.

A dropped head ref removes the branch clause; it never substitutes the
upstream's current checkout, which may have moved off the branch this edge
depends on. The stale step then checks shallow history, verifies any named
fetched branch tip matches the observed head, and checks live ancestry before
instructing a rebase onto the verified commit `<sha>` — the sha still comes
from the matched binding. A
merged binding whose declared `baseRefName` is unusable drops the base clause
the same way and falls back to "read the base branch of upstream PR #N"; it
never borrows the upstream's recorded `baseBranch`. A
recorded base or checkout can be remote-qualified, so the prompt strips a
leading `origin/` before adding its own and never reads `origin/origin/main`.
This strip is `origin/` only: a legacy sidecar that recorded a prefix from a
different remote keeps it as recorded, so the prompt would read
`origin/<remote>/<branch>`. The stacked-base resolver now records the branch
tail for every remote-tracking ref, so such a prefix comes from metadata
written before that change or by another creation path.

## UI

### Anchor semantics

The card is anchored on the **upstream** session and targets a **downstream**
session. The launcher refuses a self-send, so a card that targeted its own
session could never deliver. The anchor is the session whose header renders the
card. The confirmation previews the downstream session that receives the prompt.

### Density

`SessionStackSyncCard` renders nothing without an actionable downstream. It
renders one chip for the highest-priority downstream, with a `+N` suffix when
more are pending. The queue advances after each sync, and `+N` counts only
pending members. Sent decisions are keyed by session, verdict, and upstream
head; once every member is sent the card stays on the last one sent, so its
result survives and the confirm button stays gone, while a later head advance
makes the same member actionable again. Falling back to the first member would
offer the same instruction a second time. `unknown`
and `up-to-date` children occupy no space.

The chip uses `GitCompareArrowsIcon`, an icon already in the bundle. Severity
rides on the icon and the border, not on the label: an 11px amber or red label
on a same-hue tint is unreadable on the light theme.

The target line clamps to two lines. A session that receives a sync prompt can
take that prompt as its auto title, so an unclamped line would grow the panel
to a paragraph. The full name stays available in the `title` attribute.

### Two-step trigger

The chip opens a Radix popover through the shared `Popover` primitive, which
portals into `useWebShellPortalRoot()`. The panel shows the target session, the
upstream change summary, and the blocker list. Opening the panel sends nothing.
Only the confirm button calls `onSendSyncFollowUp(targetSessionId, prompt)`.

A blocked upstream has no confirm button. The panel is informational and the
dismiss button reads "Close".

### Send state

A ref guard and a disabled button block re-entry during a send. Success shows
"Sync request sent" and removes the confirm button. Failure shows the error
detail and keeps the confirm button for a retry.

The panel is keyed on the target id, the verdict, and the upstream head. A new
target, verdict, or head remounts it. This drops a previous confirmation and
result, so a second upstream advance cannot leave the card stuck on "sent",
and an in-flight send cannot report its result onto a different session.

### Touch and RTL

The stylesheet uses logical properties only. Under `(pointer: coarse)` the chip
grows to 32px, the compact trigger to 36px, and the panel buttons to 36px.

## Wiring

- `SessionPrHeaderStatus` accepts an optional `onSendSyncFollowUp`. It renders
  the card only when the host supplies that callback.
- `App.tsx` supplies the callback through `runSendCommand`, the existing
  `/send` path. `runSendCommand` now returns a boolean. A refusal returns
  `false`, and the callback throws so the card cannot claim "sent". Existing
  callers ignore the return value.
- The card reads the workspace session catalog through `useSessionCatalogQuery`
  with `archiveState: 'active'` and a 30s poll. The shared per-client store also
  refreshes the entry on catalog invalidation.
- The card is exported from its own module, so a later slice can mount it in
  `SessionDetailsContent` with one line.

## Localization

New copy lives in `session-stack-lifecycle-messages.ts` for en, ja, zh-CN,
zh-TW, ru, and ar. A transcript stub replaces the module in the export renderer build.
Blocker labels reuse existing keys.

The stub keeps all new copy out of the document bundle: `dist/transcript.js`
contains none of the new identifiers or strings in any language. The catalogs
that survive transcript stubbing (en, zh-CN, ar) still carry one empty-object
spread each, which is the whole measured cost — structure, not copy.

Measured on the integrated tree this PR ships: the document renderer JS is
**2,197,862 bytes** against a recorded `MEASURED_DOCUMENT_RUNTIME_BYTES` of
**2,197,696**, a warning threshold of **2,198,409** and a ceiling of
**2,199,409**. The build passes 547 bytes below the warning line. Component CSS
moved to `export-transcript-document.css` measures 1,953,623 bytes.

## Constraints

- `App.tsx` stays under its 31354-line ratchet ceiling. It measures **31351**
  lines, leaving 3 lines of headroom.
- The export renderer must stay under its byte ceiling. The measured cost is
  catalog structure, not copy.
- This slice on its own touches no file in `packages/core`, `packages/cli`,
  `packages/acp-bridge`, or `packages/sdk-typescript`. The integrated PR does
  change those packages — that is the P0 and P1 slices, described in their own
  designs.

- **The prompt matches the downstream it addresses.** A PR-less downstream can
  reach `upstream-merged-retarget` through its Git base, so the retarget clause
  is emitted only when the downstream actually holds a PR.
- **Hiding the PR trigger closes its popover.** The trigger unmounts when the
  sidebar expands; leaving the open state set would re-open the details popover
  by itself on the next collapse. Focus goes to a still-connected header control.
- **The `+N` count survives a narrow header.** It lives outside the ellipsized
  label, never shrinks, and is part of the accessible name and tooltip — which
  is the only place it can appear in `compact` mode. The count is page-scoped:
  the daemon clamps `pageSize`, the same bound the session list shows.

## Risks

- **Extra catalog entry.** The card subscribes to one more list query while a
  chat header with a PR is open. The 30s cadence and the shared store bound the
  cost.
- **Queue opacity.** The `+N` suffix reports pending downstream sessions without
  naming them. The next one appears after the current sync.
- **Primary binding choice.** A session with several bindings uses the newest
  open non-review binding, then the newest terminal one. A merged older binding
  behind an open newer one does not raise a retarget signal.

## Validation plan

- Unit tests for resolution tiers, repository isolation, cycles, every state,
  the evidence floor, prompt content, and sanitization.
- Component tests for visibility, the confirmation gate, re-entry, failure and
  retry, cancel, compact mode, and the blocked panel.
- A wiring test for the callback gate in `SessionPrHeaderStatus`.
- Catalog parity across the six shipped locales, with an empty transcript stub.
- Build, typecheck, lint, format, and the TS file-size ratchet.
- A real `qwen serve` run with two worktree sessions, driven in a browser, for
  the merged and advanced-head scenarios.

### Executed results

The browser run used real `packages/cli/dist/index.js serve`, an isolated HOME,
real persisted PR sidecars, and Playwright WebKit. The Git edge was real: the
daemon reported `worktree.baseBranch = 'feat/up'` against `branch.name =
'feat/up'`. Eleven scenario assertions passed, including zero sends on open and cancel,
one send on confirm and on double click, the downstream model request carrying
the structured prompt, no signal without a head sha, no confirm button for a
blocked upstream, and a 36x36 coarse-pointer trigger with `dir="rtl"` and no
horizontal overflow at 390px. The target line measured 36px against 90px of
content, so the clamp holds. Chromium is not installed on this machine, so that
arm is not covered. See `.qwen/e2e-tests/2026-12-13-sub-session-stack-lifecycle.md`.

## Acceptance criteria

- No signal renders without deterministic evidence.
- A cycle produces no downstream edge.
- The same branch name in two repositories produces no edge.
- A send happens only after a confirm click, and only once per confirm.
- A failed send shows an error and allows a retry.
- The downstream session receives the structured prompt.
- The export renderer stays under its byte ceiling and carries no new copy.

## Open questions

- Should the panel list every pending downstream session instead of a `+N`
  suffix? This waits for feedback on the queue behavior.
- Should a blocked upstream suppress the stale verdict instead of ranking below
  it? The current order follows the state enumeration.
