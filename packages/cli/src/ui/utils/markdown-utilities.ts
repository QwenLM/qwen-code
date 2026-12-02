/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CODE_FENCE_RE,
  isClosingCodeFence,
} from './pending-rendered-height.js';

/*
**Background & Purpose:**

The `findLastSafeSplitPoint` function finds an index where a large or
streaming Markdown string can be split. It prefers Markdown-friendly boundaries
so rendered history chunks do not break fenced code blocks unnecessarily.

**Behavior, in priority order:**

1.  **No split if already short enough:**
    * When `idealMaxLength` is provided and `content.length` is less than or
      equal to it, return `content.length`.

2.  **Fenced code block safety:**
    * If the search endpoint is inside a fenced code block, split before that
      block when possible.
    * When a length cap is provided and the block starts at the beginning of
      `content`, return the cap instead. This intentionally hard-splits
      oversized leading code blocks so streaming pending render items stay
      bounded.

3.  **Markdown-aware newline splitting:**
    * Prefer the last double newline (`\n\n`) at or before the search endpoint.
    * When a length cap is provided, fall back to the last single newline (`\n`)
      at or before the cap.
    * Chosen newline split points must not be inside a fenced code block.

4.  **Fallback behavior:**
    * Without `idealMaxLength`, preserve the historical conservative behavior:
      return `content.length` when no safe block boundary exists.
    * With `idealMaxLength`, return the cap when no safer boundary exists. This
      keeps a single very long line from remaining one ever-growing pending
      render item.
*/

/**
 * Finds the next standalone fenced-code delimiter at or after `from`, using
 * MarkdownDisplay's line-matching rules and returning its index and full match.
 * The run length matters: `indexOf('```')` matches
 * only the first 3 chars of a longer run, so callers must advance past the whole
 * run (index + length) or a 6-backtick fence would be miscounted as two.
 */
const findNextFence = (
  content: string,
  from: number,
): { index: number; match: RegExpExecArray } | null => {
  let lineStart = from === 0 ? 0 : content.lastIndexOf('\n', from - 1) + 1;
  while (lineStart < content.length) {
    const newlineIndex = content.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? content.length : newlineIndex;
    // This pre-filter must remain a superset of CODE_FENCE_RE.
    let delimiterStart = lineStart;
    while (content[delimiterStart] === ' ') delimiterStart++;
    if (
      delimiterStart >= from &&
      (content.startsWith('```', delimiterStart) ||
        content.startsWith('~~~', delimiterStart))
    ) {
      let delimiterEnd = delimiterStart + 3;
      while (content[delimiterEnd] === content[delimiterStart]) delimiterEnd++;
      if (content.slice(delimiterEnd, lineEnd).includes('`')) {
        lineStart = lineEnd + 1;
        continue;
      }
      const contentEnd =
        newlineIndex !== -1 && content[lineEnd - 1] === '\r'
          ? lineEnd - 1
          : lineEnd;
      const match = CODE_FENCE_RE.exec(content.slice(lineStart, contentEnd));
      if (!match) {
        lineStart = lineEnd + 1;
        continue;
      }
      return {
        index: delimiterStart,
        match,
      };
    }
    lineStart = lineEnd + 1;
  }
  return null;
};

/**
 * Returns the fenced code block (``` or ~~~) that encloses `indexToTest`, or
 * null when the index is not inside one. Reports the fence's start index, its
 * exact opening delimiter run (e.g. "```" or "~~~~") and the info string that
 * followed it on the same line (e.g. "python", "ts"), so a split can re-open an
 * identical fence. Open/close matching mirrors CommonMark / MarkdownDisplay: a
 * fence only closes a block opened with the SAME character AND a run at least as
 * long, followed only by spaces/tabs. A ``` inside a ~~~ block, a shorter run,
 * or a marker followed by content does not toggle the state.
 */
const getEnclosingFence = (
  content: string,
  indexToTest: number,
  onClosed?: (startIndex: number, endIndex: number) => void,
): { startIndex: number; delimiter: string; infoString: string } | null => {
  let open: { delimiter: string; index: number } | null = null;
  let searchPos = 0;
  while (searchPos < content.length) {
    const fence = findNextFence(content, searchPos);
    if (!fence || fence.index >= indexToTest) break;
    if (!open) {
      open = { delimiter: fence.match[1]!, index: fence.index };
    } else if (isClosingCodeFence(fence.match, open.delimiter)) {
      onClosed?.(open.index, fence.index);
      open = null;
    }
    searchPos = fence.index + fence.match[1]!.length;
  }
  if (!open) return null;
  const newlineIndex = content.indexOf('\n', open.index);
  const fenceLineEnd = newlineIndex === -1 ? content.length : newlineIndex;
  return {
    startIndex: open.index,
    delimiter: open.delimiter,
    infoString: content.slice(open.index + open.delimiter.length, fenceLineEnd),
  };
};

