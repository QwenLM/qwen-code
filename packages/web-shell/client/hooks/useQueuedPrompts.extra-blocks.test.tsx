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
import type {
  DaemonSessionActions,
  DaemonStreamingState,
} from '@qwen-code/web-shell/daemon-react-sdk';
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

describe('useQueuedPrompts extraBlocks preservation (#20858)', () => {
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

  it('skips text-only mid-turn injection and forwards extraBlocks to submitPrompt when pending queue is supported', async () => {
    const resourceLink: PromptContentBlock = {
      type: 'resource_link',
      uri: 'https://host.example/file.pdf',
      name: 'file.pdf',
      mimeType: 'application/pdf',
    };
    const submitPrompt = vi.fn().mockResolvedValue({ promptId: 'p-q1' });
    const enqueueMidTurnMessage = vi.fn().mockResolvedValue({ accepted: true });
    const sendPrompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const sessionActions = {
      submitPrompt,
      enqueueMidTurnMessage,
      sendPrompt,
      getPendingPrompts: vi.fn().mockResolvedValue({ pendingPrompts: [] }),
      getMidTurnMessages: vi.fn().mockResolvedValue(undefined),
    } as unknown as DaemonSessionActions;

    const store = createDaemonTranscriptStore();
    let api: UseQueuedPromptsResult | undefined;

    function Harness({
      streamingState,
      canQueryPendingPrompts,
    }: {
      streamingState: DaemonStreamingState;
      canQueryPendingPrompts: boolean;
    }) {
      api = useQueuedPrompts({
        connected: true,
        sessionId: 'sa-q',
        canMutateMidTurn: true,
        canQueryMidTurn: true,
        canQueryPendingPrompts,
        canInjectMidTurnMedia: true,
        streamingState,
        sessionHasActivePrompt: streamingState !== 'idle',
        sessionActions,
        store,
        editorRef: { current: null },
        reportError: vi.fn(),
        t: getTranslator('en'),
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <Harness streamingState="streaming" canQueryPendingPrompts={true} />,
      );
    });

    await act(async () => {
      api!.enqueuePrompt(
        'Check attached',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'Check attached',
        [resourceLink],
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(submitPrompt).toHaveBeenCalledWith(
      'Check attached',
      expect.objectContaining({
        extraBlocks: [resourceLink],
      }),
    );
  });

  it('forwards extraBlocks to sendPrompt when draining a local queue without native pending-prompt routes', async () => {
    const resourceLink: PromptContentBlock = {
      type: 'resource_link',
      uri: 'https://host.example/local.pdf',
      name: 'local.pdf',
      mimeType: 'application/pdf',
    };
    const sendPrompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const sessionActions = {
      sendPrompt,
      submitPrompt: vi.fn(),
      enqueueMidTurnMessage: vi.fn(),
      getPendingPrompts: vi.fn().mockResolvedValue({ pendingPrompts: [] }),
      getMidTurnMessages: vi.fn().mockResolvedValue(undefined),
    } as unknown as DaemonSessionActions;

    const store = createDaemonTranscriptStore();
    let api: UseQueuedPromptsResult | undefined;

    function Harness({
      streamingState,
    }: {
      streamingState: DaemonStreamingState;
    }) {
      api = useQueuedPrompts({
        connected: true,
        sessionId: 'sa-local',
        canMutateMidTurn: false,
        canQueryMidTurn: false,
        canQueryPendingPrompts: false,
        canInjectMidTurnMedia: false,
        streamingState,
        sessionHasActivePrompt: streamingState !== 'idle',
        sessionActions,
        store,
        editorRef: { current: null },
        reportError: vi.fn(),
        t: getTranslator('en'),
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness streamingState="streaming" />);
    });

    await act(async () => {
      api!.enqueuePrompt(
        'Local queued',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'Local queued',
        [resourceLink],
      );
    });

    await act(async () => {
      root!.render(<Harness streamingState="idle" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendPrompt).toHaveBeenCalledWith(
      'Local queued',
      expect.objectContaining({
        extraBlocks: [resourceLink],
      }),
    );
  });
});
