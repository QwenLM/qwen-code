// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type {
  AppTranscriptSummary,
  UseAppTranscriptSummaryOptions,
} from '../hooks/useAppTranscriptSummary';
import { useMockAppTranscriptSummary } from './mock-app-transcript-summary';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

describe('useMockAppTranscriptSummary', () => {
  it('mirrors the real hook null gate on latestUserBlockForFailedPrompt', () => {
    let latest: AppTranscriptSummary['latestUserBlockForFailedPrompt'];
    function Harness({ failed }: { failed: string | null }) {
      latest = useMockAppTranscriptSummary(blocks, [], opts(failed)).summary
        .latestUserBlockForFailedPrompt;
      return null;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(createElement(Harness, { failed: null })));
    expect(latest).toBeUndefined();
    act(() => root.render(createElement(Harness, { failed: 'u1' })));
    expect(latest).toBeDefined();
    act(() => root.unmount());
  });

  it('returns an empty attachment version for attachment-free transcripts of any length', () => {
    const augmented = [
      ...blocks,
      {
        id: 'u2',
        kind: 'user',
        text: 'another prompt',
        clientReceivedAt: 1000,
        createdAt: 1000,
        updatedAt: 1000,
      } as DaemonTranscriptBlock,
    ];
    let key: string | undefined;
    function Harness({ input }: { input: DaemonTranscriptBlock[] }) {
      key = useMockAppTranscriptSummary(input, [], opts(null)).summary
        .attachmentActivityKey;
      return null;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(createElement(Harness, { input: augmented })));
    expect(key).toBe('');
    act(() => root.render(createElement(Harness, { input: [] })));
    expect(key).toBe('');
    act(() => root.unmount());
  });
});
