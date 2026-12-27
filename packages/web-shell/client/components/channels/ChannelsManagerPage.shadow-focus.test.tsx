/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  channelState,
  useChannelsMock,
  useConnectionMock,
  useStatusReportMock,
  workspaceState,
} = vi.hoisted(() => ({
  channelState: {
    current: {
      catalog: [] as Array<{
        type: string;
        displayName: string;
        manageable: boolean;
        fields: Array<{
          key: string;
          label: string;
          kind: 'string' | 'secret';
          required?: boolean;
        }>;
      }>,
      channels: {} as Record<string, unknown>,
      snapshot: { revision: '1', instances: {} } as
        | { revision: string; instances: Record<string, unknown> }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
      reload: vi.fn(),
      createOrUpdate: vi.fn(),
      remove: vi.fn(),
      setStartup: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      restart: vi.fn(),
      pairing: {
        list: vi.fn(),
        approve: vi.fn(),
        approvals: vi.fn(),
        revoke: vi.fn(),
      },
    },
  },
  useChannelsMock: vi.fn(),
  useConnectionMock: vi.fn(),
  useStatusReportMock: vi.fn(),
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/main',
      token: 'secret',
      capabilities: {
        features: ['channel_management'],
        workspaces: [] as Array<{
          id: string;
          cwd: string;
          displayName: string;
          primary: boolean;
          trusted: boolean;
        }>,
      },
    },
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: useConnectionMock,
  useChannelEvents: () => ({}),
  useChannels: (options: unknown) => {
    useChannelsMock(options);
    return channelState.current;
  },
  useStatusReport: (options: unknown) => {
    useStatusReportMock(options);
    return { report: undefined, loading: false, error: undefined };
  },
  useWorkspace: () => workspaceState.current,
}));

const { ChannelsManagerPage } = await import('./ChannelsManagerPage');
const { I18nProvider } = await import('../../i18n');

const mainWorkspace = {
  id: 'primary',
  cwd: '/workspace/main',
  displayName: 'Main repo',
  primary: true,
  trusted: true,
};
const secondaryWorkspace = {
  id: 'secondary',
  cwd: '/workspace/secondary',
  displayName: 'Secondary repo',
  primary: false,
  trusted: true,
};

let host: HTMLDivElement | null = null;

beforeEach(() => {
  channelState.current.catalog = [
    {
      type: 'dingtalk',
      displayName: 'DingTalk',
      manageable: true,
      fields: [
        {
          key: 'clientId',
          label: 'Client ID',
          kind: 'string',
          required: true,
        },
        {
          key: 'clientSecret',
          label: 'Client Secret',
          kind: 'secret',
          required: true,
        },
      ],
    },
  ];
  channelState.current.channels = {};
  channelState.current.snapshot = { revision: '1', instances: {} };
  channelState.current.loading = false;
  channelState.current.error = undefined;
  useChannelsMock.mockReset();
  useConnectionMock.mockReset().mockReturnValue({});
  useStatusReportMock.mockReset();
  for (const fn of [
    channelState.current.reload,
    channelState.current.createOrUpdate,
    channelState.current.remove,
    channelState.current.setStartup,
    channelState.current.start,
    channelState.current.stop,
    channelState.current.restart,
  ]) {
    fn.mockReset().mockResolvedValue(undefined);
  }
  channelState.current.pairing.list
    .mockReset()
    .mockResolvedValue({ requests: [] });
  channelState.current.pairing.approve.mockReset();
  channelState.current.pairing.approvals
    .mockReset()
    .mockResolvedValue({ senderIds: [] });
  channelState.current.pairing.revoke.mockReset();
  workspaceState.current = {
    workspaceCwd: '/workspace/main',
    token: 'secret',
    capabilities: {
      features: ['channel_management'],
      workspaces: [mainWorkspace, secondaryWorkspace],
    },
  };
});

afterEach(() => {
  host?.remove();
  host = null;
});

it('preserves host-page focus when the shadow-root replacement catalog settles', async () => {
  const shadowHost = document.createElement('div');
  host = shadowHost;
  document.body.appendChild(shadowHost);
  const shadow = shadowHost.attachShadow({ mode: 'open' });
  const shadowContainer = document.createElement('div');
  shadow.appendChild(shadowContainer);
  const shadowRoot = createRoot(shadowContainer);
  const external = document.createElement('button');
  document.body.appendChild(external);
  const originalCatalog = channelState.current.catalog;
  const originalSnapshot = channelState.current.snapshot;
  try {
    await act(async () => {
      shadowRoot.render(
        <I18nProvider language="en">
          <ChannelsManagerPage onClose={vi.fn()} />
        </I18nProvider>,
      );
    });
    const card = shadowContainer.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    workspaceState.current.capabilities.workspaces = [
      { ...secondaryWorkspace, primary: true },
    ];
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await act(async () => {
      shadowRoot.render(
        <I18nProvider language="en">
          <ChannelsManagerPage onClose={vi.fn()} />
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    external.focus();
    expect(document.activeElement).toBe(external);
    channelState.current.catalog = originalCatalog;
    channelState.current.snapshot = originalSnapshot;
    channelState.current.loading = false;
    await act(async () => {
      shadowRoot.render(
        <I18nProvider language="en">
          <ChannelsManagerPage onClose={vi.fn()} />
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(
        shadowContainer.querySelector('#channel-platforms'),
      ).not.toBeNull();
      expect(document.activeElement).toBe(external);
      expect(shadow.activeElement).toBeNull();
    });
  } finally {
    act(() => shadowRoot.unmount());
    external.remove();
  }
});

it('falls back to configured heading when the last workspace is removed', async () => {
  const container = document.createElement('div');
  host = container;
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelsManagerPage onClose={vi.fn()} />
        </I18nProvider>,
      );
    });
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    workspaceState.current.workspaceCwd = '';
    workspaceState.current.capabilities.workspaces = [];
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = false;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelsManagerPage onClose={vi.fn()} />
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#configured-channels'),
      );
    });
  } finally {
    act(() => root.unmount());
  }
});
