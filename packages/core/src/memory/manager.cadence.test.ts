/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Content } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { content, fnCall, userText } from '../test-utils/model-fixtures.js';
import { runAutoMemoryExtract } from './extract.js';
import type { ExtractResult } from './manager.js';
import { MemoryManager } from './manager.js';
import { clearAutoMemoryRootCache } from './paths.js';

vi.mock('./extract.js', () => ({
  runAutoMemoryExtract: vi.fn(),
}));

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('MemoryManager cadence pins (#13640)', () => {
  let tempDir: string;
  let projectRoot: string;

  const turns = (count: number): Content[] =>
    Array.from({ length: count }, (_, i) => userText(`turn ${i}`));

  const engagedNoop = (sessionId = 'sess', processedOffset = 2) => ({
    touchedTopics: [] as ExtractResult['touchedTopics'],
    cursor: {
      sessionId,
      processedOffset,
      updatedAt: new Date(0).toISOString(),
    },
    extractorEngaged: true,
    madeGenuineProgress: true,
  });

  const turn = (
    mgr: MemoryManager,
    length: number,
    sessionId = 'sess',
    root = projectRoot,
  ) =>
    mgr.scheduleExtract({
      projectRoot: root,
      sessionId,
      history: turns(length),
      belowCompactionWarn: true,
    });

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgr-cadence-pins-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    clearAutoMemoryRootCache();

    vi.mocked(runAutoMemoryExtract).mockReset();
    vi.mocked(runAutoMemoryExtract).mockImplementation(async (params) =>
      engagedNoop(params.sessionId, params.history.length),
    );
  });

  afterEach(async () => {
    new MemoryManager().resetExtractStateForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('disarms an armed cadence on a memory_tool turn so the next short turn extracts', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
    const mgr = new MemoryManager();

    await turn(mgr, 2);

    const wrote = await mgr.scheduleExtract({
      projectRoot,
      sessionId: 'sess',
      history: [
        ...turns(2),
        content(
          'model',
          fnCall('write_file', {
            file_path: path.join(projectRoot, '.qwen/memory/user/test.md'),
          }),
        ),
      ],
      belowCompactionWarn: true,
    });
    expect(wrote.skippedReason).toBe('memory_tool');

    const following = await turn(mgr, 6);
    expect(following.skippedReason).toBeUndefined();
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
  });

  it('does not splice a foreign-root parked snapshot into a long turn after relocation', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
    const mgr = new MemoryManager();
    const relocated = path.join(tempDir, 'relocated');
    await fs.mkdir(relocated, { recursive: true });

    await turn(mgr, 2);
    expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

    vi.mocked(runAutoMemoryExtract).mockClear();
    const moved = await turn(mgr, 45, 'sess', relocated);
    expect(moved.skippedReason).toBeUndefined();
    expect(runAutoMemoryExtract).toHaveBeenCalledOnce();
    const call = vi.mocked(runAutoMemoryExtract).mock.calls[0][0];
    expect(call.projectRoot).toBe(relocated);
    expect(call.skippedHistory ?? []).toEqual([]);
  });

  it('drops cadence state for the first id passed to discardExtractCadence', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
    const mgr = new MemoryManager();

    await turn(mgr, 2, 'departing');
    expect((await turn(mgr, 4, 'departing')).skippedReason).toBe('cadence');

    // Mirrors Config.startNewSession(previousSessionId, nextSessionId), where
    // the departing session with live cadence state is the first argument.
    mgr.discardExtractCadence('departing', 'arriving');

    expect(mgr.pendingExtractTurns('departing')).toBe(0);
    expect((await turn(mgr, 6, 'departing')).skippedReason).toBeUndefined();
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
  });

  it('keeps a replacement snapshot parked while an earlier flush is in flight', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
    const mgr = new MemoryManager();

    await turn(mgr, 2);
    expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

    const gate = deferred<ExtractResult>();
    vi.mocked(runAutoMemoryExtract).mockImplementationOnce(
      () => gate.promise as ReturnType<typeof runAutoMemoryExtract>,
    );
    const flushing = mgr.flushPendingExtract('sess', 1_000);
    await vi.waitFor(() =>
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2),
    );

    // Budget is 2 (1 spent); a turn landing mid-flush skips and parks S2.
    expect((await turn(mgr, 6)).skippedReason).toBe('cadence');

    gate.resolve(engagedNoop('sess', 4));
    await expect(flushing).resolves.toBe(true);

    // S1's post-success cleanup must leave S2 intact for the next boundary.
    expect(mgr.pendingExtractTurns('sess')).toBeGreaterThan(0);
    await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
    expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
    expect(
      vi.mocked(runAutoMemoryExtract).mock.calls[2][0].history,
    ).toHaveLength(6);
  });
});
