# Web Shell Context-Usage Popover Modes and Compression Actions

[English](2026-12-14-web-shell-compress-popover-modes.md) | [简体中文](2026-12-14-web-shell-compress-popover-modes.zh-CN.md)

Status: Implemented, 2026-12-14.

## 1. Problem and Baseline

In Web Shell, the composer context-usage ring (`data-web-shell-context-usage`) is wrapped by `ContextUsagePopover`. On desktop, hovering for 300ms previews the usage card, while a left click on the ring closes the card and bubbles to the host action that opens the right-hand details panel. On touch devices (`pointerType === 'touch'`), pointer move is ignored and a tap on the ring cannot open the popover at all, so touch users never reach manual compression from the ring.

The popover's compression area only offers a single button that sends a bare `/compress`. The daemon already exposes `/compress-fast` (tool-output cleanup without a model call) and `/compress <focus instructions>` (summary with up to 2,000 characters of instructions), but neither is reachable from the UI. The `/compress` slash command also advertises no argument hint, so users typing it manually cannot discover the optional instructions argument. Clicking the ring to "view details" is an implicit host callback that bypasses the popover entirely, leaving users who only wanted the quick card without a stable way to keep it open while interacting with it.

## 2. Goals and Non-Goals

### Goals

- Unify ring-click behavior on desktop and touch: a click or tap toggles a **pinned** context-usage popover instead of immediately opening the details panel or inserting a snapshot.
- Keep the desktop hover preview: hover 300ms opens a temporary preview that closes 150ms after the pointer and focus leave; clicking the ring while previewing promotes the card to pinned instead of closing it.
- A pinned popover ignores pointer leave and focus blur, and closes on an outside click, `Escape`, or a second ring click.
- Move "View details" (`onOpenDetails`) and "View snapshot" (`onShowSnapshot`) into the popover as secondary actions; each closes the popover and triggers its action. Keep a read-only pinned popover as fallback when no compression or secondary action exists.
- Add a secondary "Fast compress" action (`/compress-fast`) when the daemon advertises the built-in `compress-fast` command and supports the daemon compression path, with visible copy explaining that it does not call the model and clears old tool output.
- Add a collapsed-by-default "Add focus instructions (optional)" form for `/compress <instructions>`. Expanding it pins the popover; submitting sends trimmed instructions (internal newlines normalized to spaces), limits input to 2,000 characters with an `n / 2000` counter near the limit and a red limit warning, supports `Enter` to submit and `Shift+Enter` for newlines, respects IME composition state, clears and collapses on successful completion, keeps the open form and typed text on failure/cancellation or edits made while pending, keeps the draft and expanded state when the card is dismissed, and never swallows composer drafts.
- Keep keyboard accessibility: `ArrowDown` / `Tab` enters the card actions, `Tab` / `Shift+Tab` cycle inside the card (including the instructions textarea), `Escape` closes and restores focus — except an Escape that cancels an IME candidate list, which must reach the textarea untouched — and Shadow DOM portals keep working.
- Add localized slash-argument hints for built-in `/compress` in all five Web Shell catalogs and explicitly keep `/compress-fast` without an argument hint.
- Keep all new user-visible copy in a dedicated message module wired into `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` catalogs and the transcript-build stub map.

### Non-Goals

- A per-compression model picker. `compactionModel` is a session-level setting and switching models per request would break main-model KV-cache sharing.
- Changing compression runtime UI outside the popover: `ContextCompressionFeedback`, `ContextUsagePanel`, and `ComposerStatusStack` are owned by parallel slices. App/ChatPane changes here are limited to context-usage wiring (live transcript reader and hint gating).
- Changing the context ring SVG artwork or animation (owned by a parallel slice).
- Adding exception propagation, concrete disabled reasons, or cancellation controls to the compression hook (owned by a parallel slice).
- Letting `/compress-fast` accept instructions; the fast path only strips old tool output without a model call.