/**
 * When `index` sits inside an open fenced code block, returns that block's
 * language and gutter start line; otherwise null. Lets the streaming commit
 * loop tell a tall code block (safe to hard-split via splitFencedMarkdown) apart
 * from other tall blocks like tables/lists (which must stay whole), and from
 * whole-source blocks like mermaid (which must not be split mid-diagram).
 */
export const getEnclosingFenceInfo = (
  content: string,
  index: number,
): { lang: string | null; startLine: number } | null => {
  const fence = getEnclosingFence(content, index);
  return fence ? parseCodeFenceInfo(fence.infoString) : null;
};

/** Code and fence info as Ink reads them, including fences indented past three spaces. */
export function getFencedCodeBlocks(markdown: string) {
  const content = markdown.replaceAll('\r\n', '\n');
  const blocks: Array<{ info: string; value: string }> = [];
  const collect = (start: number, end: number) => {
    const newline = content.indexOf('\n', start);
    const opening = content.slice(
      start,
      newline === -1 ? content.length : newline,
    );
    blocks.push({
      info: CODE_FENCE_RE.exec(opening)?.[2]?.trim() ?? '',
      value: newline === -1 ? '' : content.slice(newline + 1, end),
    });
  };
  const open = getEnclosingFence(content, content.length, (start, end) =>
    collect(start, content.lastIndexOf('\n', end)),
  );
  if (open) collect(open.startIndex, content.length);
  return blocks;
}

export const findLastSafeSplitPoint = (
  content: string,
  idealMaxLength?: number,
) => {
  const hasLengthCap = idealMaxLength !== undefined;
  const searchEnd = hasLengthCap
    ? Math.min(Math.max(idealMaxLength, 0), content.length)
    : content.length;

  if (hasLengthCap && content.length <= searchEnd) {
    return content.length;
  }

  const closedBlocks: Array<{ start: number; end: number }> = [];
  const enclosingFence = getEnclosingFence(content, searchEnd, (start, end) => {
    closedBlocks.push({ start, end });
  });
  if (enclosingFence) {
    // The end of the content is contained in a code block. Split right before
    // it — unless the block starts at index 0, where there is nothing to split
    // before. Returning 0 there is not progress (every streaming caller treats
    // <= 0 as "cannot split"), so report "no safe split point" instead. A cap
    // still wins, exactly as the capped form of this branch always did.
    if (enclosingFence.startIndex === 0) {
      return hasLengthCap ? searchEnd : content.length;
    }
    return enclosingFence.startIndex;
  }

  // Candidates move backwards, so each closed block is visited at most once
  // rather than re-scanning all fences for every rejected newline.
  let blockIndex = closedBlocks.length - 1;
  const isInsideClosedBlock = (index: number): boolean => {
    while (blockIndex >= 0 && index <= closedBlocks[blockIndex]!.start) {
      blockIndex--;
    }
    return blockIndex >= 0 && index <= closedBlocks[blockIndex]!.end;
  };

  // Search for the last double newline (\n\n) not in a code block.
  let searchStartIndex = searchEnd;
  while (searchStartIndex >= 0) {
    const dnlIndex = content.lastIndexOf('\n\n', searchStartIndex);
    if (dnlIndex === -1) {
      // No more double newlines found.
      break;
    }

    const potentialSplitPoint = dnlIndex + 2;
    if (
      potentialSplitPoint <= searchEnd &&
      !isInsideClosedBlock(potentialSplitPoint)
    ) {
      return potentialSplitPoint;
    }

    // If potentialSplitPoint was inside a code block,
    // the next search should start *before* the \n\n we just found to ensure progress.
    searchStartIndex = dnlIndex - 1;
  }

  if (hasLengthCap) {
    blockIndex = closedBlocks.length - 1;
    searchStartIndex = searchEnd;
    while (searchStartIndex >= 0) {
      const nlIndex = content.lastIndexOf('\n', searchStartIndex);
      if (nlIndex === -1) {
        break;
      }

      const potentialSplitPoint = nlIndex + 1;
      if (
        potentialSplitPoint <= searchEnd &&
        !isInsideClosedBlock(potentialSplitPoint)
      ) {
        return potentialSplitPoint;
      }

      searchStartIndex = nlIndex - 1;
    }
  }

  // Without a length cap, keep the historical behavior: only split on a safe
  // block boundary. With a cap, fall back to the cap so a single long line
  // cannot remain one ever-growing pending render item forever.
  return hasLengthCap ? searchEnd : content.length;
};

