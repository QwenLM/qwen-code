/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  isAuxiliaryTimingPromptId,
  isInternalPromptId,
} from './internalPromptIds.js';

describe('isInternalPromptId', () => {
  it('returns true for prompt_suggestion', () => {
    expect(isInternalPromptId('prompt_suggestion')).toBe(true);
  });

  it('returns true for forked_query', () => {
    expect(isInternalPromptId('forked_query')).toBe(true);
  });

  it('returns true for speculation', () => {
    expect(isInternalPromptId('speculation')).toBe(true);
  });

  it('returns false for user_query', () => {
    expect(isInternalPromptId('user_query')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(isInternalPromptId('')).toBe(false);
  });

  it('returns false for arbitrary prompt ids', () => {
    expect(isInternalPromptId('btw-prompt-id')).toBe(false);
    expect(isInternalPromptId('context-prompt-id')).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(isInternalPromptId(undefined)).toBe(false);
  });

  it('returns true for any side-query: prefixed id', () => {
    expect(isInternalPromptId('side-query:chat-compression')).toBe(true);
    expect(isInternalPromptId('side-query:session-recap')).toBe(true);
    expect(isInternalPromptId('side-query:')).toBe(true);
  });

  it('returns false for ids that contain but do not start with side-query:', () => {
    expect(isInternalPromptId('my-side-query:test')).toBe(false);
    expect(isInternalPromptId(' side-query:leading-space')).toBe(false);
  });
});

describe('isAuxiliaryTimingPromptId', () => {
  it('includes internal prompt ids plus generation: and compress- prefixes', () => {
    expect(isAuxiliaryTimingPromptId('prompt_suggestion')).toBe(true);
    expect(isAuxiliaryTimingPromptId('side-query:chat-compression')).toBe(true);
    expect(isAuxiliaryTimingPromptId('generation:req-1')).toBe(true);
    expect(isAuxiliaryTimingPromptId('compress-1700000000000')).toBe(true);
    expect(isAuxiliaryTimingPromptId('compress-fast')).toBe(true);
  });

  it('keeps normal conversation prompt ids timed', () => {
    expect(isAuxiliaryTimingPromptId(undefined)).toBe(false);
    expect(isAuxiliaryTimingPromptId('')).toBe(false);
    expect(isAuxiliaryTimingPromptId('user_query')).toBe(false);
    expect(isAuxiliaryTimingPromptId('session-1########1')).toBe(false);
    expect(isAuxiliaryTimingPromptId('my-compress-turn')).toBe(false);
  });
});
