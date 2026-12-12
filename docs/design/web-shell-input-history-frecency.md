# Web Shell Frequent Input History Ranking and Pinning

[English](./web-shell-input-history-frecency.md) | [简体中文](./web-shell-input-history-frecency.zh-CN.md)

- **Status:** Implemented (Phase 1)
- **Scope:** `packages/core`, `packages/sdk-typescript`, `packages/cli` (serve workspace input history storage and routes), `packages/web-shell`

## Problem

Web Shell composer prompt history (`<project-temp>/input_history.json` on the daemon and `localStorage` in the browser) currently stores a flat `string[]` list ordered purely by recency (capped at `100` entries). In daily usage, prompt reuse is heavily skewed: a small set of recurring instructions accounts for a large fraction of repeated submissions. The current design creates five concrete bottlenecks:

1. **Frequent prompts are evicted by one-off traffic:** Every submission moves an entry to the tail without tracking usage frequency or pinning. After `100` ad-hoc messages, high-frequency prompts drop out permanently.
2. **History search ignores frequency and multi-token queries:** `getReverseMatches()` performs reverse-chronological single-substring matching (`includes`), burying high-frequency items behind recent one-offs and failing on multi-word queries (such as `ci comment` against a longer prompt).
3. **Panel ergonomics are incomplete for repeat prompts:** Keyboard navigation in the history search panel lacks `ArrowUp`/`ArrowDown`; desktop history search hides all `/`-prefixed prompts even when they carry reusable arguments (for example `/review --effort high` or `/autofix-pr --watch`); users cannot pin favorites or delete noisy entries; and sending a fixed short prompt on mobile requires an extra insert-then-send step.
4. **Desktop discoverability relies solely on memorizing `Ctrl+R`:** Unlike mobile, desktop has no menu entry to open the history panel.
5. **Cross-device metadata does not exist:** Without daemon-backed metadata, pins and usage counts cannot stay consistent between desktop and mobile clients connected to the same `qwen serve` daemon.

## Goals

1. Track lightweight per-entry metadata (`count`, `lastUsedAt`, `pinned`, `pinnedAt`) for workspace prompt history and sync it across desktop and mobile devices connected to the same `qwen serve` daemon.
2. Protect pinned entries (`MAX_PINNED_INPUT_HISTORY_ENTRIES = 30`) from ordinary history eviction, and protect both the most recent window (`PROTECTED_RECENT_INPUT_HISTORY_ENTRIES = 30`) and high-frecency entries when the non-pinned pool exceeds `MAX_INPUT_HISTORY_ENTRIES = 100`.
3. Keep `ArrowUp`/`ArrowDown` editor history recall strictly chronological (MRU) while upgrading the history panel to **Pinned → Frequent (frecency) → Recent** sections on empty queries and multi-token ranked search on non-empty queries.
4. Add row-level pin/unpin, one-tap send (keeping row click as insert-for-edit), delete, `ArrowUp`/`ArrowDown` panel navigation, desktop retention of parameterized `/` commands (hiding only bare `/cmd` unless pinned), and a low-noise desktop Add menu entry.
5. Remain fully backward-compatible with v1 `string[]` disk files, older daemons without the new capability, offline browsers, and existing `localStorage` keys.

## Non-Goals

- Cross-worktree or user-global prompt history sharing (history remains scoped per `workspaceCwd`).
- Inline ghost-text autocomplete in the editor (deferred to Phase 2).
- Changing the TUI-shared `<project-temp>/shell_history` file format (shell history remains `string[]`/legacy line-based on disk; pin/delete management is prompt-only).

## Proposed Solution

### 1. Shared Data Model, Eviction, and Ranking (`packages/core/src/utils/input-history.ts`)

Constants and types exported from `@qwen-code/qwen-code-core/utils/input-history.js`:

- `MAX_INPUT_HISTORY_ENTRIES = 100` (non-pinned window limit, unchanged)
- `MAX_INPUT_HISTORY_ENTRY_CHARS = 32_768` (unchanged)
- `MAX_PINNED_INPUT_HISTORY_ENTRIES = 30`
- `PROTECTED_RECENT_INPUT_HISTORY_ENTRIES = 30`
- `FREQUENT_INPUT_HISTORY_MIN_COUNT = 2`
- `FREQUENT_INPUT_HISTORY_MAX_ITEMS = 5`
- `INPUT_HISTORY_FRECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000` (14 days)

