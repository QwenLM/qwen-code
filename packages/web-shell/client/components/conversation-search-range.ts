import type { ConversationSearchMatch } from '../daemon/session/turn-navigation-store';

const highlightName = 'qwen-conversation-search';

export const CONVERSATION_VISIBLE_TEXT_SKIP_SELECTOR =
  '[hidden], [aria-hidden="true"], [data-selection-copy-ignore], button:not([data-selection-copy-include])';

export interface VisibleTextNodeEntry {
  node: Text;
  start: number;
}

export function collectVisibleTextNodes(root: HTMLElement): {
  nodes: VisibleTextNodeEntry[];
  text: string;
} {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: VisibleTextNodeEntry[] = [];
  let text = '';
  for (let next = walker.nextNode(); next; next = walker.nextNode()) {
    const node = next as Text;
    if (
      node.data &&
      !node.parentElement?.closest(CONVERSATION_VISIBLE_TEXT_SKIP_SELECTOR)
    ) {
      nodes.push({ node, start: text.length });
      text += node.data;
    }
  }
  return { nodes, text };
}

function findBestScoredIndex(
  haystack: string,
  needle: string,
  prefix: string,
  suffix: string,
): number {
  let start = -1;
  let bestScore = -1;
  for (let offset = haystack.indexOf(needle); offset >= 0; ) {
    let left = 0;
    while (
      left < prefix.length &&
      prefix.at(-1 - left) === haystack[offset - 1 - left]
    )
      left++;
    let right = 0;
    while (
      right < suffix.length &&
      suffix[right] === haystack[offset + needle.length + right]
    )
      right++;
    if (left + right > bestScore) {
      start = offset;
      bestScore = left + right;
    }
    if (bestScore === prefix.length + suffix.length) break;
    offset = haystack.indexOf(needle, offset + 1);
  }
  return start;
}

function buildCollapsedWhitespaceView(raw: string): {
  text: string;
  origStarts: number[];
  origEnds: number[];
} {
  let text = '';
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  for (let i = 0; i < raw.length; ) {
    if (/\s/.test(raw[i]!)) {
      const start = i;
      while (i < raw.length && /\s/.test(raw[i]!)) i++;
      text += ' ';
      origStarts.push(start);
      origEnds.push(i);
    } else {
      text += raw[i]!;
      origStarts.push(i);
      origEnds.push(i + 1);
      i++;
    }
  }
  return { text, origStarts, origEnds };
}

function buildCompactTextView(raw: string): {
  text: string;
  origIndices: number[];
} {
  let text = '';
  const origIndices: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (!/\s/.test(ch)) {
      text += ch;
      origIndices.push(i);
    }
  }
  return { text, origIndices };
}

function buildRangeFromOffsets(
  doc: Document,
  nodes: readonly VisibleTextNodeEntry[],
  start: number,
  end: number,
): Range | undefined {
  if (start < 0 || end <= start) return undefined;
  const first = nodes.find((entry) => entry.start + entry.node.length > start);
  const last = nodes.find((entry) => entry.start + entry.node.length >= end);
  if (!first || !last) return undefined;
  const range = doc.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

export function findConversationSearchRange(
  root: HTMLElement,
  { snippet, matchStart, matchEnd, matchLength }: ConversationSearchMatch,
): Range | undefined {
  const match = snippet.slice(matchStart, matchEnd);
  if (!match) return undefined;
  const doc = root.ownerDocument;
  const { nodes, text } = collectVisibleTextNodes(root);
  const resolveEnd = (rawStart: number, fallbackEnd: number) =>
    Math.min(
      text.length,
      matchLength !== undefined && matchLength > match.length
        ? rawStart + matchLength
        : fallbackEnd,
    );

  const prefix = snippet.slice(0, matchStart).replace(/^…/, '');
  const suffix = snippet.slice(matchEnd).replace(/…$/, '');

  // Markdown can render another copy of the phrase from a different spelling.
  const exactStart = findBestScoredIndex(text, match, prefix, suffix);
  if (exactStart >= 0) {
    return buildRangeFromOffsets(
      doc,
      nodes,
      exactStart,
      resolveEnd(exactStart, exactStart + match.length),
    );
  }

  // Fallback 1: collapse whitespace runs (e.g. newline/indentation differences).
  const collapsedMatch = match.replace(/\s+/g, ' ').trim();
  if (collapsedMatch) {
    const collapsed = buildCollapsedWhitespaceView(text);
    const collapsedPrefix = prefix.replace(/\s+/g, ' ');
    const collapsedSuffix = suffix.replace(/\s+/g, ' ');
    const hit = findBestScoredIndex(
      collapsed.text,
      collapsedMatch,
      collapsedPrefix,
      collapsedSuffix,
    );
    if (hit >= 0) {
      const origStart = collapsed.origStarts[hit]!;
      const origEnd = collapsed.origEnds[hit + collapsedMatch.length - 1]!;
      return buildRangeFromOffsets(
        doc,
        nodes,
        origStart,
        resolveEnd(origStart, origEnd),
      );
    }
  }

  // Fallback 2: cross-block selections where block boundaries have no DOM text space.
  const compactMatch = match.replace(/\s+/g, '');
  if (compactMatch.length >= 3) {
    const compact = buildCompactTextView(text);
    const compactPrefix = prefix.replace(/\s+/g, '');
    const compactSuffix = suffix.replace(/\s+/g, '');
    const hit = findBestScoredIndex(
      compact.text,
      compactMatch,
      compactPrefix,
      compactSuffix,
    );
    if (hit >= 0) {
      const origStart = compact.origIndices[hit]!;
      const origEnd = compact.origIndices[hit + compactMatch.length - 1]! + 1;
      return buildRangeFromOffsets(
        doc,
        nodes,
        origStart,
        resolveEnd(origStart, origEnd),
      );
    }
  }

  return undefined;
}

export function highlightConversationSearchRange(range: Range) {
  const view = range.startContainer.ownerDocument?.defaultView;
  const registry = view?.CSS?.highlights;
  if (!registry || !view?.Highlight) return undefined;
  const highlights = registry.get(highlightName) ?? new view.Highlight();
  highlights.add(range);
  registry.set(highlightName, highlights);
  return () => {
    highlights.delete(range);
    if (!highlights.size) registry.delete(highlightName);
  };
}
