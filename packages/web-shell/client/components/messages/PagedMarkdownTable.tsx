/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { findConversationTextMatch } from '../conversation-search-range';
import type { ConversationSearchMatch } from '../../utils/conversation-search-snippet';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { useI18n } from '../../i18n';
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
} from './EnhancedMarkdownTable';

export function indexLargeTable(
  source: string,
  streaming: boolean,
  advanced: boolean,
) {
  if (!source.startsWith('|')) return;
  const headerEnd = source.indexOf('\n');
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
  if (header.split('|').length !== width + 2 || /\\|\r[^\n]/.test(source))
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

const plainTable = /^[\p{L}\p{N} |.,:+%/\t\r\n-]+$/u;

export function pagedTableText(source: string) {
  return tableTextRows(source).join('\n');
}

function tableTextRows(source: string) {
  const parser = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkCjkFriendly);
  type Inline = {
    type: string;
    children?: Inline[];
    value?: string;
    alt?: string | null;
  };
  function inline(node: Inline): string {
    return node.children?.map(inline).join('') ?? node.alt ?? node.value ?? '';
  }
  const lines = source.trimEnd().split('\n');
  const separator = lines.splice(1, 1)[0];
  return lines.map((line) => {
    if (!plainTable.test(line)) {
      const table = parser.parse(`${line}\n${separator}`).children[0];
      if (table?.type === 'table')
        return table.children[0].children
          .map((cell) =>
            inline(cell)
              .replace(/^\n+|\n+$/g, '')
              .replace(/\n+/g, ' '),
          )
          .join('\t');
    }
    return line
      .slice(1, line.lastIndexOf('|'))
      .split('|')
      .map((cell) => cell.trim())
      .join('\t');
  });
}

export function PagedMarkdownTable({
  table,
  children,
}: {
  table: NonNullable<ReturnType<typeof indexLargeTable>>;
  children: (text: string) => ReactNode;
}) {
  const { source, offsets, size } = table;
  const { t } = useI18n();
  const [copied, flash] = useCopiedFlash();
  const [selected, setSelected] = useState(1);
  const pages = Math.ceil(offsets.length / size);
  const page = Math.min(selected, pages);
  const [draft, setDraft] = useState<string>();
  const pageInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const input = pageInput.current!;
    function reveal(event: Event) {
      const { detail } = event as CustomEvent<ConversationSearchMatch>;
      const { snippet, matchStart, matchEnd } = detail;
      const match = snippet.slice(matchStart, matchEnd);
      if (!match) return;
      const prefix = snippet.slice(0, matchStart).replace(/^…/, '');
      const suffix = snippet.slice(matchEnd).replace(/…$/, '');
      const context = source.indexOf(prefix + match + suffix);
      let target = 1;
      if (context >= 0 && plainTable.test(source)) {
        while (offsets[target * size] <= context + prefix.length) target++;
      } else {
        // Reply quotes include visible context, not the original inline markup.
        const rows = tableTextRows(source);
        let best: ReturnType<typeof findConversationTextMatch>;
        for (let i = 1; i <= pages; i++) {
          const start = (i - 1) * size + 1;
          const text = [rows[0], ...rows.slice(start, start + size)].join('\n');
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
    return () => input.removeEventListener('qwen:reveal-table-match', reveal);
  }, [source, offsets, size, pages]);
  function jump(input: HTMLInputElement) {
    const n = input.valueAsNumber;
    if (Number.isInteger(n) && n >= 1 && n <= pages) setSelected(n);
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
        <span aria-live="polite">
          {t('markdownTable.rows', { count: offsets.length })}
        </span>
        <div className="flex items-center gap-1" dir="ltr">
          <Button
            type="button"
            variant="outline"
            className="size-11"
            aria-label={t('managed.result.previous')}
            disabled={page === 1}
            onClick={() => setSelected(page - 1)}
          >
            ‹
          </Button>
          <Input
            ref={pageInput}
            data-table-page=""
            className="h-11 w-20"
            type="number"
            inputMode="numeric"
            min={1}
            max={pages}
            value={draft ?? page}
            onChange={(e) => setDraft(e.currentTarget.value)}
            aria-label={t('sessionsOverview.pageInfo', { page, total: pages })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                jump(e.currentTarget);
              }
            }}
            onBlur={(e) => jump(e.currentTarget)}
          />
          / {pages}
          <Button
            type="button"
            variant="outline"
            className="size-11"
            aria-label={t('managed.result.next')}
            disabled={page === pages}
            onClick={() => setSelected(page + 1)}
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
      {children(text)}
    </>
  );
}
