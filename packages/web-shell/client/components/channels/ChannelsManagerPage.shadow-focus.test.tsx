/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonAvailability } from '../../daemon/availability.js';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';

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

const unavailableDaemon = {
  subscribe: () => () => undefined,
  getSnapshot: () => 'unavailable',
} as unknown as DaemonAvailability;

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function inputByLabel(label: string): HTMLInputElement | null {
  const match = Array.from(document.querySelectorAll('label')).find((item) =>
    item.textContent?.includes(label),
  );
  return match?.htmlFor
    ? document.querySelector<HTMLInputElement>(`#${match.htmlFor}`)
    : null;
}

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

it.each([
  ['open', 'search'],
  ['open', 'refresh'],
  ['open', 'host'],
  ['closed', 'search'],
  ['closed', 'refresh'],
  ['closed', 'host'],
] as const)(
  'tracks focus in %s shadow mode when setup is hidden after moving to %s',
  async (mode, target) => {
    host = document.createElement('div');
    host.tabIndex = -1;
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode });
    const root = createRoot(shadow);
    const render = (channelSetupTypes?: string[]) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ChannelsManagerPage channelSetupTypes={channelSetupTypes} />
          </I18nProvider>,
        );
      });
    try {
      render();
      const search = shadow.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      const refresh = Array.from(shadow.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Refresh',
      )!;
      if (target === 'search') {
        refresh.focus();
        expect(shadow.activeElement).toBe(refresh);
      }
      search.focus();
      await act(async () => setInputValue(search, 'ding'));
      expect(shadow.activeElement).toBe(search);
      if (target === 'refresh') refresh.focus();
      if (target === 'host') host.focus();

      // The host can hide setup before the next microtask.
      render([]);
      expect(search.isConnected).toBe(false);
      if (target === 'search') {
        expect(shadow.activeElement?.id).toBe('configured-channels');
      } else if (target === 'host') {
        expect(document.activeElement).toBe(host);
        expect(shadow.activeElement).toBeNull();
      } else {
        expect(shadow.activeElement).toBe(refresh);
      }
    } finally {
      act(() => root.unmount());
    }
  },
);

it('keeps platform and configured heading fallbacks inside a closed shadow root', async () => {
  channelState.current.catalog.push({
    type: 'github',
    displayName: 'GitHub',
    manageable: true,
    fields: [],
  });
  const shadowHost = document.createElement('div');
  host = shadowHost;
  document.body.appendChild(shadowHost);
  const shadow = shadowHost.attachShadow({ mode: 'closed' });
  const shadowContainer = document.createElement('div');
  shadow.appendChild(shadowContainer);
  const shadowRoot = createRoot(shadowContainer);
  try {
    const render = async () => {
      await act(async () => {
        shadowRoot.render(
          <I18nProvider language="en">
            <ChannelsManagerPage onClose={vi.fn()} />
          </I18nProvider>,
        );
      });
    };
    await render();
    const github = shadowContainer.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-github"]',
    )!;
    await act(async () => github.focus());
    expect(shadow.activeElement).toBe(github);
    channelState.current.catalog = channelState.current.catalog.filter(
      (platform) => platform.type !== 'github',
    );
    await render();
    await vi.waitFor(() => {
      expect(shadow.activeElement).toBe(
        shadowContainer.querySelector('#channel-platforms'),
      );
    });
    const dingtalk = shadowContainer.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => dingtalk.focus());
    channelState.current.catalog = [];
    await render();
    await vi.waitFor(() => {
      expect(shadow.activeElement).toBe(
        shadowContainer.querySelector('#configured-channels'),
      );
    });
  } finally {
    act(() => shadowRoot.unmount());
  }
});

