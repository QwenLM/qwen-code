import type { ConversationSearchMatch } from '../daemon/session/turn-navigation-store';

const highlightName = 'qwen-conversation-search';

export const CONVERSATION_VISIBLE_TEXT_SKIP_SELECTOR =
  '[data-selection-copy-ignore], [hidden], .markdown-chart-data-notice, [data-footnote-backref], [data-markdown-chart-loading], .markdown-chart-error, [aria-hidden="true"]:not(.katex-html), .katex-mathml, button:not([data-selection-copy-include]), select, input, textarea, svg, style, script';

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

interface ScoredCandidate {
  offset: number;
  score: number;
}

function findBestScoredIndex(
  haystack: string,
  needle: string,
  prefix: string,
  suffix: string,
  suffixStartFor?: (offset: number) => number,
): ScoredCandidate | undefined {
  let best: ScoredCandidate | undefined;
  for (let offset = haystack.indexOf(needle); offset >= 0; ) {
    let left = 0;
    while (
      left < prefix.length &&
      prefix.at(-1 - left) === haystack[offset - 1 - left]
    )
      left++;
    let right = 0;
    const suffixStart = suffixStartFor
      ? suffixStartFor(offset)
      : offset + needle.length;
    while (
      right < suffix.length &&
      suffix[right] === haystack[suffixStart + right]
    )
      right++;
    if (!best || left + right > best.score) {
      best = { offset, score: left + right };
    }
    if (best.score === prefix.length + suffix.length) break;
    offset = haystack.indexOf(needle, offset + 1);
  }
  return best;
}

function buildCollapsedWhitespaceView(raw: string): {
  text: string;
  origStarts: number[];
  origEnds: number[];
  rawToCollapsed: number[];
} {
  let text = '';
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  const rawToCollapsed: number[] = new Array(raw.length + 1);
  for (let i = 0; i < raw.length; ) {
    const start = i;
    const collapsedIndex = text.length;
    if (/\s/.test(raw[i]!)) {
      while (i < raw.length && /\s/.test(raw[i]!)) i++;
      text += ' ';
    } else {
      text += raw[i]!;
      i++;
    }
    for (let j = start; j < i; j++) rawToCollapsed[j] = collapsedIndex;
    origStarts.push(start);
    origEnds.push(i);
  }
  rawToCollapsed[raw.length] = text.length;
  return { text, origStarts, origEnds, rawToCollapsed };
}

function buildCompactTextView(raw: string): {
  text: string;
  origIndices: number[];
  rawToCompact: number[];
} {
  let text = '';
  const origIndices: number[] = [];
  const rawToCompact: number[] = new Array(raw.length + 1);
  for (let i = 0; i < raw.length; i++) {
    rawToCompact[i] = text.length;
    const ch = raw[i]!;
    if (!/\s/.test(ch)) {
      text += ch;
      origIndices.push(i);
    }
  }
  rawToCompact[raw.length] = text.length;
  return { text, origIndices, rawToCompact };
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
  match: ConversationSearchMatch,
): Range | undefined {
  const { nodes, text } = collectVisibleTextNodes(root);
  const best = findConversationTextMatch(text, match);
  if (!best) return undefined;
  return buildRangeFromOffsets(root.ownerDocument, nodes, best.start, best.end);
}

export function findConversationTextMatch(
  text: string,
  { snippet, matchStart, matchEnd, matchLength }: ConversationSearchMatch,
) {
  const match = snippet.slice(matchStart, matchEnd);
  if (!match) return undefined;
  const fullSpanLength =
    matchLength !== undefined && matchLength > match.length
      ? matchLength
      : undefined;
  const resolveEnd = (rawStart: number, fallbackEnd: number) =>
    Math.min(
      text.length,
      fullSpanLength !== undefined ? rawStart + fullSpanLength : fallbackEnd,
    );

  const prefix = snippet.slice(0, matchStart).replace(/^…/, '');
  const suffix = snippet.slice(matchEnd).replace(/…$/, '');
  const candidates: Array<{
    start: number;
    fallbackEnd: number;
    score: number;
    order: number;
  }> = [];

  // Markdown can render another copy of the phrase from a different spelling.
  const exactHit = findBestScoredIndex(
    text,
    match,
    prefix,
    suffix,
    fullSpanLength
      ? (offset) => Math.min(text.length, offset + fullSpanLength)
      : undefined,
  );
  if (exactHit) {
    candidates.push({
      start: exactHit.offset,
      fallbackEnd: exactHit.offset + match.length,
      score: exactHit.score,
      order: 0,
    });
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
      fullSpanLength
        ? (offset) => {
            const rawEnd = Math.min(
              text.length,
              collapsed.origStarts[offset]! + fullSpanLength,
            );
            return collapsed.rawToCollapsed[rawEnd] ?? collapsed.text.length;
          }
        : undefined,
    );
    if (hit) {
      candidates.push({
        start: collapsed.origStarts[hit.offset]!,
        fallbackEnd:
          collapsed.origEnds[hit.offset + collapsedMatch.length - 1]!,
        score: hit.score,
        order: 1,
      });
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
      fullSpanLength
        ? (offset) => {
            const rawEnd = Math.min(
              text.length,
              compact.origIndices[offset]! + fullSpanLength,
            );
            return compact.rawToCompact[rawEnd] ?? compact.text.length;
          }
        : undefined,
    );
    if (hit) {
      candidates.push({
        start: compact.origIndices[hit.offset]!,
        fallbackEnd:
          compact.origIndices[hit.offset + compactMatch.length - 1]! + 1,
        score: hit.score,
        order: 2,
      });
    }
  }

  candidates.sort(
    (left, right) => right.score - left.score || left.order - right.order,
  );
  const best = candidates[0];
  if (!best) return undefined;
  return { ...best, end: resolveEnd(best.start, best.fallbackEnd) };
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
