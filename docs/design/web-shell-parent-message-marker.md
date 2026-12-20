# Web Shell Parent-Session Message Marker

[English](web-shell-parent-message-marker.md) | [简体中文](web-shell-parent-message-marker.zh-CN.md)

Status: implemented in this change (local verification; not yet released).

## Problem statement

A sub-session receives prompts from two different kinds of senders: the parent
session that dispatched it (an agent acting through `create_sub_session` or a
person using `/send`), and the person typing directly into the sub-session's
own composer. In the Web Shell transcript both render as identical right-aligned
user bubbles, so a reader cannot tell an orchestrated instruction apart from a
human intervention without opening the parent session.

The wire already carries the sender: a `type: "source"` entry in
`inputAnnotations` on the prompt's `_meta`, normalized to `sourceAnnotation` and
rendered by `UserMessage` as a small `sentFrom` line. Three gaps make that line
unusable in practice:

1. **The sender title is always missing.** A scan of every chat transcript in a
   real workspace found 172 `type: "source"` annotations and 0 with a `title`.
   `create-sub-session.ts` reads the title from
   `bridge.getSessionSummary(sessionId).displayName`, but the bridge never
   populates `entry.displayName` for automatically titled sessions:
   - `initializeSessionTitle` persists the title through the child and publishes
     `session_metadata_updated`, but never writes `entry.displayName`.
   - The child's `qwen/notify/session/title-update` notification is rebroadcast
     as `session_metadata_updated` without updating `entry.displayName`.
   - Session restore never hydrates `entry.displayName` from the persisted
     title, so even a restart does not recover it.

   Only manual renames and sub-session creation (both go through
   `updateSessionMetadata`) set the field. Every `sentFrom` line therefore
   degrades to "From `<workspace>` · Untitled session".

2. **No visual distinction.** The `sentFrom` line is 12px muted text above a
   bubble identical to a locally typed message. Scheduled tasks and automatic
   triggers already have their own card treatment; cross-session prompts do not.
3. **No parent semantics, no navigation, no sender kind.** The line does not say
   whether the sender is this session's parent, cannot be clicked to open the
   sender, and cannot distinguish an agent dispatch from a person's `/send`.

## Goals

- P0: make the sender title reliable at the source (bridge) and add a frontend
  fallback for historical annotations that were persisted without a title.
- P1: give cross-session prompts a distinct, compact visual treatment; label the
  parent session explicitly; make the sender line open the sender session.
- P2: carry the sender kind (`agent` vs `user`) on the source annotation and
  surface a badge when a person forwarded the message.

## Non-goals

- No change to message ordering, editing, deletion, or retry behavior.
- No new panel kind: opening the sender reuses the existing session panel.
- No backfill of historical transcripts; the frontend fallback covers them.
- No change to the `sentTo` line beyond sharing the resolved-title fallback.

## Proposed changes by layer

### Bridge (`packages/acp-bridge`)

- `SessionEntry` gains `displayNameSource?: 'auto' | 'manual'`.
- `initializeSessionTitle` sets `entry.displayName` and `displayNameSource`
  synchronously (mirroring `updateSessionMetadata`), reverts that optimistic
  value when the child refuses the persist (`persisted !== true` or rejection),
  and publishes the metadata event only when the entry still holds that auto
  title — a manual rename or child title update that landed while the persist
  was in flight wins.
- `updateSessionMetadata` records `displayNameSource` only when the name
  actually changes; a same-title PATCH is a no-op rather than an unpersisted
  source flip.
- The `qwen/notify/session/title-update` handler applies the child title to
  `entry.displayName`, except that a background `auto` title never overwrites
  a `manual` one. Explicit in-process `/rename` and `/rename --auto` carry
  `explicitRename: true` on the notification so their `auto`-sourced title is
  still applied over a live manual name.
- Session restore hydrates `entry.displayName`/`displayNameSource` from
  `SessionService.getSessionTitleInfo(sessionId)` when the entry has no name, so
  a restored session's summary reports its persisted title.

### Launcher (`packages/cli/src/serve`)

- `SubSessionPromptSource` gains `origin?: 'agent' | 'user'`; `promptSource()`
  takes the launch's `byPerson` flag and stamps `origin` accordingly. Both local
  and cross-workspace launch paths pass it.
