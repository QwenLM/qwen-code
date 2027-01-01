# Chat table parsing budgets

[English](table-parsing.md) | [简体中文](table-parsing.zh-CN.md)

## Problem and scope

`Markdown.tsx` parses every cell before `EnhancedMarkdownTable.tsx` rejects oversized tables. The 32,000-character streaming guard only defers this work. Bound interactive rendering without changing enhanced scrolling, selection, filtering, document exports or host plugins.

## Design and limits

Limit paging to assistant replies so document annotations remain addressable. Before highlighting a conversation search hit, `useMessageLocate.ts` asks the mounted pager to reveal the page containing the source match. Before ReactMarkdown, recognize only a standalone rectangular pipe table with explicit outer pipes, a GFM separator and no ambiguous escapes or references. Keep the source and row offsets, not a second cell model. Render the original header and one page through basic Markdown, with adjacent navigation, direct jumps and full Markdown copy. Budget 100 rows or 1,000 cells per page (at least one complete row). Use pages above 500 rows or 5,000 body cells in basic mode; earlier during streaming to avoid repeated parsing. Settled advanced mode keeps all existing features through 500 × 50. Check dimensions before enhanced cell conversion even on fallback paths.

Recognition is linear per throttled update, not incremental. Complex or mixed messages retain normal parsing and the streaming guard; no general parser or worker. Very wide rows, large individual cells and complex documents remain costly. Browser find and explicit selections cover the current page only. For paged tables only, `AssistantMessage.tsx` copies the whole reply as tab-separated text from source, skipping the delimiter and controls. Parse formatted rows on demand with remark, without mounting offscreen cells. Check identical output on first, middle and last pages, input drafts during streaming, Enter focus and blur.

Leading blank lines and up to three spaces before the header are allowed, but code indentation and escaped pipes bypass paging. Readonly panes remain unchanged. Only paged TSV normalizes cell separators and quotes formula prefixes; raw Markdown stays exact. Reuse formatted row text lazily per mounted pager, not a global source history. Search uses visible math and distinguishes hidden image alt from fallback labels. Remember image failures only for the mounted source so a quote can return to the same fallback label. The first formatted lookup can still be expensive.

Quote matching concatenates cell and row text exactly as the DOM selection does. This preserves neighboring context for short repeated values. The lazy parser applies the renderer’s CJK autolink boundary after GFM so punctuation can separate a bare URL from a formatted link. Underscores between ASCII letters or digits can stay on the plain-text path. Possible emphasis still goes through remark.

## Acceptance

Quote the same two-character label on different pages and check that both jumps return to the selected occurrence. Verify that a link following a bare URL and a full-width parenthesis contributes its label to TSV and quote matching. The benchmark uses identifiers such as `R1_C1` and reports the first synchronous TSV copy time as `firstTsvMs` for paged replies.

Check alignment, copy fidelity, first/middle/last access, partial streams, fallback and enhancement boundaries. From `packages/web-shell`, run `node scripts/table-bench.mjs 501 10` in real browsers; compare initial mount, streaming completion and DOM at 10/100/500/501/1000/5000 rows. The fourth argument (`before` or `after`) never switches code. Use `before` only with this script in a clean pre-paging client checkout. Evidence is under `.qwen/e2e-tests/table-parsing/<label>/<HEAD>[-dirty]/`. The benchmark checks streaming partial-row append, settled enhanced state, cell budgets and both copy formats across pages. Run 100000 × 10 separately only after confirming bounded DOM.
