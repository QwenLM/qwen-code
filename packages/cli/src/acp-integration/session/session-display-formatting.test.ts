/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { formatCompressionDiagnostic } from './session-display-formatting.js';

describe('formatCompressionDiagnostic', () => {
  it('labels repetitive-tool-calls recovery notices for daemon clients (#20673)', () => {
    expect(
      formatCompressionDiagnostic(
        {
          originalTokenCount: 1800,
          newTokenCount: 420,
          originalTokenCountIsEstimated: true,
          newTokenCountIsEstimated: true,
          compressionStatus: CompressionStatus.COMPRESSED,
          triggerReason: 'repetitive_tool_calls',
        },
        'qwen3.7-plus',
      ),
    ).toBe(
      'IMPORTANT: This conversation was rejected for repetitive tool calls by qwen3.7-plus and was automatically compacted to recover. ' +
        'A compressed context will be sent for future messages (compressed from: ~1800 to ~420 tokens).',
    );
  });

  it('labels payload-overflow notices accurately', () => {
    expect(
      formatCompressionDiagnostic(
        {
          originalTokenCount: 5000,
          newTokenCount: 1200,
          compressionStatus: CompressionStatus.COMPRESSED,
          triggerReason: 'payload_overflow',
        },
        'qwen3.7-plus',
      ),
    ).toContain('exceeded the endpoint request-body limit for qwen3.7-plus');
  });
});
