/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryManager } from './manager.js';
import { runAutoMemoryExtract } from './extract.js';
import {
  autoMemoryRecallPart,
  getAutoMemorySnapshot,
} from './request-context.js';

vi.mock('./extract.js', () => ({ runAutoMemoryExtract: vi.fn() }));

describe('incremental extraction scheduling', () => {
  const manager = new MemoryManager();
  const schedule = (texts: string[], belowCompactionWarn = true) =>
    manager.scheduleExtract({
      projectRoot: process.cwd(),
      sessionId: 's',
      belowCompactionWarn,
      history: texts.map((text) => ({ role: 'user', parts: [{ text }] })),
    });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(runAutoMemoryExtract)
      .mockReset()
      .mockImplementation(async ({ history }) => ({
        touchedTopics: ['project'],
        madeGenuineProgress: true,
        cursor: {
          sessionId: 's',
          processedOffset: history.length,
          updatedAt: new Date().toISOString(),
        },
      }));
  });
  afterEach(() => {
    manager.resetExtractStateForTests();
    vi.useRealTimers();
  });

  it('coalesces the next two turns after a write and retires the timer', async () => {
    await schedule(['first']);
    expect((await schedule(['first', 'second'])).skippedReason).toBe('cadence');
    await schedule(['first', 'second', 'third']);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(runAutoMemoryExtract).mock.lastCall?.[0].history,
    ).toHaveLength(3);
    expect(manager.pendingExtractTurns('s')).toBe(0);
  });

  it('ignores urgent cues from recalled text and catalog snapshots', async () => {
    await schedule(['first']);
    const prior = 'Always check the release notes.';
    const result = await manager.scheduleExtract({
      projectRoot: process.cwd(),
      sessionId: 's',
      belowCompactionWarn: true,
      history: [
        { role: 'user', parts: [{ text: 'first' }] },
        {
          role: 'user',
          parts: [
            { text: 'Check the build' },
            autoMemoryRecallPart(prior),
            getAutoMemorySnapshot([], prior)!,
          ],
        },
      ],
    });
    expect(result.skippedReason).toBe('cadence');
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
  });

  it('flushes an idle snapshot exactly once', async () => {
    await schedule(['first']);
    await schedule(['first', 'second']);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    expect(manager.pendingExtractTurns('s')).toBe(0);
  });

  it.each([
    'remember this preference',
    '纠正一下，固定用周一',
    'from now on use UTC',
  ])('immediately processes %s', async (text) => {
    await schedule(['first']);
    await schedule(['first', text]);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
  });

  it('retains the idle flush for prior turns across a manual memory write', async () => {
    await schedule(['first']);
    await schedule(['first', 'second']);
    const call = { id: 'm', name: 'manage_memory' };
    const manual = await manager.scheduleExtract({
      projectRoot: process.cwd(),
      sessionId: 's',
      history: [
        { role: 'user', parts: [{ text: 'Save this.' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                ...call,
                args: { action: 'remember', content: 'Use UTC.' },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                ...call,
                response: { output: '{"updated":1}' },
              },
            },
          ],
        },
      ],
    });
    expect(manual.skippedReason).toBe('memory_tool');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    expect(manager.pendingExtractTurns('s')).toBe(0);
  });

  it('respects pressure boundaries and discards invalidated snapshots', async () => {
    await schedule(['a']);
    await schedule(['a', 'b'], false);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    await schedule(['a', 'b', 'c']);
    manager.invalidatePendingExtract('s');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    await schedule(['a', 'b', 'c', 'd']);
    await schedule(['a', 'b', 'c', 'd', 'e']);
    manager.discardExtractCadence('s');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
  });
});
