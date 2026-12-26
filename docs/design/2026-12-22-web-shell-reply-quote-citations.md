# Web Shell Assistant Reply Selection Quote Chips & Source Jump

[中文版本](./2026-12-22-web-shell-reply-quote-citations.zh-CN.md)

Status: Implemented locally on `feat/web-shell-reply-quote-citations`.

## Background & Motivation

Web Shell already ships a scoped selection popover (`SelectionCopyMenu`) for assistant replies and an imperative message locator (`useMessageLocate` + `MessageList.scrollToMessage`) with virtual-scroll support, collapsed-turn expansion, and CSS Custom Highlight API range highlighting. However, following up on a specific span of a long assistant reply still forces users to copy text manually, paste raw `>` blockquotes into the composer, and scroll back manually when reviewing earlier turns.

## Goals & Scope

Deliver a lightweight, self-contained, single-PR loop inside `packages/web-shell` with zero backend protocol changes and zero daemon runtime dependencies in the managed-host bundle:

1. **Selection "Quote" action**: Extend `SelectionCopyMenu` (reusing Shadow DOM selection resolution, table filtering, and Markdown/plain-text extraction) with a compact **Quote** button that inserts the selected excerpt as a compact quote chip in the active session composer and focuses the input.
   - Desktop (`mouse`): shows **Quote** alongside **Copy plain text** and **Copy Markdown** in the existing floating popover.
   - Mobile (`touch`/`pen`): when quoting is enabled, shows a single compact **Quote** pill below the selection (`side="bottom"`) so it never duplicates or obscures the native OS Copy callout; when quoting is disabled, touch/pen selections remain untouched.
2. **Compact quote chips in composer drafts & sent user messages**:
   - In the composer, quoted excerpts appear as compact removable/clickable chips above the input only when present (zero resting height, `max-height` bounded, shared by desktop CodeMirror and mobile textarea without exposing raw protocol syntax).
   - Before sending to the model, quotes expand deterministically into a self-contained plain-text blockquote structure followed by the user's follow-up text; input length validation checks the **expanded** prompt text (preserving the draft and reporting a localized error if exceeded).
   - Sent user messages decode valid leading quote blocks back into compact clickable chips so long `>` blocks do not flood the transcript, while older clients, plain-text copy, exported HTML, and model turns remain completely readable even if the original message is deleted or mutated.
3. **Click-to-locate & highlight source excerpt**:
   - Clicking a quote chip (in either the composer draft or a sent user message) reuses and extends `useMessageLocate` + `conversation-search-range` to scroll to the source assistant message, expand collapsed turns/groups, resolve virtualized rows, and highlight the quoted span with surrounding prefix/suffix disambiguation and whitespace-normalized fallback.
   - Dismissing or completing a locate highlight cancels pending animation frames and clears highlight state so virtual-row remounts cannot resurrect the flash; missing source messages degrade gracefully with no runtime errors.

## Design Decisions & Simplicity Trade-offs

- **Self-contained plain-text wire format (no backend schema or global store)**:
  - Each expanded quote is emitted as a leading Markdown blockquote:
    ```markdown
    > [Quoted reply](qwen-quote://v1/<encodedMessageId>?p=...&s=...&m=...&l=...&r=...)
    > <original quoted lines>
    ```
    Multiple quotes are separated by a blank line, followed by `\n\n` and the user's follow-up text.
  - The full quoted excerpt stays in the blockquote body (never stuffed into query parameters), keeping the anchor URL short (`<= 2,048` chars), LLM-friendly, and readable in older clients. Rich-text selections whose rendered DOM text differs from Markdown carry a short `m` match hint plus `l` (the full rendered selection length in UTF-16 code units) so locate resolves the start from the hint and highlights the complete selected span.
  - We intentionally avoid a polymorphic `t3-context://` protocol, a global `ComposerContextRecords` state layer, and custom clipboard MIME formats.
- **Strict decoding & invalid-link rejection**:
  - Only leading quote blocks at the start of a message are parsed (up to 10 quotes). Any non-leading quote block, ordinary user `>` blockquote, wrong protocol/version (`javascript:`, `https:`, `qwen-quote://v2/`), empty or over-length `messageId`, extra path segment, `#fragment`, malformed percent-encoding, control character, duplicate or unknown query key (strict allowlist: `p`, `s`, `m`, `l`, `r`), missing/blank quote body, or missing blank-line separator before trailing text fails parsing and renders verbatim as normal text.
