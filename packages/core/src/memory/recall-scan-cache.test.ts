/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { GeminiClient } from '../core/client.js';
import { MemoryManager } from './manager.js';
import {
  clearMemoryBootstrapCache,
  MIN_RACY_FILE_AGE_MS,
  timestampCoherenceSeparationMs,
} from './memory-bootstrap-cache.js';
import {
  commitMigratedMemoryMetadata,
  scanMemoryMetadataCorpusStatus,
  scanMemoryMetadataMigrationCandidates,
} from './metadata-migration.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  clearAutoMemoryRootCache,
  getAutoMemoryFilePath,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
} from './paths.js';
import { resolveRelevantAutoMemoryPromptForQuery } from './recall.js';
import * as recallScanCache from './recall-scan-cache.js';
import {
  BoundedAutoMemoryDocumentCache,
  clearAutoMemoryScanCaches,
  clearSharedAutoMemoryDocumentCache,
  CORPUS_STATUS_CACHE_MAX_ENTRIES,
  CORPUS_STATUS_CACHE_TTL_MS,
  createCooperativeYielder,
  getAutoMemoryScanCacheStats,
  getSharedAutoMemoryDocumentCache,
  listTrustedMemoryMarkdownFilesCached,
  lookupCachedCorpusStatus,
  MAX_WATCHED_DIRS_PER_ROOT,
  runWithConcurrency,
  storeCachedCorpusStatus,
} from './recall-scan-cache.js';
import { selectRelevantAutoMemoryDocumentsByModel } from './relevanceSelector.js';
import { ensureAutoMemoryScaffold } from './store.js';
import {
  scanAllAutoMemoryTopicDocuments,
  scanAutoMemorySnapshot,
  type AutoMemoryDocumentCacheEntry,
} from './structured-scan.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual };
});

vi.mock('./recall-scan-cache.js', { spy: true });

vi.mock('./relevanceSelector.js', () => ({
  selectRelevantAutoMemoryDocumentsByModel: vi.fn(),
}));