```ts
export interface InputHistoryItem {
  text: string;
  count: number;
  lastUsedAt: number;
  pinned?: boolean;
  pinnedAt?: number;
}

export type InputHistoryMatchSection =
  | 'pinned'
  | 'frequent'
  | 'recent'
  | 'search';

export interface RankedInputHistoryMatch {
  item: InputHistoryItem;
  section: InputHistoryMatchSection;
}
```

**Frecency scoring (`computeInputHistoryFrecency`):**

- `count >= 1`, `lastUsedAt > 0`: `count * 0.5 ^ (max(0, now - lastUsedAt) / INPUT_HISTORY_FRECENCY_HALF_LIFE_MS)`.
- Legacy entries without timestamps (`lastUsedAt === 0`): `count * 0.25`, so real timestamped usage ranks above undated migrated entries without fabricating recency.

**Eviction (`pruneInputHistoryItems`):**

- Separate `pinned` and non-pinned items while remembering each item's original oldest-to-newest index.
- Cap `pinned` items at `MAX_PINNED_INPUT_HISTORY_ENTRIES` (`30`), evicting the oldest `pinnedAt ?? lastUsedAt` (tie-break by older index) only if more than `30` items are pinned.
- When non-pinned items exceed `MAX_INPUT_HISTORY_ENTRIES` (`100`):
  - The newest `PROTECTED_RECENT_INPUT_HISTORY_ENTRIES` (`30`) non-pinned items are always protected.
  - From the older non-pinned candidates, evict lowest `(frecency, originalIndex)` until exactly `100` non-pinned items remain.
  - When every item has `count === 1` and monotonic timestamps, this reduces to exact FIFO eviction of the oldest entries, preserving existing 100-entry window expectations.
- Recombine kept pinned and non-pinned items in their original oldest-to-newest order.

**Panel ranking and filtering (`rankInputHistoryMatches`):**

- **Slash filtering on desktop (`hideBareSlash: true`):** Hide only bare slash commands without whitespace (`isBareSlashCommand`, e.g., `/help`, `/clear`), except when `item.pinned === true`. Parameterized slash commands (e.g., `/review --effort high`, `/theme dark`) remain searchable because slash completion cannot reproduce full argument combinations. Touch and shell modes keep all entries.
- **Empty query (`query.trim() === ''`):**
  1. `pinned`: all pinned items sorted by `pinnedAt ?? lastUsedAt` desc, then frecency desc, then recency desc.
  2. `frequent`: non-pinned items with `count >= FREQUENT_INPUT_HISTORY_MIN_COUNT` (`2`), sorted by frecency desc then recency desc, capped at `FREQUENT_INPUT_HISTORY_MAX_ITEMS` (`5`).
  3. `recent`: remaining items (excluding those already listed in `pinned` or `frequent` so each prompt appears once) in strict newest-first order.
- **Non-empty query:**
  - Split query by whitespace into lowercase tokens; every token must match `item.text.toLowerCase()`.
  - Match tier: `3` (full normalized query is prefix) > `2` (full normalized query is contiguous substring) > `1` (all tokens match non-contiguously).
  - Within the same tier: `pinned` first, then frecency desc, then recency desc.
  - All results use `section: 'search'`.

### 2. Daemon Storage and HTTP Contract

**Disk format (`<project-temp>/input_history.json`, prompt only):**

