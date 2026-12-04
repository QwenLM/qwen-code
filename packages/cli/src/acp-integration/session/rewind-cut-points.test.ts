/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import {
  resolveRewindCutPoints,
  selectResolvableSnapshots,
} from './rewind-cut-points.js';

describe('rewind-cut-points', () => {
  it('reads model history once when resolving a list of rewind snapshots', () => {
    const history: Content[] = ['one', 'two', 'three'].map((text) => ({
      role: 'user',
      parts: [{ text }],
    }));
    history.forEach((entry, ordinal) =>
      markApiHistoryPrompt(entry, `p${ordinal + 1}`),
    );
    const baseSnapshots = [1, 2, 3].map((ordinal) => ({
      promptId: `p${ordinal}`,
      timestamp: new Date('2026-06-13T00:00:00.000Z'),
      trackedFileBackups: {},
    }));
    const getHistoryShallow = vi.fn().mockReturnValue(history);
    const config = {
      getChatRecordingService: vi.fn().mockReturnValue({
        getRewindTurnIndex: vi.fn((id: string) => (id === 'missing' ? -1 : 0)),
      }),
      getFileHistoryService: vi.fn().mockReturnValue({
        getSnapshots: vi
          .fn()
          .mockReturnValue([...baseSnapshots, baseSnapshots[2]!]),
      }),
      getLlmClient: vi.fn().mockReturnValue({
        getChat: () => ({ getHistoryShallow }),
      }),
    } as unknown as Config;

    expect(
      resolveRewindCutPoints(config, ['p1', 'p2', 'p3', 'missing']),
    ).toEqual(
      new Map([
        ['p1', 0],
        ['p2', 1],
      ]),
    );
    expect(getHistoryShallow).toHaveBeenCalledOnce();
  });

  it('skips history copies on empty input and preserves branch indices when filtering', () => {
    const getHistoryShallow = vi.fn();
    const config = {
      getChatRecordingService: vi.fn().mockReturnValue(undefined),
      getFileHistoryService: vi.fn().mockReturnValue({
        getSnapshots: vi.fn().mockReturnValue([]),
      }),
      getLlmClient: vi.fn().mockReturnValue({
        getChat: () => ({ getHistoryShallow }),
      }),
    } as unknown as Config;

    expect(resolveRewindCutPoints(config, [])).toEqual(new Map());
    expect(getHistoryShallow).not.toHaveBeenCalled();

    const rows = [
      { promptId: 'sess########0' },
      { promptId: 'other########1' },
      { promptId: 'sess########2' },
    ];
    expect(
      selectResolvableSnapshots(
        rows,
        'sess',
        () => new Map([['sess########2', 1]]),
      ),
    ).toEqual([{ s: { promptId: 'sess########2' }, idx: 2 }]);
  });
});
