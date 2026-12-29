/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  truncateIndexContent,
  renderScopedMemoryIndexEntries,
  renderScopedMemoryIndexFileStates,
  type ScopedMemoryIndexFileState,
} from './memory-index.js';

describe('renderScopedMemoryIndexEntries', () => {
  it('uses the actual truncated, scope-labeled rendering without changing raw file states', () => {
    const raw = Array.from({ length: 220 }, (_, i) => `line ${i}`).join('\n');
    const states: ScopedMemoryIndexFileState[] = [
      { scope: 'user', indexPath: '/user/MEMORY.md', content: raw, timestamp: 1 },
      { scope: 'project', legacy: true, indexPath: '/legacy/MEMORY.md', content: ' legacy ', timestamp: 1 },
      { scope: 'project', indexPath: '/project/MEMORY.md', content: 'project', timestamp: 1 },
      { scope: 'project', indexPath: '/missing/MEMORY.md', content: '', timestamp: 0, retainIfMissing: true },
      { scope: 'project', indexPath: '/failed/MEMORY.md', content: '', timestamp: 0, loadError: 'denied' },
    ];
    const entries = renderScopedMemoryIndexEntries(states);
    expect(entries.map((entry) => entry.path)).toEqual([
      '/user/MEMORY.md', '/legacy/MEMORY.md', '/project/MEMORY.md',
    ]);
    expect(entries.map(({ fileType, scope }) => [fileType, scope])).toEqual([
      ['auto_memory', 'user'],
      ['auto_memory', 'project'],
      ['auto_memory', 'project'],
    ]);
    expect(entries[0].renderedText).toBe(
      `Contents of /user/MEMORY.md (user-scope auto-memory, persists across conversations):\n\n${truncateIndexContent(raw)}`,
    );
    expect(entries[0].renderedText).not.toContain('line 200');
    expect(entries[1].renderedText).toBe(
      'Contents of /legacy/MEMORY.md (legacy checkout auto-memory):\n\nlegacy',
    );
    expect(entries.map((entry) => entry.renderedText).join('\n\n')).toBe(
      renderScopedMemoryIndexFileStates(states),
    );
    expect(states[0].content).toBe(raw);
  });
});

describe('truncateIndexContent', () => {
  it('preserves an index within both limits without adding a notice', () => {
    const content = 'one\ntwo';

    expect(truncateIndexContent(content, 2, 7)).toBe(content);
  });

  it.each([
    {
      limit: 'lines',
      content: 'one\ntwo\nthree',
      maxLines: 2,
      maxBytes: 100,
      retained: 'one\ntwo',
      size: '3 lines (limit: 2)',
    },
    {
      limit: 'UTF-8 bytes',
      content: '用户\n参考',
      maxLines: 10,
      maxBytes: 7,
      retained: '用户',
      size: '13 bytes (limit: 7)',
    },
    {
      limit: 'both lines and bytes',
      content: 'one\ntwo\nthree',
      maxLines: 2,
      maxBytes: 5,
      retained: 'one',
      size: '3 lines and 13 bytes',
    },
  ])(
    'reports partial loading for $limit without requesting memory maintenance',
    ({ content, maxLines, maxBytes, retained, size }) => {
      expect(truncateIndexContent(content, maxLines, maxBytes)).toBe(
        `${retained}\n\n> WARNING: MEMORY.md is ${size}. Only part of it was loaded.`,
      );
    },
  );
});