- Version 2 JSON object: `{ "version": 2, "items": InputHistoryItem[] }` written atomically (`0o600`, serialized per file path).
- **Backward-compatible reads:** Legacy v1 `string[]` files are read with each text's valid repeated-row count (`1` when it is not repeated) and `lastUsedAt: 0`. Malformed files still throw and are never silently overwritten.
- **Writes:**
  - `appendWorkspaceInputHistory(workspaceCwd, 'prompt', rawEntry, now, source, recordUsage = true)`: trims and validates length; if the entry already exists, increments `count`, updates `lastUsedAt`, preserves `pinned`/`pinnedAt`, and moves it to the newest tail (including consecutive repeats); otherwise appends `{ text, count: 1, lastUsedAt: now }`; applies `pruneInputHistoryItems` and writes atomically. An existing entry that has never been submitted (`lastUsedAt === 0` with `count <= 1`, whether seeded by pinning an unstored prompt, by a `recordUsage: false` draft preservation, or by a legacy v1 migration) counts its first stamped submission as `1` rather than `2`, matching what the browser client computes; an unstamped entry that already carries `count > 1` still increments. A genuine-send increment does not create that state: every counting append stamps `lastUsedAt`, draft preservation copies it unchanged, and pinning an unstored prompt seeds `count: 1`. It can instead be preserved from older or externally authored state: a v2 item written as `{ count: 3, lastUsedAt: 0 }`, or a v1 `string[]` repeating the same text, whose duplicate counts `normalizeInputHistoryItems` sums. The clause preserves such an accumulated count instead of resetting it to `1`. With `recordUsage: false` the entry is stored (or its position refreshed) with `count` and `lastUsedAt` untouched — a new entry gets `{ count: 1, lastUsedAt: 0 }` — and no echo token is recorded, so preserving an unsent draft never inflates frequency. To prevent double-counting slash commands that are both admitted by `/session/:id/prompt` and posted by the browser via `POST /workspace/input-history`, prompt writes record a 5-second one-shot cross-source echo token (`session` ↔ `client`) consumed by the opposite source without incrementing `count` (same-source repeats always increment). Because pairing is time-windowed rather than submission-ID-keyed, if the two legs of a single send arrive more than 5 seconds apart (for example under heavy daemon load or a slow mobile POST), the token expires and both legs increment once. Every append sweeps expired tokens across **all** workspace paths, so an idle workspace's prompt text is not retained for the lifetime of the daemon.
  - `setWorkspaceInputHistoryPinned(workspaceCwd, rawEntry, pinned)`: updates an existing entry's `pinned`/`pinnedAt` **in place**, leaving its position untouched; a prompt pinned while not on disk is inserted at its recency position — before the first peer whose `lastUsedAt` >= the seed's `0`, i.e. the **oldest** end, not the newest tail — as `{ count: 1, lastUsedAt: 0, pinned: true, pinnedAt: now }`, so its first genuine submission counts as `1` and an unsubmitted prompt never becomes the first `ArrowUp` recall. Unpinning demotes the entry to a regular history item **without reordering the array at all**: an entry that was already present keeps exactly the position it had before it was pinned (re-sorting would move a never-stamped entry off the newest tail to the oldest slot, where `ArrowUp` recalls it last and the cap prune drops it first). The demoted text is also exempted from that prune pass, so unpinning at the `100`-entry regular cap evicts the lowest-**frecency** _other_ entry (the oldest one when every `count` is `1`, see the eviction rule above) instead of the one just unpinned; returns the updated snapshot.
  - `deleteWorkspaceInputHistoryEntry(workspaceCwd, rawEntry)`: removes the matching entry (pinned or regular) idempotently without creating a file if none exists, while leaving any in-flight cross-source echo token intact so a trailing opposite-source leg from the just-deleted send is absorbed instead of recreating the entry; returns the updated snapshot.
- **Snapshot & `ETag`:**
  - `WorkspaceInputHistorySnapshot` retains `{ kind, entries, revision }` and includes `items?: InputHistoryItem[]` for `kind === 'prompt'`.
  - When `limit` is omitted on `GET`, all stored items (up to `100` non-pinned + up to `30` pinned) are returned; when an explicit `limit` (`1..100`) is provided, both `entries` and `items` are tail-sliced to `limit`.
  - `revision` hashes the serialized `items` for `prompt` (and `entries` for `shell`), so pin/unpin, delete, and frequency increments all invalidate `If-None-Match` (`304`) across devices.

**Routes and ownership (`packages/cli/src/serve/routes/workspace-input-history.ts`):**

