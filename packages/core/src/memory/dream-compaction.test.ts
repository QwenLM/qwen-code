/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  analyzeDreamCompaction,
  buildDreamCompactionReport,
  countShortenedDreamEntries,
  DREAM_OVERSIZED_HARD_BODY_CHARS,
  DREAM_OVERSIZED_SOFT_BODY_CHARS,
  type DreamCompactionPlan,
  formatDreamCompactionSummary,
  isProtectedDreamRelativePath,
  renderDreamPriorityPromptSection,
} from './dream-compaction.js';
import { clearAutoMemoryRootCache, getAutoMemoryRoot } from './paths.js';
import { ensureAutoMemoryScaffold } from './store.js';

function makeTopic(name: string, body: string, description = name): string {
  return [
    '---',
    'type: project',
    `name: ${name}`,
    `description: ${description}`,
    'category: common_pitfall',
    'keywords:',
    `  - ${name.toLowerCase()}`,
    `  - ${name.toLowerCase()} notes`,
    'usage_scenarios:',
    `  - Applying ${name}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

describe('dream-compaction', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dream-compaction-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await ensureAutoMemoryScaffold(projectRoot);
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

  it('recognizes top-level pinned/ and archive/ as protected case-insensitively', () => {
    expect(isProtectedDreamRelativePath('pinned/rule.md')).toBe(true);
    expect(isProtectedDreamRelativePath('Pinned/sub/rule.md')).toBe(true);
    expect(isProtectedDreamRelativePath('archive/old.md')).toBe(true);
    expect(isProtectedDreamRelativePath('ARCHIVE/project/old.md')).toBe(true);
    expect(isProtectedDreamRelativePath('project/pinned/note.md')).toBe(false);
    expect(isProtectedDreamRelativePath('project/archive/note.md')).toBe(false);
  });

  it('ranks oversized files first, excludes pinned/ and archive/, and bounds the batch', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    await fs.mkdir(path.join(memoryRoot, 'pinned'), { recursive: true });
    await fs.mkdir(path.join(memoryRoot, 'archive', 'project'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(memoryRoot, 'project', 'hard-large.md'),
      makeTopic(
        'Hard Large',
        'a'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 500),
      ),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'hard-smaller.md'),
      makeTopic(
        'Hard Smaller',
        'b'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 100),
      ),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'soft.md'),
      makeTopic('Soft', 'c'.repeat(DREAM_OVERSIZED_SOFT_BODY_CHARS + 200)),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'concise.md'),
      makeTopic('Concise', 'Short note.'),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'pinned', 'huge-pinned.md'),
      makeTopic(
        'Huge Pinned',
        'p'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 900),
      ),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'archive', 'project', 'huge-archived.md'),
      makeTopic(
        'Huge Archived',
        'z'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 900),
      ),
    );

    const plan = await analyzeDreamCompaction(memoryRoot, 'project', {
      batchLimit: 2,
    });

    expect(plan.metrics.activeTopics).toBe(5);
    expect(plan.metrics.hardOversizedTopics).toBe(2);
    expect(plan.metrics.oversizedTopics).toBe(3);
    expect(plan.totalCandidates).toBe(3);
    expect(plan.deferredCandidateCount).toBe(1);
    expect(plan.candidates.map((c) => c.relativePath)).toEqual([
      'project/hard-large.md',
      'project/hard-smaller.md',
    ]);
    expect(plan.candidates[0]?.reasons).toEqual(['hard_oversized']);

    const promptSection = renderDreamPriorityPromptSection(plan);
    expect(promptSection).toContain('project/hard-large.md');
    expect(promptSection).toContain('1 deferred for later runs');
    expect(promptSection).not.toContain('huge-pinned.md');
    expect(promptSection).not.toContain('huge-archived.md');
  });

  it('surfaces topics omitted from MEMORY.md as priority candidates', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    const count = 205;
    await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        fs.writeFile(
          path.join(
            memoryRoot,
            'project',
            `topic-${String(idx).padStart(3, '0')}.md`,
          ),
          makeTopic(`Topic ${idx}`, `Short durable fact ${idx}.`),
        ),
      ),
    );

    const plan = await analyzeDreamCompaction(memoryRoot, 'project');
    expect(plan.metrics.activeTopics).toBe(count);
    expect(plan.metrics.omittedTopics).toBeGreaterThanOrEqual(5);
    expect(plan.candidates.length).toBeGreaterThan(0);
    expect(plan.capacity?.paths).toEqual(
      plan.candidates.map((c) => c.relativePath),
    );
    expect(
      plan.candidates.every((c) => c.reasons.includes('omitted_from_index')),
    ).toBe(true);
  });

  it('counts only genuinely shortened parsed bodies and formats aggregate-only summaries', () => {
    const before = new Map<string, { bodyChars?: number }>([
      ['project/a.md', { bodyChars: 3_000 }],
      ['project/b.md', { bodyChars: 800 }],
      ['project/unparsed.md', { bodyChars: undefined }],
    ]);
    const after = new Map<string, { bodyChars?: number }>([
      ['project/a.md', { bodyChars: 600 }],
      ['project/b.md', { bodyChars: 900 }],
      ['project/unparsed.md', { bodyChars: 400 }],
    ]);
    expect(countShortenedDreamEntries(before, after)).toBe(1);
    expect(
      countShortenedDreamEntries(before, after, new Set(['project/b.md'])),
    ).toBe(0);

    const beforePlan: DreamCompactionPlan = {
      metrics: {
        activeTopics: 10,
        totalBodyChars: 12_000,
        indexChars: 1_500,
        omittedTopics: 2,
        oversizedTopics: 3,
        hardOversizedTopics: 1,
      },
      candidates: [],
      totalCandidates: 13,
      deferredCandidateCount: 1,
    };
    const afterPlan: DreamCompactionPlan = {
      metrics: {
        activeTopics: 8,
        totalBodyChars: 5_000,
        indexChars: 1_100,
        omittedTopics: 0,
        oversizedTopics: 1,
        hardOversizedTopics: 0,
      },
      candidates: [],
      totalCandidates: 7,
      deferredCandidateCount: 0,
    };
    const report = buildDreamCompactionReport({
      beforePlan,
      afterPlan,
      shortenedEntries: 2,
      mergedEntries: 1,
      deletedEntries: 2,
    });
    expect(report.deferredEntries).toBe(1);
    expect(
      formatDreamCompactionSummary('Managed auto-memory dream (agent)', report),
    ).toBe(
      'Managed auto-memory dream (agent): topics 10->8, body 12000->5000 chars, index 1500->1100 chars, omitted 2->0 (shortened 2, merged 1, deleted 2, deferred 1).',
    );

    // A file this run processed that legitimately stays oversized or omitted is
    // a remaining candidate, not work this batch deferred.
    expect(
      buildDreamCompactionReport({
        beforePlan: {
          ...beforePlan,
          totalCandidates: 1,
          deferredCandidateCount: 0,
        },
        afterPlan,
        shortenedEntries: 1,
        mergedEntries: 0,
        deletedEntries: 0,
      }).deferredEntries,
    ).toBe(0);
  });
});