function legacyTopic(name: string, body = 'Body details.'): string {
  return [
    '---',
    'type: project',
    `name: ${name}`,
    `description: Notes about ${name}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function structuredTopic(name: string, body = 'Structured body.'): string {
  return [
    '---',
    `name: ${name}`,
    `description: Notes about ${name}`,
    'type: project',
    'category: project_introduction',
    'keywords:',
    '  - "recall"',
    '  - "cache"',
    'usage_scenarios:',
    '  - "Testing memory recall"',
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function ageTreeBack(targetPath: string, ageMs = 5_000): void {
  const past = new Date(Date.now() - ageMs);
  const walk = (current: string): void => {
    const stat = fsSync.lstatSync(current);
    if (stat.isDirectory()) {
      for (const entry of fsSync.readdirSync(current)) {
        walk(path.join(current, entry));
      }
    }
    if (!stat.isSymbolicLink()) {
      fsSync.utimesSync(current, past, past);
    }
  };
  walk(targetPath);
}

function maxRequiredSettleMs(targetPath: string): number {
  let maxWait = MIN_RACY_FILE_AGE_MS + 30;
  const nowMs = Date.now();
  const walk = (current: string): void => {
    const stat = fsSync.lstatSync(current, { bigint: true });
    const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
    const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
    const cWait =
      ctimeMs + timestampCoherenceSeparationMs(stat.ctimeNs) + 20 - nowMs;
    const mWait =
      mtimeMs + timestampCoherenceSeparationMs(stat.mtimeNs) + 20 - nowMs;
    if (cWait > maxWait) maxWait = cWait;
    if (mWait > maxWait) maxWait = mWait;
    if (stat.isDirectory()) {
      for (const entry of fsSync.readdirSync(current)) {
        walk(path.join(current, entry));
      }
    }
  };
  walk(targetPath);
  return maxWait;
}

async function ageTreeBackAndSettle(targetPath: string): Promise<void> {
  ageTreeBack(targetPath);
  const waitMs = maxRequiredSettleMs(targetPath);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}

function createRecallConfig(
  projectRoot: string,
  mode: 'legacy' | 'structured' = 'legacy',
  memoryManager?: MemoryManager,
): Config {
  const manager = memoryManager ?? new MemoryManager();
  return {
    getProjectRoot: () => projectRoot,
    getSessionId: () => 'test-session',
    getModel: () => 'qwen3-coder-plus',
    isTrustedFolder: () => true,
    isManagedMemoryAvailable: () => true,
    getManagedAutoMemoryEnabled: () => true,
    getMemoryRecallMode: () => mode,
    getTeamMemoryEnabled: () => false,
    getProjectMemoryOwner: () => undefined,
    getMemoryManager: () => manager,
    getDebugMode: () => false,
  } as unknown as Config;
}

describe('auto-memory recall scan cache & optimizations', () => {
  let tempDir: string;
  let projectRoot: string;
  let prevMemoryBaseDir: string | undefined;
  let prevMemoryLocal: string | undefined;

  beforeEach(async () => {
    prevMemoryBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    prevMemoryLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recall-scan-cache-'));
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(
      tempDir,
      'memory-base',
    );
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    clearAutoMemoryRootCache();
    clearMemoryBootstrapCache();
    clearAutoMemoryScanCaches();

    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(projectRoot);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearAutoMemoryScanCaches();
    clearMemoryBootstrapCache();
    if (prevMemoryBaseDir === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = prevMemoryBaseDir;
    }
    if (prevMemoryLocal === undefined) {
      delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    } else {
      process.env['QWEN_CODE_MEMORY_LOCAL'] = prevMemoryLocal;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  describe('1. shared bounded recallDocumentCache', () => {
    it('shares parsed recall documents across distinct MemoryManager instances without re-reading disk', async () => {
      const topicPath = getAutoMemoryFilePath(
        projectRoot,
        'project/shared-note.md',
      );
      await fs.mkdir(path.dirname(topicPath), { recursive: true });
      await fs.writeFile(
        topicPath,
        legacyTopic('Shared Note', 'Unique shared marker.'),
        'utf-8',
      );
      await ageTreeBackAndSettle(tempDir);

      const managerA = new MemoryManager();
      const managerB = new MemoryManager();
      const configA = createRecallConfig(projectRoot, 'legacy', managerA);
      const configB = createRecallConfig(projectRoot, 'legacy', managerB);

      const readFileSpy = vi.spyOn(fs, 'readFile');

      await managerA.recall(projectRoot, 'shared marker', { config: configA });
      expect(readFileSpy).toHaveBeenCalledTimes(1);
      expect(getAutoMemoryScanCacheStats().sharedDocuments).toBe(1);

      // Session reset on managerA must not evict process-shared document cache.
      managerA.resetMemoryBodyStateForSession();

      readFileSpy.mockClear();
      const secondFast = vi.fn();
      await managerB.recall(projectRoot, 'shared marker', {
        config: configB,
        onFastResult: secondFast,
      });
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(secondFast.mock.calls[0]?.[0].selectedDocs).toHaveLength(1);
      expect(secondFast.mock.calls[0]?.[0].selectedDocs[0]?.title).toBe(
        'Shared Note',
      );

      // Explicit test reset clears the shared cache and forces a disk read.
      clearSharedAutoMemoryDocumentCache();
      expect(getAutoMemoryScanCacheStats().sharedDocuments).toBe(0);
      await managerB.recall(projectRoot, 'shared marker', { config: configB });
      expect(readFileSpy).toHaveBeenCalledTimes(1);
    });

    it('evicts the least recently used entries when BoundedAutoMemoryDocumentCache exceeds capacity', () => {
      const cache = new BoundedAutoMemoryDocumentCache(2);
      const entry = (ino: number): AutoMemoryDocumentCacheEntry => ({
        mtimeMs: ino,
        ctimeMs: ino,
        size: 10,
        ino,
        dev: 1,
        document: null,
      });

      cache.set('k1', entry(1));
      cache.set('k2', entry(2));
      // Touch k1 so k2 becomes least recently used.
      expect(cache.get('k1')?.ino).toBe(1);
      cache.set('k3', entry(3));

      expect(cache.size).toBe(2);
      expect(cache.has('k1')).toBe(true);
      expect(cache.has('k2')).toBe(false);
      expect(cache.has('k3')).toBe(true);
    });

    it('invalidates shared cache entries on same-length in-place edit even when mtime is backdated', async () => {
      const topicPath = getAutoMemoryFilePath(projectRoot, 'project/edit.md');
      await fs.mkdir(path.dirname(topicPath), { recursive: true });
      const v1 = legacyTopic('Alpha Title', 'first body');
      const v2 = v1.replace('Alpha Title', 'Bravo Title');
      await fs.writeFile(topicPath, v1, 'utf-8');
      await ageTreeBackAndSettle(tempDir);
      const cachedMtime = (await fs.stat(topicPath)).mtime;

      const shared = getSharedAutoMemoryDocumentCache();
      const first = await scanAllAutoMemoryTopicDocuments(projectRoot, shared);
      expect(
        first.find((d) => d.relativePath === 'project/edit.md')?.title,
      ).toBe('Alpha Title');

      await fs.writeFile(topicPath, v2, 'utf-8');
      await fs.utimes(topicPath, cachedMtime, cachedMtime);

      const second = await scanAllAutoMemoryTopicDocuments(projectRoot, shared);
      expect(
        second.find((d) => d.relativePath === 'project/edit.md')?.title,
      ).toBe('Bravo Title');
    });

    it('isolates cached documents by projectMemoryOwner and preserves symlink rejection', async () => {
      const ownerA = {
        cwd: path.join(tempDir, 'owner-a'),
        memoryBaseDir: path.join(tempDir, 'base-a'),
      };
      const ownerB = {
        cwd: path.join(tempDir, 'owner-b'),
        memoryBaseDir: path.join(tempDir, 'base-b'),
      };
      const rootA = getAutoMemoryRoot(projectRoot, ownerA);
      const rootB = getAutoMemoryRoot(projectRoot, ownerB);
      await fs.mkdir(rootA, { recursive: true });
      await fs.mkdir(rootB, { recursive: true });
      await fs.writeFile(
        path.join(rootA, 'note.md'),
        legacyTopic('Owner A Note'),
        'utf-8',
      );
      await fs.writeFile(
        path.join(rootB, 'note.md'),
        legacyTopic('Owner B Note'),
        'utf-8',
      );
      await ageTreeBackAndSettle(tempDir);

      const shared = getSharedAutoMemoryDocumentCache();
      const docsA = await scanAllAutoMemoryTopicDocuments(
        projectRoot,
        shared,
        true,
        false,
        ownerA,
      );
      const docsB = await scanAllAutoMemoryTopicDocuments(
        projectRoot,
        shared,
        true,
        false,
        ownerB,
      );
      expect(docsA.map((d) => d.title)).toEqual(['Owner A Note']);
      expect(docsB.map((d) => d.title)).toEqual(['Owner B Note']);
      expect(docsA[0]?.filePath.startsWith(rootA)).toBe(true);
      expect(docsB[0]?.filePath.startsWith(rootB)).toBe(true);

      // Replacing repo-local .qwen/memory with an outside symlink is still refused.
      const outside = path.join(tempDir, 'outside-secret');
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(
        path.join(outside, 'secret.md'),
        legacyTopic('Outside Secret'),
        'utf-8',
      );
      await fs.mkdir(path.join(projectRoot, '.qwen'), { recursive: true });
      await fs.symlink(
        outside,
        path.join(projectRoot, '.qwen', 'memory'),
        'dir',
      );
      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
        trustedProject: true,
        documentCache: shared,
        projectMemoryOwner: ownerA,
      });
      expect(snapshot.docs.map((d) => d.title)).toEqual(['Owner A Note']);
      expect(snapshot.docs.some((d) => d.title === 'Outside Secret')).toBe(
        false,
      );
      expect(snapshot.sourceStatus.complete).toBe(false);
      expect(snapshot.sourceStatus.incompleteScopes).toContainEqual(
        expect.objectContaining({
          scope: 'project',
          reason: 'root_read_failed',
        }),
      );
    });
  });

  describe('2. bounded concurrency, event-loop yielding, and directory mtime fast-path', () => {
    it('caps in-flight workers in runWithConcurrency and stops scheduling on error', async () => {
      let active = 0;
      let peak = 0;
      const visited: number[] = [];
      const items = Array.from({ length: 40 }, (_, i) => i);

      await runWithConcurrency(items, 6, async (item) => {
        active += 1;
        if (active > peak) peak = active;
        visited.push(item);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
      });

      expect(peak).toBeLessThanOrEqual(6);
      expect(peak).toBeGreaterThan(1);
      expect(visited).toHaveLength(40);

      let startedAfterError = 0;
      await expect(
        runWithConcurrency(items, 2, async (item) => {
          if (item === 0) {
            throw new Error('boom');
          }
          startedAfterError += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }),
      ).rejects.toThrow('boom');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(startedAfterError).toBe(1);
    });

    it('yields via a macrotask only when batch thresholds are reached and coalesces concurrent waiters', async () => {
      const maybeYield = createCooperativeYielder(3, 10);
      const events: string[] = [];

      // Below threshold: settles within microtasks, before a queued setImmediate.
      setImmediate(() => events.push('immediate-1'));
      await maybeYield(true);
      await maybeYield(true);
      events.push('after-2');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events).toEqual(['after-2', 'immediate-1']);

      // Third parsed item hits the batch threshold and waits past a queued microtask/check turn.
      events.length = 0;
      const p3 = maybeYield(true).then(() => events.push('w3'));
      const p4 = maybeYield(false).then(() => events.push('w4'));
      Promise.resolve().then(() => events.push('microtask'));
      await Promise.all([p3, p4]);
      expect(events[0]).toBe('microtask');
      expect(events).toEqual(['microtask', 'w3', 'w4']);

      // Warm cache-hit scans hit handledBatchSize without parsing any files.
      const handledYielder = createCooperativeYielder(100, 3);
      events.length = 0;
      await handledYielder(false);
      await handledYielder(false);
      const pHandled = handledYielder(false).then(() => events.push('h3'));
      Promise.resolve().then(() => events.push('microtask'));
      await pHandled;
      expect(events).toEqual(['microtask', 'h3']);
    });

    it('bounds in-flight file stat concurrency and invokes cooperative yielding during multi-file cold scans', async () => {
      const refDir = path.join(getAutoMemoryRoot(projectRoot), 'reference');
      await fs.mkdir(refDir, { recursive: true });
      // The walker stats realpath-resolved files, while `refDir` comes from
      // os.tmpdir(): on macOS `/var` is a symlink to `/private/var`, so an
      // unresolved prefix matches nothing and the concurrency pin goes vacuous.
      const refDirReal = await fs.realpath(refDir);
      const filler = 'Repeated note content for yield test. '.repeat(20);
      await Promise.all(
        Array.from({ length: 120 }, (_, i) =>
          fs.writeFile(
            path.join(refDir, `doc-${String(i).padStart(3, '0')}.md`),
            legacyTopic(`Doc ${i}`, filler),
            'utf-8',
          ),
        ),
      );

      let inFlightStats = 0;
      let peakInFlightStats = 0;
      const originalStat = fs.stat.bind(fs);
      const statSpy = vi
        .spyOn(fs, 'stat')
        .mockImplementation(async (...args) => {
          const target = String(args[0]);
          const isTopicFile =
            target.startsWith(refDirReal) || target.startsWith(refDir);
          if (isTopicFile) {
            inFlightStats += 1;
            peakInFlightStats = Math.max(peakInFlightStats, inFlightStats);
          }
          try {
            if (isTopicFile) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            return await originalStat(...args);
          } finally {
            if (isTopicFile) {
              inFlightStats -= 1;
            }
          }
        });

      let maybeYieldCalls = 0;
      const originalCreateYielder = recallScanCache.createCooperativeYielder;
      const yielderSpy = vi
        .spyOn(recallScanCache, 'createCooperativeYielder')
        .mockImplementation((parseBatch, statBatch) => {
          const inner = originalCreateYielder(parseBatch, statBatch);
          return (didParse: boolean) => {
            maybeYieldCalls += 1;
            return inner(didParse);
          };
        });

      let timerTicks = 0;
      const timer = setInterval(() => {
        timerTicks += 1;
      }, 1);
      try {
        const docs = await scanAllAutoMemoryTopicDocuments(projectRoot);
        expect(docs).toHaveLength(120);
      } finally {
        clearInterval(timer);
        statSpy.mockRestore();
        yielderSpy.mockRestore();
      }
      expect(peakInFlightStats).toBeGreaterThan(1);
      expect(peakInFlightStats).toBeLessThanOrEqual(32);
      expect(maybeYieldCalls).toBeGreaterThanOrEqual(120);
      expect(timerTicks).toBeGreaterThan(0);
    });

    it('caches directory listings by directory mtime/ctime and invalidates on add, delete, empty-subdir write, and symlink swap', async () => {
      const memRoot = getAutoMemoryRoot(projectRoot);
      const anchor = getMemoryRootTrustedAnchor(memRoot);
      const subDir = path.join(memRoot, 'project');
      const emptySubDir = path.join(memRoot, 'empty-bucket');
      await fs.mkdir(subDir, { recursive: true });
      await fs.mkdir(emptySubDir, { recursive: true });
      const fileA = path.join(subDir, 'a.md');
      await fs.writeFile(fileA, legacyTopic('A'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);

      const readdirSpy = vi.spyOn(fs, 'readdir');
      const first = await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(first.cacheHit).toBe(false);
      expect(first.files.map((f) => f.relativePath)).toEqual(['project/a.md']);

      readdirSpy.mockClear();
      const second = await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(second.cacheHit).toBe(true);
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(getAutoMemoryScanCacheStats().directoryListingHits).toBe(1);

      // ctime-only metadata change (chmod without altering mtime) invalidates the listing cache.
      const subDirStatBefore = await fs.stat(subDir, { bigint: true });
      await fs.chmod(subDir, 0o750);
      await new Promise((resolve) =>
        setTimeout(resolve, MIN_RACY_FILE_AGE_MS + 25),
      );
      const subDirStatAfter = await fs.stat(subDir, { bigint: true });
      expect(subDirStatAfter.mtimeNs).toBe(subDirStatBefore.mtimeNs);
      const afterCtimeOnly = await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(afterCtimeOnly.cacheHit).toBe(false);
      await fs.chmod(subDir, 0o755);
      await ageTreeBackAndSettle(tempDir);
      await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );

      // Adding a file inside a previously empty subdirectory invalidates immediately.
      const fileInEmpty = path.join(emptySubDir, 'first.md');
      await fs.writeFile(fileInEmpty, legacyTopic('First in empty'), 'utf-8');
      const afterEmptyAdd = await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(afterEmptyAdd.cacheHit).toBe(false);
      expect(afterEmptyAdd.files.map((f) => f.relativePath)).toEqual([
        'empty-bucket/first.md',
        'project/a.md',
      ]);

      // Re-age and verify delete invalidates.
      await ageTreeBackAndSettle(tempDir);
      await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      await fs.rm(fileInEmpty);
      const afterDelete = await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(afterDelete.cacheHit).toBe(false);
      expect(afterDelete.files.map((f) => f.relativePath)).toEqual([
        'project/a.md',
      ]);

      // Replacing a subdirectory with a symlink invalidates and excludes the symlink target.
      await ageTreeBackAndSettle(tempDir);
      await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      const outside = path.join(tempDir, 'outside-dir');
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(
        path.join(outside, 'leak.md'),
        legacyTopic('Leak'),
        'utf-8',
      );
      await fs.rm(emptySubDir, { recursive: true });
      await fs.symlink(outside, emptySubDir, 'dir');

      const afterSymlink = await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        anchor,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(afterSymlink.cacheHit).toBe(false);
      expect(
        afterSymlink.files.some((f) => f.relativePath.includes('leak')),
      ).toBe(false);
    });

    it('refuses a warm directory listing when the wall clock steps backwards', async () => {
      // The listing cache keeps no cachedAtMs, so unlike the corpus cache it
      // cannot reject a regressed clock up front. The settle predicate is
      // monotone in now, so a backwards step is the one shape that lets the
      // lookup-side check decide: fingerprints settled at store time read as
      // "too recent" again and the entry must not be served.
      clearAutoMemoryScanCaches();
      const root = path.join(tempDir, 'clock-step-root');
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(root, 'topic.md'), legacyTopic('Clock'));
      await ageTreeBackAndSettle(root);

      const cold = await listTrustedMemoryMarkdownFilesCached(
        root,
        tempDir,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(cold.cacheHit).toBe(false);
      const warm = await listTrustedMemoryMarkdownFilesCached(
        root,
        tempDir,
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(warm.cacheHit).toBe(true);

      const stepBack = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Date.now() - 1_000);
      let regressed;
      try {
        regressed = await listTrustedMemoryMarkdownFilesCached(
          root,
          tempDir,
          AUTO_MEMORY_INDEX_FILENAME,
        );
      } finally {
        stepBack.mockRestore();
      }
      expect(regressed.cacheHit).toBe(false);
      expect(regressed.files).toHaveLength(1);
    });

    it('never caches a directory listing when a subdirectory is unreadable and recovers once readable', async () => {
      const memRoot = getAutoMemoryRoot(projectRoot);
      const locked = path.join(memRoot, 'reference');
      await fs.mkdir(locked, { recursive: true });
      await fs.writeFile(
        path.join(locked, 'secret.md'),
        legacyTopic('Secret'),
        'utf-8',
      );
      await ageTreeBackAndSettle(tempDir);

      const originalReaddir = fs.readdir.bind(fs);
      const readdirSpy = vi
        .spyOn(fs, 'readdir')
        .mockImplementation(async (...args) => {
          if (String(args[0]) === locked) {
            throw Object.assign(new Error('Permission denied'), {
              code: 'EACCES',
            });
          }
          return originalReaddir(...args);
        });

      const incomplete = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
        trustedProject: true,
      });
      expect(incomplete.sourceStatus.complete).toBe(false);
      expect(incomplete.sourceStatus.incompleteScopes).toContainEqual(
        expect.objectContaining({
          scope: 'project',
          reason: 'dir_read_failed',
        }),
      );
      expect(getAutoMemoryScanCacheStats().directoryListings).toBe(0);

      readdirSpy.mockRestore();
      const recovered = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
        trustedProject: true,
      });
      expect(recovered.sourceStatus.complete).toBe(true);
      expect(recovered.docs.map((d) => d.relativePath)).toContain(
        'reference/secret.md',
      );
    });
  });

  describe('3. recall fast-phase gating and legacy selector delivery parity', () => {
    it('preserves fast model-selector initial delivery on legacy zero-hit turns while publishing fast hits immediately', async () => {
      const topicPath = getAutoMemoryFilePath(projectRoot, 'project/deploy.md');
      await fs.mkdir(path.dirname(topicPath), { recursive: true });
      await fs.writeFile(
        topicPath,
        legacyTopic('Deployment Pipeline', 'Canary rollout steps.'),
        'utf-8',
      );
      const scanned = await scanAllAutoMemoryTopicDocuments(projectRoot);

      vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValueOnce(
        scanned,
      );

      const manager = new MemoryManager();
      const config = createRecallConfig(projectRoot, 'legacy', manager);
      const client = new GeminiClient(config);

      const abortController = new AbortController();
      client.beginManagedAutoMemoryRecall('hello', abortController.signal);

      // Legacy zero-hit must not prematurely publish an empty fast result that
      // would discard a fast model selector's result on tool-free turns.
      const initialDelivery =
        await client.consumeManagedAutoMemoryRecall('initial');
      expect(initialDelivery).not.toBeNull();
      expect(initialDelivery?.strategy).toBe('model');
      expect(initialDelivery?.selectedDocs).toHaveLength(1);
      expect(initialDelivery?.prompt).toContain('Deployment Pipeline');

      // When a legacy query has a lexical hit, onFastResult still fires before
      // the model selector settles.
      let resolveSelector!: (docs: typeof scanned) => void;
      vi.mocked(
        selectRelevantAutoMemoryDocumentsByModel,
      ).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSelector = resolve;
          }),
      );
      const onFastResult = vi.fn();
      const pending = resolveRelevantAutoMemoryPromptForQuery(
        projectRoot,
        'deployment pipeline',
        { config, onFastResult },
      );
      await vi.waitFor(() => {
        expect(onFastResult).toHaveBeenCalledTimes(1);
      });
      expect(onFastResult.mock.calls[0]?.[0]?.selectedDocs).toHaveLength(1);
      resolveSelector(scanned);
      await pending;
    });

    it('releases GeminiClient initial wait immediately in structured mode even with zero lexical hits', async () => {
      const topicPath = getAutoMemoryFilePath(projectRoot, 'project/deploy.md');
      await fs.mkdir(path.dirname(topicPath), { recursive: true });
      await fs.writeFile(
        topicPath,
        structuredTopic('Deployment Pipeline', 'Canary rollout steps.'),
        'utf-8',
      );
      const scanned = await scanAllAutoMemoryTopicDocuments(projectRoot);

      let resolveSelector!: (docs: typeof scanned) => void;
      vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSelector = resolve;
          }),
      );

      const manager = new MemoryManager();
      const config = createRecallConfig(projectRoot, 'structured', manager);
      const client = new GeminiClient(config);

      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      const startedAt = Date.now();
      const abortController = new AbortController();
      client.beginManagedAutoMemoryRecall('ok', abortController.signal);

      const initialDelivery =
        await client.consumeManagedAutoMemoryRecall('initial');
      expect(initialDelivery).not.toBeNull();
      expect(Date.now()).toBe(startedAt);
      expect(vi.getTimerCount()).toBe(0);

      resolveSelector(scanned);
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

    it('does not invoke onFastResult when already aborted in legacy mode', async () => {
      const topicPath = getAutoMemoryFilePath(projectRoot, 'project/deploy.md');
      await fs.mkdir(path.dirname(topicPath), { recursive: true });
      await fs.writeFile(topicPath, legacyTopic('Deployment'), 'utf-8');

      const controller = new AbortController();
      controller.abort();
      const onFastResult = vi.fn();
      const config = createRecallConfig(projectRoot, 'legacy');

      await resolveRelevantAutoMemoryPromptForQuery(projectRoot, 'hello', {
        config,
        onFastResult,
        abortSignal: controller.signal,
      });
      expect(onFastResult).not.toHaveBeenCalled();
    });
  });

  describe('4. scanMemoryMetadataCorpusStatus fast-path cache', () => {
    it('caches definite ready:false status and skips full readdir/file-stat sweep until invalidated', async () => {
      const memRoot = getAutoMemoryRoot(projectRoot);
      const dir = path.join(memRoot, 'project');
      await fs.mkdir(dir, { recursive: true });
      for (let i = 0; i < 15; i += 1) {
        await fs.writeFile(
          path.join(dir, `legacy-${i}.md`),
          legacyTopic(`Legacy ${i}`),
          'utf-8',
        );
      }
      await ageTreeBackAndSettle(tempDir);

      const first = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(first.ready).toBe(false);
      expect(first.legacyFiles).toBe(15);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);

      const readdirSpy = vi.spyOn(fs, 'readdir');
      const readFileSpy = vi.spyOn(fs, 'readFile');

      const second = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(second).toEqual(first);
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(getAutoMemoryScanCacheStats().corpusStatusHits).toBe(1);

      // Mutating the returned object must not poison the cached entry.
      second.legacyByScope.project = 999;
      const third = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(third.legacyByScope.project).toBe(15);
    });

    it('invalidates corpus cache on in-place witness edit, new file in previously missing root, migration commit, and TTL expiry', async () => {
      const memRoot = getAutoMemoryRoot(projectRoot);
      const legacyFile = path.join(memRoot, 'project', 'only-legacy.md');
      await fs.mkdir(path.dirname(legacyFile), { recursive: true });
      await fs.writeFile(legacyFile, legacyTopic('Only Legacy'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);

      const initial = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(initial.ready).toBe(false);
      expect(initial.legacyFiles).toBe(1);

      // In-place edit of witness file (does not change directory mtime), settled
      // past MIN_RACY_FILE_AGE_MS so invalidation exercises the witness stat
      // fingerprint comparisons rather than isStatSettled alone.
      await fs.writeFile(legacyFile, structuredTopic('Only Legacy'), 'utf-8');
      await new Promise((resolve) =>
        setTimeout(resolve, MIN_RACY_FILE_AGE_MS + 25),
      );
      const afterWitnessEdit = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(afterWitnessEdit.ready).toBe(true);
      expect(afterWitnessEdit.legacyFiles).toBe(0);

      // Switch back to legacy and verify creating a previously missing repo-local root invalidates.
      await fs.writeFile(legacyFile, legacyTopic('Only Legacy'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);
      const cachedLegacy = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(cachedLegacy.files).toBe(1);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);

      const repoLocalRoot = path.join(projectRoot, '.qwen', 'memory');
      await fs.mkdir(repoLocalRoot, { recursive: true });
      await fs.writeFile(
        path.join(repoLocalRoot, 'local-legacy.md'),
        legacyTopic('Local Legacy'),
        'utf-8',
      );
      await ageTreeBackAndSettle(tempDir);
      const afterNewRoot = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(afterNewRoot.files).toBe(2);
      expect(afterNewRoot.legacyFiles).toBe(2);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);

      // Removing a previously cached watched root invalidates the cached files:2 record.
      await fs.rm(repoLocalRoot, { recursive: true, force: true });
      await ageTreeBackAndSettle(tempDir);
      const beforeCommit = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(beforeCommit.ready).toBe(false);
      expect(beforeCommit.files).toBe(1);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);

      const [candidate] = await scanMemoryMetadataMigrationCandidates(
        memRoot,
        'project',
      );
      expect(candidate).toBeDefined();
      const commitStatus = await commitMigratedMemoryMetadata(candidate!, {
        relativePath: candidate!.relativePath,
        sourceHash: candidate!.sourceHash,
        name: 'Migrated Legacy',
        description: 'Migrated description',
        type: 'project',
        category: 'project_introduction',
        keywords: ['migrated', 'memory'],
        usage_scenarios: ['Validating cache invalidation'],
      });
      expect(commitStatus).toBe('committed');
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(0);

      // TTL expiry drops cached corpus status (verify positive hit before advancing clock).
      await fs.writeFile(legacyFile, legacyTopic('TTL Legacy'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);
      await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);

      const cacheKey = [
        `project\0${memRoot}\0${getMemoryRootTrustedAnchor(memRoot)}`,
        `project\0${repoLocalRoot}\0${getMemoryRootTrustedAnchor(repoLocalRoot)}`,
        `user\0${path.join(tempDir, 'memory-base', 'memories')}\0${path.join(tempDir, 'memory-base')}`,
      ].join('\n');
      await expect(lookupCachedCorpusStatus(cacheKey)).resolves.toMatchObject({
        ready: false,
      });
      const future = Date.now() + CORPUS_STATUS_CACHE_TTL_MS + 1_000;
      await expect(lookupCachedCorpusStatus(cacheKey, future)).resolves.toBe(
        undefined,
      );
    });

    it('rejects a cached root replaced by a symlink instead of serving stale corpus status', async () => {
      const repoLocalRoot = path.join(projectRoot, '.qwen', 'memory');
      await fs.mkdir(repoLocalRoot, { recursive: true });
      await fs.writeFile(
        path.join(repoLocalRoot, 'local-legacy.md'),
        legacyTopic('Local Legacy'),
        'utf-8',
      );
      await ageTreeBackAndSettle(tempDir);

      const initial = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(initial.ready).toBe(false);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);

      const outside = path.join(tempDir, 'outside-corpus');
      await fs.mkdir(outside, { recursive: true });
      await fs.rm(repoLocalRoot, { recursive: true, force: true });
      await fs.symlink(outside, repoLocalRoot, 'dir');

      await expect(
        scanMemoryMetadataCorpusStatus({
          projectRoot,
          teamMemoryEnabled: false,
          trustedProject: true,
        }),
      ).rejects.toThrow('symlinked memory root');
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(0);
    });

    it('never caches ready:true or incomplete (unreadable dir) corpus scans', async () => {
      const memRoot = getAutoMemoryRoot(projectRoot);
      const structuredFile = path.join(memRoot, 'project', 'ok.md');
      await fs.mkdir(path.dirname(structuredFile), { recursive: true });
      await fs.writeFile(structuredFile, structuredTopic('OK'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);

      const readyStatus = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(readyStatus.ready).toBe(true);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(0);

      // Unreadable directory produces ready:false but must not be cached.
      const locked = path.join(memRoot, 'locked');
      await fs.mkdir(locked, { recursive: true });
      await ageTreeBackAndSettle(tempDir);
      const originalReaddir = fs.readdir.bind(fs);
      const readdirSpy = vi
        .spyOn(fs, 'readdir')
        .mockImplementation(async (...args) => {
          if (String(args[0]) === locked) {
            throw Object.assign(new Error('Permission denied'), {
              code: 'EACCES',
            });
          }
          return originalReaddir(...args);
        });

      const incomplete = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(incomplete.ready).toBe(false);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(0);

      readdirSpy.mockRestore();
      const recovered = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(recovered.ready).toBe(true);
    });

    it('refuses a ready:true status at the store API even when the caller supplies one', async () => {
      // The scan only stores non-ready states, so this guard is unreachable
      // through it. Pin the exported contract directly: a ready:true corpus
      // must never become cacheable, because serving one would drive the
      // one-way legacy -> structured switch without a full verification sweep.
      clearAutoMemoryScanCaches();
      const memRoot = getAutoMemoryRoot(projectRoot);
      const witnessFile = path.join(memRoot, 'project', 'store-guard.md');
      await fs.mkdir(path.dirname(witnessFile), { recursive: true });
      await fs.writeFile(witnessFile, legacyTopic('Store Guard'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);
      const rawStat = await fs.lstat(witnessFile, { bigint: true });
      const stat = {
        exists: true as const,
        isDirectory: false,
        dev: rawStat.dev,
        ino: rawStat.ino,
        size: rawStat.size,
        mtimeNs: rawStat.mtimeNs,
        ctimeNs: rawStat.ctimeNs,
      };
      const startedAtMs = Date.now();
      const readyStatus = {
        ready: true,
        revision: 'ready-revision',
        files: 1,
        legacyFiles: 0,
        legacyByScope: { project: 0, user: 0, team: 0 },
      };
      const key = 'store-guard-ready';

      expect(
        storeCachedCorpusStatus(
          key,
          {
            roots: [],
            directories: [],
            witnesses: [{ resolvedPath: witnessFile, stat }],
            status: readyStatus,
          },
          startedAtMs,
        ),
      ).toBe(false);
      expect(await lookupCachedCorpusStatus(key)).toBeUndefined();
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(0);

      // The same entry with a non-ready status is accepted, so the refusal
      // above is attributable to `ready` and not to the fixture.
      expect(
        storeCachedCorpusStatus(
          key,
          {
            roots: [],
            directories: [],
            witnesses: [{ resolvedPath: witnessFile, stat }],
            status: { ...readyStatus, ready: false, legacyFiles: 1 },
          },
          startedAtMs,
        ),
      ).toBe(true);
      expect((await lookupCachedCorpusStatus(key))?.ready).toBe(false);
    });

    it('pins unsettled racy rejection, MAX_WATCHED_DIRS_PER_ROOT cap, allRootsCacheable, watched-dir invalidation, multi-scope witness cap, setLru eviction, and document dev guard', async () => {
      // 1. Unsettled directory & witness timestamps must NOT be cached (R1-5).
      // Clear caches first (beforeEach's ensureAutoMemoryScaffold can run >50ms
      // under load) and pin Date.now() 10ms past the fresh directory's ctime so
      // scheduling jitter cannot age freshRoot past MIN_RACY_FILE_AGE_MS.
      clearAutoMemoryScanCaches();
      const freshRoot = path.join(tempDir, 'fresh-unsettled-root');
      await fs.mkdir(freshRoot, { recursive: true });
      await fs.writeFile(
        path.join(freshRoot, 'fresh.md'),
        legacyTopic('Fresh'),
        'utf-8',
      );
      const freshStat = await fs.lstat(freshRoot, { bigint: true });
      const freshNowSpy = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Number(freshStat.ctimeNs / 1_000_000n) + 10);
      try {
        const freshListing = await listTrustedMemoryMarkdownFilesCached(
          freshRoot,
          tempDir,
          AUTO_MEMORY_INDEX_FILENAME,
        );
        expect(freshListing.directories).toBeUndefined();
        expect(getAutoMemoryScanCacheStats().directoryListings).toBe(0);
      } finally {
        freshNowSpy.mockRestore();
      }

      // 2. Document cache dev comparison invalidates stale entry on device mismatch (R1-16).
      const memRoot = getAutoMemoryRoot(projectRoot);
      const devFile = path.join(memRoot, 'project', 'dev-check.md');
      await fs.mkdir(path.dirname(devFile), { recursive: true });
      await fs.writeFile(devFile, legacyTopic('Real Disk Doc'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);
      const realStat = await fs.stat(devFile);
      const resolvedDevFile = fsSync.realpathSync(devFile);
      const shared = getSharedAutoMemoryDocumentCache();
      const resolvedMemRoot = fsSync.realpathSync(memRoot);
      const devCacheKey = `project\0${resolvedMemRoot}\0project/dev-check.md\0${resolvedDevFile}`;
      shared.set(devCacheKey, {
        mtimeMs: realStat.mtimeMs,
        ctimeMs: realStat.ctimeMs,
        size: realStat.size,
        ino: realStat.ino,
        dev: realStat.dev + 9999,
        document: {
          scope: 'project',
          filename: 'dev-check.md',
          relativePath: 'project/dev-check.md',
          filePath: resolvedDevFile,
          title: 'Stale Wrong Dev',
          description: 'stale',
          type: 'project',
          category: 'project_introduction',
          keywords: ['stale'],
          usageScenarios: ['stale'],
          body: 'stale',
          mtimeMs: realStat.mtimeMs,
        },
      });
      const scannedDev = await scanAllAutoMemoryTopicDocuments(
        projectRoot,
        shared,
      );
      expect(
        scannedDev.find((d) => d.relativePath === 'project/dev-check.md')
          ?.title,
      ).toBe('Real Disk Doc');

      // 3. Watched-directory mutation invalidates corpus cache without touching the witness (R1-8).
      clearAutoMemoryScanCaches();
      const initialDirStatus = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(initialDirStatus.files).toBe(1);
      expect(initialDirStatus.legacyFiles).toBe(1);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);
      const hitsBeforeDirAdd = getAutoMemoryScanCacheStats().corpusStatusHits;

      await fs.writeFile(
        path.join(memRoot, 'project', 'second-legacy.md'),
        legacyTopic('Second Legacy'),
        'utf-8',
      );
      const afterDirAdd = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(afterDirAdd.files).toBe(2);
      expect(afterDirAdd.legacyFiles).toBe(2);
      expect(getAutoMemoryScanCacheStats().corpusStatusHits).toBe(
        hitsBeforeDirAdd,
      );

      // 4. Multi-scope per-scope witness pass when project scope has >4 legacy files + user scope has 1 (R1-10).
      clearAutoMemoryScanCaches();
      for (let i = 0; i < 6; i += 1) {
        await fs.writeFile(
          path.join(memRoot, 'project', `proj-legacy-${i}.md`),
          legacyTopic(`Proj Legacy ${i}`),
          'utf-8',
        );
      }
      const userMemDir = path.join(tempDir, 'memory-base', 'memories', 'user');
      await fs.mkdir(userMemDir, { recursive: true });
      const userLegacyFile = path.join(userMemDir, 'user-legacy.md');
      await fs.writeFile(userLegacyFile, legacyTopic('User Legacy'), 'utf-8');
      await ageTreeBackAndSettle(tempDir);

      const multi1 = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(multi1.legacyByScope.user).toBe(1);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);

      // Edit the user-scope legacy file in place and settle it; must invalidate via user witness!
      await fs.writeFile(
        userLegacyFile,
        structuredTopic('User Migrated'),
        'utf-8',
      );
      await new Promise((resolve) =>
        setTimeout(resolve, MIN_RACY_FILE_AGE_MS + 25),
      );
      const multi2 = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(multi2.legacyByScope.user).toBe(0);

      // 5. MAX_WATCHED_DIRS_PER_ROOT (256) cap skips listing cache & allRootsCacheable skips corpus cache (R1-18 + R1-11).
      clearAutoMemoryScanCaches();
      const manyDirsRoot = path.join(memRoot, 'many-dirs');
      await fs.mkdir(manyDirsRoot, { recursive: true });
      await Promise.all(
        Array.from({ length: MAX_WATCHED_DIRS_PER_ROOT + 1 }, (_, i) =>
          fs.mkdir(path.join(manyDirsRoot, `d-${i}`), { recursive: true }),
        ),
      );
      await ageTreeBackAndSettle(tempDir);
      const manyList = await listTrustedMemoryMarkdownFilesCached(
        memRoot,
        getMemoryRootTrustedAnchor(memRoot),
        AUTO_MEMORY_INDEX_FILENAME,
      );
      expect(manyList.directories).toBeUndefined();
      expect(getAutoMemoryScanCacheStats().directoryListings).toBe(0);

      const manyCorpus = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(manyCorpus.ready).toBe(false);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(0);
      await fs.rm(manyDirsRoot, { recursive: true, force: true });

      // 6. setLru eviction and refresh on corpusStatusCache (cap 32) (R1-19).
      clearAutoMemoryScanCaches();
      await ageTreeBackAndSettle(tempDir);
      const witnessPath = path.join(memRoot, 'project', 'proj-legacy-0.md');
      const witnessStat = await fs.lstat(witnessPath, { bigint: true });
      const dirStat = await fs.lstat(memRoot, { bigint: true });
      const startedAt = Date.now();
      const dummyStatus = {
        ready: false,
        files: 1,
        structuredFiles: 0,
        legacyFiles: 1,
        legacyByScope: { project: 1, user: 0, team: 0 },
        unreadableDirs: 0,
        revision: 'r1',
      };
      const lruInput = {
        roots: [
          {
            scope: 'project' as const,
            root: memRoot,
            trustedAnchor: getMemoryRootTrustedAnchor(memRoot),
            exists: true,
            resolvedRoot: resolvedMemRoot,
          },
        ],
        directories: [
          {
            path: resolvedMemRoot,
            dev: dirStat.dev,
            ino: dirStat.ino,
            mtimeNs: dirStat.mtimeNs,
            ctimeNs: dirStat.ctimeNs,
          },
        ],
        witnesses: [
          {
            resolvedPath: fsSync.realpathSync(witnessPath),
            stat: {
              exists: true as const,
              isDirectory: false,
              dev: witnessStat.dev,
              ino: witnessStat.ino,
              size: witnessStat.size,
              mtimeNs: witnessStat.mtimeNs,
              ctimeNs: witnessStat.ctimeNs,
            },
          },
        ],
        status: dummyStatus,
      };
      for (let i = 0; i < CORPUS_STATUS_CACHE_MAX_ENTRIES; i += 1) {
        expect(
          storeCachedCorpusStatus(
            `lru-key-${i}`,
            lruInput,
            startedAt,
            startedAt,
          ),
        ).toBe(true);
      }
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(
        CORPUS_STATUS_CACHE_MAX_ENTRIES,
      );
      // Refresh lru-key-0 so lru-key-1 becomes oldest.
      await expect(
        lookupCachedCorpusStatus('lru-key-0', startedAt),
      ).resolves.toMatchObject({ ready: false });
      expect(
        storeCachedCorpusStatus(
          'lru-key-overflow',
          lruInput,
          startedAt,
          startedAt,
        ),
      ).toBe(true);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(
        CORPUS_STATUS_CACHE_MAX_ENTRIES,
      );
      await expect(
        lookupCachedCorpusStatus('lru-key-0', startedAt),
      ).resolves.toMatchObject({ ready: false });
      await expect(
        lookupCachedCorpusStatus('lru-key-1', startedAt),
      ).resolves.toBeUndefined();

      // 7. Transient ENOENT directory race (unreadableDirs === 0) must prevent listing cache storage (M9).
      clearAutoMemoryScanCaches();
      const transientDir = path.join(memRoot, 'transient-sub');
      await fs.mkdir(transientDir, { recursive: true });
      await ageTreeBackAndSettle(tempDir);
      const origReaddir = fs.readdir.bind(fs);
      const transientReaddirSpy = vi
        .spyOn(fs, 'readdir')
        .mockImplementation(async (...args) => {
          if (String(args[0]) === transientDir) {
            throw Object.assign(new Error('vanished mid-walk'), {
              code: 'ENOENT',
            });
          }
          return origReaddir(...args);
        });
      try {
        let unreadableCalls = 0;
        const transientResult = await listTrustedMemoryMarkdownFilesCached(
          memRoot,
          getMemoryRootTrustedAnchor(memRoot),
          AUTO_MEMORY_INDEX_FILENAME,
          {
            onUnreadableDir: () => {
              unreadableCalls += 1;
            },
          },
        );
        expect(unreadableCalls).toBe(0);
        expect(transientResult.directories).toBeUndefined();
        expect(getAutoMemoryScanCacheStats().directoryListings).toBe(0);
      } finally {
        transientReaddirSpy.mockRestore();
      }
      await fs.rm(transientDir, { recursive: true, force: true });

      // 8. Previously-missing corpus root appearing invalidates cached corpus status WITHOUT re-aging existing roots (M22).
      clearAutoMemoryScanCaches();
      const missingRepoLocal = path.join(projectRoot, '.qwen', 'memory');
      await fs.rm(missingRepoLocal, { recursive: true, force: true });
      await ageTreeBackAndSettle(tempDir);
      const beforeMissingAppears = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(beforeMissingAppears.ready).toBe(false);
      expect(getAutoMemoryScanCacheStats().corpusStatuses).toBe(1);
      const beforeCount = beforeMissingAppears.files;

      // Create the previously-missing root without touching existing root timestamps.
      await fs.mkdir(missingRepoLocal, { recursive: true });
      await fs.writeFile(
        path.join(missingRepoLocal, 'appeared-legacy.md'),
        legacyTopic('Appeared Legacy'),
        'utf-8',
      );
      const afterMissingAppears = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });
      expect(afterMissingAppears.files).toBe(beforeCount + 1);
      expect(afterMissingAppears.legacyFiles).toBe(
        beforeMissingAppears.legacyFiles + 1,
      );
    });

    it('bounds in-flight file stats during the corpus scan and still counts every file', async () => {
      const memRoot = getAutoMemoryRoot(projectRoot);
      const bucket = path.join(memRoot, 'corpus-concurrency');
      await fs.mkdir(bucket, { recursive: true });
      const bucketReal = await fs.realpath(bucket);
      await Promise.all(
        Array.from({ length: 120 }, (_, i) =>
          fs.writeFile(
            path.join(bucket, `topic-${String(i).padStart(3, '0')}.md`),
            legacyTopic(`Corpus ${i}`),
            'utf-8',
          ),
        ),
      );
      await ageTreeBackAndSettle(tempDir);
      clearAutoMemoryScanCaches();

      let inFlight = 0;
      let peak = 0;
      const originalStat = fs.stat.bind(fs);
      const statSpy = vi
        .spyOn(fs, 'stat')
        .mockImplementation(async (...args) => {
          const target = String(args[0]);
          const isTopic =
            target.startsWith(bucketReal) || target.startsWith(bucket);
          if (isTopic) {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
          }
          try {
            if (isTopic) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            return await originalStat(...args);
          } finally {
            if (isTopic) inFlight -= 1;
          }
        });
      try {
        const status = await scanMemoryMetadataCorpusStatus({
          projectRoot,
          teamMemoryEnabled: false,
          trustedProject: true,
        });
        expect(status.files).toBe(120);
        expect(status.legacyFiles).toBe(120);
      } finally {
        statSpy.mockRestore();
      }
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(32);
    });
  });
});
