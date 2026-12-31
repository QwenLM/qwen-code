/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  MemoryUsageRecorder,
  readMemoryUsage,
  flushMemoryUsage,
} from './usage-ledger.js';
import { rankPrivateIndex } from './index-ranking.js';
import {
  getUserAutoMemoryRoot,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  clearAutoMemoryRootCache,
} from './paths.js';
import {
  clearAutoMemoryScanCaches,
  listTrustedMemoryMarkdownFilesCached,
} from './recall-scan-cache.js';
import { MIN_RACY_FILE_AGE_MS } from './memory-bootstrap-cache.js';
import {
  scanAutoMemoryIndexDocumentsFromRoot,
  type ScannedAutoMemoryDocument,
} from './structured-scan.js';
import {
  rebuildAutoMemoryIndexAtRoot,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import { executeSearchMemory } from './search-memory.js';
import { SearchMemoryTool } from '../tools/search-memory.js';
import { ReadFileTool } from '../tools/read-file.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { MemoryManager } from './manager.js';

let base: string;
let root: string;
const config = {
  getProjectRoot: () => base,
  getAutoMemoryPrompt: () => 'enabled',
} as unknown as Config;
const body = `---
name: fixture
description: ${'useful '.repeat(20)}
type: user
category: basic_information
keywords: [fixture,example]
usage_scenarios: [testing]
---
hello`;
beforeEach(async () => {
  clearAutoMemoryRootCache();
  clearAutoMemoryScanCaches();
  base = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'memory-utility-')),
  );
  vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', base);
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
  root = getUserAutoMemoryRoot();
  await fs.mkdir(root);
});
afterEach(async () => {
  vi.useRealTimers();
  await flushMemoryUsage();
  vi.unstubAllEnvs();
  clearAutoMemoryRootCache();
  await fs.rm(base, { recursive: true, force: true });
});
it('merges reads per turn independently from committed exposure and skips maintenance', async () => {
  const file = path.join(root, 'old.md');
  const a = new MemoryUsageRecorder();
  const b = new MemoryUsageRecorder();
  a.record(config, file, 'read');
  a.record(config, file, 'read');
  a.record(config, file, 'surfaced');
  const first = flushMemoryUsage();
  b.record(config, file, 'read');
  a.beginTurn();
  a.record(config, file, 'read');
  a.record(
    { ...config, getAutoMemoryPrompt: () => '' } as Config,
    path.join(root, 'ignored.md'),
    'read',
  );
  for (const key of ['archive/test.md', 'MEMORY.md', '../team/file.md'])
    a.record(config, path.join(root, key), 'read');
  await Promise.all([first, flushMemoryUsage()]);
  const { entries } = await readMemoryUsage(root);
  expect([...entries.keys()]).toEqual(['old.md']);
  expect(entries.get('old.md')).toMatchObject({ readCount: 3 });
  expect(entries.get('old.md')?.lastSurfacedAt).toBeGreaterThan(0);
  const project = getAutoMemoryRoot(base);
  await fs.mkdir(project, { recursive: true });
  a.record(config, path.join(project, 'old.md'), 'read');
  expect(
    (await readMemoryUsage(project)).entries.get('old.md')?.readCount,
  ).toBe(1);
});
it('does not follow a linked ledger and quarantines malformed, directory, or oversized ledgers', async () => {
  const ledger = path.join(base, 'user-memory-usage.json');
  const target = path.join(base, 'sentinel');
  await fs.writeFile(target, 'outside');
  await fs.symlink(target, ledger);
  const r = new MemoryUsageRecorder();
  r.record(config, path.join(root, 'x.md'), 'read');
  await flushMemoryUsage();
  expect(await fs.readFile(target, 'utf8')).toBe('outside');
  expect((await fs.lstat(ledger)).isSymbolicLink()).toBe(true);
  await fs.unlink(ledger);
  await fs.writeFile(ledger, '{');
  r.beginTurn();
  r.record(config, path.join(root, 'x.md'), 'read');
  await flushMemoryUsage();
  expect((await readMemoryUsage(root)).entries.size).toBe(1);
  expect((await fs.readdir(base)).some((x) => x.endsWith('.corrupted'))).toBe(
    true,
  );
  await fs.unlink(ledger);
  await fs.mkdir(ledger);
  r.beginTurn();
  r.record(config, path.join(root, 'dir.md'), 'read');
  await flushMemoryUsage();
  expect((await readMemoryUsage(root)).entries.get('dir.md')?.readCount).toBe(
    1,
  );
  await fs.writeFile(
    ledger,
    JSON.stringify({
      version: 1,
      since: 1,
      entries: {},
      pad: 'a'.repeat(8 * 1024 * 1024),
    }),
  );
  r.beginTurn();
  r.record(config, path.join(root, 'big.md'), 'read');
  await flushMemoryUsage();
  expect((await readMemoryUsage(root)).entries.get('big.md')?.readCount).toBe(
    1,
  );
  expect(
    (await fs.readdir(base)).filter((x) => x.endsWith('.corrupted')).length,
  ).toBeGreaterThanOrEqual(3);
});
it('keeps explicitly fetched old files and recent topics after both budgets', async () => {
  const old = path.join(root, 'old.md');
  await fs.writeFile(old, body);
  await fs.utimes(old, 1, 1);
  await Promise.all(
    Array.from({ length: 260 }, async (_, i) => {
      const name = path.join(root, `fresh-${i}.md`);
      await fs.writeFile(name, body);
      await fs.utimes(name, Date.now() / 1000 - i, Date.now() / 1000 - i);
    }),
  );
  const scan = () => scanAutoMemoryIndexDocumentsFromRoot(root, 'user');
  expect((await scan()).omitted.some((x) => x.relativePath === 'old.md')).toBe(
    true,
  );
  const r = new MemoryUsageRecorder();
  const onBodyRead = vi.fn((file: string) => r.record(config, file, 'read'));
  const options = { projectRoot: base, onBodyRead };
  await executeSearchMemory({ mode: 'explore', scopes: ['user'] }, options);
  expect(onBodyRead).not.toHaveBeenCalled();
  await executeSearchMemory(
    { mode: 'fetch', refs: ['user:old.md', 'user:missing.md'] },
    options,
  );
  expect(onBodyRead).toHaveBeenCalledExactlyOnceWith(old);
  const index = await rebuildUserAutoMemoryIndex();
  expect(index.split('> WARNING')[0]).toContain('(old.md)');
  expect(index).toContain('61 of 261');
  for (let i = 0; i < 30; i++) expect(index).toContain(`(fresh-${i}.md)`);
});
it('orders decayed reads, interleaves fresh reserves, keeps edited topics, and demotes imports', () => {
  const day = 86_400_000;
  const now = Date.UTC(2026, 11, 19);
  const doc = (
    relativePath: string,
    mtimeMs: number,
  ): ScannedAutoMemoryDocument =>
    ({ relativePath, mtimeMs }) as ScannedAutoMemoryDocument;
  const recentReads = Array.from({ length: 200 }, (_, i) =>
    doc(`read-${String(i).padStart(3, '0')}.md`, now - 40 * day - i),
  );
  const edited = doc('edited-today.md', now);
  const brandNew = doc('brand-new.md', now - 1_000);
  const imported = doc('imported/hot.md', now - 2_000);
  const unreadOld = doc('unread-old.md', now - 90 * day);
  const docs = [edited, brandNew, imported, unreadOld, ...recentReads];
  expect(rankPrivateIndex(docs, new Map(), now)).toBe(docs);
  const entries = new Map(
    recentReads.map((d, i) => [
      d.relativePath,
      {
        readCount: i === 1 ? 10 : i === 0 ? 5 : 2,
        lastReadAt: i === 0 ? now - 60 * day : now - 10_000,
        lastSurfacedAt: 0,
      },
    ]),
  );
  entries.set('edited-today.md', {
    readCount: 1,
    lastReadAt: now - 200 * day,
    lastSurfacedAt: 0,
  });
  entries.set('imported/hot.md', {
    readCount: 99,
    lastReadAt: now,
    lastSurfacedAt: 0,
  });
  const ranked = rankPrivateIndex(docs, entries, now).map(
    (d) => d.relativePath,
  );
  expect(ranked[0]).toBe('read-001.md');
  expect(ranked[1]).toBe('edited-today.md');
  expect(ranked[7]).toBe('brand-new.md');
  expect(ranked.indexOf('read-002.md')).toBeLessThan(
    ranked.indexOf('read-000.md'),
  );
  expect(ranked.slice(0, 200)).toContain('edited-today.md');
  expect(ranked.slice(0, 200)).toContain('brand-new.md');
  expect(ranked.indexOf('unread-old.md')).toBeLessThan(
    ranked.indexOf('imported/hot.md'),
  );
  expect(ranked.at(-1)).toBe('imported/hot.md');
});
it('requeues a contended batch exactly once alongside fresh reads and supplies onCompromised', async () => {
  const lockfile = (await import('proper-lockfile')).default;
  const spy = vi
    .spyOn(lockfile, 'lock')
    .mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'ELOCKED' }),
    );
  const r = new MemoryUsageRecorder();
  const file = path.join(root, 'old.md');
  try {
    r.record(config, file, 'read');
    const writing = flushMemoryUsage();
    r.beginTurn();
    r.record(config, file, 'read');
    await writing;
    expect(spy).toHaveBeenCalledTimes(1);
    const lockOptions = spy.mock.calls[0]?.[1];
    expect(typeof lockOptions?.onCompromised).toBe('function');
    expect(() =>
      lockOptions?.onCompromised?.(new Error('ECOMPROMISED')),
    ).not.toThrow();
  } finally {
    spy.mockRestore();
  }
  await flushMemoryUsage();
  await flushMemoryUsage();
  expect((await readMemoryUsage(root)).entries.get('old.md')?.readCount).toBe(
    2,
  );
});
it('records usage when a user memory root is symlinked and accessed via realpath only', async () => {
  const realStore = path.join(base, 'dotfiles-memories');
  await fs.mkdir(realStore, { recursive: true });
  await fs.rm(root, { recursive: true, force: true });
  await fs.symlink(realStore, root, 'dir');
  const realFile = path.join(realStore, 'rule.md');
  await fs.writeFile(realFile, body);
  const r = new MemoryUsageRecorder();
  r.record(config, realFile, 'read');
  await flushMemoryUsage();
  expect((await readMemoryUsage(root)).entries.get('rule.md')?.readCount).toBe(
    1,
  );
});
it('tracks local-mode and trusted repo-local project roots while excluding team-memory', async () => {
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
  const project = path.join(base, 'local-proj');
  const localRoot = path.join(project, '.qwen', 'memory');
  await fs.mkdir(localRoot, { recursive: true });
  const old = path.join(localRoot, 'old.md');
  await fs.writeFile(old, body);
  await fs.utimes(old, 1, 1);
  await Promise.all(
    Array.from({ length: 260 }, async (_, i) => {
      const f = path.join(localRoot, `fresh-${i}.md`);
      await fs.writeFile(f, body);
      await fs.utimes(f, Date.now() / 1000 - i, Date.now() / 1000 - i);
    }),
  );
  const untrustedCfg = {
    getProjectRoot: () => project,
    getAutoMemoryPrompt: () => 'enabled',
    isTrustedFolder: () => false,
  } as unknown as Config;
  const trustedCfg = {
    ...untrustedCfg,
    isTrustedFolder: () => true,
  } as unknown as Config;
  const r = new MemoryUsageRecorder();
  r.record(untrustedCfg, old, 'read');
  await flushMemoryUsage();
  await expect(
    fs.stat(path.join(project, '.qwen', 'memory-usage.json')),
  ).rejects.toThrow();
  r.record(trustedCfg, old, 'read');
  await flushMemoryUsage();
  expect(
    (await readMemoryUsage(localRoot)).entries.get('old.md')?.readCount,
  ).toBe(1);
  expect(
    (
      await scanAutoMemoryIndexDocumentsFromRoot(localRoot, 'project')
    ).docs.some((d) => d.relativePath === 'old.md'),
  ).toBe(true);
  expect(
    (await rebuildAutoMemoryIndexAtRoot(localRoot, 'project')).split(
      '> WARNING',
    )[0],
  ).toContain('(old.md)');
  const teamRoot = path.join(project, '.qwen', 'team-memory');
  await fs.mkdir(teamRoot, { recursive: true });
  expect((await readMemoryUsage(teamRoot)).entries.size).toBe(0);

  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
  const repoProject = path.join(base, 'default-proj');
  const repoLocalRoot = path.join(repoProject, '.qwen', 'memory');
  await fs.mkdir(repoLocalRoot, { recursive: true });
  const repoOld = path.join(repoLocalRoot, 'old.md');
  await fs.writeFile(repoOld, body);
  await fs.utimes(repoOld, 1, 1);
  await Promise.all(
    Array.from({ length: 210 }, async (_, i) => {
      const f = path.join(repoLocalRoot, `n-${i}.md`);
      await fs.writeFile(f, body);
      await fs.utimes(f, Date.now() / 1000 - i, Date.now() / 1000 - i);
    }),
  );
  const repoCfg = {
    getProjectRoot: () => repoProject,
    getAutoMemoryPrompt: () => 'enabled',
    isTrustedFolder: () => true,
  } as unknown as Config;
  r.beginTurn();
  r.record(repoCfg, repoOld, 'read');
  await flushMemoryUsage();
  expect(
    (await readMemoryUsage(repoLocalRoot)).entries.get('old.md')?.readCount,
  ).toBe(1);
  expect(
    (
      await scanAutoMemoryIndexDocumentsFromRoot(repoLocalRoot, 'project')
    ).docs.some((d) => d.relativePath === 'old.md'),
  ).toBe(true);
});
it('routes user deltas to the recorded runtime base across workspaces and avoids cross-root flushes on read', async () => {
  vi.unstubAllEnvs();
  vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
  const baseA = path.join(base, 'ws-a');
  const baseB = path.join(base, 'ws-b');
  await fs.mkdir(path.join(baseA, 'memories'), { recursive: true });
  await fs.mkdir(path.join(baseB, 'memories'), { recursive: true });
  const r = new MemoryUsageRecorder();
  await Storage.runWithResolvedRuntimeBaseDir(baseA, async () => {
    r.record(
      {
        getProjectRoot: () => baseA,
        getAutoMemoryPrompt: () => 'enabled',
      } as unknown as Config,
      path.join(baseA, 'memories', 'x.md'),
      'read',
    );
  });
  // Reading project usage in baseB must not flush baseA's pending user ledger.
  const projB = await Storage.runWithResolvedRuntimeBaseDir(baseB, async () => {
    const pRoot = getAutoMemoryRoot(baseB);
    await fs.mkdir(pRoot, { recursive: true });
    return readMemoryUsage(pRoot);
  });
  expect(projB.entries.size).toBe(0);
  await expect(
    fs.stat(path.join(baseA, 'user-memory-usage.json')),
  ).rejects.toThrow();

  await Storage.runWithResolvedRuntimeBaseDir(baseB, async () => {
    await flushMemoryUsage();
  });
  const saved = JSON.parse(
    await fs.readFile(path.join(baseA, 'user-memory-usage.json'), 'utf8'),
  );
  expect(saved.entries['x.md']?.readCount).toBe(1);
  await expect(
    fs.stat(path.join(baseA, 'memory-usage.json')),
  ).rejects.toThrow();
});
it('records SearchMemoryTool search reads after success, skips explore/abort/team, and flushes cleanly in drain()', async () => {
  const topic = path.join(root, 'searchable.md');
  await fs.writeFile(
    topic,
    `---\nname: alpha-guide\ndescription: alpha-token guide\ntype: user\ncategory: tool_experience\nkeywords: [alpha-token, search-hook]\nusage_scenarios: [verify search usage]\n---\nalpha-token detailed body`,
  );
  const teamDir = path.join(base, '.qwen', 'team-memory');
  await fs.mkdir(teamDir, { recursive: true });
  await fs.writeFile(
    path.join(teamDir, 'team.md'),
    `---\nname: team-alpha\ndescription: alpha-token team doc\ntype: project\ncategory: tool_experience\nkeywords: [alpha-token, team-only]\nusage_scenarios: [team search]\n---\nalpha-token team body`,
  );
  const mgr = new MemoryManager();
  const recordSpy = vi.spyOn(mgr.usage, 'record');
  const toolConfig = {
    getProjectRoot: () => base,
    getAutoMemoryPrompt: () => 'enabled',
    getMemoryManager: () => mgr,
    getMemoryRecallMode: () => 'structured',
    getTeamMemoryEnabled: () => true,
    isTrustedFolder: () => true,
  } as unknown as Config;
  const tool = new SearchMemoryTool(toolConfig);

  await tool
    .build({ mode: 'explore', scopes: ['user'] })
    .execute(new AbortController().signal);
  expect(recordSpy).not.toHaveBeenCalled();

  const aborted = new AbortController();
  aborted.abort();
  await expect(
    tool
      .build({
        mode: 'search',
        keywords: ['alpha-token'],
        scopes: ['user'],
      })
      .execute(aborted.signal),
  ).rejects.toThrow();
  expect(recordSpy).not.toHaveBeenCalled();

  mgr.resetExhaustedBodyRefsForCurrentTurn();
  await tool
    .build({
      mode: 'search',
      keywords: ['alpha-token'],
      scopes: ['user', 'team'],
    })
    .execute(new AbortController().signal);
  expect(recordSpy).toHaveBeenCalledExactlyOnceWith(toolConfig, topic, 'read');

  // MemoryManager.drain() flushes pending reads to disk without calling readMemoryUsage.
  await mgr.drain();
  const raw = JSON.parse(
    await fs.readFile(path.join(base, 'user-memory-usage.json'), 'utf8'),
  );
  expect(raw.entries['searchable.md']?.readCount).toBe(1);

  // Idle drain({ timeoutMs }) leaves zero dangling timers.
  vi.useFakeTimers();
  const idleMgr = new MemoryManager();
  expect(await idleMgr.drain({ timeoutMs: 5_000 })).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it('re-ranks from usage while the shared directory-listing cache stays warm', async () => {
  const old = (now: number) => (now - 60 * 86_400_000) / 1000;
  const now = Date.now();
  await Promise.all(
    Array.from({ length: 210 }, async (_, i) => {
      const file = path.join(root, `t-${String(i).padStart(3, '0')}.md`);
      await fs.writeFile(file, body);
      await fs.utimes(file, old(now) - i, old(now) - i);
    }),
  );
  // The listing cache only stores fingerprints for settled directories.
  await new Promise((resolve) =>
    setTimeout(resolve, MIN_RACY_FILE_AGE_MS + 25),
  );
  const target = 't-209.md';
  const scan = () => scanAutoMemoryIndexDocumentsFromRoot(root, 'user');
  expect((await scan()).docs.some((d) => d.relativePath === target)).toBe(
    false,
  );

  const listing = () =>
    listTrustedMemoryMarkdownFilesCached(
      root,
      getMemoryRootTrustedAnchor(root),
      'MEMORY.md',
      { followRootSymlink: true },
    );
  await listing();
  expect((await listing()).cacheHit).toBe(true);
  const dirBefore = await fs.stat(root);

  const r = new MemoryUsageRecorder();
  r.record(config, path.join(root, target), 'read');
  await flushMemoryUsage();

  // Usage-only change: no topic or directory mutation, so the listing cache
  // must still serve the scan while ranking picks up the new read.
  expect((await fs.stat(root)).mtimeMs).toBe(dirBefore.mtimeMs);
  expect((await listing()).cacheHit).toBe(true);
  expect((await scan()).docs.some((d) => d.relativePath === target)).toBe(true);
});

it('records legacy reads of trusted repo-local topics outside the memory base', async () => {
  // Default mode (QWEN_CODE_MEMORY_LOCAL=0): the configured project root lives
  // under the memory base, while this trusted repo-local root does not, so the
  // recorder must use the project-root anchor fallback and read-file must not
  // gate recording on isAnyAutoMemPath (which omits repo-local roots).
  const project = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'mem-repo-')),
  );
  try {
    const localRoot = path.join(project, '.qwen', 'memory');
    await fs.mkdir(localRoot, { recursive: true });
    const topic = path.join(localRoot, 'legacy-topic.md');
    await fs.writeFile(topic, body);
    const recorder = new MemoryUsageRecorder();
    const cfg = {
      getFileService: () => new FileDiscoveryService(project),
      getFileSystemService: () => new StandardFileSystemService(),
      getTargetDir: () => project,
      getWorkspaceContext: () => createMockWorkspaceContext(project),
      storage: {
        getProjectTempDir: () => path.join(project, '.temp'),
        getProjectDir: () => path.join(project, '.project'),
      },
      getTruncateToolOutputThreshold: () => 2500,
      getTruncateToolOutputLines: () => 500,
      getContentGeneratorConfig: () => ({ modalities: {} }),
      getFileReadCache: () => new FileReadCache(),
      getFileReadCacheDisabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getProjectRoot: () => project,
      getAutoMemoryPrompt: () => 'enabled',
      getMemoryRecallMode: () => 'legacy',
      isTrustedFolder: () => true,
      getMemoryManager: () => ({ usage: recorder }),
    } as unknown as Config;
    await new ReadFileTool(cfg)
      .build({ file_path: topic })
      .execute(new AbortController().signal);
    await flushMemoryUsage();
    expect(
      (await readMemoryUsage(localRoot)).entries.get('legacy-topic.md')
        ?.readCount,
    ).toBe(1);
    expect(
      await fs.readFile(
        path.join(project, '.qwen', 'memory-usage.json'),
        'utf8',
      ),
    ).toContain('legacy-topic.md');
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
});

