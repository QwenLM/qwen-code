// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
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
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('Persisted prompt');
    // Fourth argument: the resume watermark (absent on a non-live page).
    expect(mocks.subscribe).toHaveBeenCalledWith(
      origin,
      target,
      expect.anything(),
      { lastEventId: undefined },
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

it('keeps the initial tool title when a tool_call_update carries only a call id', async () => {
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
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'ReadFile: file.ts',
        },
      },
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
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
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('ReadFile: file.ts');
    expect(container.textContent).toContain('completed');
    expect(container.textContent).not.toContain('tc-1');
  } finally {
    await act(async () => root.unmount());
  }
});

it('links a CSP-blocked origin through fanout without switching the focused daemon', async () => {
  const target: RemoteSessionTarget = {
    version: 1,
    kind: 'qwen-agent-session',
    workspaceId: 'host',
    workspaceGeneration: 'generation',
    program: 'qwen',
    nativeSessionId: 'hidden-session',
  };
  mocks.resolve.mockResolvedValue({
    status: 'csp_blocked',
    origins: ['https://host.example'],
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    const link =
      container.querySelector<HTMLAnchorElement>('a[href*="fanout"]');
    expect(link).not.toBeNull();
    const href = link?.getAttribute('href') ?? '';
    expect(href).toContain('fanout=');
    expect(href).not.toContain('daemon=');
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(['onClose', 'onError'] as const)(
  'distinguishes a clean live stream end from an error (%s)',
  async (event) => {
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
      events: [],
    });
    mocks.subscribe.mockReturnValue(() => undefined);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <RemoteSessionPanel target={target} />
          </I18nProvider>,
        ),
      );
      const badge = () =>
        Array.from(container.querySelectorAll('span')).find((el) =>
          ['Live', 'Persisted', 'Stale'].includes(el.textContent ?? ''),
        );
      expect(badge()?.textContent).toBe('Live');
      const handlers = mocks.subscribe.mock.calls.at(-1)?.[2] as
        | RemoteSessionStreamHandlers
        | undefined;
      expect(typeof handlers?.[event]).toBe('function');
      if (event === 'onClose') {
        await act(async () => handlers?.onClose?.());
        expect(badge()?.textContent).toBe('Persisted');
      } else {
        await act(async () =>
          handlers?.onError(new Error('connection closed')),
        );
        expect(badge()?.textContent).toBe('Stale');
        expect(
          container.querySelector('[role="status"]')?.textContent,
        ).toContain('connection closed');
      }
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('loads older transcript pages via nextCursor and prepends earlier messages', async () => {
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
      live: false,
      accessMode: 'read-only',
    },
  });
  mocks.transcript
    .mockResolvedValueOnce({
      live: false,
      accessMode: 'read-only',
      hasMore: true,
      nextCursor: 'c1',
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Newer reply' },
          },
        },
      ],
    })
    .mockResolvedValueOnce({
      live: false,
      accessMode: 'read-only',
      hasMore: false,
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Older prompt' },
          },
        },
      ],
    });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    const loadOlderBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="remote-session-load-older"]',
    );
    expect(loadOlderBtn).not.toBeNull();
    await act(async () => {
      loadOlderBtn?.click();
    });
    expect(mocks.transcript).toHaveBeenLastCalledWith(
      origin,
      target,
      expect.objectContaining({ limit: 100, cursor: 'c1' }),
    );
    const text = container.textContent ?? '';
    expect(text.indexOf('Older prompt')).toBeGreaterThan(-1);
    expect(text.indexOf('Older prompt')).toBeLessThan(
      text.indexOf('Newer reply'),
    );
    expect(
      container.querySelector('[data-testid="remote-session-load-older"]'),
    ).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('renders localized zh-CN badges and empty state', async () => {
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
    events: [],
  });
  mocks.subscribe.mockReturnValue(() => undefined);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="zh-CN">
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('只读');
    expect(container.textContent).toContain('实时');
    expect(container.textContent).toContain('暂无会话消息记录。');
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps the live stream when loading older messages fails', async () => {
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
  const unsubscribe = vi.fn();
  mocks.subscribe.mockReset();
  mocks.subscribe.mockReturnValue(unsubscribe);
  mocks.transcript
    .mockReset()
    .mockResolvedValueOnce({
      live: true,
      accessMode: 'read-only',
      hasMore: true,
      nextCursor: 'c1',
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'First page' },
          },
        },
      ],
    })
    .mockRejectedValueOnce(new DaemonHttpError(500, undefined, 'boom'));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('First page');
    const button = container.querySelector(
      '[data-testid="remote-session-load-older"]',
    );
    expect(button).not.toBeNull();
    await act(async () => {
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // A paging failure is not a load failure: the stream must stay attached.
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="remote-session-paging-error"]'),
    ).not.toBeNull();
    const handlers = mocks.subscribe.mock.calls.at(
      -1,
    )?.[2] as RemoteSessionStreamHandlers;
    await act(async () =>
      handlers.onEvent({
        id: 9,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: target.nativeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'After failure' },
          },
        },
      }),
    );
    expect(container.textContent).toContain('After failure');
  } finally {
    await act(async () => root.unmount());
  }
});

it('re-enables the load-older button after a paging failure', async () => {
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
  mocks.subscribe.mockReset();
  mocks.subscribe.mockReturnValue(() => undefined);
  mocks.transcript
    .mockReset()
    .mockResolvedValueOnce({
      live: true,
      accessMode: 'read-only',
      hasMore: true,
      nextCursor: 'c1',
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'First page' },
          },
        },
      ],
    })
    .mockRejectedValueOnce(new DaemonHttpError(500, undefined, 'boom'));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="remote-session-load-older"]',
    );
    expect(button).not.toBeNull();
    await act(async () => {
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {});
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="remote-session-load-older"]',
      )?.disabled,
    ).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it('marks the view stale with the daemon reason when the initial transcript load is rejected', async () => {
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
  mocks.transcript
    .mockReset()
    .mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        { error: 'Session is stale', code: 'session_stale' },
        'Session is stale',
      ),
    );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <RemoteSessionPanel target={target} />
        </I18nProvider>,
      ),
    );
    const badge = Array.from(container.querySelectorAll('span')).find((el) =>
      ['Live', 'Persisted', 'Stale'].includes(el.textContent ?? ''),
    );
    expect(badge?.textContent).toBe('Stale');
    expect(
      container.querySelector('[role="status"]')?.textContent,
    ).toContain('Session is stale');
  } finally {
    await act(async () => root.unmount());
  }
});
