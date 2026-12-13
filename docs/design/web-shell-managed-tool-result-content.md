# Web Shell: Unified Managed Tool Result and Artifact Content Layer

[English](web-shell-managed-tool-result-content.md) | [简体中文](web-shell-managed-tool-result-content.zh-CN.md)

Status: implemented in this change (S6 of the Managed/Daemon right-panel
unification initiative). Verification results are recorded in the PR's E2E
report comment.

## Problem statement

The Managed Web Shell renders a tool result's captured output through
`ManagedToolResultPanel`, while the Daemon Web Shell renders tool call text
through the shared `ToolCallDetail` view used by the trajectory inspector and
the turn-calls panel. The two content layers have drifted:

- The Managed approved preview and artifact byte pages render as bespoke
  `<pre>` blocks. A JSON excerpt gets no code presentation, while the same
  bytes in a Daemon tool result render as a highlighted, copyable code block.
- The Managed content has no copy interaction at all; the Daemon trajectory
  inspector offers per-section copy with copied/failed feedback.
- `ManagedToolResultPanel` is dialog-only. The shared right-panel container
  (S1) cannot embed the Managed output content without nesting a second
  dialog inside the panel ("double panel").

The result is an inconsistent experience between the two surfaces and two
places to fix every mobile, theme, i18n, and accessibility issue.

## Current state

- `packages/web-shell/client/components/artifacts/tool-call-content.tsx`
  exports `ToolCallDetail`: valid JSON renders as a fenced code block through
  `Markdown` (Shiki highlighting with size guards and a built-in copy
  button), an explicit language renders as that code, anything else stays a
  plain sanitized `<pre>`. Text passes `capEscapedText`, which applies
  `sanitizeControlChars` (C0/C1 control bytes and Unicode bidi controls) and
  a length cap (default `MAX_TOOL_PAYLOAD_LENGTH = 4000`).
- `packages/web-shell/client/components/managed/ManagedToolResultPanel.tsx`
  renders, inside a `Dialog`: the execution/capture/delivery summary badges,
  the approved preview as a plain `<pre>`, artifact selection chips, and
  `ManagedArtifactContent` — a bounded byte-range reader (64 KiB pages, LRU
  page cache, UTF-8 boundary priming) with previous/next paging, a download
  button gated by `reader.canDownload`, and per-artifact access checks
  (`can_read_content`, `availability`, revision/sha256 match) before any byte
  read. `ManagedArtifactContent` is also embedded by
  `ManagedArtifactLibraryPage` and `ManagedTaskPanel`.
- The Daemon shell-stream surface (`ShellToolOutput`) renders raw stdout as a
  plain `<pre>`; only structured tool text goes through `ToolCallDetail`.

## Goals

1. One content presentation layer for tool result text on both surfaces:
   Managed reuses the existing Daemon `ToolCallDetail` view instead of its
   own preview renderer. No copied UI.
2. Interaction parity where the data allows it: copy with copied/failed
   feedback on Managed artifact pages, using the shared clipboard utility
   and the same i18n keys as the Daemon trajectory inspector.
3. An embeddable, dialog-free `ManagedToolResultContent` export so S1's
   shared container can host the Managed output content without a nested
   dialog, while `ManagedToolResultPanel` keeps its exact props and rendered
   dialog structure for compatibility.
4. Preserve every Managed controlled-read and security invariant: access
   checks before reads, revision/sha256 guards, download gating, abort and
   late-response discard, bounded caching, control-character/bidi
   sanitization.

## Scope boundaries

- Changed: `ManagedToolResultPanel.tsx` and its collocated tests; the new
  daemon-free `tool-call-detail.tsx`; `tool-call-content.tsx` only loses the
  moved view and re-exports it; `ManagedToolResultsTab.tsx` (the S1-landed
  right-panel tab) now hosts the embeddable content instead of duplicating
  the orchestration; two Playwright specs and a shared fixture module; this
  design pair.
- Not changed in behaviour: the Daemon panes (`TrajectoryDetail`,
  `TurnCallsPanel`, `ToolGroup`, `ShellToolOutput`), the S1 container files
  (`App.tsx`, `ArtifactPanel.tsx`, `ManagedSessionsPage.tsx`,
  `ManagedRightPanel.tsx`, `RightPanelShell.tsx`), the Managed data adapters
  and Java client, and the i18n catalogs (only existing keys are reused).
- `ManagedArtifactLibraryPage` and `ManagedTaskPanel` keep their imports and
  props; they inherit the copy interaction through `ManagedArtifactContent`.
- No new backend capability is simulated. Where Managed has no data (for
  example per-call timing), nothing is fabricated.

## Proposed changes

### Embeddable content split

`ManagedToolResultContent` (new export, same file) owns all state, effects,
and content rendering that today lives inside `DialogContent`: the refresh
action, loading/error states, summary badges, preview, artifact chips,
cursor paging, and the selected `ManagedArtifactContent`. Its `onClose` prop
is optional; the close button renders only when it is provided.