| Route                                         | Ownership Scope    | Trust and Failure Semantics                                                                                                                                            |
| --------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /workspace/input-history`                | `legacy-primary`   | Primary runtime storage + generation guard; returns `200 { kind, entries, items?, revision }` or `304`.                                                                |
| `POST /workspace/input-history`               | `legacy-primary`   | `mutate()` + primary runtime storage + generation guard; appends entry and returns updated snapshot.                                                                   |
| `PATCH /workspace/input-history`              | `legacy-primary`   | `mutate()` + primary runtime storage + generation guard; validates `{ kind: 'prompt', entry, pinned: boolean }` (`400` on invalid/unsupported kind, entry, or pinned). |
| `DELETE /workspace/input-history`             | `legacy-primary`   | `mutate()` + primary runtime storage + generation guard; validates `{ kind: 'prompt', entry }` (`400` on invalid/unsupported kind or entry).                           |
| `GET /workspaces/:workspace/input-history`    | `selected-runtime` | `resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + generation guard + `runWithWorkspaceRuntimeStorage`; never falls back to primary.              |
| `POST /workspaces/:workspace/input-history`   | `selected-runtime` | Same as above + `mutate()`.                                                                                                                                            |
| `PATCH /workspaces/:workspace/input-history`  | `selected-runtime` | Same as above + `mutate()`.                                                                                                                                            |
| `DELETE /workspaces/:workspace/input-history` | `selected-runtime` | Same as above + `mutate()`.                                                                                                                                            |

**Capability advertisement:**

- Register `workspace_input_history_metadata: { since: 'v1' }` in `packages/sdk-typescript/src/daemon/capabilities.ts`, `NO_MANAGED_EQUIVALENT` in `packages/cli/src/serve/capability-parity.ts`, and `workspace_input_history_metadata: []` in `packages/web-shell/client/daemon/chat-capabilities.ts`.
- Web Shell only issues `PATCH`/`DELETE` when the active target advertises `workspace_input_history_metadata` (in addition to existing trust and scope guards). Older daemons fall back cleanly to local metadata without issuing `404` requests.

### 3. Web Shell State, Sync, and UI

- **Local metadata sidecar (`packages/web-shell/client/hooks/useInputHistory.ts`):**
  - Keep `${storageKey}` as `string[]` for full backward compatibility with existing browser storage, tests, and strict MRU `navigateUp`/`navigateDown` traversal.
  - Persist per-entry metadata in `${storageKey}:meta` (`Record<string, { count, lastUsedAt, pinned?, pinnedAt? }>`), updated on `push`, `pushInputHistoryEntry`, `setPinned`, `remove`, and `applyRemoteEntries`. Because prompt text is the key, these maps use a null prototype so a prompt named `__proto__` stays an own property instead of invoking the prototype setter and being dropped on the next write.
  - `applyRemoteEntries(..., remoteItems?)` merges authoritative server metadata when `remoteItems` is present (preserving higher local counts for still-pending local submissions and rescuing strictly local-only offline pins that fall outside the 100-entry merge window without resurrecting pins previously synced from and deleted on the daemon) and returns `true` whenever either the entry list **or** metadata (`count`, `pinned`, `pinnedAt`) changed so an open history panel refreshes immediately.
  - Accumulated (>1) v1 occurrence counts survive pinning and remote-aware metadata reconstruction: a missing count inherits that accumulated value instead of resetting to 1. Explicit remote/sidecar counts remain authoritative. A single legacy occurrence does not by itself force new sidecar metadata on an unchanged merge, and these reconstructions do not claim another genuine send or exempt entries from subsequent frecency-based pruning.
  - Unpinning mirrors the daemon locally: the entry keeps the exact position it had before it was pinned (no re-sorting), and is passed as `protectedText` to the prune pass so it survives the `100`-entry regular cap. Pinning a text absent from the array inserts it at the oldest end, matching the daemon. The insertion is computed over the materialized history **including metadata-only pinned peers**, so those peers neither get reordered nor push the new unsubmitted text back to the newest tail. Both the hook's push and the standalone writer remove earlier rows with the same trimmed text before appending that text once at the MRU tail, so a restored/demoted text is not recalled twice by ArrowUp. Usage metadata is still derived from the original rows and any explicit metadata, rather than recalculated from the deduplicated array. If a bounded `string[]` lost the text while separate pinned metadata survived, demotion restores it as ordinary history rather than deleting it.
  - Authoritative snapshots apply pin positions after the recency merge instead of blindly appending pinned items at the tail. Pins already present optimistically keep their local position; remote-only pins anchor before the next merged remote peer (or after the previous one), so local-only prefixes and sliced remote prefixes cannot shift their order. Pinned items missing only because of the bounded merge window are still rescued separately, without treating every undated v1 tail entry as an absent seed. The combined result is pruned again afterward, enforcing both the 30-pin cap and the regular-cap/frecency rules across every window.
  - `recordMetaUsage` mirrors the daemon's first-send clamp too: an entry whose metadata is `{ count: 1, lastUsedAt: 0 }` (pin-seeded, draft-preserved, or hydrated from a remote snapshot) counts its first genuine send as `1`, so the badge no longer shows `×2` until the authoritative snapshot lands — and no longer stays `×2` offline; an unstamped entry that already carries `count > 1` still increments. If v1 text repeats without sidecar metadata, its existing occurrence count is inherited, matching the daemon's normalization; an explicit sidecar count always takes precedence.
  - Merge candidates preserve out-of-window items whose frecency remains competitive, together with window-resident local pins, before the final class-aware prune. This does not promise that an arbitrarily old high-count item survives the decaying score. A `recordUsage: false` draft stays pending when the snapshot merely replays the revision already seen at push. A newer authoritative snapshot that contains that text with usage reaching its local non-counting metadata completes the preservation write **without asserting a genuine send**. When another remote entry has a strictly later `lastUsedAt`, the preserved draft stays behind that genuine send instead of being promoted over it while still retaining its usage and pending protections; ordinary sends still require remote `count` and `lastUsedAt` to reach the pending values. Draft candidates absent from newer authoritative snapshots follow the same bounded miss/retirement path as other pending entries, so remote deletion does not leave them pending forever. An unchanged 200 merge retries prior failed local writes, and a `304` retries the same pending history/meta persistence without changing the ETag.
  - Optimistic `setPinned` and `remove` increment `mutationVersionRef` so stale in-flight `GET` responses cannot overwrite the user's action; remote `PATCH`/`DELETE` calls are serialized in FIFO click order, prompt `GET` refreshes arriving while a mutation is in flight are deferred until the write queue drains, and transient `PATCH`/`DELETE` network failures route through `/health` probing rather than immediately locking out session actions. When the `PATCH`/`DELETE` response returns and no newer local mutation occurred, the authoritative snapshot and `ETag` are applied.