it('round-trips the ledger observation epoch instead of sliding it forward', async () => {
  const ledger = path.join(base, 'user-memory-usage.json');
  await fs.writeFile(
    ledger,
    JSON.stringify({ version: 1, since: 1234, entries: {} }),
  );
  const r = new MemoryUsageRecorder();
  r.record(config, path.join(root, 'epoch.md'), 'read');
  await flushMemoryUsage();
  expect(JSON.parse(await fs.readFile(ledger, 'utf8')).since).toBe(1234);
  expect((await readMemoryUsage(root)).since).toBe(1234);
});

it('keeps the newest lastReadAt when a contended batch merges into a newer one', async () => {
  const lockfile = (await import('proper-lockfile')).default;
  const spy = vi
    .spyOn(lockfile, 'lock')
    .mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'ELOCKED' }),
    );
  const clock = vi.spyOn(Date, 'now');
  const file = path.join(root, 'contended.md');
  const r = new MemoryUsageRecorder();
  try {
    clock.mockReturnValue(1_000_000);
    r.record(config, file, 'read');
    const first = flushMemoryUsage();
    clock.mockReturnValue(2_000_000);
    r.beginTurn();
    r.record(config, file, 'read');
    await first;
  } finally {
    spy.mockRestore();
    clock.mockRestore();
  }
  await flushMemoryUsage();
  await flushMemoryUsage();
  const entry = (await readMemoryUsage(root)).entries.get('contended.md');
  expect(entry?.readCount).toBe(2);
  expect(entry?.lastReadAt).toBe(2_000_000);
});

