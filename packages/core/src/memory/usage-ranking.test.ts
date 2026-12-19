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
  await fs.writeFile(ledger, Buffer.alloc(8 * 1024 * 1024 + 16, 'a'));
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