- A daemon-link launch is always `origin: 'agent'`: the immediate sender is a
  remote daemon, not a local person. The route already refuses a remote claim to
  be a person (`byPerson`), because that flag grants approval privileges that
  must not cross the link; the origin follows the same boundary.

### Protocol (`packages/sdk-protocol`)

- `DaemonInputSourceAnnotation` gains `origin?: 'agent' | 'user'`.
- `extractUpdateMeta` copies `origin` onto the normalized `sourceAnnotation`
  only when it is one of the two known values.

### Web Shell (`packages/web-shell/client`)

- A new `MessageSenderContext` provides the current session's
  `parentSessionId` (live summary, falling back to the catalog peek like the
  header parent link), the viewer's `workspaceCwd`, a host-injected
  `resolveSenderTitle` lookup, an optional `onOpenSession` callback, and a host
  catalog revision input that invalidates the resolver after catalog hydration
  or a rename. `App` provides it around the main message list and `ChatPane`
  around its surface (split view and embedded panes), with the open callback
  threaded from `App` through `SplitView`. The catalog lookup is injected as
  `peekSenderTitle` by those hosts so importing the context never pulls the
  session catalog into the read-only transcript bundle.
- `UserMessage` resolves the sender title as: annotation `title` → host
  `resolveSenderTitle` (backed by the catalog's `peekSessionCatalogSummary`)
  → short session id. The "Untitled session" fallback is removed for
  `sentFrom`/`sentTo`.
- When the sender is the current session's parent, the line uses a dedicated
  parent label (workspace prefix only when the sender lives in another
  workspace); other senders keep the existing `user.sentFrom` wording with the
  resolved title.
- The `sentFrom` line renders as a pill with a lineage icon; the `sentTo` line
  stays plain text sharing only the resolved-title fallback. When the host
  supplies `onOpenSession` and its workspace gate accepts the sender, the
  `sentFrom` pill is a button that opens the sender session through the existing
  session panel. The gate resolves the sender's workspace scope with the same
  `resolveSessionPrWorkspaceScope` / `canOpenParentWorkspace` predicate as the
  header parent link (no `repliedHere` bypass), so an untrusted workspace, a
  locked-away workspace, or a daemon-link remote path absent from the catalog
  stays a static label instead of opening a dead local session. The gate also
  receives the host-resolved parent lineage (live summary falling back to the
  catalog peek), so the daemon-link caller collision guard still holds while
  the live summary is loading or stale. While both the live summary and the
  catalog cache have not resolved the viewer's own lineage yet, the gate fails
  closed and the pill stays static until one of them resolves; a catalog entry
  for a root session with no parent also counts as resolved. A host-supplied
  opener (the App opener shared by split panes) is re-gated with the viewer's
  own lineage inside the pane, so a pane's daemon-link caller and unresolved
  cold-start lineage stay static even though the opener was built for another
  session.
- A bubble with `sentFrom` gets a bordered, lightly tinted treatment
  (`forwardedBubble`), distinct from locally typed messages and from the
  scheduled-task card.
- `origin === 'user'` adds a "sent by person" badge to the pill.
- New catalog keys ship in EN, zh-CN, zh-TW, ru, and ar; the missing zh-TW/ar
  entries for the existing `user.sentFrom` are filled in the same change.

## Design decisions and rationale

- **Fix the title at the source, not only in the UI.** The bridge summary is
  consumed by the launcher, the SDK, and the catalog; repairing `entry.displayName`
  fixes all of them, while the UI fallback only covers display.
- **Manual-over-auto precedence is kept in memory.** The persist path already
  refuses to overwrite a manual title; the in-memory field now follows the same
  rule so a late background auto notification cannot regress a rename. An
  explicit `/rename` or `/rename --auto` is marked by the child and still
  applies to a manually named session, so the guard never swallows a user
  action.
- **`origin` is optional and additive.** Old daemons, old transcripts, and old
  peers omit it; consumers treat absence as "unknown" and render no badge. No
  wire version bump is needed.
- **The sender pill reuses the session panel behind the header workspace
  gate.** `openSessionPanel` enforces the workspace lock; the sender gate adds
  the trust/scope predicate the header parent link uses so foreign/remote
  senders never load a wrong-daemon session. The pill passes no `repliedHere`,
  matching the header parent link's semantics rather than the child-reply
  shortcut.
- **Catalog peek stays on the host.** `peekSessionCatalogSummary` is a
  synchronous cache read already used during render by the session tree; the
  host injects it as `peekSenderTitle` and the context exposes a
  `resolveSenderTitle` closure. Keeping the catalog import out of the
  transcript-reachable module prevents the store from being pulled into the
  exported-HTML renderer (it added ~34 KB there); the marker's own footprint
  in that renderer is ~2.2 KB, re-tracked in the export budget.

## Files affected

- `packages/acp-bridge/src/session-control-plane.ts`, `bridgeClient.ts`,
  `session-title-hydration.ts` (+ tests)
- `packages/cli/src/serve/create-sub-session.ts`, `routes/daemon-link.ts` (+ tests)
- `packages/sdk-protocol/src/ui/types.ts`, `ui/normalizer.ts` (+ tests)
- `packages/web-shell/client/messageSenderContext.tsx` (new) / `.test.tsx` (new),
  `senderNavigation.ts` (new), `useSenderCatalogRevision.ts` (new),
  `components/sidebar/parent-workspace-gate.ts` (new),
  `components/messages/UserMessage.tsx` / `.module.css` / `.test.tsx`,
  `App.tsx`, `components/ChatPane.tsx`, `components/SplitView.tsx`,
  `i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`, `i18n-ru-part6.ts`, `i18n-ar.ts`,
  `i18n.sender-marker.test.ts` (new), `UserMessage.sender-marker.test.tsx` (new),
  `e2e/web-shell.parent-message-marker.spec.ts` (new)
- `packages/web-templates/src/export-html/build.mjs` (deliberate export-budget
  re-track for the ~2.2 KB sender marker)

## Constraints and risks

- The restore hydration reads the title through `SessionService` (transcript
  tail + sidecar). It runs once per restore and is wrapped so a read failure
  leaves the entry unnamed rather than failing the restore.
- `displayNameSource` is in-memory only; after a restart it is re-derived from
  the persisted title source.
- The sender pill is a button only when the host provides `onOpenSession` and
  the sender's workspace passes the header parent link's scope/trust gate;
  embedded surfaces without the callback (e.g. the event-inbox side pane),
  untrusted or locked-away workspaces, daemon-link remote paths, and a viewer
  lineage that has not resolved yet render a static pill. This is a deliberate
  scope boundary.
- Catalog lookups depend on the sender being present in the loaded catalog page;
  when it is not, the short-id fallback applies. No extra fetch is issued. The
  host passes a catalog revision into the context so a pill that first rendered
  the short id re-resolves once the catalog hydrates or the sender is renamed.

## Validation plan

- Unit tests: bridge title initialization/precedence/restore hydration; launcher
  `origin` stamping (local, cross-workspace, daemon-link); normalizer `origin`
  extraction and rejection of unknown values; `UserMessage` parent label,
  fallback title, click-to-open, person badge, and bubble class; catalog parity
  for the new keys in every locale.
- E2E (mock daemon, real browser): a sub-session transcript whose first prompt
  carries a source annotation renders the parent pill and the forwarded bubble;
  clicking the pill opens the sender session panel.
- `npm run build`, `npm run typecheck`, and the focused package suites on Node 22.

## Acceptance criteria

- A newly dispatched sub-session's first prompt carries the parent's real title
  and `origin` in its source annotation.
- A restored session's summary reports its persisted title.
- Historical annotations without a title render the catalog title or the short
  id, never "Untitled session".
- Parent senders are labeled as the parent session; the pill opens the sender
  when the host allows navigation (and stays static for untrusted, locked-away,
  or daemon-link remote senders); a person-forwarded message shows the badge.
- A manual rename is never overwritten in memory by a late background auto
  title, while an explicit `/rename` or `/rename --auto` still updates the
  live summary.

## Open questions

- None blocking. A future refinement could distinguish agent-team `send_message`
  senders from `create_sub_session` dispatches; both are `origin: 'agent'` today.