it('keeps a read-but-unedited topic in the read bucket and pins score tie-breaks', () => {
  const day = 86_400_000;
  const now = Date.UTC(2026, 11, 19);
  const doc = (relativePath: string, mtimeMs: number) =>
    ({ relativePath, mtimeMs }) as ScannedAutoMemoryDocument;
  // Read yesterday, edited three days ago: inside the fresh window but NOT
  // edited after the read, so it must not consume a fresh-reserve slot.
  const readNotEdited = doc('read-not-edited.md', now - 3 * day);
  const hot = doc('hot.md', now - 40 * day);
  const fresh = Array.from({ length: 30 }, (_, i) =>
    doc(`unread-${String(i).padStart(2, '0')}.md`, now - i * 1000),
  );
  const entries = new Map([
    [
      'read-not-edited.md',
      { readCount: 50, lastReadAt: now - day, lastSurfacedAt: 0 },
    ],
    ['hot.md', { readCount: 100, lastReadAt: now - day, lastSurfacedAt: 0 }],
  ]);
  const ranked = rankPrivateIndex(
    [readNotEdited, hot, ...fresh],
    entries,
    now,
  ).map((d) => d.relativePath);
  // Ranked by decayed score, not parked in the fresh reserve: the 30 unread
  // topics must all keep their reserve slots inside the interleaved prefix.
  expect(ranked[0]).toBe('hot.md');
  // A read-bucket doc is interleaved AFTER the first reserve doc; if the
  // edited-after-read clause is dropped it becomes reserve[0] and jumps ahead
  // of it, stealing a slot from the 30 unread topics.
  expect(ranked.indexOf('read-not-edited.md')).toBeGreaterThan(
    ranked.indexOf('unread-00.md'),
  );
  for (const f of fresh) expect(ranked).toContain(f.relativePath);

  // Equal decayed scores: order must fall back to lastReadAt, then mtime.
  const older = doc('tie-older.md', now - 40 * day);
  const newer = doc('tie-newer.md', now - 50 * day);
  const tied = new Map([
    [
      'tie-older.md',
      { readCount: 2, lastReadAt: now - 30 * day, lastSurfacedAt: 0 },
    ],
    [
      'tie-newer.md',
      { readCount: 4, lastReadAt: now - 90 * day, lastSurfacedAt: 0 },
    ],
  ]);
  // 2/(1+30/30) = 1 and 4/(1+90/30) = 1 → equal scores; newer lastReadAt wins
  // even though it is listed second and has the older mtime.
  expect(
    rankPrivateIndex([newer, older], tied, now).map((d) => d.relativePath),
  ).toEqual(['tie-older.md', 'tie-newer.md']);
});

