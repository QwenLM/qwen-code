/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SessionTurnChapter {
  start: number;
  endExclusive: number;
  firstTurnId: string;
  lastTurnId: string;
  startTime?: string;
  endTime?: string;
  closed: boolean;
}

const CHAPTER_MAX_TURNS = 24;
const CHAPTER_GAP_MS = 16 * 60 * 60 * 1000;

export function buildTurnChapters(
  turns: ReadonlyArray<{ turnId: string; timestamp?: string }>,
  timeZone: string,
): SessionTurnChapter[] {
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  const chapters: SessionTurnChapter[] = [];
  let segmentStart = 0;
  let previousTime: number | undefined;
  let previousDate: string | undefined;

  const addSegment = (end: number) => {
    const size = end - segmentStart;
    const chapterCount = Math.ceil(size / CHAPTER_MAX_TURNS);
    const baseSize = Math.floor(size / chapterCount);
    let start = segmentStart;
    for (let chapter = 0; chapter < chapterCount; chapter++) {
      const endExclusive =
        start + baseSize + Number(chapter < size % chapterCount);
      let startTime: string | undefined;
      let endTime: string | undefined;
      for (let i = start; i < endExclusive; i++) {
        const timestamp = turns[i]!.timestamp;
        if (timestamp && Number.isFinite(Date.parse(timestamp))) {
          startTime ??= timestamp;
          endTime = timestamp;
        }
      }
      chapters.push({
        start,
        endExclusive,
        firstTurnId: turns[start]!.turnId,
        lastTurnId: turns[endExclusive - 1]!.turnId,
        ...(startTime ? { startTime, endTime } : {}),
        closed: end < turns.length,
      });
      start = endExclusive;
    }
    segmentStart = end;
  };

  for (const [index, turn] of turns.entries()) {
    const time = Date.parse(turn.timestamp ?? '');
    if (!Number.isFinite(time)) continue;
    const day = date.format(time);
    if (
      previousTime !== undefined &&
      (time - previousTime >= CHAPTER_GAP_MS || day !== previousDate)
    ) {
      addSegment(index);
    }
    previousTime = time;
    previousDate = day;
  }
  if (segmentStart < turns.length) addSegment(turns.length);
  return chapters;
}
