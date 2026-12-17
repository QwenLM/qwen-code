/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Message } from '../adapters/types';

const TAIL_MESSAGES = 16;
const READING_MESSAGES = 24;
const LEADING_MESSAGES = 4;

interface ReadingPosition {
  anchor?: { key: string; recordId?: string; offset: number; height: number };
  folds: ReadonlyMap<string, boolean>;
}

export interface SessionSnapshot {
  tailRecordId?: string;
  atTail?: boolean;
  messages: Message[];
  position: ReadingPosition;
}

export interface SessionReading {
  initial?: ReadingPosition;
  save?: (snapshot: SessionSnapshot) => void;
}

// Replay may renumber blocks when the history window shifts.
function identity(message: Message) {
  const record = message.sourceRecordIds?.[0];
  return record ? `${message.role}:${record}` : message.id;
}

export function restoreTurnFolds(
  messages: Message[],
  position?: ReadingPosition,
) {
  const overrides = new Map<string, boolean>();
  if (position?.folds.size) {
    for (const message of messages) {
      const expanded = position.folds.get(identity(message));
      if (expanded !== undefined) overrides.set(message.id, expanded);
    }
  }
  return overrides;
}

function capture(
  list: HTMLElement,
  messages: Message[],
  overrides: ReadonlyMap<string, boolean>,
): SessionSnapshot {
  let anchor: ReadingPosition['anchor'];
  let start = Math.max(0, messages.length - TAIL_MESSAGES);
  const atTail = list.scrollHeight - list.scrollTop - list.clientHeight <= 1;
  if (!atTail) {
    const top = list.getBoundingClientRect().top;
    for (const row of list.querySelectorAll<HTMLElement>(
      '[data-message-row-key^="msg:"][data-source-block-ids]',
    )) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= top || !rect.height) continue;
      const source = row.dataset.sourceBlockIds!.split(',')[0]!;
      const index = messages.findIndex((m) =>
        m.sourceBlockIds?.includes(source),
      );
      if (index < 0) continue;
      const message = messages[index]!;
      anchor = {
        key: identity(message),
        recordId: message.sourceRecordIds?.[0],
        offset: rect.top - top,
        height: list.clientHeight,
      };
      start = Math.max(0, index - LEADING_MESSAGES);
      break;
    }
  }
  const folds = new Map<string, boolean>();
  if (overrides.size) {
    for (const message of messages) {
      const expanded = overrides.get(message.id);
      if (expanded !== undefined) folds.set(identity(message), expanded);
    }
  }
  let tailRecordId: string | undefined;
  if (atTail) {
    let index = messages.length - 1;
    for (; index >= 0; index--) {
      const row = messages[index];
      if (row?.role !== 'system' || row.source !== 'recap') break;
    }
    tailRecordId = messages[index]?.sourceRecordIds?.at(-1);
  }
  return {
    tailRecordId,
    atTail,
    messages: messages.slice(start, start + READING_MESSAGES),
    position: { anchor, folds },
  };
}

export function useSessionReading(
  reading: SessionReading | undefined,
  container: RefObject<HTMLElement | null>,
  messages: Message[],
  overrides: ReadonlyMap<string, boolean>,
  userScrollGeneration: RefObject<number>,
  pauseFollow: () => void,
  rowForMessage: (id: string) => number,
  estimateSize: (index: number) => number,
) {
  const latest = useRef({ reading, messages, overrides });
  useLayoutEffect(() => {
    latest.current = { reading, messages, overrides };
  });
  useLayoutEffect(() => {
    const list = container.current;
    return () => {
      const current = latest.current;
      const save = current.reading?.save;
      if (save && current.messages.length && list?.clientHeight) {
        save(capture(list, current.messages, current.overrides));
      }
    };
  }, [container]);

  const [target] = useState(() => {
    const anchor = reading?.initial?.anchor;
    if (!anchor) return;
    const message = messages.find((m) => identity(m) === anchor.key);
    if (!message) return;
    const index = rowForMessage(message.id);
    if (index < 0) return;
    let offset = -anchor.offset;
    for (let i = 0; i < index; i++) offset += estimateSize(i);
    return { anchor, index, offset };
  });

  useLayoutEffect(() => {
    const list = container.current;
    if (!target || !list) return;
    pauseFollow();
    let frame = 0;
    // Virtual rows settle over several ResizeObserver frames.
    let remaining = 8;
    const align = () => {
      if (userScrollGeneration.current) return;
      const row = list.querySelector<HTMLElement>(
        `[data-index="${target.index}"]`,
      );
      if (row) {
        list.scrollTop +=
          row.getBoundingClientRect().top -
          list.getBoundingClientRect().top -
          target.anchor.offset;
      }
      if (--remaining) frame = requestAnimationFrame(align);
    };
    align();
    return () => cancelAnimationFrame(frame);
  }, [container, target, userScrollGeneration, pauseFollow]);

  return (
    target && {
      initialOffset: target.offset,
      initialRect: { height: target.anchor.height, width: 0 },
    }
  );
}
