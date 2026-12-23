/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { Content } from '@google/genai';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  AUTO_MEMORY_EXTRACT_CURSOR_FILENAME,
  getAutoMemoryExtractCursorPath,
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
} from './paths.js';
import { runAutoMemoryExtract } from './extract.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import { ensureAutoMemoryScaffold } from './store.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildProjectMemoryIndexLocked,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import { refreshMemoryInstruction } from './refresh.js';
import { getCacheSafeParamsSessionId } from '../agents/forkedAgent.js';
import {
  EXTRACT_STABLE_WINDOW_ENV,
  hashCuratedEntry,
} from './extract-window.js';
import { readProjectMemoryCursorLocked } from './project-commit.js';

vi.mock('./extractionAgentPlanner.js', () => ({
  runAutoMemoryExtractionByAgent: vi.fn(),
}));

vi.mock('../agents/forkedAgent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/forkedAgent.js')>()),
  getCacheSafeParamsSessionId: vi.fn(),
}));

vi.mock('./indexer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./indexer.js')>();
  return {
    ...actual,
    rebuildManagedAutoMemoryIndex: vi.fn(actual.rebuildManagedAutoMemoryIndex),
    rebuildProjectMemoryIndexLocked: vi.fn(
      actual.rebuildProjectMemoryIndexLocked,
    ),
    rebuildUserAutoMemoryIndex: vi.fn().mockResolvedValue(''),
  };
});

