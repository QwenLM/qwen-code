/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptStore,
  type PromptContentBlock,
} from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { getTranslator } from '../i18n';
import {
  useQueuedPrompts,
  type UseQueuedPromptsResult,
} from './useQueuedPrompts';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useDaemonMidTurnInjected: () => ({ batches: [], consume: () => {} }),
    useDaemonSessionOwnerGuard: () => ({
      capture: () => ({ isCurrent: () => true }),
    }),
  };
});

describe('useQueuedPrompts generated prompt restore guard', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  it('keeps a failed generated request out of the user draft', async () => {
    const setText = vi.fn();
    const submitPrompt = vi.fn().mockRejectedValue(new Error('network'));
    const resourceLink: PromptContentBlock = {
      type: 'resource_link',
      uri: 'https://host.example/context.txt',
      name: 'context.txt',
      mimeType: 'text/plain',
    };
    const sessionActions = {
      submitPrompt,
      getPendingPrompts: vi.fn().mockResolvedValue({ pendingPrompts: [] }),
      getMidTurnMessages: vi.fn().mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [],
      }),
    } as unknown as DaemonSessionActions;
    const store = createDaemonTranscriptStore();
    let api: UseQueuedPromptsResult | undefined;

    function Harness() {
      api = useQueuedPrompts({
        connected: true,
        sessionId: 'sa-fail',
        canMutateMidTurn: false,
        canQueryMidTurn: false,
        canQueryPendingPrompts: true,
        canInjectMidTurnMedia: false,
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        sessionActions,
        store,
        editorRef: { current: { getText: () => '', setText } as never },
        reportError: vi.fn(),
        t: getTranslator('en'),
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
      await Promise.resolve();
    });

    await act(async () => {
      api!.enqueuePrompt(
        'Retarget verification',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'Retarget verification',
        [resourceLink],
        undefined,
        undefined,
        { restoreOnFailure: false },
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submitPrompt).toHaveBeenCalledWith(
      'Retarget verification',
      expect.anything(),
    );
    expect(api!.queuedPrompts).toHaveLength(0);
    expect(setText).not.toHaveBeenCalled();
  });
});
