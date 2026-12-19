/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type { SessionLocation } from '@qwen-code/qwen-code-core';
import {
  clearChatsDirIndexCacheForTesting,
  resolvePersistedSessionIdForRestoreCached,
  type RestoreSessionLookupService,
} from './session-load-helpers.js';

const SESSION_A = '11111111-2222-4333-8444-555555555555';

// Valid SESSION_FILE_PATTERN names (32 hex chars + .jsonl), distinct per seed,
// for simulating large directory listings without creating real files.
function makeSessionFileNames(count: number, seed = 0): string[] {
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    names.push(
      `${(seed * 1_000_000 + i).toString(16).padStart(32, '0')}.jsonl`,
    );
  }
  return names;
}

describe('chats-dir index byte-budget classes', () => {
  const tempDirs: string[] = [];
  const syntheticNamesByDir = new Map<string, string[]>();
  const readdirCalls = new Map<string, number>();
  let readdirSpy: MockInstance<typeof fs.promises.readdir>;

  beforeEach(() => {
    clearChatsDirIndexCacheForTesting();
    syntheticNamesByDir.clear();
    readdirCalls.clear();
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation(((
      target: fs.PathLike,
      options?: unknown,
    ) => {
      const key = String(target);
      readdirCalls.set(key, (readdirCalls.get(key) ?? 0) + 1);
      const names = syntheticNamesByDir.get(key);
      if (names) return Promise.resolve(names);
      return realReaddir(target, options as never);
    }) as typeof fs.promises.readdir);
  });

  afterEach(() => {
    readdirSpy.mockRestore();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeDir(prefix: string, fileCount: number, seed: number): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(root);
    const activeDir = path.join(root, 'chats');
    fs.mkdirSync(path.join(activeDir, 'archive'), { recursive: true });
    syntheticNamesByDir.set(activeDir, [
      ...makeSessionFileNames(fileCount, seed),
      `${SESSION_A}.jsonl`,
    ]);
    return activeDir;
  }

  function lookup(activeDir: string) {
    const service: RestoreSessionLookupService = {
      getChatsDirForArchiveState: (state) =>
        state === 'archived' ? path.join(activeDir, 'archive') : activeDir,
      getSessionLocation: vi.fn(async () => 'active' as SessionLocation),
      findSessionIdIgnoringCase: vi.fn(async () => undefined),
    };
    return resolvePersistedSessionIdForRestoreCached(
      service,
      SESSION_A,
      vi.fn(async () => undefined),
      { nowMs: () => Date.now() + 5_000 },
    );
  }

  const reads = (dir: string) => readdirCalls.get(dir) ?? 0;

  it('prunes each byte-budget class independently without evicting the other class', async () => {
    // 20 shared-class dirs x 848,732 B (~828.8 KiB) overflow the 16 MiB shared
    // budget.
    const shared: string[] = [];
    for (let i = 0; i < 20; i++) {
      shared.push(makeDir('qwen-s6-cls-shared-', 4000, i));
    }
    for (const dir of shared)
      await expect(lookup(dir)).resolves.toBe(SESSION_A);
    // Two oversized-class dirs (16,960,732 B ~16.2 MiB each) fit the 64 MiB
    // oversized budget.
    const oversized = [
      makeDir('qwen-s6-cls-over-', 80_000, 100),
      makeDir('qwen-s6-cls-over-', 80_000, 101),
    ];
    for (const dir of oversized) {
      await expect(lookup(dir)).resolves.toBe(SESSION_A);
    }
    const sharedReadsBefore = reads(shared[1]!);
    const overReadsBefore = reads(oversized[0]!);

    // Overflow the oversized budget: only the oldest oversized entry goes.
    const over2 = makeDir('qwen-s6-cls-over-', 80_000, 102);
    const over3 = makeDir('qwen-s6-cls-over-', 80_000, 103);
    await expect(lookup(over2)).resolves.toBe(SESSION_A);
    await expect(lookup(over3)).resolves.toBe(SESSION_A);
    await expect(lookup(oversized[1]!)).resolves.toBe(SESSION_A);
    expect(reads(oversized[1]!)).toBe(1); // still cached
    expect(reads(shared[1]!)).toBe(sharedReadsBefore); // shared untouched

    // Overflow the shared budget: only shared entries go, oversized stays.
    const overReadsNow = reads(oversized[1]!);
    for (let i = 20; i < 24; i++) {
      const dir = makeDir('qwen-s6-cls-shared-', 4000, i);
      await expect(lookup(dir)).resolves.toBe(SESSION_A);
    }
    expect(reads(oversized[1]!)).toBe(overReadsNow); // oversized untouched
    await expect(lookup(shared[19]!)).resolves.toBe(SESSION_A);
    expect(reads(shared[19]!)).toBe(1); // newest shared still cached

    // Last: the oldest oversized entry was evicted by the oversized overflow,
    // so revisiting it re-reads (done last to avoid re-insert cascades).
    await expect(lookup(oversized[0]!)).resolves.toBe(SESSION_A);
    expect(reads(oversized[0]!)).toBe(overReadsBefore + 1);
  });

  it('serving a directory above the oversized budget leaves cached oversized entries intact', async () => {
    const oversized = makeDir('qwen-s6-cls-keep-', 80_000, 200);
    await expect(lookup(oversized)).resolves.toBe(SESSION_A);
    expect(reads(oversized)).toBe(1);

    // 67,840,732 B ~64.7 MiB: above the 64 MiB oversized cap, served uncached.
    const huge = makeDir('qwen-s6-cls-huge-', 320_000, 201);
    await expect(lookup(huge)).resolves.toBe(SESSION_A);
    expect(reads(huge)).toBe(1);
    await expect(lookup(huge)).resolves.toBe(SESSION_A);
    expect(reads(huge)).toBe(2); // never cached

    // The previously cached oversized entry must survive the huge serve.
    await expect(lookup(oversized)).resolves.toBe(SESSION_A);
    expect(reads(oversized)).toBe(1);
  });
});
