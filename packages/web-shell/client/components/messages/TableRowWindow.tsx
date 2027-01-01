/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from '@tanstack/react-virtual';
import { registerWindowedTableCopy } from '../../utils/selectionClipboard';
import { createPortal, flushSync } from 'react-dom';
import {
  memo,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import type { EnhancedTableRow } from './EnhancedMarkdownTable';
import { MarkdownSourceContext } from '../table-selection/TableSelectionAction';
import { tableWindows, tableCopySpacers } from '../../utils/table-copy-spacers';

export type RevealRow = (index: number, alignCell: () => boolean) => void;

interface Props {
  rows: EnhancedTableRow[];
  columns: number[];
  scroller: HTMLDivElement | null;
  detailIndex: number;
  dragAnchor?: number;
  revealRef: Ref<RevealRow>;
  onRangeChange: () => void;
  children: (
    row: EnhancedTableRow,
    index: number,
    ariaIndex?: number,
  ) => ReactNode;
}

export function useRowWindow(count: number) {
  const file = useContext(MarkdownSourceContext);
  return !file && import.meta.env.MODE !== 'transcript' && count >= 100;
}

export function TableBody(props: Props) {
  if (useRowWindow(props.rows.length)) {
    return <WindowedBody {...props} />;
  }
  return (
    <tbody>{props.rows.map((row, index) => props.children(row, index))}</tbody>
  );
}

function Spacer({
  height,
  rows,
  columns,
  start,
  end,
}: Pick<Props, 'rows' | 'columns'> & {
  height: number;
  start: number;
  end: number;
}) {
  const [target, setTarget] = useState<HTMLTableSectionElement | null>(null);
  if (start >= end) return null;
  const attach = (node: HTMLTableSectionElement | null) => {
    if (!node) return;
    tableCopySpacers.set(node, (clone) => {
      // The clipboard API needs a synchronous snapshot, including contextual Markdown renderers.
      const body = node.ownerDocument.createElement('tbody');
      try {
        flushSync(() => setTarget(body));
        return clone(body);
      } finally {
        flushSync(() => setTarget(null));
      }
    });
  };
  return (
    <tbody ref={attach} aria-hidden="true" data-selection-copy-ignore>
      {target &&
        createPortal(
          rows.slice(start, end).map((row) => (
            <tr key={row.key}>
              <td data-selection-copy-ignore />
              {columns.map((column) => (
                <td key={column}>{row.cells[column]?.content}</td>
              ))}
            </tr>
          )),
          target,
        )}
      <tr>
        <td style={{ height, padding: 0, border: 0 }} />
      </tr>
    </tbody>
  );
}

const RowGroup = memo(function RowGroup({
  index,
  measure,
  row,
  ariaIndex,
  children,
}: {
  index: number;
  measure: (element: HTMLTableSectionElement | null) => void;
  row: EnhancedTableRow;
  ariaIndex: number;
  children: Props['children'];
}) {
  const group = useRef<HTMLTableSectionElement | null>(null);
  const attach = useCallback(
    (node: HTMLTableSectionElement | null) => {
      const previous = group.current;
      if (!node && previous?.querySelector(':focus')) {
        previous.parentElement?.parentElement?.focus({ preventScroll: true });
      }
      group.current = node;
      measure(node);
    },
    [measure],
  );
  return (
    <tbody data-table-row-index={index} ref={attach}>
      {children(row, index, ariaIndex)}
    </tbody>
  );
});

function WindowedBody({
  rows,
  columns,
  scroller,
  detailIndex,
  dragAnchor,
  revealRef,
  onRangeChange,
  children,
}: Props) {
  const getItemKey = useCallback(
    (index: number) =>
      rows[index]!.key + (index === detailIndex ? ':detail' : ''),
    [rows, detailIndex],
  );
  useLayoutEffect(() => {
    if (scroller && import.meta.env.MODE !== 'transcript')
      return registerWindowedTableCopy(scroller);
  }, [scroller]);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      // Touch events keep targeting the original cell throughout an edge drag.
      if (dragAnchor !== undefined && dragAnchor < range.count) {
        if (dragAnchor < indexes[0]!) indexes.unshift(dragAnchor);
        else if (dragAnchor > indexes[indexes.length - 1]!)
          indexes.push(dragAnchor);
      }
      return indexes;
    },
    [dragAnchor],
  );
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLTableSectionElement>({
    rangeExtractor,
    indexAttribute: 'data-table-row-index',
    initialOffset: () => scroller?.scrollTop ?? 0,
    count: rows.length,
    getScrollElement: () => scroller,
    getItemKey,
    estimateSize: () => 44,
    initialRect: { width: 0, height: 720 },
    overscan: 3,
  });
  useLayoutEffect(() => {
    if (!scroller) return;
    tableWindows.set(scroller, {
      text: () =>
        rows.map((row) =>
          columns
            .map(
              (column) => row.cells[column]?.rawText ?? row.cells[column]?.text,
            )
            .join(''),
        ),
      reveal: (index) => {
        const offset = virtualizer.getOffsetForIndex(index, 'center');
        if (offset) scroller.scrollTop = offset[0];
      },
    });
    return () => {
      tableWindows.delete(scroller);
    };
  }, [scroller, rows, columns, virtualizer]);
  const items = virtualizer.getVirtualItems();
  const height = virtualizer.getTotalSize();
  // WebKit can clamp scrollTop between removing old rows and inserting new ones.
  useLayoutEffect(() => {
    scroller?.style.setProperty('--table-window-height', `${height}px`);
  }, [height, scroller]);
  const first = items[0];
  const last = items.at(-1);
  const pending = useRef<(() => boolean) | null>(null);
  useImperativeHandle(
    revealRef,
    () => (index, alignCell) => {
      const offset = virtualizer.getOffsetForIndex(index, 'center');
      if (!scroller || !offset) return;
      // Only seed the window. A continuing scrollToIndex reconciliation can
      // override a later sort or manual scroll after the cell has aligned.
      pending.current = alignCell;
      scroller.scrollTop = offset[0];
    },
    [virtualizer, scroller],
  );
  useLayoutEffect(() => {
    if (pending.current?.()) pending.current = null;
    if (!virtualizer.isScrolling) onRangeChange();
  }, [first?.index, last?.index, onRangeChange, virtualizer.isScrolling]);
  const groups: ReactNode[] = [];
  let next = 0;
  let offset = 0;
  const gap = (end: number, bottom: number) => {
    if (next < end)
      groups.push(
        <Spacer
          key={`gap-${groups.length === 0 ? 'top' : end === rows.length ? 'bottom' : 'middle'}`}
          height={bottom - offset}
          rows={rows}
          columns={columns}
          start={next}
          end={end}
        />,
      );
  };
  for (const item of items) {
    const { index } = item;
    gap(index, item.start);
    groups.push(
      <RowGroup
        key={rows[index]!.key}
        index={index}
        measure={virtualizer.measureElement}
        row={rows[index]!}
        ariaIndex={index + 2 + Number(detailIndex >= 0 && detailIndex < index)}
      >
        {children}
      </RowGroup>,
    );
    next = index + 1;
    offset = item.end;
  }
  gap(rows.length, height);
  return <>{groups}</>;
}
