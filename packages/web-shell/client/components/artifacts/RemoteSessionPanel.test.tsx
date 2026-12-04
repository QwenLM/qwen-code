// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RemoteSessionTarget } from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { RemoteSessionStreamHandlers } from '../../utils/remote-session-resolver';
import { RemoteSessionPanel } from './RemoteSessionPanel';

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  transcript: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useWorkspace: () => ({ baseUrl: 'https://coordinator.example' }),
}));
vi.mock('../../utils/remote-session-resolver', () => ({
  resolveRemoteSessionTarget: mocks.resolve,
  fetchRemoteSessionTranscript: mocks.transcript,
  subscribeRemoteSessionEvents: mocks.subscribe,
  setPreferredRemoteOrigin: vi.fn(),
}));

it('renders persisted and live events using their daemon session-update envelopes', async () => {
  const target: RemoteSessionTarget = {
    version: 1,
    kind: 'qwen-agent-session',
    workspaceId: 'host',
    workspaceGeneration: 'generation',
    program: 'qwen',
    nativeSessionId: 'hidden-session',
  };
  const origin = 'https://host.example';
  mocks.resolve.mockResolvedValue({
    status: 'ready',
    origin,
    resolution: {
      target,
      workspaceCwd: '/host',
      live: true,
      accessMode: 'read-only',
    },
  });
  mocks.transcript.mockResolvedValue({
    live: true,
    accessMode: 'read-only',
    events: [
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Persisted prompt' },
        },
      },
    ],
  });
  mocks.subscribe.mockReturnValue(() => undefined);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <RemoteSessionPanel tabId="host" title="Host" target={target} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('Persisted prompt');
    expect(mocks.subscribe).toHaveBeenCalledWith(
      origin,
      target,
      expect.anything(),
    );
    const handlers = mocks.subscribe.mock
      .calls[0]?.[2] as RemoteSessionStreamHandlers;
    await act(async () =>
      handlers.onEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: target.nativeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Live answer' },
          },
        },
      }),
    );
    expect(container.textContent).toContain('Live answer');
    expect(container.textContent).toContain('Persisted prompt');
  } finally {
    await act(async () => root.unmount());
  }
});
