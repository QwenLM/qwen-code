/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  createContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { findConversationTextMatch } from '../conversation-search-range';
import {
  createConversationSearchSnippet,
  type ConversationSearchMatch,
} from '../../utils/conversation-search-snippet';
import katex from 'katex';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { remarkCjkAutolinkBoundary } from './remark-cjk-autolink-boundary';
import { useI18n } from '../../i18n';
import { useImageProxyConfig } from './image-proxy-auth';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  MAX_ENHANCED_TABLE_COLUMNS,
  MAX_ENHANCED_TABLE_ROWS,
  sanitizeForClipboard,
} from './EnhancedMarkdownTable';

export function indexLargeTable(
  source: string,
  streaming: boolean,
  advanced: boolean,
) {
  const headerStart = /^(?:[ \t]*\r?\n)* {0,3}(?=\|)/.exec(source)?.[0].length;
  if (headerStart === undefined) return;
  const headerEnd = source.indexOf('\n', headerStart);
  const start = source.indexOf('\n', headerEnd + 1) + 1;
  if (headerEnd < 0 || !start) return;
  const header = source.slice(0, headerEnd);
  const separator = source.slice(headerEnd + 1, start - 1);
  if (
    !/\|[ \t]*\r?$/.test(header) ||
    !/^\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*\r?$/.test(separator)
  )
    return;
  const width = separator.split('|').length - 2;
  if (header.split('|').length !== width + 2 || /\\\||\r[^\n]/.test(source))
    return;
  const size = Math.max(1, Math.min(100, Math.floor(1000 / width)));
  const offsets: number[] = [];
  for (let pos = start; pos < source.length; ) {
    if (source[pos] !== '|') {
      if (/^[ \t\r\n]*$/.test(source.slice(pos))) break;
      return;
    }
    let pipes = 0;
    let last = pos;
    offsets.push(pos);
    while (pos < source.length && source[pos] !== '\n') {
      const c = source[pos];
      if (c === '|') pipes++;
      if (c !== ' ' && c !== '\t' && c !== '\r') last = pos;
      pos++;
    }
    if (
      !(streaming && pos === source.length && pipes <= width) &&
      (pipes !== width + 1 || source[last] !== '|')
    )
      return;
    pos++;
  }
  const rows = offsets.length;
  if (
    streaming
      ? rows <= size
      : rows <= MAX_ENHANCED_TABLE_ROWS &&
        ((advanced && width <= MAX_ENHANCED_TABLE_COLUMNS) ||
          rows * width <= 5000)
  )
    return;
  return { source, offsets, size };
}

function imageFallbacks() {
  const failedImages = new Map<number, string>();
  const images = {
    version: 0,
    record(position: number, label?: string) {
      if (failedImages.get(position) === label) return;
      if (label === undefined) failedImages.delete(position);
      else failedImages.set(position, label);
      images.version++;
    },
    failedImages,
  };
  return images;
}

