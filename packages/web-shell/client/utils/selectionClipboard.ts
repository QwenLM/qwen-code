import TurndownService from 'turndown';
import {
  collectVisibleTextNodes,
  CONVERSATION_VISIBLE_TEXT_SKIP_SELECTOR,
} from '../components/conversation-search-range';
import { MAX_REPLY_QUOTE_CONTEXT_LENGTH } from './reply-quote';

const IGNORED = CONVERSATION_VISIBLE_TEXT_SKIP_SELECTOR;
const BLOCKS = /^(P|H[1-6]|DIV|SECTION|BLOCKQUOTE|UL|OL|LI|PRE|TR)$/;

export function getReplySelectionRange(body: HTMLElement): Range | null {
  const root = body.getRootNode() as Document | ShadowRoot;
  const selection =
    (root as Document).getSelection?.() ?? body.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1)
    return null;
  let range = selection.getRangeAt(0);
  if (root instanceof ShadowRoot) {
    const composed = (
      selection as Selection & {
        getComposedRanges?: (options: {
          shadowRoots: ShadowRoot[];
        }) => StaticRange[];
      }
    ).getComposedRanges?.({ shadowRoots: [root] })[0];
    if (composed) {
      range = body.ownerDocument.createRange();
      range.setStart(composed.startContainer, composed.startOffset);
      range.setEnd(composed.endContainer, composed.endOffset);
    }
  }
  if (range.collapsed) return null;
  const startInside = body.contains(range.startContainer);
  const endInside = body.contains(range.endContainer);
  if (startInside && endInside) return range;
  // A triple-click (or a drag that reaches the edge of a row) places the
  // trailing boundary on the row chrome — outside the body, so the copy
  // menu was suppressed even though the selection visibly covers the whole
  // line. Clamp that boundary to the body edge on a clone; the live
  // selection is never mutated. Clamping is only safe when it drops nothing
  // the user selected, so the decision is made on the span, not on the
  // boundary node's own chrome mark: the boundary must sit after the body,
  // in the body's own message row, and the gap between the body's end and
  // where the boundary resolves must hold no copyable content. Declared
  // row chrome (the timestamp tip, the assistant action footer) and other
  // ignored chrome (buttons, hidden marks) never count as content, so a
  // boundary inside marked chrome — or parked at the start of the following
  // block, the position a triple-click produces — clamps as long as it
  // skips only chrome. Cross-message selections and content-bearing row
  // siblings (steps/details text) stay rejected, and a body with no
  // resolvable row keeps rejecting. In the app markup row chrome always
  // trails the body (the timestamp tip renders after its children, the
  // assistant footer after the content), so only the trailing boundary can
  // land on chrome; a leading boundary outside the body stays rejected.
  if (
    startInside &&
    !endInside &&
    trailingBoundaryClampsToBodyEdge(body, range)
  ) {
    const clamped = body.ownerDocument.createRange();
    clamped.setStart(range.startContainer, range.startOffset);
    clamped.setEnd(body, body.childNodes.length);
    return clamped.collapsed ? null : clamped;
  }
  return null;
}

function otherMessageBody(node: Node): HTMLElement | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest('div[class*=contentBody]') ?? null;
}

