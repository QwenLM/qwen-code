/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { computeRecoveryPromptEstimate } from './llm-chat-window-budget.js';
import { estimatePromptTokens } from '../services/tokenEstimation.js';
import { clampOutputTokensToWindow } from './tokenLimits.js';
import { AuthType } from '../utils/auth-type.js';
import { content, userText } from '../test-utils/model-fixtures.js';

describe('computeRecoveryPromptEstimate prompt-only usage', () => {
  it('anchors Anthropic recovery on fresh prompt usage instead of walking signed history', () => {
    const recoveryUserContent = userText('continue');
    const signature = `gAAAAAB${'s'.repeat(4_000_000)}`;
    const history = [
      userText('earlier turn'),
      content(
        'model',
        { text: 'old reasoning', thought: true, thoughtSignature: signature },
        { text: 'visible reply' },
      ),
    ];
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 25_000,
      lastOutputTokenCount: 0,
      imageTokenEstimate: 1_200,
      authType: AuthType.USE_ANTHROPIC,
      lastResponseOutputParts: [{ text: 'x'.repeat(8_000) }],
      getRecoveryContents: () => history,
    });
    const expected = estimatePromptTokens(
      [],
      recoveryUserContent,
      25_000,
      2_000,
      1_200,
      true,
      AuthType.USE_ANTHROPIC,
    );
    expect(result).toBe(expected);
    expect(result).toBeLessThan(30_000);
    expect(clampOutputTokensToWindow(64_000, 65_536, result)).toBeGreaterThan(
      1,
    );
  });
});
