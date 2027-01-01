/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttachmentToolUseContext } from '../types.js';
import { getDateChangeAttachments } from './system-generators.js';
import { createAttachmentMessage } from '../factory.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('getDateChangeAttachments', () => {
  const day = (date: number) => vi.setSystemTime(new Date(2026, 8, date, 12));
  const ctx = () => ({}) as AttachmentToolUseContext;

  it('announces the date on first delivery, including a retry before delivery', async () => {
    vi.useFakeTimers();
    day(10);
    const context = ctx();
    const first = await getDateChangeAttachments(context, []);
    expect(first).toEqual([
      { type: 'date_change', newDate: '2026-09-10', isInitial: true },
    ]);
    expect(first[0].toUserMessages()[0].content).toEqual([
      {
        type: 'text',
        text: "<system-reminder>\nToday's date is 2026-09-10.\n</system-reminder>",
      },
    ]);
    expect(await getDateChangeAttachments(context, [])).toEqual(first);
    expect(
      await getDateChangeAttachments(
        context,
        first.map(createAttachmentMessage),
      ),
    ).toEqual([]);
  });

  it('compares with the latest retained date even if the local clock moves back', async () => {
    vi.useFakeTimers();
    day(10);
    const context = ctx();
    const history = (await getDateChangeAttachments(context, [])).map(
      createAttachmentMessage,
    );
    day(11);
    const next = await getDateChangeAttachments(context, history);
    expect(next).toEqual([{ type: 'date_change', newDate: '2026-09-11' }]);
    expect(next[0].toUserMessages()[0].content).toEqual([
      {
        type: 'text',
        text: "<system-reminder>\nThe date has changed. Today's date is now 2026-09-11. No need to announce the new date — the user's own clock shows it.\n</system-reminder>",
      },
    ]);
    history.push(...next.map(createAttachmentMessage));
    day(10);
    expect(await getDateChangeAttachments(context, history)).toEqual([
      { type: 'date_change', newDate: '2026-09-10' },
    ]);
  });

  it('re-announces a discarded baseline after compaction', async () => {
    vi.useFakeTimers();
    day(10);
    const context = ctx();
    const [announcement] = await getDateChangeAttachments(context, []);
    announcement.restoreAttachmentContext(context);
    expect(await getDateChangeAttachments(context, [])).toEqual([announcement]);
  });

  it('preserves deduplication for callers that do not supply history', async () => {
    vi.useFakeTimers();
    day(10);
    const context = ctx();
    expect(await getDateChangeAttachments(context)).toHaveLength(1);
    expect(await getDateChangeAttachments(context)).toEqual([]);
  });
});