const plainTable = /^[\p{L}\p{N} _|.,:+%/\t\r\n-]+$/u;
const possibleEmphasis = /(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/;

const clipboardReaders = new WeakMap<Element, () => string>();

export function pagedTableText(body: HTMLElement) {
  const input = body.querySelector('[data-table-page]');
  return input ? clipboardReaders.get(input)?.() : undefined;
}

export const TableImageFailures = createContext<{
  failed: Map<number, string>;
  record: (position: number, label?: string) => void;
  headerLength: number;
  shift: number;
} | null>(null);
type ImageText = (src: string, alt: string) => string;

function tableTextRows(
  { source, offsets }: NonNullable<ReturnType<typeof indexLargeTable>>,
  imageText: ImageText,
  failedImages: ReadonlyMap<number, string>,
  rawMatch?: string,
) {
  const parser = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkCjkAutolinkBoundary)
    .use(remarkMath)
    .use(remarkCjkFriendly);
  type Inline = {
    type: string;
    children?: Inline[];
    value?: string;
    alt?: string | null;
    url?: string;
    position?: { start: { offset?: number }; end: { offset?: number } };
  };
  const headerStart = source.indexOf('|');
  let row = 0;
  function inline(node: Inline, visible: boolean): string {
    if (visible && node.type === 'image')
      return (
        failedImages.get(
          (offsets[row - 1] ?? headerStart) +
            (node.position?.start.offset ?? 0),
        ) ?? imageText(node.url ?? '', node.alt ?? '')
      );
    if (visible && node.type === 'inlineMath' && node.value) {
      const span = document.createElement('span');
      katex.render(node.value, span, { throwOnError: false, output: 'html' });
      return span.textContent ?? '';
    }
    return (
      node.children?.map((child) => inline(child, visible)).join('') ??
      node.alt ??
      node.value ??
      ''
    );
  }
  const lines = source.trim().split('\n');
  const separator = lines.splice(1, 1)[0];
  const search: string[] = [];
  const copy: string[] = [];
  for (; row < lines.length; row++) {
    const line = lines[row];
    if (rawMatch && !line.includes(rawMatch)) continue;
    const table =
      !plainTable.test(line) || possibleEmphasis.test(line)
        ? parser.parse(`${line}\n${separator}`).children[0]
        : undefined;
    const cells =
      table?.type === 'table' ? table.children[0].children : undefined;
    if (rawMatch) {
      // The raw and visible hits must belong to the same leaf, not a
      // hidden URL and an unrelated decoded entity in the same cell.
      const visible = (node: Inline): boolean =>
        node.children?.some(visible) ??
        (line
          .slice(node.position?.start.offset, node.position?.end.offset)
          .includes(rawMatch) &&
          inline(node, true).includes(rawMatch));
      if (!cells || cells.some(visible)) return { search, copy: '', hit: row };
      continue;
    }
    const values = cells
      ? cells.map((cell) => inline(cell, false))
      : line
          .slice(1, line.lastIndexOf('|'))
          .split('|')
          .map((cell) => cell.trim());
    search.push(
      cells
        ? cells.map((cell) => inline(cell, true)).join('')
        : values.join(''),
    );
    copy.push(
      values
        .map((value) => sanitizeForClipboard(value.replace(/[\r\n\t]+/g, ' ')))
        .join('\t'),
    );
  }
  return { search, copy: copy.join('\n') };
}

