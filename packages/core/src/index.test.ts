/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  GeminiChat,
  GeminiClient,
  GeminiEventType,
  LlmChat,
  LlmClient,
  LlmEventType,
} from './index.js';
import { LlmChat as LegacyPathLlmChat } from './core/geminiChat.js';
import {
  GeminiContentGenerator as LegacyPathGeminiContentGenerator,
  createGeminiContentGenerator as legacyCreateGeminiContentGenerator,
} from './core/geminiContentGenerator/index.js';
import { GeminiContentGenerator as LegacyLeafGeminiContentGenerator } from './core/geminiContentGenerator/geminiContentGenerator.js';
import {
  LlmContentGenerator,
  createLlmContentGenerator,
} from './core/llm-content-generator/index.js';
import { isValidNonThoughtTextPart as rootValidityHelper } from './index.js';
import { isValidNonThoughtTextPart as llmChatPathValidityHelper } from './core/llm-chat.js';
import { isValidNonThoughtTextPart as definingModuleValidityHelper } from './core/response-validity.js';

describe('deprecated LLM rename aliases', () => {
  it('keeps the published class, enum, and module-path aliases', () => {
    expect(GeminiClient).toBe(LlmClient);
    expect(GeminiChat).toBe(LlmChat);
    expect(GeminiEventType).toBe(LlmEventType);
    expect(LegacyPathLlmChat).toBe(LlmChat);
    expect(LegacyPathGeminiContentGenerator).toBe(LlmContentGenerator);
    expect(LegacyLeafGeminiContentGenerator).toBe(LlmContentGenerator);
    expect(legacyCreateGeminiContentGenerator).toBe(createLlmContentGenerator);
  });
});

describe('moved helpers', () => {
  it('keeps isValidNonThoughtTextPart on the paths that published it', () => {
    expect(rootValidityHelper).toBe(definingModuleValidityHelper);
    expect(llmChatPathValidityHelper).toBe(definingModuleValidityHelper);
  });
});