`ManagedToolResultPanel` keeps its current props (`reader`, `sessionId`,
`clientId`, `itemId`, `onClose`) and renders the same `Dialog`,
`DialogHeader`, and description, delegating the body to
`ManagedToolResultContent` with `onClose` forwarded. The rendered dialog DOM
is unchanged, so existing consumers and tests keep working.

### The shared right-panel tab hosts the same content

S1 (#20197) landed first: Managed "View output" now opens the shared right
panel (`ManagedRightPanel`, docked `aside` on desktop, drawer dialog on
mobile), whose Outputs tab is `ManagedToolResultsTab`. As originally landed
that tab duplicated the reader orchestration and rendered a bare `<pre>`
preview, so the unified preview would never reach the user path and the
embeddable export would have no production consumer. The agreed integration
delta (confirmed by the maintainer) wires the tab to host
`<ManagedToolResultContent>` inside its existing labeled section, deleting
the duplicated orchestration and the tab-local error mapper. The tab keeps
its props and section label; the dialog wrapper remains exported and tested
for compatibility but no longer has a production call site — the right panel
is the Managed output surface.

### Preview through the shared view

The approved preview renders as
`<ToolCallDetail text={result.preview.text} limit={NO_DETAIL_CAP} />` inside
the existing labeled section, keeping the server-truncation notice.
`NO_DETAIL_CAP` is `Number.MAX_SAFE_INTEGER`: the excerpt is already bounded
server-side by the approval flow, and applying the transcript-card cap would
hide content the account is allowed to read. JSON excerpts now render as
highlighted, copyable code blocks exactly as in the Daemon trajectory; plain
text renders through the same sanitized `<pre>` with the same bounded
240px scroll box the Daemon view uses (replacing the old 160px box).

### Byte pages keep the stream view, gain copy

Artifact pages are arbitrary byte slices of a stdout/stderr stream — a page
boundary can split a JSON document, so auto-fencing a slice would misrepresent
it. The Daemon treatment of raw streams is likewise a plain `<pre>`. The
bounded `<pre data-managed-output-bytes>` therefore stays, and the action row
shown only when content access is granted gains a copy button:

- Copies exactly the decoded, sanitized page text currently displayed.
- Uses the shared `writeClipboardText` utility (Clipboard API with the
  dialog-aware `execCommand` fallback for non-secure contexts).
- Success flashes the copied label (`trajectory.inspector.copied`) on the
  button for the shared `useCopiedFlash` window and swaps the text of a
  permanently mounted `role="status"` region; failure swaps the same region
  to `trajectory.inspector.copyFailed`. Live regions announce content
  changes, not populated insertions, so the region stays mounted — the same
  keys and pattern as the Daemon trajectory inspector. Starting a new copy
  clears the previous feedback immediately, mirroring `download()`.
- The button carries `trajectory.detail.copySection` with the stream role
  ("Copy stdout") as its accessible name and title, distinct from the
  preview code block's "Copy" in the same dialog, so assistive technology
  can tell the two copy targets apart.
- A version counter bumped on each copy invocation and on artifact/page
  change discards late clipboard settlements — success and rejection alike —
  so a newer same-page copy invalidates an older in-flight attempt (its late
  rejection cannot paint over the newer success), mirroring the inspector's
  `copyVersion` guard. Unmount needs no bump: React ignores state updates on
  unmounted components, so a late settlement cannot paint anywhere.
- Disabled while loading, while no page is loaded (a failed byte read leaves
  the error surfaced and Copy inert), and for empty (0-byte) artifacts; never
  rendered when `can_read_content` is false or the artifact is unavailable.

## Design decisions and rationale

- **Reuse, not duplication.** `ToolCallDetail` is imported, not duplicated.
  It lives in `tool-call-detail.tsx`, a module free of daemon value imports,
  and `tool-call-content.tsx` re-exports it for the Daemon panes: the
  chat-core/managed-host boundary guard forbids transitive
  `@qwen-code/sdk/daemon` value imports from `managed-host.tsx`, and
  `tool-call-content.tsx` itself carries one (`isShellResultDisplay`).
  Moving the view instead of copying it keeps a single implementation and
  leaves Daemon behaviour unchanged.
- **No cap on the approved preview.** The 4000-character cap is a transcript
  card rendering budget, not a read restriction. Managed's preview is an
  approved excerpt whose full text the account may read; capping it client
  side would silently hide approved content.
- **No JSON auto-fence on byte pages.** A 64 KiB slice is not a logical JSON
  value; fencing it would also run Shiki over up to 64 KiB on every page
  turn. Plain pre matches the Daemon shell-stream treatment and keeps the
  byte-page contract (`data-managed-output-bytes` text equals the decoded
  page) intact.
- **Copy copies what shows.** The sanitized displayed text is copied, the
  same principle the trajectory inspector applies ("Cut here rather than in
  the renderer, so Copy takes exactly what shows").
- **Optional `onClose` instead of a separate chrome component.** S1's
  container supplies its own header/close; the content keeps the refresh
  action because it is a data interaction, not dialog chrome.

## Constraints and security invariants (unchanged)

- `ownsContent` gating: stale owner responses never paint.
- Per-artifact `getArtifact` access check (`can_read_content`,
  `availability === 'available'`) and revision/sha256 match (412) before any
  `readRange`.
- Download only when access is granted and `reader.canDownload`; abort on
  unmount; sink failures surfaced.
- Session/provider change aborts in-flight reads and discards late
  responses; the LRU page cache stays bounded (`MAX_CACHE_BYTES`) with UTF-8
  boundary priming.
- Control-character and bidi sanitization applies to every rendered text
  surface (preview via `capEscapedText`, byte pages via the existing
  `sanitizeControlChars` memo).

## Risks

- The preview's scroll box grows from 160px to the shared 240px; visual
  change is intentional unification, covered by screenshots.
- Fenced previews load the Shiki grammar lazily; the Markdown component's
  existing size guards and plain-text fallback apply unchanged.
- The copy button appears on every surface embedding `ManagedArtifactContent`
  (library page, task panel); this is the intended consistent interaction.

## Validation plan

- Unit (jsdom, collocated): all existing `ManagedToolResultPanel` security,
  paging, cache, and abort tests stay green unchanged; new tests cover the
  embeddable content (no dialog role, optional close), preview parity with
  `ToolCallDetail` (same rendered structure for JSON and plain text), the
  no-cap contract beyond 4000 characters, sanitization, copy
  success/failure/gating/reset, the Copy label restoring after a page change,
  artifact-page sanitization reaching both display and clipboard, and Copy
  staying inert after a failed byte read. A review follow-up adds the
  server-truncation notice assertion, one persistent status region
  announcing both outcomes, the per-stream accessible name, late-rejection
  discard, flash-window label decay (fake timers), and stale-feedback
  clearing at copy start. The integration follow-up adds a
  `ManagedToolResultsTab` test asserting the JSON preview renders through the
  shared detail view (a bare-pre tab regression cannot satisfy it), and the
  tab/right-panel/page suites stay green with the tab hosting the embeddable.
- E2E (Playwright, real Chromium): `managed-tool-content.spec.ts` mocks the
  Managed API at the network layer following the existing
  `managed-usability.spec.ts` route pattern and is `@smoke`-tagged so the PR
  smoke shards exercise it; transcript → "View output" → the shared right
  panel (docked `aside[aria-label="Right panel"]` at 1280px, drawer dialog at
  390px) plus the denied-access arm; the fixture mocks S1's `tasks/query` and
  `tasks/get`; screenshots land in Playwright's per-test output directory
  (`test.info().outputPath`), which the workflow uploads, so the spec passes
  in a clean checkout.
- Real-wire E2E: `managed-tool-content-real-backend.spec.ts` serves the
  Managed API from a real local `node:http` server (real Range, ETag and
  If-Match handling over the socket, no route mocks) and drives the same
  user path in a real browser, proving the transport assumptions the route
  mocks encode. Both specs share the save seam, the saved-bytes readback,
  and the panel-opening helper through
  `e2e/utils/managed-tool-content-fixtures.ts`; the real-wire spec keeps its
  own Range responder and clipboard-write spy, which exist to model and
  observe the transport independently.
- `npm run build`, `npm run typecheck`, `npm run bundle`, focused unit tests,
  and the new spec on Node 22 (`.nvmrc`).

## Acceptance criteria

1. `ManagedToolResultPanel` renders the same dialog DOM as before; all
   pre-existing tests pass without assertion changes.
2. `ManagedToolResultContent` renders standalone without a dialog and without
   a close button when `onClose` is omitted.
3. A JSON approved preview renders through the same `ToolCallDetail`
   structure as the Daemon view, fully (no 4000-character cut), sanitized.
4. Artifact pages offer copy only when content access is granted; the copy
   button carries a per-stream accessible name distinct from the preview
   copy; copied/failed feedback swaps one persistent status region using the
   shared keys and the copied label decays after the flash window; late
   settlements (success or rejection) after page changes are discarded; Copy
   is inert while no page is loaded.
5. No Daemon behaviour change and no i18n catalog is modified;
   `tool-call-content.tsx` only re-exports the moved view, and the
   managed-host boundary guard stays green. The S1 container files
   (`App.tsx`, `ArtifactPanel.tsx`, `ManagedSessionsPage.tsx`,
   `ManagedRightPanel.tsx`, `RightPanelShell.tsx`) are untouched.
6. The S1-landed `ManagedToolResultsTab` hosts `ManagedToolResultContent`
   (the maintainer-confirmed integration delta): the unified preview reaches
   the Managed user path through the shared right panel, the tab keeps its
   props and section label, and its pre-existing tests stay green.

## Open questions

- Resolved sequencing: S1 (#20197) landed before S6 and wired its own
  `ManagedToolResultsTab`; S6 now hosts the embeddable content in that tab
  (the integration delta above). The dialog wrapper stays exported and
  tested for compatibility but has no production call site; the shared right
  panel is the Managed output surface.
