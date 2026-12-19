/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getTeamAutoMemoryRoot } from '../../memory/paths.js';
import {
  markEvictedMemoryBodies,
  preserveManagedMemoryReads,
  type MicrocompactMeta,
} from './microcompact.js';

describe('caller helpers', () => {
  it('keeps managed memory reads, resolving relative paths from the target dir', () => {
    const root = path.join(os.tmpdir(), 'qwen-mc-managed-memory');
    const teamRoot = getTeamAutoMemoryRoot(root);
    const preserve = preserveManagedMemoryReads({
      getProjectRoot: () => root,
      getTargetDir: () => teamRoot,
    } as Parameters<typeof preserveManagedMemoryReads>[0]);

    expect(preserve(path.join(teamRoot, 'notes.md'))).toBe(true);
    expect(preserve('notes.md')).toBe(true);
    expect(preserve(path.join(root, 'src', 'a.ts'))).toBe(false);
  });

  it('marks the memory bodies a microcompaction cleared', () => {
    const memoryManager = {
      markAllMemoryBodiesEvictedFromHistory: vi.fn(),
      markMemoryBodiesEvictedFromHistory: vi.fn(),
    };
    const meta = (unresolvedEvictedMemoryBodies: number) =>
      ({ unresolvedEvictedMemoryBodies }) as MicrocompactMeta;

    markEvictedMemoryBodies(memoryManager, meta(0));
    markEvictedMemoryBodies(memoryManager, meta(2));

    expect(
      memoryManager.markMemoryBodiesEvictedFromHistory,
    ).toHaveBeenCalledExactlyOnceWith([]);
    expect(
      memoryManager.markAllMemoryBodiesEvictedFromHistory,
    ).toHaveBeenCalledOnce();
  });
});
