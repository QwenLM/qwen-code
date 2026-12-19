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
  clearAutoMemoryRootCache,
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
} from './paths.js';
import { runManagedAutoMemoryDream, snapshotDreamFiles } from './dream.js';
import { prepareDreamBaseline } from './dream-baseline.js';
import {
  DREAM_OVERSIZED_HARD_BODY_CHARS,
  evaluateDreamCompactionPressure,
} from './dream-compaction.js';
import { Storage } from '../config/storage.js';
import { DREAM_OPERATIONS_FILENAME } from './dream-operations.js';
import { readProjectMemoryMetadata } from './project-commit.js';
import * as memoryScan from './scan.js';
import { ensureAutoMemoryScaffold } from './store.js';

vi.mock('./dreamAgentPlanner.js', () => ({
  planManagedAutoMemoryDreamByAgent: vi.fn(),
}));

import { planManagedAutoMemoryDreamByAgent } from './dreamAgentPlanner.js';

function structuredDoc(params: {
  type: 'project' | 'feedback';
  name: string;
  description: string;
  body: string;
}): string {
  return [
    '---',
    `type: ${params.type}`,
    `name: ${params.name}`,
    `description: ${params.description}`,
    'category: common_pitfall',
    'keywords:',
    `  - ${params.name.toLowerCase()}`,
    `  - ${params.name.toLowerCase()} guidance`,
    'usage_scenarios:',
    `  - When working on ${params.name}`,
    '---',
    '',
    params.body,
    '',
  ].join('\n');
}