it('enforces the entry cap and the byte cap without quarantining a valid ledger', async () => {
  const ledger = path.join(base, 'user-memory-usage.json');
  const longKey = (i: number) => `${'k'.repeat(1800)}-${i}.md`;
  const seeded: Record<string, unknown> = {};
  for (let i = 0; i < 4400; i++)
    seeded[longKey(i)] = { readCount: 1, lastReadAt: 1, lastSurfacedAt: 0 };
  const seedRaw = JSON.stringify({ version: 1, since: 1, entries: seeded });
  expect(Buffer.byteLength(seedRaw, 'utf8')).toBeLessThan(8 * 1024 * 1024);
  await fs.writeFile(ledger, seedRaw);

  const r = new MemoryUsageRecorder();
  for (let i = 4400; i < 5200; i++) {
    r.beginTurn();
    r.record(config, path.join(root, longKey(i)), 'read');
  }
  await flushMemoryUsage();

  const raw = await fs.readFile(ledger, 'utf8');
  expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(8 * 1024 * 1024);
  const parsed = JSON.parse(raw);
  expect(Object.keys(parsed.entries).length).toBeLessThanOrEqual(5000);
  expect(parsed.entries[longKey(5199)]?.readCount).toBe(1);
  expect((await fs.readdir(base)).some((n) => n.endsWith('.corrupted'))).toBe(
    false,
  );
});

