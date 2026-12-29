/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { MemoryManager } from './manager.js';
import { runAutoMemoryExtract } from './extract.js';
import { MemoryExtractEvent } from '../telemetry/types.js';

const telemetryMocks = vi.hoisted(() => ({
  logMemoryExtract: vi.fn(),
}));

vi.mock('./extract.js', () => ({ runAutoMemoryExtract: vi.fn() }));
vi.mock('../telemetry/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../telemetry/index.js')>();
  return {
    ...actual,
    logMemoryExtract: telemetryMocks.logMemoryExtract,
  };
});

function makeHistory(length: number): Content[] {
  return Array.from({ length }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'model',
    parts: [{ text: `entry-${index}` }],
  }));
}

function makeConfig(
  overrides: {
    sessionId?: string;
    projectRoot?: string;
  } = {},
): Config {
  const sessionId = overrides.sessionId ?? 'sess';
  const projectRoot = overrides.projectRoot ?? '/project';
  return {
    getSessionId: () => sessionId,
    getProjectRoot: () => projectRoot,
    getMemoryAgentTimeoutMinutes: () => 2,
  } as unknown as Config;
}

describe('MemoryManager extraction cadence telemetry', () => {
  const manager = new MemoryManager();
  let config: Config;

  const schedule = (
    length: number,
    options: {
      belowCompactionWarn?: boolean;
      projectRoot?: string;
      config?: Config;
    } = {},
  ) =>
    manager.scheduleExtract({
      projectRoot: options.projectRoot ?? '/project',
      sessionId: 'sess',
      history: makeHistory(length),
      config: options.config ?? config,
      belowCompactionWarn: options.belowCompactionWarn ?? true,
    });

  const lastEvent = (): MemoryExtractEvent => {
    const call = telemetryMocks.logMemoryExtract.mock.lastCall;
    expect(call).toBeDefined();
    return call![1] as MemoryExtractEvent;
  };

  beforeEach(() => {
    vi.unstubAllEnvs();
    telemetryMocks.logMemoryExtract.mockReset();
    config = makeConfig();
    vi.mocked(runAutoMemoryExtract)
      .mockReset()
      .mockImplementation(async ({ sessionId, history }) => ({
        touchedTopics: [],
        extractorEngaged: true,
        madeGenuineProgress: true,
        cursor: {
          sessionId,
          processedOffset: history.length,
          updatedAt: new Date().toISOString(),
        },
      }));
  });

  afterEach(() => {
    manager.resetExtractStateForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('omits pending_entries when no prior turn was skipped', async () => {
    await schedule(2);

    const event = lastEvent();
    expect(event).toBeInstanceOf(MemoryExtractEvent);
    expect(event.trigger).toBe('auto');
    expect(event.status).toBe('completed');
    expect(event.pending_entries).toBeUndefined();
  });

  it('reports pending_entries on the next per-turn run after skips, including overruns past 40 entries', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');

    await schedule(2);
    expect((await schedule(4)).skippedReason).toBe('cadence');
    expect(lastEvent().pending_entries).toBeUndefined();

    // A long following turn pushes the span past EXTRACT_TAIL_ENTRIES (40).
    telemetryMocks.logMemoryExtract.mockClear();
    await schedule(50);

    expect(lastEvent()).toMatchObject({
      trigger: 'auto',
      status: 'completed',
      pending_entries: 48,
    });

    // Once covered, the next non-skipped run reports no pending_entries.
    telemetryMocks.logMemoryExtract.mockClear();
    await schedule(52, { belowCompactionWarn: false });
    expect(lastEvent().trigger).toBe('auto');
    expect(lastEvent().pending_entries).toBeUndefined();
  });

  it('emits trigger=flush and pending_entries when flushing parked turns', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');

    await schedule(2);
    expect((await schedule(4)).skippedReason).toBe('cadence');
    expect((await schedule(8)).skippedReason).toBe('cadence');

    telemetryMocks.logMemoryExtract.mockClear();
    await expect(manager.flushPendingExtract('sess', 1_000)).resolves.toBe(
      true,
    );

    expect(lastEvent()).toMatchObject({
      trigger: 'flush',
      status: 'completed',
      pending_entries: 6,
    });
  });

  it('emits trigger=flush and pending_entries on timer-driven default batch flushes', async () => {
    vi.useFakeTimers();

    await schedule(2);
    expect((await schedule(6)).skippedReason).toBe('cadence');

    telemetryMocks.logMemoryExtract.mockClear();
    await vi.advanceTimersByTimeAsync(31_000);

    expect(lastEvent()).toMatchObject({
      trigger: 'flush',
      status: 'completed',
      pending_entries: 4,
    });
  });

  it('carries trigger=flush and pending_entries on failed and skipped flush runs', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');

    await schedule(2);
    expect((await schedule(6)).skippedReason).toBe('cadence');

    telemetryMocks.logMemoryExtract.mockClear();
    vi.mocked(runAutoMemoryExtract).mockRejectedValueOnce(new Error('boom'));
    await expect(manager.flushPendingExtract('sess', 1_000)).resolves.toBe(
      false,
    );
    expect(lastEvent()).toMatchObject({
      trigger: 'flush',
      status: 'failed',
      pending_entries: 4,
    });

    telemetryMocks.logMemoryExtract.mockClear();
    vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce({
      touchedTopics: [],
      skippedReason: 'session_mismatch',
      cursor: { sessionId: 'sess', updatedAt: new Date().toISOString() },
    });
    await expect(manager.flushPendingExtract('sess', 1_000)).resolves.toBe(
      false,
    );
    expect(lastEvent()).toMatchObject({
      trigger: 'flush',
      status: 'skipped',
      skipped_reason: 'session_mismatch',
      pending_entries: 4,
    });
  });

  it('carries trigger=flush and pending_entries when memory pressure skips a flush', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
    let pressure: 'normal' | 'hard' = 'normal';
    config = {
      getSessionId: () => 'sess',
      getProjectRoot: () => '/project',
      getMemoryAgentTimeoutMinutes: () => 2,
      getMemoryPressureMonitor: () => ({
        getPressureLevel: () => pressure,
      }),
    } as unknown as Config;

    await schedule(2);
    expect((await schedule(6)).skippedReason).toBe('cadence');

    pressure = 'hard';
    telemetryMocks.logMemoryExtract.mockClear();
    await expect(manager.flushPendingExtract('sess', 1_000)).resolves.toBe(
      false,
    );

    expect(lastEvent()).toMatchObject({
      trigger: 'flush',
      status: 'skipped',
      skipped_reason: 'memory_pressure',
      pending_entries: 4,
    });
  });

  it('omits pending_entries after a history shrink or project root change', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');

    await schedule(4);
    expect((await schedule(8)).skippedReason).toBe('cadence');

    // History shrink invalidates the parked snapshot before running.
    telemetryMocks.logMemoryExtract.mockClear();
    await schedule(2);
    expect(lastEvent().trigger).toBe('auto');
    expect(lastEvent().pending_entries).toBeUndefined();

    // Re-arm and park under /project, then relocate to /other-project.
    await schedule(4);
    expect((await schedule(8)).skippedReason).toBe('cadence');

    const otherConfig = makeConfig({ projectRoot: '/other-project' });
    telemetryMocks.logMemoryExtract.mockClear();
    await schedule(12, { projectRoot: '/other-project', config: otherConfig });
    expect(lastEvent().trigger).toBe('auto');
    expect(lastEvent().pending_entries).toBeUndefined();
  });

  it('does not attribute pending_entries to a queued run scheduled before the skip', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');

    await schedule(2);

    let releaseOther!: () => void;
    vi.mocked(runAutoMemoryExtract).mockImplementationOnce(
      async ({ sessionId, history }) => {
        await new Promise<void>((resolve) => {
          releaseOther = resolve;
        });
        return {
          touchedTopics: [],
          extractorEngaged: true,
          madeGenuineProgress: true,
          cursor: {
            sessionId,
            processedOffset: history.length,
            updatedAt: new Date().toISOString(),
          },
        };
      },
    );

    // Another session holds the project slot while `sess` queues a real run,
    // then parks a newer skipped turn before the queued run starts.
    const otherRun = manager.scheduleExtract({
      projectRoot: '/project',
      sessionId: 'other',
      history: makeHistory(2),
      config: makeConfig({ sessionId: 'other' }),
      belowCompactionWarn: false,
    });
    expect(
      (await schedule(4, { belowCompactionWarn: false })).skippedReason,
    ).toBe('queued');
    expect((await schedule(6)).skippedReason).toBe('cadence');

    telemetryMocks.logMemoryExtract.mockClear();
    releaseOther();
    await otherRun;
    await manager.drain();

    const sessEvent = telemetryMocks.logMemoryExtract.mock.calls.find(
      ([cfg]) => cfg === config,
    )?.[1] as MemoryExtractEvent | undefined;
    expect(sessEvent).toBeDefined();
    expect(sessEvent?.trigger).toBe('auto');
    expect(sessEvent?.pending_entries).toBeUndefined();
  });
});
