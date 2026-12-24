/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { createUserPromptSubmitContextPart } from '../hooks/user-prompt-submit-context.js';
import type { ScheduleExtractParams } from './manager.js';
import { MemoryManager } from './manager.js';
import { runAutoMemoryExtract } from './extract.js';
import {
  autoMemoryRecallPart,
  getAutoMemorySnapshot,
} from './request-context.js';

vi.mock('./extract.js', () => ({ runAutoMemoryExtract: vi.fn() }));

describe('incremental extraction scheduling', () => {
  const manager = new MemoryManager();
  const schedule = (
    texts: string[],
    belowCompactionWarn = true,
    options: Pick<ScheduleExtractParams, 'config' | 'projectMemoryOwner'> = {},
  ) =>
    manager.scheduleExtract({
      projectRoot: process.cwd(),
      sessionId: 's',
      ...options,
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

  it('ignores urgent cues from hooks, recalled text and catalog snapshots', async () => {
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
            createUserPromptSubmitContextPart(prior),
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

  it('flushes with an unlimited agent timeout without scheduling a zero-ms abort', async () => {
    const config = {
      getSessionId: () => 's',
      getProjectRoot: () => process.cwd(),
      getMemoryAgentTimeoutMinutes: () => 0,
    } as unknown as Config;
    await schedule(['first']);
    await schedule(['first', 'second'], true, { config });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    expect(manager.pendingExtractTurns('s')).toBe(0);
  });

  it.each(['pressure', 'failure'])(
    'keeps the original idle deadline after %s',
    async (reason) => {
      await schedule(['first']);
      await schedule(['first', 'second']);
      await vi.advanceTimersByTimeAsync(10_000);
      const history = ['first', 'second', 'third'];
      if (reason === 'pressure') {
        const config = {
          getMemoryPressureMonitor: () => ({ getPressureLevel: () => 'hard' }),
        } as unknown as Config;
        expect((await schedule(history, true, { config })).skippedReason).toBe(
          'memory_pressure',
        );
      } else {
        vi.mocked(runAutoMemoryExtract).mockRejectedValueOnce(
          new Error('failed'),
        );
        await expect(schedule(history)).rejects.toThrow('failed');
      }
      expect(manager.pendingExtractTurns('s')).toBe(1);
      vi.mocked(runAutoMemoryExtract).mockClear();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(runAutoMemoryExtract).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(runAutoMemoryExtract).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          flushReplay: true,
          history: expect.arrayContaining([
            { role: 'user', parts: [{ text: 'second' }] },
          ]),
        }),
      );
      expect(manager.pendingExtractTurns('s')).toBe(0);
    },
  );

  it('carries a newer parked timer across an older in-flight completion', async () => {
    await schedule(['first']);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.mocked(runAutoMemoryExtract).getMockImplementation()!;
    vi.mocked(runAutoMemoryExtract).mockImplementationOnce(async (params) => {
      await held;
      return run(params);
    });
    const running = schedule(['first', 'second'], false);
    const parked = await schedule(['first', 'second', 'third']);
    release();
    await running;
    expect(parked.skippedReason).toBe('cadence');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
    expect(
      vi.mocked(runAutoMemoryExtract).mock.lastCall?.[0].history,
    ).toHaveLength(3);
    expect(manager.pendingExtractTurns('s')).toBe(0);
  });

  it('drops the parked snapshot and timer when the same session changes memory owner', async () => {
    const a = {
      projectMemoryOwner: { cwd: process.cwd(), memoryBaseDir: '/a' },
    };
    const b = {
      projectMemoryOwner: { cwd: process.cwd(), memoryBaseDir: '/b' },
    };
    await schedule(['first'], true, a);
    await schedule(['first', 'second'], true, a);
    expect(manager.pendingExtractTurns('s')).toBe(1);
    await schedule(['first', 'second', 'third'], true, b);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(runAutoMemoryExtract).mock.lastCall?.[0].projectMemoryOwner,
    ).toEqual(b.projectMemoryOwner);
    expect(manager.pendingExtractTurns('s')).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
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
