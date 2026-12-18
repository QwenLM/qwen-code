import type { ConversationSearchMatch } from '../daemon/session/turn-navigation-store';

const highlightName = 'qwen-conversation-search';

export function findConversationSearchRange(
  root: HTMLElement,
  { snippet, matchStart, matchEnd }: ConversationSearchMatch,
): Range | undefined {
  const match = snippet.slice(matchStart, matchEnd);
  if (!match) return undefined;
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Array<{ node: Text; start: number }> = [];
  let text = '';
  for (let next = walker.nextNode(); next; next = walker.nextNode()) {
    const node = next as Text;
    if (
      node.data &&
      !node.parentElement?.closest(
        '[hidden], [aria-hidden="true"], [data-selection-copy-ignore], button:not([data-selection-copy-include])',
      )
    ) {
      nodes.push({ node, start: text.length });
      text += node.data;
    }
  }

  const prefix = snippet.slice(0, matchStart).replace(/^…/, '');
  const suffix = snippet.slice(matchEnd).replace(/…$/, '');
  let start = -1;
  let bestScore = -1;
  // Markdown can render another copy of the phrase from a different spelling.
  for (let offset = text.indexOf(match); offset >= 0; ) {
    let left = 0;
    while (
      left < prefix.length &&
      prefix.at(-1 - left) === text[offset - 1 - left]
    )
      left++;
    let right = 0;
    while (
      right < suffix.length &&
      suffix[right] === text[offset + match.length + right]
    )
      right++;
    if (left + right > bestScore) {
      start = offset;
      bestScore = left + right;
    }
    if (bestScore === prefix.length + suffix.length) break;
    offset = text.indexOf(match, offset + 1);
  }
  if (start < 0) return undefined;
  const end = start + match.length;
  const first = nodes.find((entry) => entry.start + entry.node.length > start);
  const last = nodes.find((entry) => entry.start + entry.node.length >= end);
  if (!first || !last) return undefined;
  const range = doc.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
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
