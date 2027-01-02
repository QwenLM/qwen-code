/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { computeRecoveryPromptEstimate } from './llm-chat-window-budget.js';
import { estimatePromptTokens } from '../services/tokenEstimation.js';
import { AuthType } from '../utils/auth-type.js';
import { userText } from '../test-utils/model-fixtures.js';

describe('computeRecoveryPromptEstimate empty signatures', () => {
  it('treats a textless empty-signature thought part as 0 output tokens', () => {
    const recoveryUserContent = userText('continue');
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 20_000,
      lastOutputTokenCount: 1,
      imageTokenEstimate: 1_200,
      authType: AuthType.USE_ANTHROPIC,
      lastResponseOutputParts: [{ thought: true, thoughtSignature: '' }],
      getRecoveryContents: () => [],
    });
    const expected = estimatePromptTokens(
      [],
      recoveryUserContent,
      20_000,
      1,
      1_200,
      true,
      AuthType.USE_ANTHROPIC,
    );
    expect(result).toBe(expected);
  });
});
