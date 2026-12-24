/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_INDEX_LINE_CHARS, parseIndexEntry } from './index-budget.js';
import { rebuildAutoMemoryIndexAtRoot } from './indexer.js';

describe('persisted memory index line budget', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-budget-'));
    await fs.mkdir(path.join(root, 'reference'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    ['project', 'markdownlint-fix-config.md', 'T'.repeat(120), 'hook'],
    ['user', 'markdownlint-fix-config.md', 'T'.repeat(108), 'd'.repeat(24)],
    ['project', 'space (test).md', '🎯'.repeat(60), 'd'.repeat(80)],
    ['user', '文档.md', '字'.repeat(120), '详情'.repeat(12)],
  ] as const)(
    'fits the description and an intact %s path %s',
    async (scope, name, title, description) => {
      const relativePath = 'reference/' + name;
      const source = [
        '---',
        'name: ' + title,
        'description: ' + description,
        'type: reference',
        '---',
        'Body.',
        '',
      ].join('\n');
      await fs.writeFile(path.join(root, relativePath), source);
      const result = await rebuildAutoMemoryIndexAtRoot(root, scope);
      const line = await fs.readFile(path.join(root, 'MEMORY.md'), 'utf8');
      expect(result).toBe(line);
      expect(line.length).toBeLessThanOrEqual(MAX_INDEX_LINE_CHARS);
      const entry = parseIndexEntry(line);
      expect(entry?.description?.length).toBeGreaterThanOrEqual(
        Math.min(description.length, 24),
      );
      if (description.length <= 24)
        expect(entry?.description).toBe(description);
      expect(line).not.toContain('\uFFFD');
      const target = entry?.link.match(/\]\(([^)]+)\)$/)?.[1];
      expect(decodeURIComponent(target ?? '')).toBe(relativePath);
      expect(await fs.readFile(path.join(root, relativePath), 'utf8')).toBe(
        source,
      );
      expect(await rebuildAutoMemoryIndexAtRoot(root, scope)).toBe(line);
    },
  );
});
