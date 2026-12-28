/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildRuntimeSnapshotId } from '../utils/runtimeModelPrefix.js';
import {
  normalizeSessionModelPayload,
  sessionModelPayloadsEqual,
} from './chatRecordingService.js';

describe('SessionModelRecordPayload transition normalization', () => {
  it('preserves transition metadata while keeping binding equality independent of it', () => {
    const withTransition = normalizeSessionModelPayload({
      modelId: 'model-b',
      authType: 'openai',
      reasoningEffort: 'high',
      previousModelId: buildRuntimeSnapshotId('openai', 'model-a'),
      previousReasoningEffort: 'medium',
      nextReasoningEffort: 'high',
    });
    const bindingOnly = normalizeSessionModelPayload({
      modelId: 'model-b',
      authType: 'openai',
      reasoningEffort: 'high',
    });

    expect(withTransition.previousModelId).toBe('model-a');
    expect(withTransition.previousReasoningEffort).toBe('medium');
    expect(withTransition.nextReasoningEffort).toBe('high');
    expect(sessionModelPayloadsEqual(withTransition, bindingOnly)).toBe(true);
  });

  it('drops invalid reasoning transition values during normalization', () => {
    const normalized = normalizeSessionModelPayload({
      modelId: 'model-b',
      authType: 'openai',
      previousReasoningEffort: 'invalid' as never,
      nextReasoningEffort: 'high',
    });
    expect(normalized.previousReasoningEffort).toBeUndefined();
    expect(normalized.nextReasoningEffort).toBe('high');
  });
});