describe('Dream compaction acceptance and recoverability', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;
  let mockConfig: Config;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dream-compaction-e2e-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await ensureAutoMemoryScaffold(projectRoot);
    mockConfig = {
      getStructuredMemoryRecallEnabled: vi.fn().mockReturnValue(true),
      getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
    } as unknown as Config;
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockReset();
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

  it('compacts verbose troubleshooting notes, merges duplicates with archive, preserves conflicts and pinned rules, and reports accurate aggregate counts', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const verboseFile = path.join(
      memoryRoot,
      'project',
      'build-troubleshoot.md',
    );
    const duplicateA = path.join(memoryRoot, 'project', 'cache-canonical.md');
    const duplicateB = path.join(memoryRoot, 'project', 'cache-duplicate.md');
    const conflictFile = path.join(
      memoryRoot,
      'project',
      'timeout-conflict.md',
    );
    const pinnedFile = path.join(memoryRoot, 'pinned', 'never-touch.md');

    await fs.mkdir(path.dirname(verboseFile), { recursive: true });
    await fs.mkdir(path.dirname(pinnedFile), { recursive: true });

    const repeatedLog = 'Attempted rebuild with verbose trace output.\n'.repeat(
      70,
    );
    expect(repeatedLog.length).toBeGreaterThan(DREAM_OVERSIZED_HARD_BODY_CHARS);

    const pinnedContent = structuredDoc({
      type: 'feedback',
      name: 'Pinned Release Rule',
      description: 'Never force-push release branches',
      body: 'Always require two approvals before tagging releases.',
    });
    const conflictContent = structuredDoc({
      type: 'project',
      name: 'Timeout Conflict',
      description: 'Unresolved staging vs prod timeout discrepancy',
      body: 'Staging reports 30s timeout while prod docs say 60s; awaiting verification.',
    });

    await fs.writeFile(
      verboseFile,
      structuredDoc({
        type: 'project',
        name: 'Build Troubleshooting',
        description: 'Long troubleshooting log for incremental builds',
        body: `${repeatedLog}\nConclusion: run clean build after lockfile change. Exception: skip clean on hotfix branch.`,
      }),
    );
    await fs.writeFile(
      duplicateA,
      structuredDoc({
        type: 'project',
        name: 'Cache Policy',
        description: 'Build cache invalidation policy',
        body: 'Invalidate cache when schema version bumps.',
      }),
    );
    await fs.writeFile(
      duplicateB,
      structuredDoc({
        type: 'project',
        name: 'Cache Policy Duplicate',
        description: 'Duplicate note about cache invalidation',
        body: 'Clear cache whenever schema version changes.',
      }),
    );
    await fs.writeFile(conflictFile, conflictContent);
    await fs.writeFile(pinnedFile, pinnedContent);

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async (_cfg, _root, _sig, opts) => {
        // Verify Dream planner received prioritized oversized candidate first.
        expect(opts?.compactionPlan?.candidates[0]?.relativePath).toBe(
          'project/build-troubleshoot.md',
        );
        expect(
          opts?.compactionPlan?.candidates.some((c) =>
            c.relativePath.startsWith('pinned/'),
          ),
        ).toBe(false);

        await fs.writeFile(
          verboseFile,
          structuredDoc({
            type: 'project',
            name: 'Build Troubleshooting',
            description: 'Clean build after lockfile change (except hotfix)',
            body: 'Conclusion: run clean build after lockfile change. Exception: skip clean on hotfix branch.',
          }),
        );
        await fs.writeFile(
          path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
          JSON.stringify({
            version: 1,
            delete: [],
            archive: ['project/cache-duplicate.md'],
            operations: [
              {
                type: 'dedupe',
                sources: ['project/cache-duplicate.md'],
                target: 'project/cache-canonical.md',
              },
            ],
          }),
        );
        return {
          status: 'completed',
          finalText: 'Should not leak secret-file-name.md in systemMessage',
          filesTouched: [verboseFile],
        };
      },
    );

    const run1 = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-12-18T10:00:00.000Z'),
      mockConfig,
      undefined,
      { trigger: 'manual', recordMetadata: true, sessionId: 'sess-1' },
    );

    expect(run1.compactionReport).toBeDefined();
    const report = run1.compactionReport!;
    expect(report.before.activeTopics).toBe(5);
    expect(report.after.activeTopics).toBe(4);
    expect(report.after.totalBodyChars).toBeLessThan(
      report.before.totalBodyChars,
    );
    expect(report.shortenedEntries).toBe(1);
    expect(report.mergedEntries).toBe(1);
    expect(report.archivedEntries).toBe(1);
    expect(report.deferredEntries).toBe(0);

    // Summary matches actual rebuilt index and exposes zero file names or memory text.
    const rebuiltIndex = await fs.readFile(
      getAutoMemoryIndexPath(projectRoot),
      'utf-8',
    );
    expect(report.after.indexChars).toBe(rebuiltIndex.length);
    expect(run1.systemMessage).toContain(
      `topics 5->4, body ${report.before.totalBodyChars}->${report.after.totalBodyChars} chars, index ${report.before.indexChars}->${report.after.indexChars} chars, omitted 0->0 (shortened 1, merged 1, archived 1, deferred 0).`,
    );
    expect(run1.systemMessage).not.toContain('build-troubleshoot');
    expect(run1.systemMessage).not.toContain('cache-duplicate');
    expect(run1.systemMessage).not.toContain('secret-file-name');

    // Verify exception, unresolved conflict, pinned rule, and archive recovery.
    await expect(fs.readFile(verboseFile, 'utf-8')).resolves.toContain(
      'Exception: skip clean on hotfix branch.',
    );
    await expect(fs.readFile(conflictFile, 'utf-8')).resolves.toBe(
      conflictContent,
    );
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(pinnedContent);
    await expect(fs.stat(duplicateB)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.readFile(
        path.join(memoryRoot, 'archive', 'project', 'cache-duplicate.md'),
        'utf-8',
      ),
    ).resolves.toContain('Clear cache whenever schema version changes.');

    const metadata = await readProjectMemoryMetadata(projectRoot);
    expect(metadata.lastDreamLibraryFingerprint).toBe(run1.libraryFingerprint);
    expect(metadata.lastDreamActiveTopicCount).toBe(4);

    // Second run with unchanged inputs avoids needless rewrites.
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async (_cfg, _root, _sig, opts) => {
        expect(opts?.compactionPlan?.candidates).toEqual([]);
        expect(
          evaluateDreamCompactionPressure(opts!.compactionPlan!, metadata),
        ).toBeUndefined();
        return {
          status: 'completed',
          filesTouched: [],
        };
      },
    );

    const run2 = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-12-18T11:00:00.000Z'),
      mockConfig,
      undefined,
      { trigger: 'manual', recordMetadata: true, sessionId: 'sess-2' },
    );
    expect(run2.compactionReport?.shortenedEntries).toBe(0);
    expect(run2.compactionReport?.mergedEntries).toBe(0);
    expect(run2.compactionReport?.archivedEntries).toBe(0);
    expect(run2.libraryFingerprint).toBe(run1.libraryFingerprint);
  });

  it('restores the original file when a Dream rewrite produces invalid frontmatter', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const targetFile = path.join(memoryRoot, 'project', 'decision.md');
    await fs.mkdir(path.dirname(targetFile), { recursive: true });
    const original = structuredDoc({
      type: 'project',
      name: 'Original Decision',
      description: 'Keep this original file intact',
      body: 'Original durable fact.',
    });
    await fs.writeFile(targetFile, original);

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.writeFile(targetFile, 'corrupted non-frontmatter content');
        return {
          status: 'completed',
          filesTouched: [targetFile],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-18T10:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');

    await expect(fs.readFile(targetFile, 'utf-8')).resolves.toBe(original);
  });

  it('restores the original file when the Dream agent throws after corrupting a file', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const targetFile = path.join(memoryRoot, 'project', 'midrun.md');
    await fs.mkdir(path.dirname(targetFile), { recursive: true });
    const original = structuredDoc({
      type: 'project',
      name: 'Midrun Decision',
      description: 'Must survive agent failure',
      body: 'Safe before failure.',
    });
    await fs.writeFile(targetFile, original);

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.writeFile(targetFile, 'broken partial write');
        throw new Error('agent timed out');
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-18T10:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('agent timed out');

    await expect(fs.readFile(targetFile, 'utf-8')).resolves.toBe(original);
  });

  it('rejects and restores any attempt to modify a pinned file', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const pinnedFile = path.join(memoryRoot, 'pinned', 'rule.md');
    await fs.mkdir(path.dirname(pinnedFile), { recursive: true });
    const original = structuredDoc({
      type: 'feedback',
      name: 'Pinned Rule',
      description: 'Read-only rule',
      body: 'Original pinned content.',
    });
    await fs.writeFile(pinnedFile, original);

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.writeFile(
          pinnedFile,
          structuredDoc({
            type: 'feedback',
            name: 'Pinned Rule',
            description: 'Tampered rule',
            body: 'Tampered content.',
          }),
        );
        return {
          status: 'completed',
          filesTouched: [pinnedFile],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-18T10:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('protected memory');

    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(original);
  });

  it('rejects and restores a pinned file the run removed without reporting it', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const pinnedFile = path.join(memoryRoot, 'pinned', 'rule.md');
    await fs.mkdir(path.dirname(pinnedFile), { recursive: true });
    const original = structuredDoc({
      type: 'feedback',
      name: 'Pinned Rule',
      description: 'Read-only rule',
      body: 'Original pinned content.',
    });
    await fs.writeFile(pinnedFile, original);

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        // The agent holds a shell, so an unreported `rm` leaves no written
        // path for the reported-write filter to attribute.
        await fs.unlink(pinnedFile);
        return {
          status: 'completed',
          filesTouched: [],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-18T10:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('delete protected memory');

    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(original);
  });

  it.each(['parent', 'root'])(
    'restores a pinned file after removal of its %s directory',
    async (removed) => {
      const memoryRoot = getAutoMemoryRoot(projectRoot);
      const pinnedFile = path.join(memoryRoot, 'pinned', 'rule.md');
      await fs.mkdir(path.dirname(pinnedFile), { recursive: true });
      const original = structuredDoc({
        type: 'feedback',
        name: 'Pinned Rule',
        description: 'Read-only rule',
        body: 'Original pinned content.',
      });
      await fs.writeFile(pinnedFile, original);

      vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
        async () => {
          await fs.rm(
            removed === 'root' ? memoryRoot : path.dirname(pinnedFile),
            { recursive: true },
          );
          return {
            status: 'completed',
            filesTouched: [],
          };
        },
      );

      await expect(
        runManagedAutoMemoryDream(
          projectRoot,
          new Date('2026-12-18T10:00:00.000Z'),
          mockConfig,
        ),
      ).rejects.toThrow('delete protected memory');

      await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(original);
    },
  );

  it('reports unavailable metrics instead of a fabricated empty library when the post-run scan fails', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const topicFile = path.join(memoryRoot, 'project', 'topic.md');
    await fs.mkdir(path.dirname(topicFile), { recursive: true });
    await fs.writeFile(
      topicFile,
      structuredDoc({
        type: 'project',
        name: 'Topic',
        description: 'A durable topic',
        body: 'Durable fact.',
      }),
    );

    // Only the post-run measurement may fail, so the run still gets a real
    // before plan and the failure cannot be blamed on the whole pipeline.
    let failScan = false;
    const scanDocuments = memoryScan.scanAutoMemoryIndexDocumentsFromRoot;
    const scanSpy = vi
      .spyOn(memoryScan, 'scanAutoMemoryIndexDocumentsFromRoot')
      .mockImplementation(async (...args) => {
        if (failScan) throw new Error('library scan unavailable');
        return scanDocuments(...args);
      });
    try {
      vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
        async () => {
          failScan = true;
          return { status: 'completed', filesTouched: [] };
        },
      );

      const run = await runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-18T12:00:00.000Z'),
        mockConfig,
        undefined,
        { trigger: 'manual', recordMetadata: true, sessionId: 'sess-scan' },
      );

      expect(run.compactionReport).toBeUndefined();
      expect(run.libraryFingerprint).toBeUndefined();
      expect(run.systemMessage).toBe(
        'Managed auto-memory dream (agent): compaction metrics unavailable.',
      );

      const metadata = await readProjectMemoryMetadata(projectRoot);
      expect(metadata.lastDreamLibraryFingerprint).toBeUndefined();
      expect(metadata.lastDreamActiveTopicCount).toBeUndefined();
      await expect(fs.readFile(topicFile, 'utf-8')).resolves.toContain(
        'Durable fact.',
      );
    } finally {
      scanSpy.mockRestore();
    }
  });

  it('reports unavailable metrics instead of fabricated zero before-counts when the pre-run scan fails', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const topicFile = path.join(memoryRoot, 'project', 'topic.md');
    await fs.mkdir(path.dirname(topicFile), { recursive: true });
    await fs.writeFile(
      topicFile,
      structuredDoc({
        type: 'project',
        name: 'Topic',
        description: 'A durable topic',
        body: 'Durable fact.',
      }),
    );

    // Only the pre-run measurement fails. A recovered post-run scan must not
    // turn the missing baseline into a fabricated zero-topic library.
    let failScan = true;
    const scanDocuments = memoryScan.scanAutoMemoryIndexDocumentsFromRoot;
    const scanSpy = vi
      .spyOn(memoryScan, 'scanAutoMemoryIndexDocumentsFromRoot')
      .mockImplementation(async (...args) => {
        if (failScan) throw new Error('library scan unavailable');
        return scanDocuments(...args);
      });
    try {
      vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
        async () => {
          failScan = false;
          return { status: 'completed', filesTouched: [] };
        },
      );

      const run = await runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-18T14:00:00.000Z'),
        mockConfig,
        undefined,
        { trigger: 'manual', recordMetadata: true, sessionId: 'sess-before' },
      );

      expect(run.compactionReport).toBeUndefined();
      expect(run.libraryFingerprint).toBeUndefined();
      expect(run.systemMessage).toBe(
        'Managed auto-memory dream (agent): compaction metrics unavailable.',
      );
    } finally {
      scanSpy.mockRestore();
    }
  });

  it('runs compaction-driven Dream even when the incremental baseline delta is empty', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const verboseFile = path.join(memoryRoot, 'project', 'verbose.md');
    await fs.mkdir(path.dirname(verboseFile), { recursive: true });
    await fs.writeFile(
      verboseFile,
      structuredDoc({
        type: 'project',
        name: 'Verbose Backlog',
        description: 'Pre-existing oversized topic',
        body: 'x'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 200),
      }),
    );

    const sessionId = '11111111-1111-1111-1111-111111111111';
    const chatDir = path.join(
      new Storage(projectRoot).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatDir, { recursive: true });
    await fs.writeFile(path.join(chatDir, `${sessionId}.jsonl`), '{}\n');

    // Seed dream-baseline.json so the current files and session produce an
    // empty incremental delta (simulating an upgraded legacy instance).
    const before = await snapshotDreamFiles(memoryRoot, 'project');
    const baseline = await prepareDreamBaseline(
      projectRoot,
      undefined,
      before,
      [sessionId],
    );
    await baseline?.commit(before, new Set());

    // Ordinary (non-compaction-driven) auto-dream still short-circuits on empty delta.
    const skipped = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-12-18T15:00:00.000Z'),
      mockConfig,
      undefined,
      { sessionIds: [sessionId] },
    );
    expect(skipped.systemMessage).toBe(
      'Project Dream skipped: no changed topics or transcripts.',
    );
    expect(planManagedAutoMemoryDreamByAgent).not.toHaveBeenCalled();

    // Compaction-driven auto-dream bypasses the empty-delta skip, omits the
    // empty delta from the prompt, compacts the backlog, and returns metrics.
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async (_cfg, _root, _sig, opts) => {
        expect(opts?.delta).toBeUndefined();
        expect(opts?.compactionPlan?.candidates[0]?.relativePath).toBe(
          'project/verbose.md',
        );
        await fs.writeFile(
          verboseFile,
          structuredDoc({
            type: 'project',
            name: 'Verbose Backlog',
            description: 'Compacted summary',
            body: 'Concise conclusion.',
          }),
        );
        return {
          status: 'completed',
          filesTouched: [verboseFile],
        };
      },
    );

    const compacted = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-12-18T16:00:00.000Z'),
      mockConfig,
      undefined,
      {
        sessionIds: [sessionId],
        compactionDriven: true,
        recordMetadata: true,
        sessionId,
      },
    );
    expect(planManagedAutoMemoryDreamByAgent).toHaveBeenCalledTimes(1);
    expect(compacted.compactionReport?.shortenedEntries).toBe(1);
    expect(compacted.libraryFingerprint).toBeDefined();
    const metadata = await readProjectMemoryMetadata(projectRoot);
    expect(metadata.lastDreamLibraryFingerprint).toBe(
      compacted.libraryFingerprint,
    );
  });
});