## 3. Interaction Design

### 3.1 Open modes: hover preview vs. pinned

| State         | Entry                                                                                | Auto close                                                 | Explicit close                                    |
| ------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------- |
| Closed        | —                                                                                    | —                                                          | —                                                 |
| Hover preview | Desktop pointer hover for 300ms, or keyboard focus                                   | 150ms after pointer and focus leave (no timer when pinned) | Ring click pins instead of closing; Escape closes |
| Pinned        | Ring click/tap, clicking the ring during hover preview, expanding focus instructions | Never on pointer leave or blur                             | Second ring click, outside pointer/click, Escape  |

The anchor's own click handler always toggles the popover. `ChatEditor` stops ring click propagation with a minimal diff so the host callback no longer fires first; the ring's SVG remains untouched. Radix's pointer-down-outside dismissal ignores events inside the anchor so a ring click closes only through the explicit toggle rather than closing and immediately reopening.

Because Radix defers outside pointer dismissal until the corresponding click event, clicks on the ring remain deterministic in real browsers and unit tests. Focus restoration on action click now focuses the anchor before invoking the host action, so the right panel captures the ring as its true opener when it later restores focus.

The card hosts the first text field this popover has had, so it also carries the shared `usePreserveImeEscape(open)` guard used by the branch, git-mode, and workspace popovers. Radix's dismiss layer matches `Escape` with no IME check, so a composition-cancelling Escape would otherwise unmount the card mid-composition and swallow the native cancel. The hook masks the key from that listener and restores it before the focused input sees it; it never calls `preventDefault`.

The instructions draft and its expanded flag live in `ContextUsagePopover`, which stays mounted while the card is closed, and reach `ContextCompressionActions` as controlled props. Dismissing the card — Escape, outside click, or a second ring click — therefore preserves up to 2,000 typed characters instead of discarding them with the unmounted content. Reopening restores the expanded form without focusing the textarea, so neither a ring click nor a hover preview steals focus from the composer.

The ring's disabled gate follows the same known-usage predicate as the popover: inferred known usage or attached compression controls keep the ring enabled, so the read-only or compression card remains reachable without host callbacks. The keyboard entry gate (`ArrowDown` / `Tab`) also counts a retained open instructions form and a snapshot-only card, and the Tab trap includes the enabled textarea. A submit that settles successfully after the card was dismissed still clears and collapses the popover-owned form (comparing the draft against the live parent state), while focus returns to the instructions toggle only when the form itself held focus at collapse time.

### 3.2 Secondary actions

- `ContextCompressionActions` (new component) renders the compression buttons, fast compression, optional instructions form, and the secondary "View details" / "View snapshot" buttons.
- "View details" appears when `onOpenDetails` is provided; "View snapshot" appears when `onShowSnapshot` is provided. `ChatEditor` passes the snapshot action only for hosts without a details panel, preserving the existing distinction.
- Both actions close the popover before invoking the callback. When no compression controls or secondary actions exist (for example, the explicitly observed read-only 0-token popup), a click still toggles the pinned read-only popover.

### 3.3 Touch behavior and targets

Touch taps follow the same click toggle: the first tap pins the popover, and a second tap closes it. Touch pointer movement never triggers hover previews. All action buttons (compress, fast compress, details, snapshot, instructions toggle, submit) receive a `min-height: 44px` rule under `@media (hover: none), (pointer: coarse)` so rendered touch boxes meet the 44px target. The instructions textarea already has a 64px minimum height and comfortable padding.

## 4. Compression Command Contract

`ContextCompressionControls` keeps backward compatibility while adding optional capabilities:

