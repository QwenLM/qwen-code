/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  analyzeDreamCompaction,
  DREAM_OVERSIZED_HARD_BODY_CHARS,
} from './dream-compaction.js';
import { MemoryManager } from './manager.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import {
  ensureAutoMemoryScaffold,
  ensureUserAutoMemoryScaffold,
} from './store.js';

vi.mock('./dream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dream.js')>();
  return {
    ...actual,
    runManagedAutoMemoryDream: vi.fn(),
  };
});

vi.mock('./user-dream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./user-dream.js')>();
  return {
    ...actual,
    runManagedUserAutoMemoryDream: vi.fn(),
  };
});

import { runManagedAutoMemoryDream } from './dream.js';
import {
  recordUserAutoMemoryMutation,
  runManagedUserAutoMemoryDream,
} from './user-dream.js';

function makeTopic(name: string, body: string): string {
  return [
    '---',
    'type: project',
    `name: ${name}`,
    `description: ${name}`,
    'category: common_pitfall',
    'keywords:',
    `  - ${name.toLowerCase()}`,
    `  - ${name.toLowerCase()} details`,
    'usage_scenarios:',
    `  - Applying ${name}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function makeMockConfig(overrides: Partial<Config> = {}): Config {
  return {
    getManagedAutoDreamEnabled: vi.fn().mockReturnValue(true),
    getManagedAutoMemoryEnabled: vi.fn().mockReturnValue(true),
    getStructuredMemoryRecallEnabled: vi.fn().mockReturnValue(true),
    getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getProjectRoot: vi.fn().mockReturnValue('/tmp'),
    ...overrides,
  } as unknown as Config;
}

describe('MemoryManager Dream compaction scheduling, cooldowns, and retry limits', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'manager-dream-compact-'),
    );
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await ensureAutoMemoryScaffold(projectRoot);
    vi.mocked(runManagedAutoMemoryDream).mockReset();
    vi.mocked(runManagedUserAutoMemoryDream).mockReset();
  });

  afterEach(async () => {
    if (originalMemoryBase === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('schedules auto-dream on oversized bodies with fewer than minSessions, then suppresses unchanged re-triggers', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const oversizedFile = path.join(memoryRoot, 'project', 'verbose.md');
    await fs.mkdir(path.dirname(oversizedFile), { recursive: true });
    await fs.writeFile(
      oversizedFile,
      makeTopic('Verbose', 'x'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 200)),
    );
    const plan = await analyzeDreamCompaction(memoryRoot, 'project');

    vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
      touchedTopics: [],
      createdEntries: 0,
      updatedEntries: 0,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      libraryFingerprint: plan.fingerprint,
      compactionReport: {
        before: plan.metrics,
        after: plan.metrics,
        shortenedEntries: 0,
        mergedEntries: 0,
        archivedEntries: 0,
        deferredEntries: 1,
      },
    });

    const manager = new MemoryManager(async () => ['sess-1']);
    const config = makeMockConfig();
    const t0 = new Date('2026-12-18T00:00:00.000Z');

    // First run triggers on oversized_bodies despite only 1 session (< default 5).
    const first = await manager.scheduleDream({
      projectRoot,
      sessionId: 'sess-1',
      config,
      now: t0,
    });
    expect(first.status).toBe('scheduled');
    await first.promise;
    expect(runManagedAutoMemoryDream).toHaveBeenCalledWith(
      projectRoot,
      t0,
      config,
      expect.any(AbortSignal),
      expect.objectContaining({ compactionDriven: true }),
    );

    // Respects min_hours cooldown even in a new session.
    const duringCooldown = await manager.scheduleDream({
      projectRoot,
      sessionId: 'sess-2',
      config,
      now: new Date('2026-12-18T02:00:00.000Z'),
    });
    expect(duringCooldown).toEqual({
      status: 'skipped',
      skippedReason: 'min_hours',
    });

    // After 24h cooldown, unchanged oversized file does NOT re-trigger.
    const afterCooldownUnchanged = await manager.scheduleDream({
      projectRoot,
      sessionId: 'sess-3',
      config,
      now: new Date('2026-12-20T00:00:00.000Z'),
    });
    expect(afterCooldownUnchanged).toEqual({
      status: 'skipped',
      skippedReason: 'min_sessions',
    });

    // Once the oversized file actually changes, compaction pressure re-triggers.
    await fs.writeFile(
      oversizedFile,
      makeTopic('Verbose', 'y'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 400)),
    );
    const afterChange = await manager.scheduleDream({
      projectRoot,
      sessionId: 'sess-4',
      config,
      now: new Date('2026-12-20T01:00:00.000Z'),
    });
    expect(afterChange.status).toBe('scheduled');
    await afterChange.promise;
  });

  it('enforces failure backoff and retry limit for repeated Project Dream failures', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'verbose.md'),
      makeTopic('Verbose', 'z'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 100)),
    );
    vi.mocked(runManagedAutoMemoryDream).mockRejectedValue(
      new Error('model error'),
    );

    const manager = new MemoryManager(async () => ['s1']);
    const config = makeMockConfig();

    // Failure 1
    const attempt1 = await manager.scheduleDream({
      projectRoot,
      sessionId: 's1',
      config,
      now: new Date('2026-12-18T00:00:00.000Z'),
    });
    expect(attempt1.status).toBe('scheduled');
    await attempt1.promise;

    // Immediate retry within 1h is skipped with failure_backoff.
    const backedOff = await manager.scheduleDream({
      projectRoot,
      sessionId: 's2',
      config,
      now: new Date('2026-12-18T00:30:00.000Z'),
    });
    expect(backedOff).toEqual({
      status: 'skipped',
      skippedReason: 'failure_backoff',
    });

    // Failure 2 and Failure 3 (each >1h apart)
    const attempt2 = await manager.scheduleDream({
      projectRoot,
      sessionId: 's3',
      config,
      now: new Date('2026-12-18T02:00:00.000Z'),
    });
    expect(attempt2.status).toBe('scheduled');
    await attempt2.promise;

    const attempt3 = await manager.scheduleDream({
      projectRoot,
      sessionId: 's4',
      config,
      now: new Date('2026-12-18T04:00:00.000Z'),
    });
    expect(attempt3.status).toBe('scheduled');
    await attempt3.promise;

    // Attempt 4 on unchanged library hits retry_limit even after backoff expires.
    const capped = await manager.scheduleDream({
      projectRoot,
      sessionId: 's5',
      config,
      now: new Date('2026-12-18T08:00:00.000Z'),
    });
    expect(capped).toEqual({
      status: 'skipped',
      skippedReason: 'retry_limit',
    });
    expect(runManagedAutoMemoryDream).toHaveBeenCalledTimes(3);
  });

  it('restarts the Project Dream retry budget when the failed library changes', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    const verboseFile = path.join(memoryRoot, 'project', 'verbose.md');
    await fs.writeFile(
      verboseFile,
      makeTopic('Verbose', 'z'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 100)),
    );
    vi.mocked(runManagedAutoMemoryDream).mockRejectedValue(
      new Error('model error'),
    );

    const manager = new MemoryManager(async () => ['s1']);
    const config = makeMockConfig();
    // 2h apart: past the 1h failure backoff and the 10min session-scan throttle.
    const attemptAt = (hour: number) =>
      manager.scheduleDream({
        projectRoot,
        sessionId: `s-${hour}`,
        config,
        now: new Date(Date.UTC(2026, 11, 18, hour, 0, 0)),
      });

    for (const hour of [0, 2, 4]) {
      const attempt = await attemptAt(hour);
      expect(attempt.status).toBe('scheduled');
      await attempt.promise;
    }
    expect(await attemptAt(6)).toEqual({
      status: 'skipped',
      skippedReason: 'retry_limit',
    });

    // A different library is a fresh failure streak, so it gets the full three
    // attempts rather than inheriting the capped count and one last try.
    await fs.writeFile(
      verboseFile,
      makeTopic('Verbose', 'y'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 400)),
    );
    for (const hour of [8, 10, 12]) {
      const attempt = await attemptAt(hour);
      expect(attempt.status).toBe('scheduled');
      await attempt.promise;
    }
    expect(await attemptAt(14)).toEqual({
      status: 'skipped',
      skippedReason: 'retry_limit',
    });
    expect(runManagedAutoMemoryDream).toHaveBeenCalledTimes(6);
  });

  it('keeps scheduling a transcript-driven Project Dream after the retry cap', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'verbose.md'),
      makeTopic('Verbose', 'z'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 100)),
    );
    vi.mocked(runManagedAutoMemoryDream).mockRejectedValue(
      new Error('model error'),
    );

    const scannedSessions = ['s1'];
    const manager = new MemoryManager(async () => scannedSessions);
    const config = makeMockConfig();
    const attemptAt = (hour: number) =>
      manager.scheduleDream({
        projectRoot,
        sessionId: `s-${hour}`,
        config,
        now: new Date(Date.UTC(2026, 11, 18, hour, 0, 0)),
      });

    for (const hour of [0, 2, 4]) {
      const attempt = await attemptAt(hour);
      expect(attempt.status).toBe('scheduled');
      await attempt.promise;
    }
    expect(await attemptAt(6)).toEqual({
      status: 'skipped',
      skippedReason: 'retry_limit',
    });

    // Newly eligible sessions are ordinary consolidation input: a cap raised
    // on an unchanged library must not keep blocking them.
    scannedSessions.push('s2', 's3', 's4', 's5');
    const transcriptDriven = await attemptAt(8);
    expect(transcriptDriven.status).toBe('scheduled');
    await transcriptDriven.promise;
    expect(
      vi.mocked(runManagedAutoMemoryDream).mock.lastCall?.[4]?.compactionDriven,
    ).toBeUndefined();
  });

  it('triggers User Dream on oversized files and respects retry limit', async () => {
    await ensureUserAutoMemoryScaffold();
    const userRoot = getUserAutoMemoryRoot();
    await fs.mkdir(path.join(userRoot, 'user'), { recursive: true });
    await fs.writeFile(
      path.join(userRoot, 'user', 'long-prefs.md'),
      makeTopic(
        'Long Prefs',
        'u'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 150),
      ),
    );

    const state = await recordUserAutoMemoryMutation(
      new Date('2026-12-18T00:00:00.000Z'),
    );
    expect(state.metadata.pendingReason).toBeUndefined();
    expect(state.metadata.compactionReason).toBe('oversized_bodies');

    vi.mocked(runManagedUserAutoMemoryDream).mockRejectedValue(
      new Error('user dream error'),
    );
    const manager = new MemoryManager();
    const config = makeMockConfig();

    for (let i = 0; i < 3; i++) {
      const attempt = await manager.scheduleUserDream({
        projectRoot,
        config,
        now: new Date(Date.UTC(2026, 11, 18, i * 2, 0, 0)),
      });
      expect(attempt.status).toBe('scheduled');
      await attempt.promise;
    }

    const capped = await manager.scheduleUserDream({
      projectRoot,
      config,
      now: new Date('2026-12-18T12:00:00.000Z'),
    });
    expect(capped).toEqual({
      status: 'skipped',
      skippedReason: 'retry_limit',
    });
  });

  it('restarts the User Dream retry budget when the failed library changes', async () => {
    await ensureUserAutoMemoryScaffold();
    const userRoot = getUserAutoMemoryRoot();
    await fs.mkdir(path.join(userRoot, 'user'), { recursive: true });
    const longPrefsFile = path.join(userRoot, 'user', 'long-prefs.md');
    await fs.writeFile(
      longPrefsFile,
      makeTopic(
        'Long Prefs',
        'u'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 150),
      ),
    );

    const state = await recordUserAutoMemoryMutation(
      new Date('2026-12-18T00:00:00.000Z'),
    );
    expect(state.metadata.pendingReason).toBeUndefined();
    expect(state.metadata.compactionReason).toBe('oversized_bodies');

    vi.mocked(runManagedUserAutoMemoryDream).mockRejectedValue(
      new Error('user dream error'),
    );
    const manager = new MemoryManager();
    const config = makeMockConfig();
    const attemptAt = (hour: number) =>
      manager.scheduleUserDream({
        projectRoot,
        config,
        now: new Date(Date.UTC(2026, 11, 18, hour, 0, 0)),
      });

    for (const hour of [0, 2, 4]) {
      const attempt = await attemptAt(hour);
      expect(attempt.status).toBe('scheduled');
      await attempt.promise;
    }
    expect(await attemptAt(6)).toEqual({
      status: 'skipped',
      skippedReason: 'retry_limit',
    });

    // A different library is a fresh failure streak, so it gets the full three
    // attempts rather than inheriting the capped count and one last try.
    await fs.writeFile(
      longPrefsFile,
      makeTopic(
        'Long Prefs',
        't'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 250),
      ),
    );
    for (const hour of [8, 10, 12]) {
      const attempt = await attemptAt(hour);
      expect(attempt.status).toBe('scheduled');
      await attempt.promise;
    }
    expect(await attemptAt(14)).toEqual({
      status: 'skipped',
      skippedReason: 'retry_limit',
    });
    expect(runManagedUserAutoMemoryDream).toHaveBeenCalledTimes(6);
  });
});
