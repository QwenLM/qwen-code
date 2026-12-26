/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Component, type RefObject } from 'react';
import { defaultRangeExtractor, type Range } from '@tanstack/react-virtual';

interface ReadingRow {
  key: string;
  top: number;
  height: number;
}

const messageRows = '[data-message-row-key^="msg:"]';

export function captureHistoryPosition(list: HTMLElement) {
  const rows: ReadingRow[] = [];
  const top = list.getBoundingClientRect().top;
  const bottom = top + list.clientHeight;
  for (const row of list.querySelectorAll<HTMLElement>(messageRows)) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= top) continue;
    // A single tall tool group can fill the viewport and change its key.
    // Keep its next neighbour as a reference in that case.
    if (rect.top >= bottom && rows.length !== 1) break;
    rows.push({
      key: row.dataset.messageRowKey!,
      top: rect.top - top,
      height: rect.height,
    });
  }
  return { rows, scrollTop: list.scrollTop, scrollHeight: list.scrollHeight };
}

export type HistoryPosition = ReturnType<typeof captureHistoryPosition>;

interface SnapshotProps {
  head: string | undefined;
  list: RefObject<HTMLElement | null>;
  pending: boolean;
  position: RefObject<HistoryPosition | null>;
}

// The reader can keep scrolling and virtual row estimates can settle while
// the request is pending. Read the old DOM just before React replaces it.
export class HistoryScrollSnapshot extends Component<SnapshotProps> {
  getSnapshotBeforeUpdate(previous: SnapshotProps) {
    const { head, list, pending } = this.props;
    if (!pending || head === previous.head || !list.current) return null;
    return captureHistoryPosition(list.current);
  }

  componentDidUpdate(
    _previous: SnapshotProps,
    _state: unknown,
    snapshot: HistoryPosition | null,
  ) {
    if (snapshot) this.props.position.current = snapshot;
  }

  render() {
    return null;
  }
}

// The virtualizer follows the first row by key. When a tool group rekeys,
// keep the surviving rows mounted even for pages larger than the overscan.
export function historyRange(range: Range, index: number) {
  if (index < 0 || (index >= range.startIndex && index <= range.endIndex)) {
    return defaultRangeExtractor(range);
  }
  return defaultRangeExtractor({
    ...range,
    startIndex: index,
    endIndex: index + range.endIndex - range.startIndex,
  });
}

// A fast scroll from the tail may leave the old virtual window mounted for
// a frame. Wait for the real top row before measuring any reading offsets.
export function waitForHistoryRow(
  list: HTMLElement,
  key: string,
  frame: RefObject<number | undefined>,
  remainingFrames: number,
  isCurrent: () => boolean,
) {
  return new Promise<boolean>((resolve) => {
    const check = () => {
      frame.current = undefined;
      if (!isCurrent() || remainingFrames-- <= 0) {
        resolve(false);
        return;
      }
      for (const row of list.querySelectorAll<HTMLElement>(
        '[data-message-row-key]',
      )) {
        if (row.dataset.messageRowKey === key) {
          resolve(true);
          return;
        }
      }
      frame.current = requestAnimationFrame(check);
    };
    frame.current = requestAnimationFrame(check);
  });
}

// Correct only the residual shift after native or virtual anchoring,
// before the browser can paint the prepended list at the old offset.
export function restoreHistoryPosition(
  list: HTMLElement,
  position: HistoryPosition,
  fallbackKey?: string,
) {
  const { rows } = position;
  const first = rows[0];
  const delta = readingRowDelta(
    list,
    first && fallbackKey ? [...rows, { ...first, key: fallbackKey }] : rows,
  );
  list.scrollTop =
    delta === undefined
      ? position.scrollTop +
        Math.max(0, list.scrollHeight - position.scrollHeight)
      : list.scrollTop + delta;
}

export function readingRowDelta(list: HTMLElement, rows: ReadingRow[]) {
  const top = list.getBoundingClientRect().top;
  const mounted = new Map(
    Array.from(list.querySelectorAll<HTMLElement>(messageRows), (row) => [
      row.dataset.messageRowKey,
      row,
    ]),
  );
  let resizedDelta: number | undefined;
  for (const row of rows) {
    const rect = mounted.get(row.key)?.getBoundingClientRect();
    if (!rect) continue;
    const delta = rect.top - top - row.top;
    // A split turn can gain its answer footer when the prompt arrives.
    // Prefer an unchanged neighbour below that boundary.
    if (Math.abs(rect.height - row.height) < 1) return delta;
    resizedDelta ??= delta;
  }
  return resizedDelta;
}
