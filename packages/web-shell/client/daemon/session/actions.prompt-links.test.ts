/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionClient, PromptRequest } from '@qwen-code/sdk/daemon';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

describe('prompt-link attribution forwarding in session actions', () => {
  it('forwards promptLinkId and promptLinkEdited across sendPrompt, submitPrompt, and sendDetachedPrompt', async () => {
    const sent: PromptRequest[] = [];
    const session = {
      ...createMockSession('session-link'),
      submitPrompt: vi.fn(async (request: PromptRequest) => {
        sent.push(request);
        return {
          promptId: `p-${sent.length}`,
          completion: Promise.resolve(),
        };
      }),
    };
    const detachedSession = {
      ...createMockSession('session-detached'),
      submitPrompt: vi.fn(async (request: PromptRequest) => {
        sent.push(request);
        return {
          promptId: `p-${sent.length}`,
          completion: Promise.resolve(),
        };
      }),
    };
    const { actions } = createActionsHarness({ session });

    await actions.sendPrompt('via sendPrompt', {
      promptLinkId: 'trackedLinkId_send01',
      promptLinkEdited: false,
    });
    await actions.submitPrompt('via submitPrompt', {
      promptLinkId: 'trackedLinkId_submit',
      promptLinkEdited: true,
    });
    await actions.sendDetachedPrompt(
      detachedSession as unknown as DaemonSessionClient,
      'via detached',
      {
        promptLinkId: 'trackedLinkId_detach',
        promptLinkEdited: true,
      },
    );
    await actions.submitPrompt('plain prompt without attribution');

    expect(sent).toHaveLength(4);
    expect(sent[0]).toMatchObject({
      promptLinkId: 'trackedLinkId_send01',
      promptLinkEdited: false,
    });
    expect(sent[1]).toMatchObject({
      promptLinkId: 'trackedLinkId_submit',
      promptLinkEdited: true,
    });
    expect(sent[2]).toMatchObject({
      promptLinkId: 'trackedLinkId_detach',
      promptLinkEdited: true,
    });
    expect(sent[3].promptLinkId).toBeUndefined();
    expect(sent[3].promptLinkEdited).toBeUndefined();
  });
});