/**
 * Internal fence info-string directive carrying the gutter start line for a
 * code block that streaming split across commits. It rides on the re-opened
 * fence's info line — which is a delimiter line, never rendered as content — so
 * it never shows on screen; it only lets `parseCodeFenceInfo` restore
 * continuous line numbering. Namespaced to avoid colliding with real info
 * strings.
 */
const START_LINE_DIRECTIVE_RE = /\s*\bqwen-code:start-line=(\d+)\b/;

/**
 * Parses a fenced code block's info string into its language (first token, with
 * the internal start-line directive removed) and the gutter start line (1 when
 * no directive is present). Shared by MarkdownDisplay so the directive never
 * leaks into language detection.
 */
export const parseCodeFenceInfo = (
  info: string | undefined | null,
): { lang: string | null; startLine: number } => {
  const raw = info ?? '';
  const directive = raw.match(START_LINE_DIRECTIVE_RE);
  const startLine = directive ? Math.max(1, Number(directive[1])) : 1;
  const lang = raw.replace(START_LINE_DIRECTIVE_RE, '').trim().split(/\s+/)[0];
  return { lang: lang || null, startLine };
};

/** Counts code lines shown in the committed head of a fenced block, i.e. the
 * lines after the opening fence line up to `splitPoint`. Used to advance the
 * re-opened tail's start line so its gutter continues instead of resetting. */
const countHeadContentLines = (
  content: string,
  fenceStartIndex: number,
  splitPoint: number,
): number => {
  const headFromFence = content.slice(fenceStartIndex, splitPoint);
  const newlineCount = (headFromFence.match(/\n/g) || []).length;
  // The opening fence line owns the first newline; every newline after it ends
  // one completed content line.
  //
  // A head that stops mid-line was previously counted as if that line were
  // finished, which advanced the tail's gutter one line too far: the tail's
  // first row is the *remainder* of that same source line, not the next one.
  // Splitting ````js\naaa\nbbb\nccc\n```` at 12
  // put `bb` at the end of the head and `b` at the start of the tail, then
  // labelled the tail start-line 3 -- so every line number after a mid-line
  // split was off by one. A completed line and a partial one both leave the
  // same number of newlines behind, so neither needs a special case.
  return Math.max(newlineCount - 1, 0);
};

/**
 * Splits `content` at `splitPoint` into a head (committed to <Static>) and a
 * tail (kept pending) for streaming render.
 *
 * `findLastSafeSplitPoint` prefers block boundaries, but with a length cap it
 * may deliberately hard-split INSIDE a fenced code block to bound an oversized
 * leading block (so the live pending frame stays within the viewport). A naive
 * substring split there breaks rendering: the head becomes an unterminated
 * fence and the tail, now missing its opening fence, renders as plain prose —
 * losing syntax highlighting and line numbers.
 *
 * This helper makes both halves valid standalone markdown: when the split lands
 * strictly inside a fence, it closes the fence at the end of the head and
 * re-opens an identical fence (same delimiter run and info string) at the start
 * of the tail. When the split is not inside a fence it is a plain substring
 * split, identical to the previous behavior.
 */
export const splitFencedMarkdown = (
  content: string,
  splitPoint: number,
): { before: string; after: string } => {
  const before = content.slice(0, splitPoint);
  const after = content.slice(splitPoint);
  if (splitPoint <= 0 || splitPoint >= content.length) {
    return { before, after };
  }

  const fence = getEnclosingFence(content, splitPoint);
  if (!fence) {
    return { before, after };
  }

  // A closing fence must carry no info string; the re-opened fence restores the
  // original delimiter run and language so the tail keeps its highlighting, and
  // advances the start-line directive so the tail's gutter continues instead of
  // resetting to 1.
  const closingFence = fence.delimiter;
  const { startLine: headStart } = parseCodeFenceInfo(fence.infoString);
  const tailStart =
    headStart + countHeadContentLines(content, fence.startIndex, splitPoint);
  const baseInfo = fence.infoString
    .replace(START_LINE_DIRECTIVE_RE, '')
    .replace(/\s+$/, '');
  const directive = `qwen-code:start-line=${tailStart}`;
  // A language-less fence has no base info, so omit the separating space to
  // avoid a stray leading space in the re-opened fence's info string.
  const reopeningFence = `${fence.delimiter}${
    baseInfo ? `${baseInfo} ${directive}` : directive
  }`;
  const beforeWithClose = before.endsWith('\n')
    ? `${before}${closingFence}\n`
    : `${before}\n${closingFence}\n`;
  const afterWithReopen = `${reopeningFence}\n${after}`;
  return { before: beforeWithClose, after: afterWithReopen };
};