it('falls back to configured heading when management turns off during workspace removal', async () => {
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
    workspaceState.current = {
      workspaceCwd: '/workspace/secondary',
      token: 'secret',
      capabilities: {
        features: [],
        workspaces: [{ ...secondaryWorkspace, primary: true }],
      },
    };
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

it('keeps deferred focus when a removed workspace save finishes later', async () => {
  let finishSave!: () => void;
  channelState.current.createOrUpdate.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishSave = resolve;
      }),
  );
  const container = document.createElement('div');
  host = container;
  document.body.appendChild(container);
  const root = createRoot(container);
  const originalCatalog = channelState.current.catalog;
  const originalSnapshot = channelState.current.snapshot;
  try {
    const render = async () => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ChannelsManagerPage onClose={vi.fn()} />
          </I18nProvider>,
        );
      });
    };
    await render();
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'client-id');
      setInputValue(inputByLabel('Client Secret')!, 'client-secret');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());
    expect(channelState.current.createOrUpdate).toHaveBeenCalledTimes(1);
    workspaceState.current = {
      workspaceCwd: '/workspace/secondary',
      token: 'secret',
      capabilities: {
        features: ['channel_management'],
        workspaces: [{ ...secondaryWorkspace, primary: true }],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await render();
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    await act(async () => finishSave());
    channelState.current.catalog = originalCatalog;
    channelState.current.snapshot = originalSnapshot;
    channelState.current.loading = false;
    await render();
    await vi.waitFor(() => {
      expect(document.querySelector('#channel-platforms')).not.toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
  } finally {
    act(() => root.unmount());
  }
});

it('falls back to configured heading when the daemon is unavailable during workspace removal', async () => {
  const container = document.createElement('div');
  host = container;
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = async () => {
    await act(async () => {
      root.render(
        <DaemonAvailabilityContext.Provider value={unavailableDaemon}>
          <I18nProvider language="en">
            <ChannelsManagerPage onClose={vi.fn()} />
          </I18nProvider>
        </DaemonAvailabilityContext.Provider>,
      );
    });
  };
  try {
    await render();
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    workspaceState.current = {
      workspaceCwd: '/workspace/secondary',
      token: 'secret',
      capabilities: {
        features: ['channel_management'],
        workspaces: [{ ...secondaryWorkspace, primary: true }],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = false;
    await render();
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

it('does not let a removed workspace save close a newer editor', async () => {
  let finishSave!: () => void;
  channelState.current.createOrUpdate.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishSave = resolve;
      }),
  );
  const container = document.createElement('div');
  host = container;
  document.body.appendChild(container);
  const root = createRoot(container);
  const originalCatalog = channelState.current.catalog;
  const originalSnapshot = channelState.current.snapshot;
  try {
    const render = async () => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ChannelsManagerPage onClose={vi.fn()} />
          </I18nProvider>,
        );
      });
    };
    await render();
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'client-id');
      setInputValue(inputByLabel('Client Secret')!, 'client-secret');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());
    workspaceState.current = {
      workspaceCwd: '/workspace/secondary',
      token: 'secret',
      capabilities: {
        features: ['channel_management'],
        workspaces: [{ ...secondaryWorkspace, primary: true }],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await render();
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    channelState.current.catalog = originalCatalog;
    channelState.current.snapshot = originalSnapshot;
    channelState.current.loading = false;
    await render();
    await vi.waitFor(() => {
      expect(document.querySelector('#channel-platforms')).not.toBeNull();
    });
    const newerCard = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => newerCard.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    await act(async () => finishSave());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
  } finally {
    act(() => root.unmount());
  }
});

it('keeps deferred focus when an editor reload finishes after workspace removal', async () => {
  channelState.current.createOrUpdate.mockRejectedValueOnce(new Error('stale'));
  let finishReload!: () => void;
  channelState.current.reload.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishReload = resolve;
      }),
  );
  const container = document.createElement('div');
  host = container;
  document.body.appendChild(container);
  const root = createRoot(container);
  const originalCatalog = channelState.current.catalog;
  const originalSnapshot = channelState.current.snapshot;
  try {
    const render = async () => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ChannelsManagerPage onClose={vi.fn()} />
          </I18nProvider>,
        );
      });
    };
    await render();
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'client-id');
      setInputValue(inputByLabel('Client Secret')!, 'client-secret');
    });
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === 'Save')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Reload latest');
    });
    const reload = Array.from(
      document.querySelectorAll('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Reload latest');
    await act(async () => {
      reload?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(channelState.current.reload).toHaveBeenCalledTimes(1);
    workspaceState.current = {
      workspaceCwd: '/workspace/secondary',
      token: 'secret',
      capabilities: {
        features: ['channel_management'],
        workspaces: [{ ...secondaryWorkspace, primary: true }],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await render();
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    await act(async () => finishReload());
    channelState.current.catalog = originalCatalog;
    channelState.current.snapshot = originalSnapshot;
    channelState.current.loading = false;
    await render();
    await vi.waitFor(() => {
      expect(document.querySelector('#channel-platforms')).not.toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
  } finally {
    act(() => root.unmount());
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