- **Composer integration (`packages/web-shell/client/hooks/useComposerCore.ts`):**
  - Extend `SearchState` with `searchItems: RankedInputHistoryMatch[]`, `canManageHistory: boolean` (`!shellMode`), `toggleHistoryPin`, and `deleteHistoryEntry` while preserving `searchMatches: string[]`.
  - Add `ArrowUp`/`ArrowDown` cycling in `handleSearchKeyDown` alongside `Ctrl+R`, `Tab`, `Enter`, and `Escape`, plus `Alt+P` (toggle pin on the active row) and `Alt+Delete` (delete the active row) outside shell mode. Without Shift held, the pin shortcut resolves `event.code` through `navigator.keyboard.getLayoutMap()` on mount and after `layoutchange` when available, so QWERTY-P emits `l` under Dvorak and an unrelated Option chord does not over-fire; when that API is unavailable or its map has no entry for the current `event.code`, it accepts only `event.key === 'p'` or the US Option+P spelling `('π', 'KeyP')`, rather than pinning for an arbitrary `KeyP` character. Row deletion accepts `Backspace` **only while the query is empty**, because Apple keyboards report their "delete" key as `Backspace`; while a query is being typed, `Alt+Backspace` deliberately stays the search input's delete-word-backward gesture.
- **Extracted history panel (`packages/web-shell/client/components/composer/HistorySearchPanel.tsx`):**
  - Extracted out of `ChatEditor.tsx` to keep `ChatEditor.tsx` well below the file-size ratchet.
  - Renders optional section headers (**Pinned**, **Frequent**, **Recent**) on empty query only when at least one pinned or frequent item exists.
  - Displays a subtle `×N` badge when `item.count >= 2`.
  - Row structure preserves existing DOM invariants (`[data-web-shell-composer-history-search]` two levels inside the panel; row primary `<button>` contains marker and text `<span>`s; trailing pin, one-tap send, and delete icon buttons contain only SVG icons with no `<span>` children and use `onMouseDown={(e) => e.preventDefault()}` to avoid focus-loss layout shift on touch devices).
  - Keeps active keyboard selection scrolled into view (`scrollIntoView({ block: 'nearest' })`).
- **Desktop discoverability (`packages/web-shell/client/components/composer/AddMenu.tsx`):**
  - Adds an **Input history** item with `Ctrl+R` shortcut hint to the desktop `+` menu (mobile already has both the toolbar history icon and `+ → Input history`).

