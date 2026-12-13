/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { UseAppTranscriptSummaryOptions } from '../hooks/useAppTranscriptSummary';
import { buildMockAppTranscriptSummary } from './mock-app-transcript-summary';

const blocks: DaemonTranscriptBlock[] = [
  {
    id: 'u1',
    kind: 'user',
    text: 'prompt',
    clientReceivedAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  },
];

const opts = (
  failedPromptMessageId: string | null,
): UseAppTranscriptSummaryOptions =>
  ({
    t: (key: string) => key,
    sessionId: 'session-1',
    failedPromptMessageId,
    failedPromptRetryKey: '',
  }) as unknown as UseAppTranscriptSummaryOptions;

describe('buildMockAppTranscriptSummary', () => {
  it('mirrors the real hook null gate on latestUserBlockForFailedPrompt', () => {
    // Production supplies undefined whenever no prompt failed; the stand-in
    // must not hand App-level tests a block in that state.
    expect(
      buildMockAppTranscriptSummary(blocks, [], opts(null)).summary
        .latestUserBlockForFailedPrompt,
    ).toBeUndefined();
    expect(
      buildMockAppTranscriptSummary(blocks, [], opts('u1')).summary
        .latestUserBlockForFailedPrompt,
    ).toBeDefined();
  });
});