// The clamp may narrow the selection but must never drop copyable content,
// so it decides on what the clamped span skips — the gap between the body's
// end and where the boundary resolves — rather than on the boundary node's
// own chrome mark. The boundary must sit in the body's own message row,
// after the body, and resolve either to declared row chrome or to the
// content-free position a triple-click parks a trailing edge at (offset 0
// of the following block). Anything copyable in between — steps/details
// text — rejects the clamp; a chrome-only gap does not. A readable live
// status inside the chrome (the read-aloud error span, role="status") is
// content the user selected, not chrome, so a selection through it rejects
// the clamp as well.
function trailingBoundaryClampsToBodyEdge(
  body: HTMLElement,
  range: Range,
): boolean {
  const endContainer = range.endContainer;
  const endOffset = range.endOffset;
  const row = body.closest('[data-web-shell-message-row]');
  if (!row) return false;
  if (otherMessageBody(endContainer)) return false;
  const element =
    endContainer instanceof Element ? endContainer : endContainer.parentElement;
  if (!element || !row.contains(element)) return false;
  if (
    (body.compareDocumentPosition(endContainer) &
      Node.DOCUMENT_POSITION_FOLLOWING) ===
    0
  )
    return false;
  const chrome = element.closest('[data-selection-copy-chrome]');
  const contentFreeBlockStart =
    !chrome &&
    endOffset === 0 &&
    element instanceof Element &&
    BLOCKS.test(element.tagName);
  if (!chrome && !contentFreeBlockStart) return false;
  if (chrome) {
    for (const live of chrome.querySelectorAll('[role="status"]')) {
      if (range.intersectsNode(live)) return false;
    }
  }
  const gap = body.ownerDocument.createRange();
  gap.setStartAfter(body);
  if (chrome) gap.setEndBefore(chrome);
  else gap.setEnd(endContainer, endOffset);
  return !gapContainsCopyableContent(row, gap);
}

// The payload's own copyable-content notion, applied to the gap: the same
// cloneSelected + plainText that builds the copy output, so an image (its
// alt), a formula, or any other content the payload would copy counts as
// gap content, while ignored chrome (buttons, hidden marks) does not.
function gapContainsCopyableContent(root: Element, gap: Range): boolean {
  const clone = cloneSelected(root, gap);
  return !!clone && plainText(clone).trim() !== '';
}

function cloneSelected(node: Node, range: Range): Node | null {
  if (!range.intersectsNode(node)) return null;
  if (node instanceof Element && node.matches(IGNORED)) return null;
  if (node instanceof Element && node.matches('.katex')) {
    const source = node.querySelector(
      'annotation[encoding="application/x-tex"]',
    )?.textContent;
    const visible = node.querySelector('.katex-html');
    if (source && visible) {
      const walker = node.ownerDocument.createTreeWalker(
        visible,
        NodeFilter.SHOW_TEXT,
      );
      const first = walker.nextNode();
      let last = first;
      while (walker.nextNode()) last = walker.currentNode;
      if (
        first &&
        last &&
        range.comparePoint(first, 0) === 0 &&
        range.comparePoint(last, last.textContent!.length) === 0
      ) {
        const math = node.ownerDocument.createElement('span');
        math.dataset.selectionCopyMath = node.closest('.katex-display')
          ? 'display'
          : 'inline';
        math.textContent = source;
        return math;
      }
      return cloneSelected(visible, range);
    }
  }
  if (node.nodeType === Node.TEXT_NODE) {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end =
      node === range.endContainer ? range.endOffset : node.textContent!.length;
    return end > start
      ? node.ownerDocument!.createTextNode(node.textContent!.slice(start, end))
      : null;
  }
  const clone = node.cloneNode(false);
  const checkbox =
    node instanceof HTMLLIElement
      ? node.querySelector<HTMLInputElement>(
          ':scope > input[type="checkbox"][disabled], :scope > p > input[type="checkbox"][disabled]:first-child',
        )
      : null;
  let taskHost: Node | null = checkbox?.parentElement === node ? clone : null;
  let ordinal = node instanceof HTMLOListElement ? node.start : 0;
  for (const child of node.childNodes) {
    const selected = cloneSelected(child, range);
    if (child === checkbox?.parentElement) taskHost = selected;
    if (clone instanceof HTMLOListElement && child instanceof HTMLLIElement) {
      if (child.hasAttribute('value')) ordinal = child.value;
      if (selected instanceof HTMLLIElement)
        selected.dataset.selectionCopyOrdinal = String(ordinal);
      ordinal++;
    }
    if (selected) clone.appendChild(selected);
  }
  if (clone instanceof HTMLLIElement) {
    if (!clone.textContent?.trim() && !clone.querySelector('img')) return null;
    const onlyNestedLists = Array.from(clone.childNodes).every(
      (child) =>
        child.nodeName === 'UL' ||
        child.nodeName === 'OL' ||
        (child.nodeType === Node.TEXT_NODE && !child.textContent?.trim()),
    );
    if (onlyNestedLists) clone.dataset.selectionCopyListWrapper = '';
    if (checkbox && taskHost && !onlyNestedLists) {
      const marker = clone.ownerDocument.createElement('span');
      marker.dataset.selectionCopyTask = checkbox.checked ? '[x] ' : '[ ] ';
      marker.textContent = marker.dataset.selectionCopyTask;
      taskHost.insertBefore(marker, taskHost.firstChild);
    }
  }
  if (
    clone instanceof HTMLTableRowElement &&
    !clone.textContent?.trim() &&
    !clone.querySelector('img') &&
    !(
      range.comparePoint(node, 0) === 0 &&
      range.comparePoint(node, node.childNodes.length) === 0
    )
  )
    return null;
  if (clone instanceof HTMLTableCellElement) {
    clone.dataset.copyColumn = String((node as HTMLTableCellElement).cellIndex);
  }
  return clone.hasChildNodes() ||
    (node instanceof Element && ['BR', 'HR', 'IMG'].includes(node.tagName)) ||
    node instanceof HTMLTableCellElement
    ? clone
    : null;
}