- `canFastCompress?: boolean` — `true` when the daemon advertises a built-in `compress-fast` command, the host uses the daemon `/compress` path (not a custom `backendCompressContext` or Managed default), and compression is currently available (not already compressing).
- `supportsCustomInstructions?: boolean` — `true` on the daemon `/compress` path; `false`/omitted for custom `backendCompressContext` and Managed controls.
- `compress(options?: { mode?: 'summarize' | 'fast'; instructions?: string }): Promise<CompressOutcome | void>` (legacy `Promise<void>` implementations remain compatible; the daemon hook returns the settled outcome so the instructions form can distinguish success from failure):
  - No arguments remains equivalent to `{ mode: 'summarize' }`, sending `/compress` with `suppressInputHistory: true`.
  - `mode: 'fast'` sends `/compress-fast` with `suppressInputHistory: true`; it is a no-op when the daemon did not advertise the command.
  - Summarize mode with non-blank instructions trims them and replaces internal line breaks with spaces before sending `/compress <instructions>` with `suppressInputHistory: true`. This stays compatible with slash-command parsing even though multiline arguments are supported by `parseSlashCommand` and `compressCommand`.
  - Managed/custom backend compression ignores instructions and never exposes daemon-only modes.
  - Fast compression inspects newly appended transcript blocks through an optional `getTranscriptBlocks` getter wired to the live transcript store (the app registry uses `getLatestBlocks` and `ChatPane` uses `readCurrentBlocks`), not the throttled render snapshot. If the terminal compression meta is `noop` after a fast command, the hook settles `{ kind: 'noop' }` without rendering the regular "Compression completed" status or forcing a usage refresh; summarize runs ignore older fast no-op blocks, and completed fast runs with a `done` block refresh usage normally.

Instructions input mirrors the backend limit exported as `MAX_COMPRESS_INSTRUCTIONS_CHARS = 2000` from the message module (re-exported by the actions component): input is clamped to 2,000 characters, the counter appears at 1,600 characters or more (`n / 2000`), and reaching 2,000 marks the counter red with a visible limit warning whose threshold interpolates the configured cap.

## 5. Slash Completion Hints

`localizeBuiltinDescriptions` now maps built-in command names to localized argument-hint keys. Built-in `/compress` receives `[focus instructions]` in English and localized equivalents in `zh-CN`, `zh-TW`, `ru`, and `ar`; because the daemon marks argument-less built-ins as auto-submitting, the same mapping clears `autoSubmit` so the completion row shows the hint and leaves room for arguments. Hosts using custom `backendCompressContext` pass `allowCompressInstructions: false` so the hint and auto-submit change are withheld where arguments would be ignored. Built-in `/compress-fast` has no entry and therefore shows no argument hint and keeps its auto-submit flag. Custom commands named `compress` are left untouched.

## 6. Internationalization

New copy lives in `packages/web-shell/client/components/composer/context-compression-modes-messages.ts` with matching `.transcript-stub.ts` exporting empty catalogs for every locale. The module is spread into all five Web Shell catalogs and added to the transcript-build stub map in `vite.lib.config.ts` so exported transcripts do not ship unused interactive-only dictionaries. The `zh-TW` entries avoid Simplified-only glyphs.

## 7. Design Decisions and Rationale

| Decision                                          | Choice                                                                                       | Rationale                                                                                                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Separate hover and pinned state                   | One `open` state plus a `pinned` ref; only explicit close or outside dismissal clears pinned | Preserves existing hover preview timing tests while making click persistence deterministic on desktop and touch.                                                 |
| Ring click no longer invokes host action          | `ChatEditor` stops propagation; popover owns toggling                                        | Keeps the change within the +10-line budget and removes the race where host details skipped the popover.                                                         |
| Details/snapshot secondary buttons inside popover | `ContextCompressionActions` renders them and closes the card before dispatch                 | Gives touch users a path to details and preserves keyboard focus return without implicit ring actions.                                                           |
| Fast compression is capability-gated              | Only shown when daemon advertises built-in `compress-fast` on the daemon path                | Avoids a dead button on Managed/custom backends and keeps backward compatibility for non-daemon hosts.                                                           |
| Custom instructions collapsed by default          | One primary click remains `/compress`; expanding opts into the form and pins the popover     | Zero extra default click cost, while protecting typing from pointer-leave dismissal.                                                                             |
| Instructions normalized to one line               | Trim and replace `\r?\n` runs with spaces before sending                                     | Slash parsers preserve multiline args today, but a single line avoids framing/parsing edge cases and matches one command prompt.                                 |
| Transcript noop detection for fast compression    | Optional live-store block getter checked after `/compress-fast` completes                    | Prevents a fast no-op from being presented as a completed summarization without racing the throttled render snapshot; falls back cleanly when blocks are absent. |
| Dedicated message module + transcript stub        | New module in composer with five locales and vite transcript stub mapping                    | Avoids growing the main catalogs and keeps transcript bundles lean; parity tests cover all five languages.                                                       |