it('waits for an in-flight flush of the same root before reading usage', async () => {
  const lockfile = (await import('proper-lockfile')).default;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const realLock = lockfile.lock.bind(lockfile);
  const spy = vi
    .spyOn(lockfile, 'lock')
    .mockImplementationOnce(
      async (...args: Parameters<typeof lockfile.lock>) => {
        await gate;
        return realLock(...args);
      },
    );
  try {
    const r = new MemoryUsageRecorder();
    r.record(config, path.join(root, 'inflight.md'), 'read');
    const flushing = flushMemoryUsage();
    const reading = readMemoryUsage(root);
    release();
    await flushing;
    expect((await reading).entries.get('inflight.md')?.readCount).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

it('records under an owner-bound workspace base rather than the process default', async () => {
  const otherBase = path.join(base, 'owner-base');
  const otherCwd = path.join(base, 'owner-cwd');
  await fs.mkdir(otherBase, { recursive: true });
  await fs.mkdir(otherCwd, { recursive: true });
  const owner = { cwd: otherCwd, memoryBaseDir: otherBase };
  const ownerRoot = getAutoMemoryRoot(otherCwd, owner);
  await fs.mkdir(ownerRoot, { recursive: true });
  const cfg = {
    getProjectRoot: () => otherCwd,
    getAutoMemoryPrompt: () => 'enabled',
    getProjectMemoryOwner: () => owner,
  } as unknown as Config;
  const r = new MemoryUsageRecorder();
  r.record(cfg, path.join(ownerRoot, 'owned.md'), 'read');
  await flushMemoryUsage();
  expect(
    (await readMemoryUsage(ownerRoot, owner)).entries.get('owned.md')
      ?.readCount,
  ).toBe(1);
  expect(
    await fs.readFile(
      path.join(path.dirname(ownerRoot), 'memory-usage.json'),
      'utf8',
    ),
  ).toContain('owned.md');
});

it('persists an ELOCKED requeue with no concurrent read under its recorded scope', async () => {
  vi.unstubAllEnvs();
  vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
  const wsA = path.join(base, 'requeue-a');
  const wsB = path.join(base, 'requeue-b');
  await fs.mkdir(path.join(wsA, 'memories'), { recursive: true });
  await fs.mkdir(path.join(wsB, 'memories'), { recursive: true });
  const lockfile = (await import('proper-lockfile')).default;
  const spy = vi
    .spyOn(lockfile, 'lock')
    .mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'ELOCKED' }),
    );
  const r = new MemoryUsageRecorder();
  try {
    await Storage.runWithResolvedRuntimeBaseDir(wsA, async () => {
      r.record(
        {
          getProjectRoot: () => wsA,
          getAutoMemoryPrompt: () => 'enabled',
        } as unknown as Config,
        path.join(wsA, 'memories', 'requeued.md'),
        'read',
      );
      await flushMemoryUsage();
    });
  } finally {
    spy.mockRestore();
  }
  // No further reads: the requeued batch must carry its own scope/anchor even
  // though the retry timer fires under a different runtime base.
  await Storage.runWithResolvedRuntimeBaseDir(wsB, async () => {
    await flushMemoryUsage();
    await flushMemoryUsage();
  });
  const saved = JSON.parse(
    await fs.readFile(path.join(wsA, 'user-memory-usage.json'), 'utf8'),
  );
  expect(saved.entries['requeued.md']?.readCount).toBe(1);
});

it('caps ledger entries independently of the byte budget', async () => {
  const ledger = path.join(base, 'user-memory-usage.json');
  const seeded: Record<string, unknown> = {};
  for (let i = 0; i < 4990; i++)
    seeded[`e-${i}.md`] = { readCount: 1, lastReadAt: 1, lastSurfacedAt: 0 };
  await fs.writeFile(
    ledger,
    JSON.stringify({ version: 1, since: 1, entries: seeded }),
  );
  const r = new MemoryUsageRecorder();
  for (let i = 4990; i < 5010; i++) {
    r.beginTurn();
    r.record(config, path.join(root, `e-${i}.md`), 'read');
  }
  await flushMemoryUsage();
  const raw = await fs.readFile(ledger, 'utf8');
  const parsed = JSON.parse(raw);
  // Well under the byte budget, so only the entry cap can trim this ledger.
  expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(8 * 1024 * 1024);
  expect(Object.keys(parsed.entries)).toHaveLength(5000);
  expect(parsed.entries['e-5009.md']?.readCount).toBe(1);
  expect(parsed.entries['e-0.md']).toBeUndefined();
});