- **Input annotations & downstream surfaces**:
  - When expanding quotes before submit, `inputAnnotations` offsets are shifted by the exact prepended prefix length; when rendering `UserMessage`, offsets are shifted back by the stripped header/quote length so `@file` chips remain aligned.
  - Plain-text copy strips only the `> [Quoted reply](qwen-quote://...)` metadata header line while keeping `> <excerpt>\n\n<follow-up>`.
  - Session auto-title generation (`sessionTitleFromPrompt`), queued prompt previews, persisted conversation-search snippets, and managed-session outline labels/search excerpts strip leading quote blocks so raw `qwen-quote://` links never leak into sidebar titles, queue rows, history search previews, or managed navigation surfaces.
  - Locating a quote validates record ownership when persisted records are present and resolves split assistant segments sharing one persisted record by their segment id (so a page-rewritten history id finds the exact row even when loading another history page renumbers the block ordinal, and scroll/highlight agree on it), and clicking a chip on an injected mid-turn message resolves through the same locate handler. Suffix scoring for truncated rich-text hints uses the full selection length so repeated long excerpts distinguish by their trailing context.
  - Editing a sent user message reuses the expanded-prompt length guard before resubmitting; editing a queued prompt checks deduplicated quote capacity before removing the queue row, keeping the row intact when the draft cannot hold every quote (and preserving any excess quote as a plain blockquote fallback during automatic restores). Queued quote restoration uses a dedicated non-interactive path so restoring into a temporarily disabled composer does not drop quotes; both explicit edits and automatic restores use the draft attachment snapshot to restore only images/files missing from the current draft and restore missing input annotations (composer-side annotation dedupe prevents duplicates), while duplicate body text is not reinserted.
  - Slash commands dispatch before quote expansion; shell-command submissions preserve unsent quote chips; local and workspace input history store expanded quote blocks and restore them into chips (replacing current draft quotes so the 10-quote cap holds), while browsing shell-mode history on touch preserves unsent quote chips. Managed pending prompts decode and dedupe quote blocks on restore, quote drafts persist alongside the draft key, and managed queued-message previews/edits separate quote metadata from editable body before re-expanding and validating the 60,000-char bound. Locate candidate selection scores exact and whitespace-normalized views together so repeated phrases across line breaks resolve by context.
- **Locale catalog & transcript bundle budget**:
  - New interactive quote strings live in a dedicated six-locale module (`reply-quote-messages.ts`, including `ja`) with an empty transcript stub wired in `TRANSCRIPT_STUBS` (`vite.lib.config.ts`), adding zero locale bytes to `/export html`. Static transcript exports render decoded quote chips as non-interactive spans with full-text `title` tooltips; this transcript-visible decoding/rendering plus the latest merged main and review fixes brings exported renderer JS to 2,194,551 bytes (about +12 KB over the shared-tree baseline, component CSS 2,057,311), so `MEASURED_DOCUMENT_RUNTIME_BYTES` is deliberately re-tracked with the existing margins.
  - Restored prompts (cancelled turns, queued prompt edits/restores, managed pending prompts) decode leading quote blocks back into quote chips and shift restored annotations; timeline labels, rewind previews, conversation search snippets, and turn notifications strip quote protocol headers from previews.
- **Locate lifecycle & non-resurrection**:
  - `useMessageLocate` tracks and cancels its pending `requestAnimationFrame` on re-trigger, explicit `clearFlash()`, Escape dismissal, and unmount, resumes a pending flash frame after React StrictMode's development effect replay so locate highlights are never dropped in dev, and guards against replaying an already-revealed or dismissed target across virtual-item updates and row remounts.

## Constraints & Bounds

| Constraint                                                               | Value                                              |
| ------------------------------------------------------------------------ | -------------------------------------------------- |
| Max quotes per message                                                   | `10`                                               |
| Max single quote body                                                    | `8,000` chars (surrogate-safe truncation with `…`) |
| Max anchor URL length                                                    | `2,048` chars                                      |
| Max `messageId` / `recordId` length                                      | `256` chars                                        |
| Max `prefix` / `suffix` context                                          | `24` chars each                                    |
| Max `matchText` DOM hint (only when Markdown differs from rendered text) | `160` chars                                        |
| Max rendered selection length `matchLength` (`l`)                        | `8,000` chars                                      |
| Expanded prompt length guard (when quotes are attached)                  | `60,000` chars                                     |

## Acceptance Criteria

1. Selecting text inside a completed assistant reply shows **Quote** on desktop (alongside copy actions) and a compact **Quote** pill below the selection on touch/pen; clicking it inserts a compact chip into the composer and focuses the editor.
2. Sending expands attached quotes into `> [Quoted reply](qwen-quote://v1/...)` + original lines + follow-up text, shifts `inputAnnotations` accurately, and blocks submission (preserving the draft) when the expanded text exceeds the length limit.
3. Sent user messages render valid leading quote blocks as compact clickable chips and render malformed, non-leading, or disallowed-protocol links verbatim without misparsing.
4. Clicking a quote chip locates and highlights the source span (including repeated phrases via prefix/suffix disambiguation, multi-paragraph whitespace differences, virtualized rows, and collapsed turns); dismissing or finishing the highlight prevents resurrection on remount; missing targets degrade gracefully without throwing.
5. `packages/web-shell` managed-host bundle retains zero daemon runtime dependencies, and all unit, i18n, typecheck, lint, and build checks pass.