## 8. Downstream Consumers and Boundaries

- `ContextUsagePopover` consumes the new `ContextCompressionActions` component and the `onShowSnapshot` callback; `ChatEditor` provides the ring button (click propagation stopped) and snapshot/details props.
- `useContextUsageControls` supplies `canFastCompress`, `supportsCustomInstructions`, and the options-aware `compress`; the app registry and `ChatPane` pass live transcript-store block readers for noop detection. Managed/custom backends continue to supply existing controls unchanged because new fields are optional.
- `localCommands` localizes the `/compress` argument hint wherever command lists are localized (AddMenu, slash menu, Help dialog), gated off for custom backend compression hosts.
- Parallel slices remain isolated: feedback rendering, right-side context panel, status stack, ring SVG animation, and compression error/cancel behavior are not modified here. App wiring changes are limited to passing `getLatestBlocks` for live fast-noop detection and `allowCompressInstructions` for backend-host hint gating.

## 9. Validation and Acceptance Criteria

- Unit tests cover: hover vs. pinned opening, promotion from hover to pinned, touch tap opening/closing, outside press/Escape/second click closing, details and snapshot secondary actions, read-only fallback, fast compression capability gating and `/compress-fast` dispatch, live-store noop settlement (including same-tick turn completion), summarize runs ignoring fast noop blocks, done-block fast completion, custom instructions expansion/pinning, 2,000-character cap and counter, IME/Shift+Enter/keyCode-229 guards, submit-clear-collapse on success, retention of edits typed while pending and of text/open form on failure/cancellation, submit re-entrancy and button-click submission, composition-cancelling Escape (`isComposing` and legacy `keyCode` 229) keeping the card open, draft and expanded-state retention across Escape and outside-click dismissal without a focus steal on reopen, both stale-phase bail-outs in fast no-op detection, backend-host hint gating at the option, at the pane call site and through the App memo, App-level live-transcript noop settlement, ring disabled/entry gates for inferred usage, retained instructions forms and snapshot-only cards, textarea participation in the Tab trap, pinned reset after closing, success cleanup after dismissal without stealing focus, resolved hook outcome values, cap interpolation in the counter default and limit warning, aria-controls/aria-describedby wiring, and slash `/compress` argument hints without adding one to `/compress-fast`.
- All five locale catalogs and transcript stubs are checked for key parity, translation coverage, interpolation, and Traditional Chinese glyph purity.
- `ChatEditor.tsx` net growth stays within the +10-line budget and the TypeScript file-size ratchet passes locally.
- Playwright E2E updates cover ring click → popover → details/navigation, existing hover/keyboard compression flows with the new instructions toggle in the tab cycle, slash hint rendering, and new real-browser coverage for pinned popover, fast compression, instructions input, form-expansion pinning witnessed through the ring toggle from an unpinned hover preview, failure retention, and mobile touch target sizing.
- Build, typecheck, targeted ESLint, `i18n.test.ts`, `build-artifact.test.ts`, affected unit tests, and targeted Playwright E2E pass.