## Constraints and Risks

- **File-size ratchets:** `ChatEditor.tsx` (6100 lines) and `useComposerCore.ts` (7385 lines) are guarded by `scripts/ts-file-size-ratchet.json`. Extracting `HistorySearchPanel.tsx` and keeping ranking/eviction logic in `packages/core/src/utils/input-history.ts` keeps both files under their caps.
- **Touch pointer safety:** Trailing action buttons must prevent default on `mousedown` and use inline-end flex anchoring (`margin-inline-start: auto`), never `justify-content: space-between`, to prevent horizontal shift or click retargeting on mobile.
- **Multi-workspace isolation:** Every `PATCH`/`DELETE` route on `/workspaces/:workspace/input-history` must reject unknown, untrusted, or closed-generation runtimes without falling back to the primary runtime.
- **Legacy ordering boundary:** An unsubmitted prompt that an older build appended at the newest tail when pinned cannot be distinguished from a legitimate latest entry read from a v1 list. Demoting therefore never guesses or migrates its position. New pin operations place absent prompts at the oldest end. To deliberately change an old entry's recency, delete it from history, genuinely resubmit the text, then pin it again; unpinning and re-pinning alone cannot establish a new recency position.
- **i18n parity:** All new UI keys must be added across EN, zh-CN, zh-TW (no simplified-only glyphs), ru, and ar.

## Validation Plan

1. **Core unit tests (`packages/core/src/utils/input-history.test.ts`):** Frecency decay, legacy undated items, 30-item pin cap, 30-item recent protection + frecency eviction over 100 items, FIFO equivalence when all counts are 1, empty-query sectioning and deduplication, multi-token query ranking, and bare-vs-parameterized slash filtering.
2. **Daemon storage and route tests (`packages/cli/src/serve/workspace-input-history.test.ts`, `routes/workspace-input-history.test.ts`, `server.test.ts`):** v1→v2 read compatibility, corrupt file rejection, count increment on consecutive repeats, pin/unpin/delete persistence and `ETag` invalidation, multi-workspace trust/generation/no-fallback checks, and capability list updates.
3. **Web Shell unit & DOM tests (`inputHistory.actions.test.ts`, `useInputHistory.test.tsx`, `useComposerCore.dom.test.tsx`, `useComposerCore.history-search.dom.test.tsx`, `useComposerCore.input-history-sync.dom.test.tsx`, `HistorySearchPanel.test.tsx`, `ChatEditor.test.tsx`, `i18n.test.ts`):** Optimistic pin/delete with stale-`GET` immunity, metadata-only remote refresh, `ArrowUp`/`ArrowDown` navigation, row click vs one-tap send, desktop parameterized slash retention, and older-daemon fallback.
4. **Full build, typecheck, lint, and ratchet check:** `npm run build && npm run typecheck`, ESLint/Prettier on touched files, and `scripts/tests/ts-file-size-ratchet.test.js`.

## Acceptance Criteria

1. Repeated submissions increment `count` and update `lastUsedAt`; high-frequency entries survive beyond `100` subsequent one-off prompts, and pinned entries (up to `30`) are never evicted by ordinary history.
2. Editor `ArrowUp`/`ArrowDown` recall remains strictly chronological (MRU) and preserves existing multiline/draft semantics.
3. Opening the history panel with an empty query shows **Pinned → Frequent → Recent** without duplicate rows; typing multi-word queries matches all tokens and ranks by match tier, pinned state, frecency, and recency.
4. Clicking a history row inserts it into the editor; clicking the trailing send button submits it directly; pin/unpin and delete update the list immediately and sync across desktop and mobile clients on the same daemon.
5. `ArrowUp`/`ArrowDown` navigate the history panel list alongside `Ctrl+R`, `Tab`, `Enter`, and `Escape`.
6. Desktop history search hides unpinned bare `/cmd` entries while retaining parameterized `/cmd args` entries and pinned slash entries.
7. Multi-workspace `PATCH`/`DELETE` routes stay strictly inside the resolved trusted runtime and fail cleanly on unknown/untrusted/closed-generation workspaces.
8. Legacy v1 `input_history.json` files, older daemons without `workspace_input_history_metadata`, and offline browsers degrade gracefully without errors or `404` requests.
