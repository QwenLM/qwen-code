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
  DaemonClient,
  DaemonSessionClient,
  type DaemonEvent,
  type PromptContentBlock,
  type PromptRequest,
} from '@qwen-code/sdk/daemon';
import { DaemonWorkspaceProvider } from '../workspace/DaemonWorkspaceProvider.js';
import {
  DaemonSessionProvider,
  useDaemonSession,
} from './DaemonSessionProvider.js';
import type { WebShellSessionAdapter } from './session-adapter.js';
import type { DaemonSessionContextValue } from './types.js';

class FakeAdapterClient extends DaemonClient {
  readonly streamReady = Promise.withResolvers<void>();

  override async capabilities() {
    return {
      v: 1 as const,
      mode: 'native' as const,
      features: [],
      modelServices: [],
      workspaces: [],
    };
  }

  override async brand() {
    return undefined;
  }

  override async detachSession() {
    return undefined;
  }

  override async *subscribeEvents(
    _sessionId: string,
    opts: Parameters<DaemonClient['subscribeEvents']>[1],
  ): AsyncGenerator<DaemonEvent> {
    const { promise: aborted, resolve: onAbort } =
      Promise.withResolvers<void>();
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    await Promise.race([this.streamReady.promise, aborted]);
    if (opts.signal?.aborted) return;
    opts.onEventStreamReady?.();
    yield* [] as DaemonEvent[];
    await aborted;
  }

  override dispose() {}
}

describe('WebShellSessionAdapter extraBlocks forwarding', () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = undefined;
    }
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  it('appends extraBlocks to PromptRequest.prompt across sendPrompt, submitPrompt, and sendDetachedPrompt', async () => {
    const clients: FakeAdapterClient[] = [];
    const submittedRequests: PromptRequest[] = [];
    const resourceLink: PromptContentBlock = {
      type: 'resource_link',
      uri: 'https://host.example/doc.md',
      name: 'doc.md',
      mimeType: 'text/markdown',
    };

    const loadSession = async (client: DaemonClient, sessionId: string) =>
      new DaemonSessionClient({
        client,
        session: {
          sessionId,
          attached: false,
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      });

    const adapter: WebShellSessionAdapter = {
      createClient: (opts) => {
        const client = new FakeAdapterClient(opts);
        clients.push(client);
        return client;
      },
      create: async (client) => loadSession(client, 'sa-created'),
      load: async (client, sessionId) => loadSession(client, sessionId),
      submitPrompt: async (_session, request) => {
        submittedRequests.push(request);
        return {
          promptId: `p-${submittedRequests.length}`,
          completion: Promise.resolve(),
        };
      },
    };

    let sessionCtx: DaemonSessionContextValue | undefined;
    function Harness() {
      sessionCtx = useDaemonSession();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl="http://host.example"
          sessionAdapter={adapter}
        >
          <DaemonSessionProvider
            sessionContext={{ kind: 'standalone' }}
            sessionId="sa-extra"
            sessionAdapter={adapter}
          >
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });

    await act(async () => {
      clients[0]!.streamReady.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. sendPrompt
    await act(async () => {
      await sessionCtx!.actions.sendPrompt('Analyze attached doc', {
        extraBlocks: [resourceLink],
      });
    });

    // 2. submitPrompt (used by queued prompts)
    await act(async () => {
      await sessionCtx!.actions.submitPrompt('Queued follow-up', {
        extraBlocks: [resourceLink],
      });
    });

    // 3. sendDetachedPrompt
    const detachedSession = await loadSession(clients[0]!, 'sa-detached');
    await act(async () => {
      await sessionCtx!.actions.sendDetachedPrompt(
        detachedSession,
        'Detached prompt',
        { extraBlocks: [resourceLink] },
      );
    });

    expect(submittedRequests).toHaveLength(3);
    expect(submittedRequests[0]!.prompt).toEqual([
      { type: 'text', text: 'Analyze attached doc' },
      resourceLink,
    ]);
    expect(submittedRequests[1]!.prompt).toEqual([
      { type: 'text', text: 'Queued follow-up' },
      resourceLink,
    ]);
    expect(submittedRequests[2]!.prompt).toEqual([
      { type: 'text', text: 'Detached prompt' },
      resourceLink,
    ]);
  });
});