function plainText(node: Node): string {
  if (node instanceof Element && node.hasAttribute('data-selection-copy-task'))
    return '';
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? '';
    return !text.trim() &&
      /^(DIV|UL|OL|TABLE|THEAD|TBODY|TR)$/.test(node.parentNode?.nodeName ?? '')
      ? ''
      : text;
  }
  const tag = node.nodeName;
  if (
    node instanceof Element &&
    node.getAttribute('data-selection-copy-math') === 'display'
  )
    return `${node.textContent}\n`;
  if (node instanceof HTMLImageElement) return node.alt;
  if (node instanceof Element && node.hasAttribute('data-markdown-image-alt'))
    return node.getAttribute('data-markdown-image-alt') ?? '';
  if (tag === 'BR') return '\n';
  if (tag === 'PRE') return `${node.textContent}\n`;
  const children = Array.from(node.childNodes).reduce((text, child) => {
    const value = plainText(child);
    const startsBlock =
      BLOCKS.test(child.nodeName) ||
      (child instanceof Element &&
        child.getAttribute('data-selection-copy-math') === 'display');
    const separator =
      value && startsBlock && text && !text.endsWith('\n') ? '\n' : '';
    return text + separator + value;
  }, '');
  if (tag === 'TD' || tag === 'TH')
    return `${children.replace(/^\n+|\n+$/g, '').replace(/\n+/g, ' ')}\t`;
  if (tag === 'TR') return `${children.replace(/\t$/, '')}\n`;
  return BLOCKS.test(tag) ? `${children.replace(/\n+$/, '')}\n` : children;
}

