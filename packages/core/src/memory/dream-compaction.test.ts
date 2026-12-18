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
  DREAM_OVERSIZED_HARD_BODY_CHARS,
  DREAM_OVERSIZED_SOFT_BODY_CHARS,
  DREAM_TOPIC_GROWTH_THRESHOLD,
  evaluateDreamCompactionPressure,
  formatDreamCompactionSummary,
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
    `  - ${name.toLowerCase()} details`,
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
  let memoryRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dream-compaction-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await ensureAutoMemoryScaffold(projectRoot);
    memoryRoot = getAutoMemoryRoot(projectRoot);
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

  it('prioritizes hard-oversized and soft-oversized files while excluding pinned/ and archive/', async () => {
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    await fs.mkdir(path.join(memoryRoot, 'pinned'), { recursive: true });
    await fs.mkdir(path.join(memoryRoot, 'archive', 'project'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(memoryRoot, 'project', 'short.md'),
      makeTopic('Short', 'Concise note.'),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'soft-long.md'),
      makeTopic('Soft Long', 'a'.repeat(DREAM_OVERSIZED_SOFT_BODY_CHARS + 200)),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'hard-long.md'),
      makeTopic('Hard Long', 'b'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 500)),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'pinned', 'huge-rule.md'),
      makeTopic(
        'Pinned Rule',
        'p'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 900),
      ),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'archive', 'project', 'retired.md'),
      makeTopic('Retired', 'r'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 900)),
    );

    const plan = await analyzeDreamCompaction(memoryRoot, 'project');

    // Active topics include pinned/ (indexed) and exclude archive/.
    expect(plan.metrics.activeTopics).toBe(4);
    expect(plan.metrics.oversizedTopics).toBe(2);
    expect(plan.metrics.hardOversizedTopics).toBe(1);
    expect(plan.candidates.map((c) => c.relativePath)).toEqual([
      'project/hard-long.md',
      'project/soft-long.md',
    ]);
    expect(plan.candidates[0]?.reasons).toEqual(['hard_oversized']);
    expect(plan.candidates[1]?.reasons).toEqual(['oversized']);
  });

  it('bounds the priority batch and reports deferred candidates', async () => {
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    for (let i = 0; i < 5; i++) {
      await fs.writeFile(
        path.join(memoryRoot, 'project', `oversized-${i}.md`),
        makeTopic(
          `Oversized ${i}`,
          'x'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + (i + 1) * 100),
        ),
      );
    }

    const plan = await analyzeDreamCompaction(memoryRoot, 'project', {
      batchLimit: 2,
    });

    expect(plan.candidates).toHaveLength(2);
    expect(plan.totalCandidates).toBe(5);
    expect(plan.deferredCandidateCount).toBe(3);
    expect(plan.candidates.map((c) => c.relativePath)).toEqual([
      'project/oversized-4.md',
      'project/oversized-3.md',
    ]);

    const promptSection = renderDreamPriorityPromptSection(plan);
    expect(promptSection).toContain('showing 2 of 5 attention candidates');
    expect(promptSection).toContain('3 deferred for later runs');
    expect(promptSection).toContain('project/oversized-4.md');
    expect(promptSection).not.toContain('project/oversized-0.md');
  });

  it('measures index omissions and prioritizes omitted topics', async () => {
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    for (let i = 0; i < 205; i++) {
      await fs.writeFile(
        path.join(
          memoryRoot,
          'project',
          `topic-${String(i).padStart(3, '0')}.md`,
        ),
        makeTopic(`Topic ${i}`, `Fact ${i}.`),
      );
    }

    const plan = await analyzeDreamCompaction(memoryRoot, 'project', {
      batchLimit: 10,
    });

    expect(plan.metrics.activeTopics).toBe(205);
    expect(plan.metrics.omittedTopics).toBeGreaterThanOrEqual(5);
    expect(plan.metrics.indexChars).toBeGreaterThan(0);
    // `.every()` below is vacuous on an empty batch, so pin that each omitted
    // topic actually became a candidate.
    expect(plan.totalCandidates).toBe(plan.metrics.omittedTopics);
    expect(
      plan.candidates.every((c) => c.reasons.includes('omitted_from_index')),
    ).toBe(true);
    expect(evaluateDreamCompactionPressure(plan, {})).toBe('index_omissions');
  });

  it('evaluates compaction pressure and suppresses re-triggering on unchanged fingerprints', async () => {
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });
    await fs.writeFile(
      path.join(memoryRoot, 'project', 'verbose.md'),
      makeTopic('Verbose', 'v'.repeat(DREAM_OVERSIZED_HARD_BODY_CHARS + 200)),
    );

    const plan = await analyzeDreamCompaction(memoryRoot, 'project');
    expect(evaluateDreamCompactionPressure(plan, {})).toBe('oversized_bodies');
    // Unchanged oversized file must not trigger another run.
    expect(
      evaluateDreamCompactionPressure(plan, {
        lastDreamLibraryFingerprint: plan.fingerprint,
      }),
    ).toBeUndefined();

    // Small library growth triggers topic_growth when count increased enough.
    const smallPlan = {
      ...plan,
      metrics: {
        ...plan.metrics,
        activeTopics: 25,
        omittedTopics: 0,
        oversizedTopics: 0,
        hardOversizedTopics: 0,
      },
      fingerprint: 'new-fingerprint',
    };
    expect(
      evaluateDreamCompactionPressure(smallPlan, {
        lastDreamLibraryFingerprint: 'old-fingerprint',
        lastDreamActiveTopicCount: 25 - DREAM_TOPIC_GROWTH_THRESHOLD,
      }),
    ).toBe('topic_growth');
  });

  it('formats aggregate-only summary without exposing file names or memory text', () => {
    const beforePlan = {
      metrics: {
        activeTopics: 205,
        totalBodyChars: 42000,
        indexChars: 24900,
        omittedTopics: 8,
        oversizedTopics: 6,
        hardOversizedTopics: 2,
      },
      fingerprint: 'a',
      candidates: [
        {
          relativePath: 'project/secret-outage.md',
          bodyChars: 4000,
          reasons: ['hard_oversized' as const],
        },
      ],
      totalCandidates: 10,
      deferredCandidateCount: 0,
    };
    const afterPlan = {
      metrics: {
        activeTopics: 198,
        totalBodyChars: 31000,
        indexChars: 22100,
        omittedTopics: 1,
        oversizedTopics: 2,
        hardOversizedTopics: 0,
      },
      fingerprint: 'b',
      candidates: [],
      totalCandidates: 3,
      deferredCandidateCount: 0,
    };

    const report = buildDreamCompactionReport({
      beforePlan,
      afterPlan,
      shortenedEntries: 4,
      mergedEntries: 5,
      archivedEntries: 2,
    });
    const summary = formatDreamCompactionSummary(
      'Managed auto-memory dream (agent)',
      report,
    );

    expect(summary).toBe(
      'Managed auto-memory dream (agent): topics 205->198, body 42000->31000 chars, index 24900->22100 chars, omitted 8->1 (shortened 4, merged 5, archived 2, deferred 3).',
    );
    expect(summary).not.toContain('secret-outage');
    expect(summary).not.toContain('.md');
  });
});
