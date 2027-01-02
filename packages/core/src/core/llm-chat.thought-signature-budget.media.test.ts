/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import { computeRecoveryPromptEstimate } from './llm-chat-window-budget.js';
import {
  estimateContentTokens,
  estimatePromptTokens,
} from '../services/tokenEstimation.js';
import { AuthType } from '../utils/auth-type.js';
import { userText } from '../test-utils/model-fixtures.js';

describe('computeRecoveryPromptEstimate media signatures', () => {
  it('prices a wire-sent signature on media output parts', () => {
    const signature = `gAAAAAB${'g'.repeat(40_000)}`;
    const mediaPart: Part = {
      thought: true,
      inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
      thoughtSignature: signature,
    };
    const recoveryUserContent = userText('continue');
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 20_000,
      lastOutputTokenCount: 1,
      imageTokenEstimate: 1_200,
      authType: AuthType.USE_GEMINI,
      lastResponseOutputParts: [mediaPart],
      getRecoveryContents: () => [],
    });
    const expectedOutput = 1_200 + Math.ceil(signature.length / 4);
    expect(
      estimateContentTokens(
        [{ role: 'model', parts: [mediaPart] }],
        1_200,
        undefined,
        AuthType.USE_GEMINI,
      ),
    ).toBe(expectedOutput);
    expect(result).toBe(
      estimatePromptTokens(
        [],
        recoveryUserContent,
        20_000,
        expectedOutput,
        1_200,
        true,
        AuthType.USE_GEMINI,
      ),
    );
  });
});