vi.mock('./refresh.js', () => ({
  refreshMemoryInstruction: vi.fn().mockResolvedValue(undefined),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForMockCall(mock: { mock: { calls: unknown[] } }) {
  // Wall-clock deadline, not a fixed tick count: the mock is invoked after
  // real async work (index reads, cursor I/O), and ten zero-delay turns can
  // elapse before that work completes on a loaded CI runner — the poll spun
  // through its turns without waiting any actual time.
  const deadline = Date.now() + 2000;
  for (;;) {
    if (mock.mock.calls.length > 0) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error('Expected mock to be called');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('auto-memory extraction', () => {
  let tempDir: string;
  let projectRoot: string;
  let mockConfig: Config;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-memory-extract-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(projectRoot);
    mockConfig = {
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
    } as unknown as Config;
    vi.clearAllMocks();
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-1');
  });

  afterEach(async () => {
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  it('updates cursor and avoids duplicate writes for repeated extraction', async () => {
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: true,
      systemMessage: undefined,
    });

    const history = [
      { role: 'user', parts: [{ text: 'I prefer terse responses.' }] },
      { role: 'model', parts: [{ text: 'Understood.' }] },
    ];

    const first = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [...history],
    });
    const second = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [...history],
    });

    expect(first.touchedTopics).toEqual([]);
    expect(second.touchedTopics).toEqual([]);
    expect(refreshMemoryInstruction).not.toHaveBeenCalled();

    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ) as { processedOffset: number; sessionId: string };

    expect(cursor.sessionId).toBe('session-1');
    expect(cursor.processedOffset).toBe(2);
  });

  it.each([
    ['session', -1],
    ['session', '2'],
    ['session', 1.5],
    ['legacy', -1],
  ])(
    'replays unprocessed history after an invalid %s offset (%s)',
    async (scope, offset) => {
      const cursorPath = getAutoMemoryExtractCursorPath(projectRoot);
      const updatedAt = new Date(0).toISOString();
      const anotherSession = { processedOffset: 7, updatedAt };
      await fs.writeFile(
        cursorPath,
        JSON.stringify({
          updatedAt,
          sessionId: 'session-1',
          processedOffset: scope === 'legacy' ? offset : 2,
          sessions: {
            ...(scope === 'session' && {
              'session-1': { processedOffset: offset, updatedAt },
            }),
            'other-session': anotherSession,
          },
        }),
      );
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValueOnce({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
      });

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [
          { role: 'user', parts: [{ text: 'A durable correction.' }] },
          { role: 'model', parts: [{ text: 'Understood.' }] },
        ],
      });

      expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledOnce();
      expect(result.cursor.processedOffset).toBe(2);
      expect(JSON.parse(await fs.readFile(cursorPath, 'utf-8'))).toMatchObject({
        sessions: { 'other-session': anotherSession },
      });
    },
  );

  it('preserves the legacy session offset when another session extracts first', async () => {
    const cursorPath = getAutoMemoryExtractCursorPath(projectRoot);
    await fs.writeFile(
      cursorPath,
      JSON.stringify({
        sessionId: 'session-1',
        processedOffset: 1,
        updatedAt: new Date(0).toISOString(),
      }),
    );
    const history = [{ role: 'user', parts: [{ text: 'Different sessions' }] }];
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue(undefined);
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: true,
    });
    vi.mocked(mockConfig.getSessionId).mockReturnValue('session-2');
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-2',
      config: mockConfig,
      history,
    });
    vi.mocked(mockConfig.getSessionId).mockReturnValue('session-1');
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history,
    });

    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await fs.readFile(cursorPath, 'utf-8'))).toMatchObject({
      sessions: {
        'session-1': { processedOffset: 1 },
        'session-2': { processedOffset: 1 },
      },
    });
  });

  it('forwards skipped context while keeping the cursor in raw-history offsets', async () => {
    const skippedHistory = [
      { role: 'user', parts: [{ text: 'Prefer Chinese reviews.' }] },
    ];
    const history = Array.from({ length: 60 }, () => ({
      role: 'user',
      parts: [{ text: 'next' }],
    }));
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history,
      skippedHistory,
    });
    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledWith(
      mockConfig,
      projectRoot,
      skippedHistory,
      undefined,
      undefined,
    );
    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ) as { processedOffset: number };
    expect(cursor.processedOffset).toBe(60);
  });

  // Regression (#13004): an image-only unprocessed tail must not let the
  // no-new-user-message early return swallow a parked supplement — the turns
  // it holds are owed to the extractor, so the fork still runs over them and
  // the cursor only advances after a real run.
  it('forks over an image-only unprocessed tail when skippedHistory is parked', async () => {
    await fs.writeFile(
      getAutoMemoryExtractCursorPath(projectRoot),
      JSON.stringify({
        sessionId: 'session-1',
        processedOffset: 3,
        updatedAt: new Date().toISOString(),
      }),
    );
    const skippedHistory = [
      { role: 'user', parts: [{ text: 'skipped-but-real-content' }] },
    ];
    const history = [
      { role: 'user', parts: [{ text: 'a' }] },
      { role: 'user', parts: [{ text: 'b' }] },
      { role: 'user', parts: [{ text: 'c' }] },
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AAA' } }],
      },
    ];
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: true,
      systemMessage: undefined,
    });

    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history,
      skippedHistory,
    });

    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledWith(
      mockConfig,
      projectRoot,
      skippedHistory,
      undefined,
      undefined,
    );
    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ) as { processedOffset: number };
    expect(cursor.processedOffset).toBe(4);
  });

  // Regression (#13004 R18-2): a close-time flush replays a parked snapshot
  // whose history a later non-forking run already advanced the cursor past.
  // The replay still owes its turns to the extractor, but its write must not
  // move the project cursor backwards — the next run reads a rewound offset as
  // unprocessed history and re-scans everything after it. A genuine
  // post-compaction run keeps the downward move.
  it('never rewinds the persisted cursor on a flush replay', async () => {
    const cursorPath = getAutoMemoryExtractCursorPath(projectRoot);
    const seedCursor = () =>
      fs.writeFile(
        cursorPath,
        JSON.stringify({
          sessionId: 'session-1',
          processedOffset: 6,
          updatedAt: new Date().toISOString(),
        }),
      );
    const readOffset = async () =>
      (
        JSON.parse(await fs.readFile(cursorPath, 'utf-8')) as {
          processedOffset: number;
        }
      ).processedOffset;
    // No genuine progress, so the write falls back to startOffset — which the
    // shrink clamp reduced to 0 because the cursor is ahead of this history.
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: false,
      systemMessage: undefined,
    });
    const parked = Array.from({ length: 4 }, (_, i) => ({
      role: 'user',
      parts: [{ text: `parked ${i}` }],
    }));
    const skippedHistory = [{ role: 'user', parts: [{ text: 'owed' }] }];

    await seedCursor();
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: parked,
      skippedHistory,
      flushReplay: true,
    });
    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalled();
    expect(await readOffset()).toBe(6);

    // Control: the same run without the replay marker still moves the cursor
    // down, so the shrink clamp keeps serving a real post-compaction history.
    await seedCursor();
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: parked,
      skippedHistory,
    });
    expect(await readOffset()).toBe(0);
  });

  it('skips a session mismatch without advancing the cursor', async () => {
    vi.mocked(getCacheSafeParamsSessionId)
      .mockReturnValueOnce('session-1')
      .mockReturnValueOnce('session-2');
    const cursorBefore = await fs.readFile(
      getAutoMemoryExtractCursorPath(projectRoot),
      'utf-8',
    );

    const result = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [{ role: 'user', parts: [{ text: 'Remember this.' }] }],
    });

    expect(result.skippedReason).toBe('session_mismatch');
    expect(result.cursor.processedOffset).toBeUndefined();
    expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
    expect(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ).toBe(cursorBefore);
  });

  it('skips an existing session mismatch before scaffold IO', async () => {
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-2');
    const uncreatedProjectRoot = path.join(tempDir, 'not-created');

    const result = await runAutoMemoryExtract({
      projectRoot: uncreatedProjectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [{ role: 'user', parts: [{ text: 'Remember this.' }] }],
    });

    expect(result.skippedReason).toBe('session_mismatch');
    await expect(fs.stat(uncreatedProjectRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
  });

  it('preserves the empty-cache failure path', async () => {
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue(undefined);
    vi.mocked(runAutoMemoryExtractionByAgent).mockRejectedValueOnce(
      new Error('no cache-safe params'),
    );

    await expect(
      runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [{ role: 'user', parts: [{ text: 'Remember this.' }] }],
      }),
    ).rejects.toThrow('no cache-safe params');
    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledOnce();
  });

  it('skips a deferred extraction when its Config now owns another session', async () => {
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue(undefined);
    vi.mocked(mockConfig.getSessionId).mockReturnValue('session-2');
    const result = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [{ role: 'user', parts: [{ text: 'Older session.' }] }],
    });

    expect(result.skippedReason).toBe('session_mismatch');
    expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
  });

  it('throws when config is missing because heuristic fallback was removed', async () => {
    await expect(
      runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        history: [
          { role: 'user', parts: [{ text: 'I prefer terse responses.' }] },
        ],
      }),
    ).rejects.toThrow('Managed auto-memory extraction requires config');
  });

  describe('rebuild failure isolation (asymmetric)', () => {
    const newHistory = [
      { role: 'user' as const, parts: [{ text: 'I prefer terse responses.' }] },
    ];

    async function readCursor() {
      return JSON.parse(
        await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
      ) as { processedOffset?: number; sessionId?: string };
    }

    async function blockIndexReplacement() {
      const indexPath = getAutoMemoryIndexPath(projectRoot);
      await fs.rm(indexPath);
      await fs.mkdir(indexPath);
      return indexPath;
    }

    it.skipIf(!arePermissionBitsEnforced())(
      'advances extraction while an unreadable topic keeps a missing index pending',
      async () => {
        const root = getAutoMemoryRoot(projectRoot);
        const unreadable = path.join(root, 'unreadable.md');
        const lesson = path.join(root, 'lesson.md');
        const index = getAutoMemoryIndexPath(projectRoot);
        await fs.writeFile(unreadable, 'unreadable', { mode: 0o000 });
        await fs.unlink(index);
        vi.mocked(runAutoMemoryExtractionByAgent).mockImplementationOnce(
          async () => {
            await fs.writeFile(lesson, 'new lesson');
            return {
              touchedTopics: ['project'],
              touchedProjectScope: true,
              touchedUserScope: false,
              hasToolActivity: true,
            };
          },
        );

        await expect(
          runAutoMemoryExtract({
            projectRoot,
            sessionId: 'session-1',
            config: mockConfig,
            history: newHistory,
          }),
        ).resolves.toMatchObject({ touchedTopics: ['project'] });

        await expect(fs.readFile(lesson, 'utf-8')).resolves.toBe('new lesson');
        await expect(fs.access(index)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(await readCursor()).toMatchObject({
          processedOffset: 1,
          projectIndexRebuildPending: true,
        });
      },
    );

    it('keeps a rebuild failure recorded by another writer while advancing the cursor', async () => {
      const extraction =
        deferred<Awaited<ReturnType<typeof runAutoMemoryExtractionByAgent>>>();
      vi.mocked(runAutoMemoryExtractionByAgent).mockReturnValueOnce(
        extraction.promise,
      );
      const running = runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: newHistory,
      });
      await waitForMockCall(vi.mocked(runAutoMemoryExtractionByAgent));
      const indexPath = await blockIndexReplacement();
      await expect(
        rebuildManagedAutoMemoryIndex(projectRoot),
      ).rejects.toThrow();
      await fs.rmdir(indexPath);
      await fs.writeFile(indexPath, '', 'utf-8');
      extraction.resolve({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
      });
      await running;

      expect(await readCursor()).toMatchObject({
        processedOffset: 1,
        projectIndexRebuildPending: true,
      });
    });

    it('repairs a failed project rebuild before retrying without new writes', async () => {
      const cursorBefore = await readCursor();
      vi.mocked(runAutoMemoryExtractionByAgent)
        .mockResolvedValueOnce({
          touchedTopics: ['project'],
          touchedProjectScope: true,
          touchedUserScope: false,
          hasToolActivity: true,
        })
        .mockResolvedValueOnce({
          touchedTopics: [],
          touchedProjectScope: false,
          touchedUserScope: false,
          hasToolActivity: true,
        });
      const indexPath = await blockIndexReplacement();
      const params = {
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      };

      await expect(runAutoMemoryExtract(params)).rejects.toThrow();
      expect(await readCursor()).toEqual({
        ...cursorBefore,
        projectIndexRebuildPending: true,
      });

      await fs.rmdir(indexPath);
      await fs.writeFile(indexPath, '', 'utf-8');
      await runAutoMemoryExtract(params);

      expect(rebuildProjectMemoryIndexLocked).toHaveBeenCalledTimes(1);
      expect(
        vi.mocked(rebuildProjectMemoryIndexLocked).mock.invocationCallOrder[0]!,
      ).toBeLessThan(
        vi.mocked(runAutoMemoryExtractionByAgent).mock.invocationCallOrder[1]!,
      );
      expect(await readCursor()).toMatchObject({
        sessionId: 'session-1',
        processedOffset: 1,
      });
      expect(await readCursor()).not.toHaveProperty(
        'projectIndexRebuildPending',
      );
    });

    it('indexes successful partial writes and surfaces the failure without advancing', async () => {
      const cursorBefore = await readCursor();
      const error = new Error('maximum turns reached');
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValueOnce({
        touchedTopics: ['project'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        failure: { error },
      });

      await expect(
        runAutoMemoryExtract({
          projectRoot,
          sessionId: 'session-1',
          config: mockConfig,
          history: [...newHistory],
        }),
      ).rejects.toBe(error);

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledWith(
        projectRoot,
        undefined,
      );
      expect(rebuildUserAutoMemoryIndex).not.toHaveBeenCalled();
      expect(refreshMemoryInstruction).toHaveBeenCalledOnce();
      expect(await readCursor()).toEqual(cursorBefore);
    });

    it('attempts both repairs when a rejected fork did not return receipts', async () => {
      const cursorBefore = await readCursor();
      const error = new Error('model stream aborted');
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValueOnce({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: false,
        failure: { error, reconcileAll: true },
      });
      await blockIndexReplacement();

      await expect(
        runAutoMemoryExtract({
          projectRoot,
          sessionId: 'session-1',
          config: mockConfig,
          history: [...newHistory],
        }),
      ).rejects.toBe(error);

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledWith(
        projectRoot,
        undefined,
      );
      expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledOnce();
      expect(await readCursor()).toEqual({
        ...cursorBefore,
        projectIndexRebuildPending: true,
      });
    });

    it('user-scope rebuild failure is logged and swallowed; project rebuild + cursor advance still happen', async () => {
      // User-level memory is best-effort: a read-only `~/.qwen/memories/`
      // must not prevent the project layer from making progress.
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: true,
        hasToolActivity: true,
        systemMessage: undefined,
      });
      vi.mocked(rebuildManagedAutoMemoryIndex).mockResolvedValueOnce('');
      vi.mocked(rebuildUserAutoMemoryIndex).mockRejectedValueOnce(
        new Error('EACCES: user memory index write failed'),
      );

      await expect(
        runAutoMemoryExtract({
          projectRoot,
          sessionId: 'session-1',
          config: mockConfig,
          history: [...newHistory],
        }),
      ).resolves.toBeDefined();

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledTimes(1);
      expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledTimes(1);

      const cursor = await readCursor();
      expect(cursor.sessionId).toBe('session-1');
      expect(cursor.processedOffset).toBe(1);
    });

    it('both rebuilds run in parallel when both scopes are touched', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user', 'project'],
        touchedProjectScope: true,
        touchedUserScope: true,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledTimes(1);
      expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledTimes(1);
    });

    it('defensive fallback rebuilds the project index when neither scope flag is set but topics were touched', async () => {
      // Mirrors the planner-was-stale-during-rollout safety net in extract.ts.
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledTimes(1);
      expect(rebuildUserAutoMemoryIndex).not.toHaveBeenCalled();
    });

    it('refreshes the live instruction after touched topics are indexed', async () => {
      const projectRebuild = deferred<string>();
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['project'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });
      vi.mocked(rebuildManagedAutoMemoryIndex).mockReturnValueOnce(
        projectRebuild.promise,
      );

      const extractPromise = runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });
      await waitForMockCall(vi.mocked(rebuildManagedAutoMemoryIndex));

      expect(refreshMemoryInstruction).not.toHaveBeenCalled();

      projectRebuild.resolve('');
      await extractPromise;

      expect(refreshMemoryInstruction).toHaveBeenCalledWith(mockConfig, {
        logContext: 'managed auto-memory extraction',
      });
    });

    it('refreshes user-scope-only updates after the user index is rebuilt', async () => {
      const userRebuild = deferred<string>();
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: false,
        touchedUserScope: true,
        hasToolActivity: true,
        systemMessage: undefined,
      });
      vi.mocked(rebuildUserAutoMemoryIndex).mockReturnValueOnce(
        userRebuild.promise,
      );

      const extractPromise = runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });
      await waitForMockCall(vi.mocked(rebuildUserAutoMemoryIndex));

      expect(rebuildManagedAutoMemoryIndex).not.toHaveBeenCalled();
      expect(refreshMemoryInstruction).not.toHaveBeenCalled();

      userRebuild.resolve('');
      await extractPromise;

      expect(refreshMemoryInstruction).toHaveBeenCalledWith(mockConfig, {
        logContext: 'managed auto-memory extraction',
      });
    });
  });

  describe('#5147 OOM regression', () => {
    /**
     * A1: cursor-first — runAutoMemoryExtract only processes the unread
     * portion of history. The first call processes all messages; the second
     * call (with only a few new messages appended) should NOT reprocess
     * the already-processed prefix.
     */
    it('only processes unread messages via cursor-first ordering', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      // Build 20 messages (10 turns of user+model)
      const history: Content[] = [];
      for (let i = 0; i < 20; i++) {
        history.push({
          role: i % 2 === 0 ? 'user' : 'model',
          parts: [
            { text: `[MSG${i}] `.padEnd(16, '-') + `content for message ${i}` },
          ],
        });
      }

      // First extract: processes all 20 messages
      const first = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });
      expect(first.cursor.processedOffset).toBe(20);
      expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledTimes(1);

      // Add 2 new messages (1 turn)
      history.push(
        { role: 'user', parts: [{ text: 'new user question?' }] },
        { role: 'model', parts: [{ text: 'new assistant answer.' }] },
      );

      // Second extract: should detect only the 2 new messages
      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;
      const second = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      // Fork agent should have been called again (new user message found)
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
      // Cursor advances to full history length
      expect(second.cursor.processedOffset).toBe(22);
    });

    /**
     * A2: when the cursor is already at the end of history (no new user
     * messages), runAutoMemoryExtract skips without calling the fork agent.
     */
    it('skips extract when cursor is already up to date', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'hi' }] },
      ];

      // First extract: cursor → 2
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      // Second extract with same 2 messages: no new user messages
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      // Fork agent should NOT be called again
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore,
      );
      expect(result.touchedTopics).toEqual([]);
      expect(result.cursor.processedOffset).toBe(2);
    });

    /**
     * A3: a huge single message does not OOM the cursor scan. The cursor
     * path no longer stringifies history with the global whitespace regex;
     * it only does a bounded partToString().trim() on the unprocessed slice
     * to detect new user content. A 5MB message must be handled without the
     * old full-history .replace(/\s+/g) blow-up.
     */
    it('handles a huge single message without OOM in the cursor scan', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const hugeText = 'x '.repeat(2_500_000); // ~5MB with whitespace
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [{ role: 'user', parts: [{ text: hugeText }] }],
      });

      // New user content detected → fork agent invoked, cursor advanced.
      expect(runAutoMemoryExtractionByAgent).toHaveBeenCalled();
      expect(result.cursor.processedOffset).toBe(1);
    });

    /**
     * A4: when the session ID changes between extracts, the cursor from the
     * old session is ignored, and the full history is treated as unprocessed.
     */
    it('reprocesses full history when session changes', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first session query' }] },
        { role: 'model', parts: [{ text: 'first session answer' }] },
      ];

      // Session 1: cursor advances to 2
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      // Session 2: cursor ignored, full history treated as unprocessed
      vi.mocked(mockConfig.getSessionId).mockReturnValue('session-2');
      vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-2');
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-2',
        config: mockConfig,
        history: [...history],
      });

      // Fork agent called again (session changed, so messages are "new")
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
    });

    /**
     * A5: verify that cursor-first ordering prevents OOM by processing only
     * the unread portion. Constructs a large history where most messages
     * have already been processed, then verifies that the extract completes
     * without processing the full-history text through .replace().
     */
    it('avoids full-history regex replace when most messages are already processed', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      // Build 50 messages, each with unique text to prevent string interning.
      const history: Content[] = [];
      for (let i = 0; i < 50; i++) {
        const prefix = `[MSG${i}] `.padEnd(16, '-');
        history.push({
          role: i % 2 === 0 ? 'user' : 'model',
          parts: [{ text: prefix + `${i}: the quick brown fox `.repeat(200) }],
        });
      }

      // Process all 50 in the first extract
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      // Add 2 more messages — only these need processing
      history.push(
        { role: 'user', parts: [{ text: 'final question?'.repeat(50) }] },
        { role: 'model', parts: [{ text: 'final answer.'.repeat(50) }] },
      );

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      // This should complete without OOM — it only processes 2 messages,
      // not the full 52.
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
      expect(result.cursor.processedOffset).toBe(52);
    });

    /**
     * A6: the cursor scan must not count empty or whitespace-only user
     * messages as "new user content". The partToString().trim().length > 0
     * filter should cause the extract to be skipped, just like the old
     * buildTranscriptMessages().filter() did.
     */
    it('skips extract when unprocessed user messages are whitespace-only', async () => {
      const history: Content[] = [{ role: 'user', parts: [{ text: '   ' }] }];
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
      expect(result.touchedTopics).toEqual([]);
    });

    it('skips extract when unprocessed user messages have empty parts', async () => {
      const history: Content[] = [{ role: 'user', parts: [] }];
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
      expect(result.touchedTopics).toEqual([]);
    });

    /**
     * A7: when history shrinks between extract calls (e.g. compression
     * reduces 50 → 17 entries), the stored processedOffset (50) exceeds
     * history.length (17). The cursor-first logic must reset startOffset
     * to 0 rather than passing 50 to history.slice(), which would return
     * [] and permanently skip new messages.
     */
    it('re-scans full history when stored offset exceeds current length (compression)', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      // First extract: 20 messages, cursor advances to 20.
      const fullHistory: Content[] = [];
      for (let i = 0; i < 20; i++) {
        fullHistory.push({
          role: i % 2 === 0 ? 'user' : 'model',
          parts: [{ text: `compression msg ${i}` }],
        });
      }
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...fullHistory],
      });

      // Simulate compression: history shrinks from 20 to 5, but cursor
      // still says processedOffset = 20. Then a new user message is added.
      const compressedHistory = fullHistory.slice(0, 5);
      compressedHistory.push({
        role: 'user',
        parts: [{ text: 'new question after compression' }],
      });

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...compressedHistory], // 6 messages, cursor says 20
      });

      // The new user message must be detected — startOffset was clamped to 0
      // instead of using the stale 20 that exceeds history.length (6).
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
      expect(result.cursor.processedOffset).toBe(compressedHistory.length);
    });
    it('BUG #6311: should NOT advance cursor when agent makes zero tool calls (hallucination)', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: false,
        systemMessage: undefined,
      });

      const history = [
        {
          role: 'user' as const,
          parts: [{ text: 'Remember that I prefer pnpm over npm.' }],
        },
      ];

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(result.cursor.processedOffset).toBe(0);
    });
    it('should advance cursor on legitimate noop (agent checked memory, found nothing new)', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const history = [{ role: 'user' as const, parts: [{ text: 'hello' }] }];

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(result.cursor.processedOffset).toBe(1);
    });
  });

  // #15493: opt-in stable extraction window. The extractor input is
  // curated[windowStart..] and windowStart is pinned per epoch instead of
  // sliding with the last-40 tail.
  describe('stable extraction window (#15493, opt-in)', () => {
    const progressResult = {
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: true,
      systemMessage: undefined,
    };

    function curated(count: number, prefix = 'curated'): Content[] {
      const history: Content[] = [];
      for (let i = 0; i < count; i++) {
        history.push({
          role: i % 2 === 0 ? 'user' : 'model',
          parts: [{ text: `${prefix}-${i}` }],
        });
      }
      if (history.length > 0 && history[history.length - 1].role === 'user') {
        history.push({ role: 'model', parts: [{ text: `${prefix}-ack` }] });
      }
      return history;
    }

    function rawHistory(count: number): Content[] {
      return Array.from({ length: count }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'model',
        parts: [{ text: `raw-${i}` }],
      })) as Content[];
    }

    async function readCursor(): Promise<Record<string, unknown>> {
      return JSON.parse(
        await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
      ) as Record<string, unknown>;
    }

    const TOP_LEVEL_WINDOW_KEYS = [
      'epoch',
      'windowStartCurated',
      'coveredCurated',
      'windowHeadHash',
      'windowEpochId',
    ];
    function expectNoTopLevelWindowFields(
      cursor: Record<string, unknown>,
    ): void {
      for (const key of TOP_LEVEL_WINDOW_KEYS) {
        expect(cursor[key]).toBeUndefined();
      }
    }

    async function seedCursor(cursor: Record<string, unknown>): Promise<void> {
      await fs.writeFile(
        getAutoMemoryExtractCursorPath(projectRoot),
        `${JSON.stringify(cursor, null, 2)}\n`,
        'utf-8',
      );
    }

    beforeEach(() => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue(
        progressResult,
      );
      process.env[EXTRACT_STABLE_WINDOW_ENV] = '1';
    });

    afterEach(() => {
      delete process.env[EXTRACT_STABLE_WINDOW_ENV];
    });

    it('pins one curated start across consecutive runs', async () => {
      const first = curated(6);
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(2),
        getCuratedHistory: () => first,
        extractWindowEpochId: 'token:0',
      });
      // A turn lands between the runs; the covered index is now behind.
      const grown = [
        ...first,
        { role: 'user' as const, parts: [{ text: 'another request' }] },
        { role: 'model' as const, parts: [{ text: 'another answer' }] },
      ];
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => grown,
        extractWindowEpochId: 'token:0',
      });

      const calls = vi.mocked(runAutoMemoryExtractionByAgent).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0]?.[5]).toEqual({ curatedHistory: first, windowStart: 0 });
      expect(calls[1]?.[5]).toEqual({ curatedHistory: grown, windowStart: 0 });

      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': {
          epoch: 1,
          windowStartCurated: 0,
          coveredCurated: grown.length,
          windowEpochId: 'token:0',
        },
      });
      expectNoTopLevelWindowFields(cursor);
    });

    it('rebases on a restart identity instead of reusing the old prefix', async () => {
      const first = curated(60);
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(2),
        getCuratedHistory: () => first,
        extractWindowEpochId: 'token:0',
      });
      const grown = [...first, ...curated(2, 'appended')];
      // A new process gets a new token, so the persisted window cannot be
      // trusted even though the session id survived a /resume.
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => grown,
        extractWindowEpochId: 'token-restarted:0',
      });

      const calls = vi.mocked(runAutoMemoryExtractionByAgent).mock.calls;
      expect(calls[0]?.[5]).toMatchObject({ windowStart: 20 });
      expect(calls[1]?.[5]).toMatchObject({ windowStart: 22 });
      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': { epoch: 2, windowStartCurated: 22 },
      });
      expectNoTopLevelWindowFields(cursor);
    });

    it('rebases on a session change', async () => {
      const first = curated(60);
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(2),
        getCuratedHistory: () => first,
        extractWindowEpochId: 'token:0',
      });
      const otherConfig = {
        getSessionId: vi.fn().mockReturnValue('session-2'),
        getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      } as unknown as Config;
      vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-2');
      const other = curated(60, 'other');
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-2',
        config: otherConfig,
        history: rawHistory(2),
        getCuratedHistory: () => other,
        extractWindowEpochId: 'token:0',
      });

      const calls = vi.mocked(runAutoMemoryExtractionByAgent).mock.calls;
      expect(calls[1]?.[5]).toMatchObject({ windowStart: 20 });
      const cursor = await readCursor();
      expect(cursor['sessionId']).toBe('session-2');
      expect(cursor['windows']).toMatchObject({
        'session-2': { epoch: 1 },
      });
      expectNoTopLevelWindowFields(cursor);
    });

    it('rebases when compaction rewrote the pinned start entry', async () => {
      const first = curated(60);
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(2),
        getCuratedHistory: () => first,
        extractWindowEpochId: 'token:0',
      });
      const rewritten = first.map((entry, index) =>
        index === 20
          ? { role: 'user' as const, parts: [{ text: 'compaction summary' }] }
          : entry,
      );
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => rewritten,
        extractWindowEpochId: 'token:0',
      });

      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': {
          epoch: 2,
          // The pinned index would have pointed at different bytes.
          windowHeadHash: hashCuratedEntry(rewritten[20]),
        },
      });
      expectNoTopLevelWindowFields(cursor);
    });

    it('seeds a rebased epoch no later than the unextracted tail', async () => {
      const history = curated(50);
      await seedCursor({
        sessionId: 'session-1',
        processedOffset: 2,
        updatedAt: new Date(0).toISOString(),
        windows: {
          'session-1': {
            epoch: 1,
            windowStartCurated: 0,
            coveredCurated: 3,
            windowHeadHash: hashCuratedEntry(history[0]),
            windowEpochId: 'token:0',
            updatedAt: new Date(0).toISOString(),
          },
        },
      });
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => history,
        extractWindowEpochId: 'token:1',
      });

      const calls = vi.mocked(runAutoMemoryExtractionByAgent).mock.calls;
      expect(calls[0]?.[5]).toMatchObject({ windowStart: 3 });
      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': {
          epoch: 2,
          windowStartCurated: 3,
          // Everything after index 3 was unextracted and is still in the window.
          coveredCurated: history.length,
        },
      });
      expectNoTopLevelWindowFields(cursor);
    });

    it('keeps the legacy last-40 tail path and cursor shape when the flag is off', async () => {
      delete process.env[EXTRACT_STABLE_WINDOW_ENV];
      const history = curated(60);
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(2),
        getCuratedHistory: () => history,
        extractWindowEpochId: 'token:0',
      });

      const calls = vi.mocked(runAutoMemoryExtractionByAgent).mock.calls;
      expect(calls[0]?.[5]).toBeUndefined();
      expect(Object.keys(await readCursor()).sort()).toEqual([
        'processedOffset',
        'sessionId',
        'sessions',
        'updatedAt',
      ]);
    });

    it('reads a pre-experiment cursor and starts a fresh epoch', async () => {
      const history = curated(12);
      await seedCursor({
        sessionId: 'session-1',
        processedOffset: 2,
        updatedAt: new Date(0).toISOString(),
      });
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => history,
        extractWindowEpochId: 'token:0',
      });

      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': {
          epoch: 1,
          windowStartCurated: 0,
          coveredCurated: history.length,
          windowEpochId: 'token:0',
        },
      });
      expectNoTopLevelWindowFields(cursor);
    });

    it('falls back to the tail without pinning when the curated history is empty', async () => {
      // hasNewUserMessages passes (non-empty raw history / parked slice), but
      // curation filtered every entry away. Pinning that empty snapshot would
      // write windowHeadHash "" and make the cursor decoder quarantine it.
      const cursorPath = getAutoMemoryExtractCursorPath(projectRoot);
      const corruptedBefore = (await fs.readdir(path.dirname(cursorPath)))
        .filter((name) => name.endsWith('.corrupted'))
        .sort();

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(60),
        skippedHistory: curated(1, 'parked'),
        getCuratedHistory: () => [],
        extractWindowEpochId: 'token:0',
      });

      const calls = vi.mocked(runAutoMemoryExtractionByAgent).mock.calls;
      expect(calls).toHaveLength(1);
      // Fallback: the planner received no curated window, so it read the
      // captured last-40 tail.
      expect(calls[0]?.[5]).toBeUndefined();

      const cursor = await readCursor();
      expect(cursor['windows']).toBeUndefined();
      expectNoTopLevelWindowFields(cursor);
      expect(cursor['projectIndexRebuildPending']).toBeUndefined();

      // Reading through the real locked decoder stays clean: no repair flag is
      // set and no `.corrupted` backup of the cursor is written.
      const decoded = await readProjectMemoryCursorLocked(
        getAutoMemoryRoot(projectRoot),
      );
      expect(decoded?.projectIndexRebuildPending).toBeUndefined();
      expect(
        (await fs.readdir(path.dirname(cursorPath)))
          .filter((name) => name.endsWith('.corrupted'))
          .sort(),
      ).toEqual(corruptedBefore);
    });

    it('does not advance coverage when a completed run made no genuine progress', async () => {
      // A fork that ran but saved nothing and touched no memory file covered
      // no turn: moving `coveredCurated` would make the window stop re-sending
      // turns no run ever extracted.
      const history = curated(50);
      await seedCursor({
        sessionId: 'session-1',
        processedOffset: 2,
        updatedAt: new Date(0).toISOString(),
        windows: {
          'session-1': {
            epoch: 1,
            windowStartCurated: 0,
            coveredCurated: 3,
            windowHeadHash: hashCuratedEntry(history[0]),
            windowEpochId: 'token:0',
            updatedAt: new Date(0).toISOString(),
          },
        },
      });
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: false,
        systemMessage: undefined,
      });

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => history,
        extractWindowEpochId: 'token:0',
      });

      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': {
          coveredCurated: 3,
          windowStartCurated: 0,
          epoch: 1,
        },
      });
      expectNoTopLevelWindowFields(cursor);
      // The replay cursor is floored at the unprocessed start as well.
      expect(cursor['processedOffset']).toBe(2);
    });

    it('preserves the pinned window when a run has nothing new to extract', async () => {
      // The no-fork early return writes the cursor too. Dropping the window
      // fields there would slide the next run's start for no reason.
      const history = curated(50);
      await seedCursor({
        sessionId: 'session-1',
        processedOffset: 50,
        updatedAt: new Date(0).toISOString(),
        windows: {
          'session-1': {
            epoch: 2,
            windowStartCurated: 7,
            coveredCurated: 12,
            windowHeadHash: hashCuratedEntry(history[7]),
            windowEpochId: 'token:0',
            updatedAt: new Date(0).toISOString(),
          },
        },
      });

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        // The cursor is already past every turn: the run takes the early
        // return without forking.
        history: rawHistory(50),
        getCuratedHistory: () => history,
        extractWindowEpochId: 'token:0',
      });

      expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': {
          epoch: 2,
          windowStartCurated: 7,
          coveredCurated: 12,
          windowHeadHash: hashCuratedEntry(history[7]),
          windowEpochId: 'token:0',
        },
      });
      expectNoTopLevelWindowFields(cursor);
      expect(cursor['processedOffset']).toBe(50);
    });

    it('writes no top-level window fields when the flag is off, leaving the map untouched', async () => {
      // Flag-off must write only main's cursor fields at the top level. The
      // per-session map is the experiment's sole storage, so a previous pin
      // survives untouched instead of being duplicated into the cursor body.
      const history = curated(20);
      const previousPin = {
        epoch: 3,
        windowStartCurated: 5,
        coveredCurated: 9,
        windowHeadHash: hashCuratedEntry(history[5]),
        windowEpochId: 'token:0',
        updatedAt: new Date(0).toISOString(),
      };
      await seedCursor({
        sessionId: 'session-1',
        processedOffset: 0,
        updatedAt: new Date(0).toISOString(),
        windows: { 'session-1': previousPin },
      });
      delete process.env[EXTRACT_STABLE_WINDOW_ENV];

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => history,
        extractWindowEpochId: 'token:0',
      });

      const cursor = await readCursor();
      expect(cursor['windows']).toEqual({ 'session-1': previousPin });
      expectNoTopLevelWindowFields(cursor);
      expect(cursor['processedOffset']).toBe(4);
    });

    it('pins the window on the shared project cursor before the fork', async () => {
      // Regression: the pre-fork write used the project root instead of the
      // memory root, so an aborted run pinned nothing on the real cursor and
      // dropped an orphan cursor one directory above the project.
      const history = curated(60);
      vi.mocked(runAutoMemoryExtractionByAgent).mockRejectedValueOnce(
        new Error('aborted before the model answered'),
      );

      await expect(
        runAutoMemoryExtract({
          projectRoot,
          sessionId: 'session-1',
          config: mockConfig,
          history: rawHistory(2),
          getCuratedHistory: () => history,
          extractWindowEpochId: 'token:0',
        }),
      ).rejects.toThrow('aborted before the model answered');

      const sessionPin = {
        epoch: 1,
        windowStartCurated: 20,
        coveredCurated: 20,
        windowHeadHash: hashCuratedEntry(history[20]),
        windowEpochId: 'token:0',
      };
      const pinned = await readCursor();
      expect(pinned).toMatchObject({
        windows: { 'session-1': sessionPin },
      });
      expectNoTopLevelWindowFields(pinned);
      await expect(
        fs.access(
          path.join(
            path.dirname(projectRoot),
            AUTO_MEMORY_EXTRACT_CURSOR_FILENAME,
          ),
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('keeps a separate window pin for each of two live sessions', async () => {
      const sessionOne = curated(60, 'one');
      const sessionTwo = curated(60, 'two');
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(2),
        getCuratedHistory: () => sessionOne,
        extractWindowEpochId: 'token:0',
      });

      const secondConfig = {
        getSessionId: vi.fn().mockReturnValue('session-2'),
        getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      } as unknown as Config;
      vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-2');
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-2',
        config: secondConfig,
        history: rawHistory(2),
        getCuratedHistory: () => sessionTwo,
        extractWindowEpochId: 'token:0',
      });

      // Both pins coexist in the shared per-session map: session 2's run left
      // session 1's entry alone.
      expect((await readCursor())['windows']).toMatchObject({
        'session-1': {
          epoch: 1,
          windowStartCurated: 20,
          coveredCurated: sessionOne.length,
        },
        'session-2': {
          epoch: 1,
          windowStartCurated: 20,
          coveredCurated: sessionTwo.length,
        },
      });

      // Session 1 runs again from its own pin instead of rebasing onto the
      // tail session 2's write left in the shared map.
      vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-1');
      const grown = [...sessionOne, ...curated(2, 'grown')];
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: rawHistory(4),
        getCuratedHistory: () => grown,
        extractWindowEpochId: 'token:0',
      });

      const calls = vi.mocked(runAutoMemoryExtractionByAgent).mock.calls;
      expect(calls[2]?.[5]).toMatchObject({ windowStart: 20 });
      const cursor = await readCursor();
      expect(cursor['windows']).toMatchObject({
        'session-1': {
          epoch: 1,
          windowStartCurated: 20,
          coveredCurated: grown.length,
        },
        'session-2': {
          epoch: 1,
          windowStartCurated: 20,
          coveredCurated: sessionTwo.length,
        },
      });
      expect(cursor['sessionId']).toBe('session-1');
      expect(cursor['windows']).toMatchObject({
        'session-1': { windowStartCurated: 20 },
      });
      expectNoTopLevelWindowFields(cursor);
    });
  });
});
