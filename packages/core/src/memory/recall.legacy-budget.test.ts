/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  buildLegacyRelevantAutoMemoryPrompt,
  MAX_LEGACY_RECALL_PROMPT_CHARS,
  MAX_RELEVANT_DOCS,
  resolveRelevantAutoMemoryPromptForQuery,
} from './recall.js';
import { selectRelevantAutoMemoryDocumentsByModel } from './relevanceSelector.js';
import {
  MAX_MEMORY_DESCRIPTION_CHARS,
  MAX_MEMORY_TITLE_CHARS,
  rereadAutoMemoryDocument,
  scanAllAutoMemoryTopicDocuments,
  scanAllUserAutoMemoryTopicDocuments,
  type ScannedAutoMemoryDocument,
} from './scan.js';

vi.mock('./scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./scan.js')>();
  return {
    ...actual,
    scanAllAutoMemoryTopicDocuments: vi.fn(),
    scanAllUserAutoMemoryTopicDocuments: vi.fn().mockResolvedValue([]),
    rereadAutoMemoryDocument: vi.fn(),
  };
});

vi.mock('./relevanceSelector.js', () => ({
  selectRelevantAutoMemoryDocumentsByModel: vi.fn(),
}));

vi.mock('../telemetry/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/index.js')>()),
  logMemoryRecall: vi.fn(),
}));

function makeDoc(
  index: number,
  overrides: Partial<ScannedAutoMemoryDocument> = {},
): ScannedAutoMemoryDocument {
  return {
    scope: 'project',
    type: 'feedback',
    filePath: `/tmp/memory/feedback/doc-${index}.md`,
    relativePath: `feedback/doc-${index}.md`,
    filename: `doc-${index}.md`,
    title: `Feedback Doc ${index}`,
    description: `Concise description ${index}`,
    category: 'common_pitfall',
    keywords: ['legacy recall'],
    usageScenarios: ['checking legacy recall'],
    body: `Body content for doc ${index}.`,
    mtimeMs: Date.now() - index * 1000,
    ...overrides,
  };
}