export function PagedMarkdownTable({
  table,
  streaming,
  imageText,
  children,
}: {
  imageText: ImageText;
  streaming: boolean;
  table: NonNullable<ReturnType<typeof indexLargeTable>>;
  children: (text: string) => ReactNode;
}) {
  const { source, offsets, size } = table;
  const proxy = useImageProxyConfig();
  const images = useMemo(imageFallbacks, [source, proxy]);
  const { t } = useI18n();
  const [copied, flash] = useCopiedFlash();
  const [selected, setSelected] = useState(1);
  const pages = Math.ceil(offsets.length / size);
  const page = Math.min(selected, pages);
  const [draft, setDraft] = useState<string>();
  const pageInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const input = pageInput.current!;
    let cached: ReturnType<typeof tableTextRows> | undefined;
    let version = 0;
    const read = () => {
      if (!cached || version !== images.version) {
        version = images.version;
        cached = tableTextRows(table, imageText, images.failedImages);
      }
      return cached;
    };
    clipboardReaders.set(input, () => read().copy);
    function reveal(event: Event) {
      const { detail } = event as CustomEvent<ConversationSearchMatch>;
      const { snippet, matchStart, matchEnd } = detail;
      const match = snippet.slice(matchStart, matchEnd);
      if (!match) return;
      const raw = createConversationSearchSnippet(source, match);
      let target = 1;
      if (raw?.snippet === snippet && raw.matchStart === matchStart) {
        const offset = source.indexOf(match);
        while (offsets[target * size] <= offset) target++;
        // Keep the original page for source-only math. Only another raw hit
        // can displace it, not an entity that merely renders the same text.
        let row = (target - 1) * size - 1;
        while (offsets[row + 1] <= offset) row++;
        const line = source.slice(offsets[row] ?? 0, offsets[row + 1]);
        if (
          target < pages &&
          (!plainTable.test(line) || possibleEmphasis.test(line)) &&
          source.includes(match, offsets[target * size])
        ) {
          const { hit } = tableTextRows(
            table,
            imageText,
            images.failedImages,
            match,
          );
          if (hit) target = Math.ceil(hit / size);
        }
      } else {
        // Reply quotes include visible context, not the original inline markup.
        const rows = read().search;
        let best: ReturnType<typeof findConversationTextMatch>;
        for (let i = 1; i <= pages; i++) {
          const start = (i - 1) * size + 1;
          // collectVisibleTextNodes concatenates adjacent rows without separators.
          const text = [rows[0], ...rows.slice(start, start + size)].join('');
          const hit = findConversationTextMatch(text, detail);
          if (
            hit &&
            (!best ||
              hit.score > best.score ||
              (hit.score === best.score && hit.order < best.order))
          ) {
            best = hit;
            target = i;
          }
        }
        if (!best) return;
      }
      setSelected(target);
      setDraft(undefined);
    }
    input.addEventListener('qwen:reveal-table-match', reveal);
    return () => {
      clipboardReaders.delete(input);
      input.removeEventListener('qwen:reveal-table-match', reveal);
    };
  }, [source, offsets, size, pages, imageText, table, images]);
  function jump(value: string | number) {
    const n = Number(value);
    if (
      String(n) === String(value) &&
      Number.isInteger(n) &&
      n >= 1 &&
      n <= pages
    )
      setSelected(n);
    setDraft(undefined);
  }
  const start = (page - 1) * size;
  const text =
    source.slice(0, offsets[0]) +
    source.slice(offsets[start], offsets[start + size]);
  return (
    <>
      <div
        data-selection-copy-ignore=""
        className="flex flex-wrap items-center gap-2 text-sm tabular-nums"
      >
        <span>{t('markdownTable.rows', { count: offsets.length })}</span>
        <span className="sr-only" aria-live="polite">
          {streaming
            ? page
            : t('sessionsOverview.pageInfo', { page, total: pages })}
        </span>
        <div className="flex items-center gap-1" dir="ltr">
          <Button
            type="button"
            variant="outline"
            className="size-11"
            aria-label={t('managed.result.previous')}
            disabled={page === 1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => jump(page - 1)}
          >
            ‹
          </Button>
          <Input
            ref={pageInput}
            data-table-page=""
            className="h-11 w-20"
            type="text"
            inputMode="numeric"
            value={draft ?? String(page)}
            onChange={(e) => setDraft(e.currentTarget.value)}
            aria-label={t('sessionsOverview.pageInfo', { page, total: pages })}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                jump(e.currentTarget.value);
              } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                jump(page + (e.key === 'ArrowUp' ? 1 : -1));
              }
            }}
            onBlur={(e) => jump(e.currentTarget.value)}
          />
          / {pages}
          <Button
            type="button"
            variant="outline"
            className="size-11"
            aria-label={t('managed.result.next')}
            disabled={page === pages}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => jump(page + 1)}
          >
            ›
          </Button>
        </div>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          onClick={() =>
            void writeClipboardText(source)
              .then(flash)
              .catch(warnClipboardWriteFailure)
          }
        >
          {t(
            copied
              ? 'trajectory.inspector.copied'
              : 'markdownTable.copyMarkdown',
          )}
        </Button>
      </div>
      <TableImageFailures.Provider
        value={{
          failed: images.failedImages,
          record: images.record,
          headerLength: offsets[0],
          shift: offsets[start] - offsets[0],
        }}
      >
        {children(text)}
      </TableImageFailures.Provider>
    </>
  );
}