const markdown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});
markdown.addRule('orderedListItem', {
  filter: (node) => node.hasAttribute('data-selection-copy-ordinal'),
  replacement: (content, node) => {
    const prefix = `${node.dataset.selectionCopyOrdinal}.  `;
    const trailing = content.endsWith('\n') ? '\n' : '';
    const indented = (content.replace(/^\n+|\n+$/g, '') + trailing).replace(
      /\n/g,
      `\n${' '.repeat(prefix.length)}`,
    );
    return prefix + indented + (node.nextSibling ? '\n' : '');
  },
});
markdown.addRule('unselectedListAncestor', {
  filter: (node) => node.hasAttribute('data-selection-copy-list-wrapper'),
  replacement: (content, node) =>
    content + (node.nextSibling && !content.endsWith('\n') ? '\n' : ''),
});
markdown.addRule('math', {
  filter: (node) => node.hasAttribute('data-selection-copy-math'),
  replacement: (_content, node) =>
    node.dataset.selectionCopyMath === 'display'
      ? `\n\n$$\n${node.textContent}\n$$\n\n`
      : `$${node.textContent}$`,
});
markdown.addRule('heading', {
  filter: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  replacement: (content, node) => {
    const prefix = '#'.repeat(Number(node.nodeName[1]));
    return `\n\n${prefix} ${content.replace(/^(\d+)\\\.(?= )/, '$1.')}\n\n`;
  },
});
markdown.addRule('taskCheckbox', {
  filter: (node) => node.hasAttribute('data-selection-copy-task'),
  replacement: (_content, node) => node.dataset.selectionCopyTask ?? '',
});
markdown.addRule('imageFallback', {
  filter: (node) => node.hasAttribute('data-markdown-image-alt'),
  replacement: (_content, node) =>
    `![${escapeImageMarkdown(
      cleanImageAttribute(node.getAttribute('data-markdown-image-alt')),
    )}](${escapeImageDestination(
      node.getAttribute('data-markdown-image-src') ?? '',
    )})`,
});
// Mirror turndown's built-in image escaping/normalization: overriding the
// `image` rule (to prefer data-markdown-image-src) must not drop it.
const IMAGE_MD_ESCAPES: Array<[RegExp, string]> = [
  [/\\/g, '\\\\'],
  [/\*/g, '\\*'],
  [/^-/g, '\\-'],
  [/^\+ /g, '\\+ '],
  [/^(=+)/g, '\\$1'],
  [/^(#{1,6}) /g, '\\$1 '],
  [/`/g, '\\`'],
  [/^~~~/g, '\\~~~'],
  [/\[/g, '\\['],
  [/\]/g, '\\]'],
  [/^>/g, '\\>'],
  [/_/g, '\\_'],
  [/^(\d+)\. /g, '$1\\. '],
];
function cleanImageAttribute(value: string | null): string {
  return value ? value.replace(/(\n+\s*)+/g, '\n') : '';
}
function escapeImageMarkdown(value: string): string {
  return IMAGE_MD_ESCAPES.reduce(
    (acc, [re, rep]) => acc.replace(re, rep),
    value,
  );
}
function escapeImageDestination(destination: string): string {
  const escaped = destination.replace(/([<>()])/g, '\\$1');
  return escaped.includes(' ') ? `<${escaped}>` : escaped;
}
function escapeImageTitle(title: string): string {
  return title.replace(/"/g, '\\"');
}
// Proxied images display a same-origin /image-proxy URL; copy must rebuild
// the original remote reference, not the relay URL.
markdown.addRule('image', {
  filter: 'img',
  replacement: (_content, node) => {
    const src = escapeImageDestination(
      node.getAttribute('data-markdown-image-src') ??
        node.getAttribute('src') ??
        '',
    );
    if (!src) return '';
    const alt = escapeImageMarkdown(
      cleanImageAttribute(node.getAttribute('alt')),
    );
    const title = cleanImageAttribute(node.getAttribute('title'));
    const titlePart = title ? ` "${escapeImageTitle(title)}"` : '';
    return `![${alt}](${src}${titlePart})`;
  },
});
markdown.addRule('strikethrough', {
  filter: ['del', 's'],
  replacement: (content) => `~~${content}~~`,
});
markdown.addRule('table', {
  filter: 'table',
  replacement: (_content, node) => {
    const rows = Array.from((node as HTMLTableElement).rows);
    const columns = [
      ...new Set(
        rows.flatMap((row) =>
          Array.from(row.cells, (cell) => Number(cell.dataset.copyColumn)),
        ),
      ),
    ].sort((a, b) => a - b);
    const line = (row?: HTMLTableRowElement) =>
      `| ${columns
        .map((column) => {
          const cell =
            row &&
            Array.from(row.cells).find(
              (item) => Number(item.dataset.copyColumn) === column,
            );
          return cell
            ? markdown.turndown(cell).replace(/\n+/g, ' ').replace(/\|/g, '\\|')
            : '';
        })
        .join(' | ')} |`;
    const hasHeader = rows[0]?.querySelector('th');
    return `\n\n${line(hasHeader ? rows.shift() : undefined)}\n| ${columns.map(() => '---').join(' | ')} |\n${rows.map((row) => line(row)).join('\n')}\n\n`;
  },
});
markdown.addRule('code', {
  filter: 'pre',
  replacement: (_content, node) => {
    const code = node.textContent ?? '';
    let longest = 2;
    for (const match of code.matchAll(/`+/g))
      longest = Math.max(longest, match[0].length);
    const fence = '`'.repeat(longest + 1);
    const language =
      node
        .closest('[data-selection-code-language]')
        ?.getAttribute('data-selection-code-language') ?? '';
    return `\n\n${fence}${language}\n${code.replace(/\n$/, '')}\n${fence}\n\n`;
  },
});

function cloneReplyContent(
  body: HTMLElement,
  range: Range,
): HTMLElement | null {
  if (
    !body.contains(range.startContainer) ||
    !body.contains(range.endContainer)
  ) {
    return null;
  }
  return cloneSelected(body, range) as HTMLElement | null;
}

export function getSelectedReplyText(
  body: HTMLElement,
  range: Range,
): string | null {
  const selected = cloneReplyContent(body, range);
  if (!selected) return null;
  const text = plainText(selected).replace(/^\n+|\n+$/g, '');
  return text.trim() ? text : null;
}

export function getSelectedReplyContent(body: HTMLElement, range: Range) {
  const selected = cloneReplyContent(body, range);
  if (!selected) return null;
  const text = plainText(selected).replace(/^\n+|\n+$/g, '');
  const formatted = markdown.turndown(selected);
  if (!text.trim() && !formatted.trim()) return null;
  return { text, markdown: formatted };
}

export interface SelectionQuoteContext {
  renderedText: string;
  prefix?: string;
  suffix?: string;
}

export function extractSelectionQuoteContext(
  body: HTMLElement,
  range: Range,
): SelectionQuoteContext | null {
  if (range.collapsed) return null;
  const doc = body.ownerDocument;
  const { nodes, text } = collectVisibleTextNodes(body);
  if (nodes.length === 0) return null;

  const nodeRange = doc.createRange();
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = -1;

  for (const entry of nodes) {
    nodeRange.selectNodeContents(entry.node);
    // Stop once nodes are strictly after the selection end.
    if (range.compareBoundaryPoints(Range.START_TO_END, nodeRange) <= 0) {
      break;
    }
    // Skip nodes strictly before the selection start.
    if (range.compareBoundaryPoints(Range.END_TO_START, nodeRange) >= 0) {
      continue;
    }
    const localStart =
      range.startContainer === entry.node ? range.startOffset : 0;
    const localEnd =
      range.endContainer === entry.node ? range.endOffset : entry.node.length;
    if (localEnd > localStart) {
      minStart = Math.min(minStart, entry.start + localStart);
      maxEnd = Math.max(maxEnd, entry.start + localEnd);
    }
  }

  if (maxEnd <= minStart || !Number.isFinite(minStart)) return null;
  const rawRenderedText = text.slice(minStart, maxEnd);
  if (!rawRenderedText.trim()) return null;
  const leadingWhitespace =
    rawRenderedText.length - rawRenderedText.trimStart().length;
  const trailingWhitespace =
    rawRenderedText.length - rawRenderedText.trimEnd().length;
  const selectedStart = minStart + leadingWhitespace;
  const selectedEnd = maxEnd - trailingWhitespace;
  const renderedText = text.slice(selectedStart, selectedEnd);

  const prefix = text.slice(
    Math.max(0, selectedStart - MAX_REPLY_QUOTE_CONTEXT_LENGTH),
    selectedStart,
  );
  const suffix = text.slice(
    selectedEnd,
    selectedEnd + MAX_REPLY_QUOTE_CONTEXT_LENGTH,
  );

  return {
    renderedText,
    ...(prefix.trim() ? { prefix } : {}),
    ...(suffix.trim() ? { suffix } : {}),
  };
}