describe('buildLegacyRelevantAutoMemoryPrompt description and prompt budgets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(scanAllUserAutoMemoryTopicDocuments).mockResolvedValue([]);
    vi.mocked(rereadAutoMemoryDocument).mockImplementation(async (doc) => doc);
  });

  it('caps and sanitizes oversized doc.description and doc.title', () => {
    const oversizedDescription = `prefix\n\t${'D'.repeat(50_000)}TAIL_MARKER`;
    const oversizedTitle = `title\n${'T'.repeat(1_000)}TITLE_TAIL`;
    const doc = makeDoc(1, {
      title: oversizedTitle,
      description: oversizedDescription,
      body: 'Short body.',
    });

    const prompt = buildLegacyRelevantAutoMemoryPrompt([doc]);
    const lines = prompt.split('\n');
    const headingLine = lines.find((line) => line.startsWith('### '));
    const savedIndex = lines.findIndex((line) => line.startsWith('Saved '));
    const descriptionLine = lines[savedIndex + 1] ?? '';

    expect(headingLine).toBeDefined();
    expect(headingLine).not.toContain('TITLE_TAIL');
    // Heading format: "### <title> (<relativePath>)"
    const renderedTitle = headingLine!.slice(
      '### '.length,
      headingLine!.lastIndexOf(' ('),
    );
    expect(renderedTitle.length).toBe(MAX_MEMORY_TITLE_CHARS);

    expect(descriptionLine.length).toBe(MAX_MEMORY_DESCRIPTION_CHARS);
    expect(descriptionLine.startsWith('prefix ')).toBe(true);
    expect(descriptionLine).not.toContain('TAIL_MARKER');
    expect(prompt.length).toBeLessThan(2_000);
  });

  it('enforces the overall prompt character budget and appends an omission notice', () => {
    const docs = Array.from({ length: 12 }, (_, index) =>
      makeDoc(index + 1, {
        description: `Desc ${index + 1} ${'x'.repeat(MAX_MEMORY_DESCRIPTION_CHARS)}`,
        body: `Body ${index + 1} ${'b'.repeat(1_500)}`,
      }),
    );

    const prompt = buildLegacyRelevantAutoMemoryPrompt(docs);

    expect(prompt.length).toBeLessThanOrEqual(MAX_LEGACY_RECALL_PROMPT_CHARS);
    expect(prompt).toContain('### Feedback Doc 1 ');
    expect(prompt).not.toContain('### Feedback Doc 12 ');
    expect(prompt).toMatch(
      /> NOTE: \d+ additional relevant memor(?:y|ies) omitted for prompt budget\.\n<\/system-reminder>$/,
    );
  });

  it('returns an empty prompt when the character budget cannot fit even one doc', () => {
    const doc = makeDoc(1, { body: 'x'.repeat(400) });

    expect(buildLegacyRelevantAutoMemoryPrompt([doc], 200)).toBe('');
  });

  it('trims selectedDocs in legacy mode to match documents delivered within the prompt budget', async () => {
    const manyDocs = Array.from({ length: 10 }, (_, index) =>
      makeDoc(index + 1, {
        description: `Shared query desc ${index + 1} ${'d'.repeat(500)}`,
        body: `Shared query body ${index + 1} ${'b'.repeat(1_200)}`,
      }),
    );
    vi.mocked(scanAllAutoMemoryTopicDocuments).mockResolvedValue(manyDocs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue(
      manyDocs,
    );
    const config = {
      getManagedAutoMemoryEnabled: vi.fn().mockReturnValue(true),
      getMemoryRecallMode: vi.fn().mockReturnValue('legacy'),
      getTeamMemoryEnabled: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'Shared query body',
      { config, limit: 10 },
    );

    expect(result.prompt.length).toBeLessThanOrEqual(
      MAX_LEGACY_RECALL_PROMPT_CHARS,
    );
    expect(result.selectedDocs.length).toBeGreaterThan(0);
    expect(result.selectedDocs.length).toBeLessThan(manyDocs.length);
    for (const doc of result.selectedDocs) {
      expect(result.prompt).toContain(`(${doc.relativePath})`);
    }
    const deliveredPaths = new Set(result.selectedDocs.map((d) => d.filePath));
    for (const doc of manyDocs) {
      if (!deliveredPaths.has(doc.filePath)) {
        expect(result.prompt).not.toContain(`(${doc.relativePath})`);
      }
    }
  });

  it('keeps every cap-sized doc of a default-limit legacy recall inside the budget', async () => {
    // No `limit`: the shipped legacy caller passes none, so this recall selects
    // at most MAX_RELEVANT_DOCS docs and the budget must still fit all of them.
    // Derive the count from the constant, and age every doc past one day so the
    // staleness note a real memory appends is inside the measured worst case.
    const capSizedDocs = Array.from({ length: MAX_RELEVANT_DOCS }, (_, index) =>
      makeDoc(index + 1, {
        title: `Cap ${index + 1} ${'t'.repeat(MAX_MEMORY_TITLE_CHARS)}`,
        description: 'd'.repeat(MAX_MEMORY_DESCRIPTION_CHARS),
        body: `Cap body ${index + 1} ${'b'.repeat(2_400)}`,
        mtimeMs: Date.now() - (30 + index) * 24 * 60 * 60 * 1000,
      }),
    );
    vi.mocked(scanAllAutoMemoryTopicDocuments).mockResolvedValue(capSizedDocs);
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue(
      capSizedDocs,
    );
    const config = {
      getManagedAutoMemoryEnabled: vi.fn().mockReturnValue(true),
      getMemoryRecallMode: vi.fn().mockReturnValue('legacy'),
      getTeamMemoryEnabled: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    const result = await resolveRelevantAutoMemoryPromptForQuery(
      '/tmp/project',
      'Cap body',
      { config },
    );

    expect(result.selectedDocs).toHaveLength(capSizedDocs.length);
    for (const doc of capSizedDocs) {
      expect(result.prompt).toContain(`(${doc.relativePath})`);
    }
    expect(result.prompt).not.toContain('omitted for prompt budget');
    expect(result.prompt.length).toBeLessThanOrEqual(
      MAX_LEGACY_RECALL_PROMPT_CHARS,
    );
  });
});
