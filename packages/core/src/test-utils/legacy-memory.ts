/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'vitest';
import { buildLegacyRelevantAutoMemoryPrompt } from '../memory/recall.js';
export const memoryDocument = (filePath: string, body: string) => ({
  type: 'user' as const,
  scope: 'user' as const,
  filePath,
  relativePath: filePath.split('/').at(-1)!,
  filename: filePath.split('/').at(-1)!,
  category: 'uncategorized' as const,
  title: 'User Memory',
  description: 'User preferences',
  keywords: ['preference'],
  usageScenarios: ['When user preferences are relevant'],
  body,
  mtimeMs: 1,
});

export function legacyRecall(
  selectedDocs: Array<ReturnType<typeof memoryDocument>>,
) {
  const prompt = buildLegacyRelevantAutoMemoryPrompt(selectedDocs);
  return {
    prompt,
    focusedPrompt: prompt,
    selectedDocs,
    strategy: 'model' as const,
  };
}
export function expectLegacyReminder(text: string | undefined) {
  expect(text).toMatch(/^<system-reminder>\n/);
  expect(text).toMatch(/\n<\/system-reminder>$/);
  expect(text).toContain(
    'Automatically recalled saved context, not a new user request.',
  );
  expect(text).toContain('Do not acknowledge these memories separately.');
}
