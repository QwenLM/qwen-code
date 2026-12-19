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
import { runManagedAutoMemoryDream } from './dream.js';
import { DREAM_OVERSIZED_HARD_BODY_CHARS } from './dream-compaction.js';
import { DREAM_OPERATIONS_FILENAME } from './dream-operations.js';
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

describe('Dream compaction acceptance and rollback', () => {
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

  it('prioritizes verbose topics, deletes merged duplicates without creating archive/, preserves conflicts and pinned rules, and reports exact aggregate counts', async () => {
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
            delete: ['project/cache-duplicate.md'],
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
      new Date('2026-12-19T10:00:00.000Z'),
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
    expect(report.deletedEntries).toBe(1);
    expect(report.deferredEntries).toBe(0);

    const rebuiltIndex = await fs.readFile(
      getAutoMemoryIndexPath(projectRoot),
      'utf-8',
    );
    expect(report.after.indexChars).toBe(rebuiltIndex.length);
    expect(run1.systemMessage).toBe(
      `Managed auto-memory dream (agent): topics 5->4, body ${report.before.totalBodyChars}->${report.after.totalBodyChars} chars, index ${report.before.indexChars}->${report.after.indexChars} chars, omitted 0->0 (shortened 1, merged 1, deleted 1, deferred 0).`,
    );
    expect(run1.systemMessage).not.toContain('build-troubleshoot');
    expect(run1.systemMessage).not.toContain('secret-file-name');

    await expect(fs.readFile(verboseFile, 'utf-8')).resolves.toContain(
      'Exception: skip clean on hotfix branch.',
    );
    await expect(fs.readFile(conflictFile, 'utf-8')).resolves.toBe(
      conflictContent,
    );
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(pinnedContent);
    await expect(fs.stat(duplicateB)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.stat(path.join(memoryRoot, 'archive')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Second run with unchanged concise inputs has no priority candidates.
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async (_cfg, _root, _sig, opts) => {
        expect(opts?.compactionPlan?.candidates).toEqual([]);
        return {
          status: 'completed',
          filesTouched: [],
        };
      },
    );

    const run2 = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-12-19T11:00:00.000Z'),
      mockConfig,
      undefined,
      { trigger: 'manual', recordMetadata: true, sessionId: 'sess-2' },
    );
    expect(run2.compactionReport?.shortenedEntries).toBe(0);
    expect(run2.compactionReport?.mergedEntries).toBe(0);
    expect(run2.compactionReport?.deletedEntries).toBe(0);
  });

  it('restores the original file when a reported Dream rewrite produces invalid frontmatter', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const targetFile = path.join(memoryRoot, 'project', 'decision.md');
    const newInvalidFile = path.join(memoryRoot, 'project', 'broken-new.md');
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
        await fs.writeFile(newInvalidFile, 'broken newly created file');
        return {
          status: 'completed',
          filesTouched: [targetFile, newInvalidFile],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-19T10:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');

    await expect(fs.readFile(targetFile, 'utf-8')).resolves.toBe(original);
    await expect(fs.stat(newInvalidFile)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('leaves unattributed bytes untouched when the agent throws mid-run', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const targetFile = path.join(memoryRoot, 'project', 'decision.md');
    const newFile = path.join(memoryRoot, 'project', 'broken-new.md');
    await fs.mkdir(path.dirname(targetFile), { recursive: true });
    await fs.writeFile(
      targetFile,
      structuredDoc({
        type: 'project',
        name: 'Original Decision',
        description: 'Keep this original file intact',
        body: 'Original durable fact.',
      }),
    );

    // A thrown agent reports no write set, so nothing distinguishes its own
    // partial write from another task's concurrent edit. Leaving the bytes is
    // the recoverable direction: a later Dream repairs invalid documents,
    // while a reverted concurrent edit is lost for good.
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.writeFile(targetFile, 'broken partial write');
        await fs.writeFile(newFile, 'broken newly created file');
        throw new Error('agent timed out');
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-19T10:05:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('agent timed out');

    await expect(fs.readFile(targetFile, 'utf-8')).resolves.toBe(
      'broken partial write',
    );
    await expect(fs.readFile(newFile, 'utf-8')).resolves.toBe(
      'broken newly created file',
    );
  });

  it('rejects and restores any attempt to modify or delete a pinned file', async () => {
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
        return { status: 'completed', filesTouched: [pinnedFile] };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-19T10:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('protected memory');
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(original);

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.unlink(pinnedFile);
        return { status: 'completed', filesTouched: [] };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-19T10:05:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('delete protected memory');
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(original);
  });

  it('preserves a concurrent pinned edit and a newly created pinned file when another rewrite fails', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const pinnedDir = path.join(memoryRoot, 'pinned');
    const pinnedFile = path.join(pinnedDir, 'rule.md');
    await fs.mkdir(pinnedDir, { recursive: true });
    await fs.writeFile(
      pinnedFile,
      structuredDoc({
        type: 'feedback',
        name: 'Pinned Rule',
        description: 'Read-only rule',
        body: 'Original pinned content.',
      }),
    );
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

    const concurrentEdit = structuredDoc({
      type: 'feedback',
      name: 'Pinned Rule',
      description: 'Read-only rule',
      body: 'Edited by the user while Dream was running.',
    });
    const concurrentNewFile = path.join(pinnedDir, 'user-created.md');
    const concurrentNewContent = structuredDoc({
      type: 'feedback',
      name: 'User Created',
      description: 'Created while Dream was running',
      body: 'Created by the user, not by Dream.',
    });

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.writeFile(pinnedFile, concurrentEdit);
        await fs.writeFile(concurrentNewFile, concurrentNewContent);
        await fs.writeFile(topicFile, 'corrupted non-frontmatter content');
        return { status: 'completed', filesTouched: [topicFile] };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-19T10:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');

    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(
      concurrentEdit,
    );
    await expect(fs.readFile(concurrentNewFile, 'utf-8')).resolves.toBe(
      concurrentNewContent,
    );
  });

  it('preserves a concurrent writable-topic edit and creation while still rolling back the reported corruption', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const projectDir = path.join(memoryRoot, 'project');
    await fs.mkdir(projectDir, { recursive: true });
    const topicFile = path.join(projectDir, 'topic.md');
    await fs.writeFile(
      topicFile,
      structuredDoc({
        type: 'project',
        name: 'Topic',
        description: 'A durable topic',
        body: 'Durable fact.',
      }),
    );

    // Another task's half-saved work: valid before the run, invalid after it,
    // and absent from the agent's reported write set. Matching the failed
    // snapshot only proves the bytes are unchanged since it, not who wrote
    // them, so neither may be reverted nor unlinked.
    const concurrentEdit = '---\ntype: project\nname: Topic\n';
    const concurrentNewFile = path.join(projectDir, 'half-saved.md');
    const concurrentNewContent = 'another task is still writing this topic';
    const corruptedFile = path.join(projectDir, 'corrupted.md');

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.writeFile(topicFile, concurrentEdit);
        await fs.writeFile(concurrentNewFile, concurrentNewContent);
        await fs.writeFile(corruptedFile, 'corrupted non-frontmatter content');
        return { status: 'completed', filesTouched: [corruptedFile] };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-19T13:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');

    await expect(fs.readFile(topicFile, 'utf-8')).resolves.toBe(concurrentEdit);
    await expect(fs.readFile(concurrentNewFile, 'utf-8')).resolves.toBe(
      concurrentNewContent,
    );
    await expect(fs.readFile(corruptedFile, 'utf-8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('restores pinned files when Dream removes the whole pinned directory', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const pinnedDir = path.join(memoryRoot, 'pinned');
    const pinnedFile = path.join(pinnedDir, 'rule.md');
    await fs.mkdir(pinnedDir, { recursive: true });
    const original = structuredDoc({
      type: 'feedback',
      name: 'Pinned Rule',
      description: 'Read-only rule',
      body: 'Original pinned content.',
    });
    await fs.writeFile(pinnedFile, original);

    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementationOnce(
      async () => {
        await fs.rm(pinnedDir, { recursive: true, force: true });
        return { status: 'completed', filesTouched: [] };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-12-19T10:05:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('delete protected memory');
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(original);
  });

  it('reports unavailable metrics instead of fabricated zero counts when a scan fails', async () => {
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
        new Date('2026-12-19T12:00:00.000Z'),
        mockConfig,
        undefined,
        { trigger: 'manual', recordMetadata: true, sessionId: 'sess-scan' },
      );

      expect(run.compactionReport).toBeUndefined();
      expect(run.systemMessage).toBe(
        'Managed auto-memory dream (agent): compaction metrics unavailable.',
      );
    } finally {
      scanSpy.mockRestore();
    }
  });
});
