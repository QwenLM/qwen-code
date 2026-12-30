/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  channelState,
  statusState,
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
        outboundOnly?: boolean;
        fields: Array<{
          key: string;
          label: string;
          kind: 'string' | 'secret';
          required?: boolean;
        }>;
      }>,
      channels: {} as Record<
        string,
        {
          name: string;
          config: { type: string };
          secrets: Record<
            string,
            { present: boolean; source?: 'literal' | 'environment' }
          >;
          startsWithServe: boolean;
          runtime: {
            state: 'stopped' | 'starting' | 'connected' | 'partial' | 'error';
            lastError?: string;
          };
        }
      >,
      snapshot: {
        revision: '1',
        instances: {},
      } as
        | {
            revision: string;
            instances: Record<string, unknown>;
          }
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
  statusState: {
    current: {
      report: undefined as
        | {
            security: {
              tokenConfigured: boolean;
              requireAuth: boolean;
              loopbackBind: boolean;
              oauthEnabled?: boolean;
            };
          }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
    },
  },
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      token: 'secret',
      capabilities: {
        features: ['channel_management'],
        workspaces: [] as Array<{
          id: string;
          cwd: string;
          displayName?: string;
          primary: boolean;
          trusted: boolean;
          kind?: 'live';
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
    return statusState.current;
  },
  useWorkspace: () => workspaceState.current,
}));

const { ChannelsManagerPage } = await import('./ChannelsManagerPage');
const { I18nProvider } = await import('../../i18n');
const { CHANNEL_METHOD_PLATFORMS } = await import('./channel-platform');

let container: HTMLDivElement;
let root: Root;

function channel(
  name: string,
  type: string,
  state: 'stopped' | 'starting' | 'connected' | 'partial' | 'error',
) {
  return {
    name,
    config: { type },
    secrets: {},
    startsWithServe: false,
    runtime: { state },
  };
}

async function renderPage(
  language: 'en' | 'zh-CN' = 'en',
  props: ComponentProps<typeof ChannelsManagerPage> = {},
) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ChannelsManagerPage onClose={vi.fn()} {...props} />
      </I18nProvider>,
    );
  });
}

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
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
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
    {
      type: 'wecom',
      displayName: 'WeCom',
      manageable: true,
      fields: [],
    },
    {
      type: 'feishu',
      displayName: 'Feishu',
      manageable: true,
      fields: [],
    },
    {
      type: 'telegram',
      displayName: 'Telegram',
      manageable: true,
      fields: [],
    },
  ];
  channelState.current.channels = {
    ding: channel('DingTalk Bot', 'dingtalk', 'stopped'),
    hidden: channel('Telegram Bot', 'telegram', 'connected'),
  };
  channelState.current.snapshot = {
    revision: '1',
    instances: channelState.current.channels,
  };
  channelState.current.loading = false;
  channelState.current.error = undefined;
  useChannelsMock.mockReset();
  useConnectionMock.mockReset().mockReturnValue({});
  useStatusReportMock.mockReset();
  statusState.current = {
    report: undefined,
    loading: false,
    error: undefined,
  };
  channelState.current.reload.mockReset().mockResolvedValue(undefined);
  channelState.current.createOrUpdate.mockReset().mockResolvedValue(undefined);
  channelState.current.remove.mockReset().mockResolvedValue(undefined);
  channelState.current.setStartup.mockReset().mockResolvedValue(undefined);
  channelState.current.start.mockReset().mockResolvedValue(undefined);
  channelState.current.stop.mockReset().mockResolvedValue(undefined);
  channelState.current.restart.mockReset().mockResolvedValue(undefined);
  channelState.current.pairing.list
    .mockReset()
    .mockResolvedValue({ requests: [] });
  channelState.current.pairing.approve.mockReset();
  channelState.current.pairing.approvals
    .mockReset()
    .mockResolvedValue({ senderIds: [] });
  channelState.current.pairing.revoke.mockReset();
  workspaceState.current = {
    workspaceCwd: '/workspace/demo',
    token: 'secret',
    capabilities: { features: ['channel_management'], workspaces: [] },
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ChannelsManagerPage', () => {
  const webhookType = {
    type: 'dingtalk-webhook',
    displayName: 'DingTalk Webhook',
    manageable: true,
    outboundOnly: true,
    fields: [
      {
        key: 'webhookUrl',
        label: 'Webhook URL',
        kind: 'secret' as const,
        required: true,
      },
    ],
  };

  it.each([
    {
      language: 'en' as const,
      name: 'Generic Webhook',
      title: 'Configure Generic Webhook',
      methodTitle: 'Choose a Generic Webhook connection',
      url: 'Webhook URL',
    },
    {
      language: 'zh-CN' as const,
      name: '通用 Webhook',
      title: '配置通用 Webhook',
      methodTitle: '选择通用 Webhook的连接方式',
      url: 'Webhook 地址',
    },
  ])(
    'opens a standalone generic endpoint editor in $language',
    async (copy) => {
      channelState.current.catalog.push({
        ...webhookType,
        type: 'generic-webhook',
        displayName: 'Generic Webhook',
      });
      channelState.current.channels = {
        receiver: channel('receiver', 'generic-webhook', 'connected'),
      };
      await renderPage(copy.language);
      const platform = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-generic-webhook"]',
      )!;
      expect(platform.textContent).toContain(copy.name);
      expect(platform.querySelector('[aria-hidden="true"]')?.textContent).toBe(
        'WH',
      );
      expect(platform.getAttribute('aria-label')).toBe(copy.title);
      expect(
        container.querySelector('[data-slot="card"]')?.textContent,
      ).toContain(copy.name);
      await act(async () => platform.click());
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain(copy.title);
      expect(inputByLabel(copy.url)).not.toBeNull();
      expect(
        Array.from(
          document.querySelectorAll('h2'),
          (heading) => heading.textContent,
        ),
      ).not.toContain(copy.methodTitle);
    },
  );

  it('groups DingTalk methods and opens an outbound editor without receive policies', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    expect(
      container.querySelectorAll('[data-testid^="channel-platform-"]'),
    ).toHaveLength(3);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="channel-platform-dingtalk"]',
        )
        ?.click();
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Choose a DingTalk connection',
    );
    expect(document.body.textContent).toContain('Application bot');
    const webhookMethod = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Webhook (send only)'),
    );
    await act(async () => {
      webhookMethod?.click();
    });
    expect(inputByLabel('Webhook URL')).not.toBeNull();
    expect(
      document.querySelector('[role="dialog"]')?.textContent,
    ).not.toContain('Access control');
    expect(
      document.querySelector('[role="dialog"]')?.textContent,
    ).not.toContain('Conversation management');
  });

  it('offers only the selected method under its platform', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage('en', {
      channelSetupTypes: ['dingtalk-webhook', 'telegram', 'unknown'],
    });

    const platforms = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid^="channel-platform-"]',
    );
    expect(platforms).toHaveLength(1);
    expect(platforms[0].getAttribute('aria-label')).toBe('Configure DingTalk');
    await act(async () => platforms[0].click());
    expect(inputByLabel('Webhook URL')).not.toBeNull();
    expect(inputByLabel('Client ID (AppKey)')).toBeNull();
  });

  it('returns focus to the platform heading when authority is revoked', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    trigger.focus();
    await act(async () => trigger.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    workspaceState.current.token = '';
    await renderPage();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(trigger.disabled).toBe(true);
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
    workspaceState.current.token = 'secret';
    await renderPage();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('moves focus from the search input when the host hides the platform section', async () => {
    await renderPage('en');
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    input.focus();
    expect(document.activeElement).toBe(input);
    await renderPage('en', { channelSetupTypes: [] });
    expect(container.querySelector('input[type="search"]')).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('#configured-channels'),
      );
    });
  });

  it('preserves focus outside the platform section when the host hides it', async () => {
    await renderPage('en');
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    input.focus();
    expect(document.activeElement).toBe(input);
    const refresh = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Refresh')!;
    refresh.focus();
    expect(document.activeElement).toBe(refresh);
    await renderPage('en', { channelSetupTypes: [] });
    expect(container.querySelector('input[type="search"]')).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(refresh);
    });
  });

  it('moves focus to the platform heading when filtering removes the focused platform', async () => {
    await renderPage('en');
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    card.focus();
    expect(document.activeElement).toBe(card);
    await renderPage('en', { channelSetupTypes: ['feishu'] });
    expect(
      container.querySelector('[data-testid="channel-platform-dingtalk"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="channel-platform-feishu"]'),
    ).not.toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
  });

  it('moves focus to the platform heading when the focused platform becomes disabled', async () => {
    await renderPage('en');
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    card.focus();
    expect(document.activeElement).toBe(card);
    workspaceState.current.token = '';
    await renderPage('en');
    expect(card.disabled).toBe(true);
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
  });

  it('moves focus from search when hiding the platform section inside a shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    const shadowRoot = createRoot(shadowContainer);
    try {
      await act(async () => {
        shadowRoot.render(
          <I18nProvider language="en">
            <ChannelsManagerPage onClose={vi.fn()} />
          </I18nProvider>,
        );
      });
      const input = shadowContainer.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      input.focus();
      expect(shadow.activeElement).toBe(input);
      await act(async () => setInputValue(input, 'di'));
      expect(input.value).toBe('di');
      expect(shadow.activeElement).toBe(input);
      expect(
        shadowContainer.querySelectorAll('[data-testid^="channel-platform-"]'),
      ).toHaveLength(1);
      expect(
        shadowContainer.querySelector(
          '[data-testid="channel-platform-dingtalk"]',
        ),
      ).not.toBeNull();
      await act(async () => {
        shadowRoot.render(
          <I18nProvider language="en">
            <ChannelsManagerPage onClose={vi.fn()} channelSetupTypes={[]} />
          </I18nProvider>,
        );
      });
      await vi.waitFor(() => {
        expect(shadow.activeElement).toBe(
          shadowContainer.querySelector('#configured-channels'),
        );
      });
    } finally {
      act(() => shadowRoot.unmount());
      host.remove();
    }
  });

  it('returns focus to the triggering platform when the method dialog is dismissed', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    trigger.focus();
    await act(async () => trigger.click());
    const close = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Close')!;
    expect(close).toBeDefined();
    await act(async () => close.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('closes the method dialog and moves focus when the snapshot disappears', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    trigger.focus();
    await act(async () => trigger.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    channelState.current.snapshot = undefined;
    await renderPage();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
  });

  it('keeps focus inside the editor after choosing a method and restores it on cancel', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    trigger.focus();
    const cardFocusEvents: string[] = [];
    const recordFocus = () => cardFocusEvents.push('focused');
    trigger.addEventListener('focus', recordFocus);
    await act(async () => trigger.click());
    const method = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.includes('Application bot'))!;
    await act(async () => method.click());
    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain('Access control');
      expect(dialog?.contains(document.activeElement)).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(cardFocusEvents).toEqual([]);
    trigger.removeEventListener('focus', recordFocus);
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    await act(async () => cancel.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('falls back to the configured heading if the returning platform card disappears', async () => {
    await renderPage('en');
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    card.focus();
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    await renderPage('en', { channelSetupTypes: [] });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    await act(async () => cancel.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#configured-channels'),
      );
    });
  });

  it('returns focus to the platform card after closing a direct editor', async () => {
    await renderPage();
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    await act(async () => cancel.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(card);
    });
  });

  it('returns focus to a configured row Edit button after closing its editor', async () => {
    await renderPage('en');
    const edit = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (button) => button.getAttribute('aria-label') === 'Edit DingTalk Bot',
    )!;
    edit.focus();
    await act(async () => edit.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Edit DingTalk',
      );
    });
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    await act(async () => cancel.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(edit);
    });
  });

  it('falls back to the configured heading when a row Edit button becomes unavailable', async () => {
    await renderPage('en');
    const edit = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (button) => button.getAttribute('aria-label') === 'Edit DingTalk Bot',
    )!;
    edit.focus();
    await act(async () => edit.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Edit DingTalk',
      );
    });
    workspaceState.current.token = '';
    await renderPage('en');
    expect(edit.disabled).toBe(true);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    await act(async () => cancel.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#configured-channels'),
      );
    });
  });

  it('falls back to the platform heading when the picker editor workspace is removed', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/main' });
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    const originalCatalog = channelState.current.catalog;
    const originalSnapshot = channelState.current.snapshot;
    card.focus();
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(document.activeElement).not.toBe(
      container.querySelector('#configured-channels'),
    );
    expect(document.activeElement).not.toBe(
      container.querySelector('#channel-platforms'),
    );
    channelState.current.catalog = originalCatalog;
    channelState.current.snapshot = originalSnapshot;
    channelState.current.loading = false;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
  });

  it('does not steal focus moved elsewhere while waiting for the replacement catalog', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/main' });
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    const originalCatalog = channelState.current.catalog;
    const originalSnapshot = channelState.current.snapshot;
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    const external = document.createElement('button');
    container.appendChild(external);
    external.focus();
    expect(document.activeElement).toBe(external);
    channelState.current.catalog = originalCatalog;
    channelState.current.snapshot = originalSnapshot;
    channelState.current.loading = false;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    await vi.waitFor(() => {
      expect(document.querySelector('#channel-platforms')).not.toBeNull();
      expect(document.activeElement).toBe(external);
    });
  });

  it('falls back to the configured heading when the replacement workspace catalog stays empty', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/main' });
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    card.focus();
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    channelState.current.loading = false;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#configured-channels'),
      );
    });
  });

  it('keeps external focus when the replacement workspace catalog stays empty', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/main' });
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
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    channelState.current.catalog = [];
    channelState.current.snapshot = undefined;
    channelState.current.loading = true;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    const external = document.createElement('button');
    container.appendChild(external);
    external.focus();
    expect(document.activeElement).toBe(external);
    channelState.current.loading = false;
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    await vi.waitFor(() => {
      expect(document.querySelector('#channel-platforms')).toBeNull();
      expect(document.activeElement).toBe(external);
    });
  });

  it('does not persist IME preedit across a temporary platform unload', async () => {
    await renderPage('en');
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const initialCards = container.querySelectorAll(
      '[data-testid^="channel-platform-"]',
    ).length;
    act(() => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      setInputValue(input, 'dingding');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('dingding');
    expect(
      container.querySelectorAll('[data-testid^="channel-platform-"]').length,
    ).toBe(initialCards);
    await renderPage('en', { channelSetupTypes: [] });
    expect(container.querySelector('input[type="search"]')).toBeNull();
    await renderPage('en');
    const restored = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    expect(restored.value).toBe('');
    expect(
      container.querySelectorAll('[data-testid^="channel-platform-"]').length,
    ).toBe(initialCards);
  });

  it('falls back to the configured heading when the editor workspace is removed', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/main' });
    const edit = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (button) => button.getAttribute('aria-label') === 'Edit DingTalk Bot',
    )!;
    edit.focus();
    await act(async () => edit.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Edit DingTalk',
      );
    });
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#configured-channels'),
      );
    });
  });

  it('closes the method dialog when navigation is requested', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => card.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await renderPage('en', { navigationRequest: 1 });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('does not restore a heading when navigation and editor workspace removal coincide', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/main' });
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
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', {
      workspaceCwd: '/workspace/secondary',
      navigationRequest: 1,
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).not.toBe(
        container.querySelector('#channel-platforms'),
      );
      expect(document.activeElement).not.toBe(
        container.querySelector('#configured-channels'),
      );
    });
  });

  it('falls back to the platform heading when authority is revoked before closing a direct editor', async () => {
    await renderPage('en');
    const card = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    card.focus();
    await act(async () => card.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    });
    workspaceState.current.token = '';
    await renderPage('en');
    expect(card.disabled).toBe(true);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    await act(async () => cancel.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('#channel-platforms'),
      );
    });
  });

  it('does not move focus after leaving platform content for the page body', async () => {
    await renderPage('en');
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    input.focus();
    expect(document.activeElement).toBe(input);
    await act(async () => {
      input.blur();
      await Promise.resolve();
    });
    await renderPage('en');
    expect(document.activeElement).toBe(document.body);
  });

  it('preserves the platform search while the catalog is temporarily empty', async () => {
    await renderPage('en');
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    act(() => setInputValue(input, 'Git'));
    expect(input.value).toBe('Git');
    await renderPage('en', { channelSetupTypes: [] });
    expect(container.querySelector('input[type="search"]')).toBeNull();
    await renderPage('en');
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('Git');
  });

  it('resets the platform search when switching workspaces', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage('en', { workspaceCwd: '/workspace/main' });
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    act(() => setInputValue(input, 'Git'));
    expect(input.value).toBe('Git');
    await renderPage('en', { workspaceCwd: '/workspace/secondary' });
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('');
    await renderPage('en', { workspaceCwd: '/workspace/main' });
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('');
  });

  it('removes unavailable methods from an open chooser when the host changes the filter', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    )!;
    await act(async () => platform.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Application bot',
    );

    await renderPage('en', { channelSetupTypes: ['dingtalk-webhook'] });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Webhook (send only)');
    expect(dialog.textContent).not.toContain('Application bot');

    await renderPage('en', { channelSetupTypes: [] });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('#configured-channels'),
      );
    });
    await renderPage();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('describes outbound readiness without claiming remote credential validation', async () => {
    channelState.current.catalog.push(webhookType);
    channelState.current.channels = {
      webhook: channel('webhook', 'dingtalk-webhook', 'connected'),
    };
    await renderPage();
    expect(container.textContent).toContain('Ready to send');
    expect(container.textContent).toContain(
      'Remote credentials are checked when sending',
    );
  });

  it.each(['stopped', 'starting', 'partial', 'error'] as const)(
    'does not claim outbound readiness while %s',
    async (state) => {
      channelState.current.catalog.push(webhookType);
      channelState.current.channels = {
        webhook: channel('webhook', 'dingtalk-webhook', state),
      };
      await renderPage();
      expect(container.textContent).toContain(
        'Not ready to send notifications.',
      );
      expect(container.textContent).not.toContain(
        'Sends notifications to the configured destination.',
      );
      expect(container.textContent).not.toContain('Ready to send');
    },
  );

  it('opens the application bot editor from the DingTalk method chooser', async () => {
    channelState.current.catalog.push(webhookType);
    await renderPage();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="channel-platform-dingtalk"]',
        )!
        .click();
    });
    const appMethod = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Application bot'),
    )!;
    expect(appMethod).toBeDefined();
    await act(async () => appMethod.click());
    expect(inputByLabel('Client ID (AppKey)')).not.toBeNull();
    expect(inputByLabel('Webhook URL')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Access control',
    );
  });

  it.each([false, true])(
    'groups Feishu methods and preserves the application editor (webhook first: %s)',
    async (webhookFirst) => {
      const feishu = channelState.current.catalog.find(
        (entry) => entry.type === 'feishu',
      )!;
      feishu.displayName = 'Feishu application bot';
      feishu.fields = [
        { key: 'clientId', label: 'App ID', kind: 'string', required: true },
        {
          key: 'clientSecret',
          label: 'App Secret',
          kind: 'secret',
          required: true,
        },
      ];
      const webhook = {
        ...webhookType,
        type: 'feishu-webhook',
        displayName: 'Feishu Webhook',
      };
      if (webhookFirst) {
        channelState.current.catalog.unshift(webhook);
      } else {
        channelState.current.catalog.push(webhook);
      }
      channelState.current.channels = {
        notices: channel('Feishu notices', 'feishu-webhook', 'connected'),
      };
      await renderPage();
      expect(container.textContent).toContain('Feishu notices');
      expect(container.textContent).toContain('Ready to send');
      expect(container.textContent).toContain(
        'Remote credentials are checked when sending',
      );
      expect(
        container.querySelectorAll('[data-testid="channel-platform-feishu"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector(
          '[data-testid="channel-platform-feishu-webhook"]',
        ),
      ).toBeNull();
      const platform = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-feishu"]',
      )!;
      expect(platform.getAttribute('aria-label')).toBe('Configure Feishu');
      await act(async () => platform.click());
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(
        document.getElementById(dialog.getAttribute('aria-labelledby')!)
          ?.textContent,
      ).toBe('Choose a Feishu connection');
      expect(dialog.textContent).toContain(
        'Choose how this Channel connects to Feishu.',
      );
      expect(dialog.textContent).not.toContain('DingTalk');
      const appMethod = Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Application bot'),
      )!;
      await act(async () => appMethod.click());
      expect(inputByLabel('App ID')).not.toBeNull();
      expect(inputByLabel('App Secret')).not.toBeNull();
      expect(inputByLabel('Webhook URL')).toBeNull();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
    },
  );

  it.each([false, true])(
    'groups WeCom methods and keeps Callback independent (webhook first: %s)',
    async (webhookFirst) => {
      const wecom = channelState.current.catalog.find(
        (entry) => entry.type === 'wecom',
      )!;
      wecom.fields = [
        { key: 'botId', label: 'Bot ID', kind: 'string', required: true },
        { key: 'secret', label: 'Bot Secret', kind: 'secret', required: true },
      ];
      const webhook = {
        ...webhookType,
        type: 'wecom-webhook',
        displayName: 'WeCom Webhook',
      };
      if (webhookFirst) {
        channelState.current.catalog.unshift(webhook);
      } else {
        channelState.current.catalog.push(webhook);
      }
      channelState.current.catalog.push({
        type: 'wecom-callback',
        displayName: 'WeCom Callback',
        manageable: true,
        fields: [
          { key: 'corpId', label: 'Corp ID', kind: 'string', required: true },
        ],
      });
      channelState.current.channels = {
        notices: channel('WeCom notices', 'wecom-webhook', 'connected'),
      };
      await renderPage();
      expect(container.textContent).toContain('WeCom notices');
      expect(container.textContent).toContain('Ready to send');
      expect(
        container.querySelectorAll('[data-testid="channel-platform-wecom"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector(
          '[data-testid="channel-platform-wecom-webhook"]',
        ),
      ).toBeNull();
      const callback = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-wecom-callback"]',
      )!;
      expect(callback).not.toBeNull();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="channel-platform-wecom"]',
          )!
          .click();
      });
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain('Choose a WeCom connection');
      expect(dialog.textContent).not.toContain('Application bot');
      expect(dialog.textContent).not.toContain('Callback');
      const intelligentBot = Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Intelligent bot'),
      )!;
      await act(async () => intelligentBot.click());
      expect(inputByLabel('Bot ID')).not.toBeNull();
      expect(inputByLabel('Bot Secret')).not.toBeNull();
      expect(inputByLabel('Webhook URL')).toBeNull();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Access control',
      );
      await act(async () => {
        Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
          .find((button) => button.textContent?.trim() === 'Cancel')!
          .click();
      });
      await act(async () => callback.click());
      expect(inputByLabel('Corp ID')).not.toBeNull();
      expect(inputByLabel('Webhook URL')).toBeNull();
    },
  );

  it.each([
    { type: 'dingtalk', english: 'DingTalk', chinese: '钉钉' },
    { type: 'feishu', english: 'Feishu', chinese: '飞书' },
    { type: 'wecom', english: 'WeCom', chinese: '企业微信' },
  ])(
    'localizes the open $type chooser when language changes',
    async (platform) => {
      channelState.current.catalog.push({
        ...webhookType,
        type: `${platform.type}-webhook`,
        displayName: `${platform.english} Webhook`,
      });
      await renderPage('zh-CN');
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="channel-platform-${platform.type}"]`,
          )!
          .click();
      });
      const dialog = document.querySelector('[role="dialog"]')!;
      for (const language of ['zh-CN', 'en', 'zh-CN'] as const) {
        await renderPage(language);
        const card = container.querySelector<HTMLButtonElement>(
          `[data-testid="channel-platform-${platform.type}"]`,
        )!;
        expect(card.textContent).toContain(
          language === 'zh-CN' ? platform.chinese : platform.english,
        );
        expect(card.getAttribute('aria-label')).toBe(
          language === 'zh-CN'
            ? `配置${platform.chinese}`
            : `Configure ${platform.english}`,
        );
        expect(document.querySelector('[role="dialog"]')).toBe(dialog);
        if (platform.type === 'wecom') {
          expect(dialog.textContent).toContain(
            language === 'zh-CN' ? '智能机器人' : 'Intelligent bot',
          );
          expect(dialog.textContent).toContain(
            language === 'zh-CN'
              ? '通过智能机器人接收消息并回复。'
              : 'Receive messages and reply using an intelligent bot.',
          );
        }
        expect(
          document.getElementById(dialog.getAttribute('aria-labelledby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? `选择${platform.chinese}的连接方式`
            : `Choose a ${platform.english} connection`,
        );
        expect(
          document.getElementById(dialog.getAttribute('aria-describedby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? `选择此频道连接${platform.chinese}的方式。`
            : `Choose how this Channel connects to ${platform.english}.`,
        );
      }
    },
  );

  it('uses the group name when a platform translation is missing', async () => {
    const previous = { ...CHANNEL_METHOD_PLATFORMS };
    const platform = {
      type: 'test-untranslated-platform',
      displayName: 'Example platform',
    };
    try {
      CHANNEL_METHOD_PLATFORMS['wecom'] = platform;
      CHANNEL_METHOD_PLATFORMS['wecom-callback'] = platform;
      channelState.current.catalog.unshift({
        type: 'wecom-callback',
        displayName: 'Example callback',
        manageable: true,
        fields: [],
      });
      await renderPage('zh-CN');
      const card = container.querySelector<HTMLButtonElement>(
        '[data-testid="channel-platform-test-untranslated-platform"]',
      )!;
      await act(async () => card.click());
      const dialog = document.querySelector('[role="dialog"]')!;
      for (const language of ['zh-CN', 'en'] as const) {
        await renderPage(language);
        expect(card.textContent).toContain('Example platform');
        expect(card.getAttribute('aria-label')).toBe(
          language === 'zh-CN'
            ? '配置Example platform'
            : 'Configure Example platform',
        );
        expect(document.querySelector('[role="dialog"]')).toBe(dialog);
        expect(
          document.getElementById(dialog.getAttribute('aria-labelledby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? '选择Example platform的连接方式'
            : 'Choose a Example platform connection',
        );
        expect(
          document.getElementById(dialog.getAttribute('aria-describedby')!)
            ?.textContent,
        ).toBe(
          language === 'zh-CN'
            ? '选择此频道连接Example platform的方式。'
            : 'Choose how this Channel connects to Example platform.',
        );
      }
    } finally {
      for (const type of ['wecom', 'wecom-callback']) {
        if (previous[type]) {
          CHANNEL_METHOD_PLATFORMS[type] = previous[type];
        } else {
          delete CHANNEL_METHOD_PLATFORMS[type];
        }
      }
    }
  });

  it('shows only the three enabled platforms and configured instances', async () => {
    await renderPage();

    expect(container.textContent).toContain('DingTalk Bot');
    expect(container.textContent).toContain(
      'Offline and not receiving messages.',
    );
    expect(container.textContent).not.toContain('Telegram Bot');
    expect(
      container.querySelectorAll('[data-testid^="channel-platform-"]'),
    ).toHaveLength(3);
    expect(container.textContent).toContain('DingTalk');
    expect(container.textContent).toContain('WeCom');
    expect(container.textContent).toContain('Feishu');
    expect(container.textContent).not.toContain('Telegram');
  });

  it.each(['en', 'zh-CN'] as const)(
    'names WeChat in the empty state in %s',
    async (language) => {
      // The platform tiles are filtered by capability, but this sentence is a
      // fixed list: it named every supported platform except WeChat.
      channelState.current.channels = {};
      channelState.current.snapshot = { revision: '1', instances: {} };

      await renderPage(language);

      expect(container.textContent).toContain(
        language === 'zh-CN'
          ? '配置微信、钉钉、企业微信、飞书、GitHub、GitLab 或 Email'
          : 'Configure WeChat, DingTalk, WeCom, Feishu, GitHub, GitLab, or Email',
      );
    },
  );

  it('lists a configured Email channel and offers its editor', async () => {
    channelState.current.catalog = [
      ...channelState.current.catalog,
      { type: 'email', displayName: 'Email', manageable: true, fields: [] },
    ];
    channelState.current.channels = {
      ...channelState.current.channels,
      mail: channel('Agent Mailbox', 'email', 'connected'),
    };
    channelState.current.snapshot = {
      revision: '1',
      instances: channelState.current.channels,
    };

    await renderPage();

    // The instance list filtered on the same allowlist as the picker, so a
    // running Email channel was omitted from the page entirely and read as
    // "the configuration did not take effect".
    expect(container.textContent).toContain('Agent Mailbox');
    expect(container.textContent).toContain('Email');
    // Admitting Email must not admit the platforms still deliberately excluded.
    expect(container.textContent).not.toContain('Telegram Bot');
    expect(container.textContent).not.toContain('Telegram');

    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-email"]',
    );
    expect(platform?.tagName).toBe('BUTTON');
    await act(async () => {
      platform?.click();
    });
    expect(document.body.textContent).toContain('Configure Email');
  });

  it('starts a stopped Channel from its card', async () => {
    await renderPage();

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(button).toBeDefined();
    await act(async () => {
      button?.click();
    });

    expect(channelState.current.start).toHaveBeenCalledWith('DingTalk Bot');
  });

  it('updates whether a Channel starts with serve', async () => {
    await renderPage();

    const more = container.querySelector(
      '[aria-label="More actions for DingTalk Bot"]',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const toggle = document.querySelector<HTMLElement>(
      '[role="menuitemcheckbox"]',
    );
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      toggle?.click();
    });

    expect(channelState.current.setStartup).toHaveBeenCalledWith(
      'DingTalk Bot',
      {
        expectedRevision: '1',
        enabled: true,
      },
    );
  });

  it('opens the typed editor from an available platform', async () => {
    await renderPage();

    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
    expect(platform?.tagName).toBe('BUTTON');
    await act(async () => {
      platform?.click();
    });

    expect(document.body.textContent).toContain('Configure DingTalk');
    expect(document.body.textContent).toContain('Client ID (AppKey)');
    expect(document.body.textContent).toContain('Client Secret (AppSecret)');
  });

  it('manages the primary workspace by default and switches to a registered workspace', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      workspaceCwd: '/workspace/secondary',
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage();

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/main',
    });

    const trigger = document.querySelector<HTMLElement>(
      '[aria-label="Workspace"]',
    );
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => {
      secondary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/secondary',
    });
  });

  it('attributes QR logins only on the workspace this tab session lives on', async () => {
    // The client id is registered with the session workspace's bridge, and the
    // daemon validates the header against the TARGET workspace's bridge. A
    // foreign id is a hard 400, so it must be withheld rather than sent.
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    useConnectionMock.mockReturnValue({
      clientId: 'tab-a',
      sessionId: 'session-a',
      workspaceCwd: '/workspace/main',
    });
    await renderPage();

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/main',
      clientId: 'tab-a',
    });

    const trigger = document.querySelector<HTMLElement>(
      '[aria-label="Workspace"]',
    );
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => {
      secondary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/secondary',
      clientId: undefined,
    });
  });

  it('withholds the QR client id when the session has ended in the selected workspace', async () => {
    useConnectionMock.mockReturnValue({
      clientId: 'tab-a',
      sessionId: undefined,
      workspaceCwd: '/workspace/demo',
    });
    await renderPage();

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/demo',
      clientId: undefined,
    });
  });

  it('keeps a newer workspace selection when a dismissed save finishes', async () => {
    let finishSave!: () => void;
    channelState.current.createOrUpdate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
          {
            id: 'third',
            cwd: '/workspace/third',
            displayName: 'Third repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage();

    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
    await act(async () => platform?.click());
    const dialog = document.querySelector('[role="dialog"]');
    const workspaceLabel = Array.from(
      dialog?.querySelectorAll<HTMLLabelElement>('label') ?? [],
    ).find((label) => label.textContent?.includes('Workspace'));
    const workspaceTrigger = workspaceLabel?.htmlFor
      ? document.getElementById(workspaceLabel.htmlFor)
      : undefined;
    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => secondary?.click());

    await act(async () => {
      setInputValue(inputByLabel('Instance name')!, 'release-bot');
      setInputValue(inputByLabel('Client ID')!, 'ding-client-id');
      setInputValue(inputByLabel('Client Secret')!, 'ding-client-secret');
    });
    const save = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => save?.click());
    expect(channelState.current.createOrUpdate).toHaveBeenCalledTimes(1);

    const cancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    await act(async () => cancel?.click());
    const toolbarWorkspace = document.querySelector<HTMLElement>(
      '[aria-label="Workspace"]',
    );
    await act(async () => {
      toolbarWorkspace?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const third = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Third repo');
    await act(async () => third?.click());
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/third',
    });

    await act(async () => finishSave());
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/third',
    });
  });

  it('keeps the full editor for existing connections when setup is hidden', async () => {
    channelState.current.channels.ding = {
      ...channelState.current.channels.ding,
      config: {
        type: 'dingtalk',
        clientId: 'stored-id',
        privatePolicy: 'pairing',
      },
      secrets: {
        clientSecret: { present: true, source: 'literal' },
      },
    };
    channelState.current.pairing.list.mockResolvedValue({
      requests: [
        {
          senderId: 'user-42',
          senderName: 'Ada',
          code: 'ABCD1234',
          createdAt: Date.now(),
        },
      ],
    });
    await renderPage('en', { channelSetupTypes: [] });
    expect(container.querySelector('#channel-platforms')).toBeNull();

    const edit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Edit DingTalk Bot',
    );
    await act(async () => {
      edit?.click();
    });

    expect(document.body.textContent).toContain('Edit DingTalk');
    expect(inputByLabel('Client ID (AppKey)')?.value).toBe('stored-id');
    const name = Array.from(document.querySelectorAll('input')).find(
      (input) => input.value === 'DingTalk Bot',
    );
    expect(name?.disabled).toBe(true);
    expect(channelState.current.pairing.list).toHaveBeenCalledWith(
      'DingTalk Bot',
    );
    expect(document.body.textContent).toContain('ABCD1234');
  });

  it('deletes a Channel with the current revision', async () => {
    await renderPage();

    const more = Array.from(container.querySelectorAll('button')).find(
      (button) =>
        button.getAttribute('aria-label') === 'More actions for DingTalk Bot',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const remove = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.getAttribute('aria-label') === 'Delete DingTalk Bot');
    await act(async () => {
      remove?.click();
    });
    expect(document.body.textContent).toContain('Delete DingTalk Bot?');

    const dialog = document.querySelector('[role="alertdialog"]');
    const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(channelState.current.remove).toHaveBeenCalledWith('DingTalk Bot', {
      expectedRevision: '1',
    });
  });

  it('clears a stale lifecycle error after deleting the channel', async () => {
    channelState.current.start.mockRejectedValueOnce(
      new Error('stale start failure'),
    );
    await renderPage();

    const start = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start',
    );
    await act(async () => start?.click());
    expect(container.textContent).toContain('stale start failure');

    const more = Array.from(container.querySelectorAll('button')).find(
      (button) =>
        button.getAttribute('aria-label') === 'More actions for DingTalk Bot',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const remove = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.getAttribute('aria-label') === 'Delete DingTalk Bot');
    await act(async () => remove?.click());
    const confirm = Array.from(
      document
        .querySelector('[role="alertdialog"]')
        ?.querySelectorAll('button') ?? [],
    ).find((button) => button.textContent?.trim() === 'Delete');
    await act(async () => confirm?.click());

    expect(container.textContent).not.toContain('stale start failure');
  });

  it('allows an independent lifecycle action after switching workspaces', async () => {
    let finishPrimaryStart!: () => void;
    let finishSecondaryStart!: () => void;
    channelState.current.start
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishPrimaryStart = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSecondaryStart = resolve;
          }),
      );
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/main',
            displayName: 'Main repo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/secondary',
            displayName: 'Secondary repo',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await renderPage();

    const start = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start',
    );
    await act(async () => start?.click());
    const workspaceTrigger = container.querySelector<HTMLButtonElement>(
      '[aria-label="Workspace"]',
    );
    expect(workspaceTrigger?.disabled).toBe(false);
    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const secondary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => {
      secondary?.click();
    });

    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/secondary',
    });
    const secondaryStart = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent?.trim() === 'Start');
    expect(secondaryStart?.disabled).toBe(false);
    await act(async () => secondaryStart?.click());
    expect(channelState.current.start).toHaveBeenCalledTimes(2);
    expect(secondaryStart?.disabled).toBe(true);

    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const primary = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.includes('Main repo'));
    expect(primary).toBeDefined();
    await act(async () => primary?.click());
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/main',
    });
    const primaryStart = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Start',
    );
    expect(primaryStart?.disabled).toBe(true);
    expect(primaryStart?.querySelector('[data-slot="spinner"]')).not.toBeNull();

    await act(async () => {
      workspaceTrigger?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const secondaryAgain = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'Secondary repo');
    await act(async () => secondaryAgain?.click());

    await act(async () => finishPrimaryStart());
    expect(secondaryStart?.disabled).toBe(true);

    await act(async () => finishSecondaryStart());
    expect(secondaryStart?.disabled).toBe(false);
  });

  it('keeps restart in the overflow menu for a running Channel', async () => {
    channelState.current.channels.ding = channel(
      'DingTalk Bot',
      'dingtalk',
      'connected',
    );
    channelState.current.snapshot = {
      revision: '1',
      instances: channelState.current.channels,
    };
    await renderPage();

    const more = Array.from(container.querySelectorAll('button')).find(
      (button) =>
        button.getAttribute('aria-label') === 'More actions for DingTalk Bot',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const restart = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'Restart');
    await act(async () => {
      restart?.click();
    });

    expect(channelState.current.restart).toHaveBeenCalledWith('DingTalk Bot');
  });

  it('closes an editor when the selected workspace changes', async () => {
    await renderPage();
    const platform = container.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
    await act(async () => {
      platform?.click();
    });
    expect(document.body.textContent).toContain('Configure DingTalk');

    workspaceState.current = {
      ...workspaceState.current,
      workspaceCwd: '/workspace/other',
    };
    channelState.current.snapshot = {
      revision: 'other-1',
      instances: {},
    };
    channelState.current.channels = {};
    await renderPage();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('allows lifecycle controls without a bearer token on trusted loopback', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      token: '',
    };
    statusState.current.report = {
      security: {
        tokenConfigured: false,
        requireAuth: false,
        loopbackBind: true,
      },
    };
    await renderPage();

    expect(container.textContent).not.toContain(
      'Channel management is read-only',
    );
    const start = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(start?.disabled).toBe(false);
    await act(async () => {
      start?.click();
    });
    expect(channelState.current.start).toHaveBeenCalledWith('DingTalk Bot');
  });

  it('allows lifecycle controls for an OAuth-authenticated remote browser without a bearer token', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      token: '',
    };
    statusState.current.report = {
      security: {
        tokenConfigured: false,
        requireAuth: false,
        loopbackBind: false,
        oauthEnabled: true,
      },
    };
    await renderPage();

    expect(container.textContent).not.toContain(
      'Channel management is read-only',
    );
    const start = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(start?.disabled).toBe(false);
  });

  it('disables lifecycle controls without operator authority', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      token: '',
    };
    statusState.current.report = {
      security: {
        tokenConfigured: false,
        requireAuth: false,
        loopbackBind: false,
      },
    };
    await renderPage();

    expect(container.textContent).toContain('Channel management is read-only');
    const start = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(start?.disabled).toBe(true);
  });

  it.each([
    [
      'a configured daemon token',
      { tokenConfigured: true, requireAuth: false, loopbackBind: true },
    ],
    [
      'require-auth',
      { tokenConfigured: false, requireAuth: true, loopbackBind: true },
    ],
    ['an unavailable status report', undefined],
  ])('fails closed without a bearer under %s', async (_label, security) => {
    workspaceState.current = {
      ...workspaceState.current,
      token: '',
    };
    statusState.current.report = security ? { security } : undefined;
    statusState.current.error = security
      ? undefined
      : new Error('status unavailable');
    await renderPage();

    expect(container.textContent).toContain('Channel management is read-only');
    const start = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Start',
    );
    expect(start?.disabled).toBe(true);
  });

  it('does not load Channel routes when the capability is unavailable', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: { features: [], workspaces: [] },
    };
    await renderPage();

    expect(container.textContent).toContain(
      'Channel management is not supported',
    );
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: false,
      enabled: false,
      workspaceCwd: '/workspace/demo',
    });
    expect(
      document.querySelector<HTMLButtonElement>('[aria-label="Workspace"]')
        ?.disabled,
    ).toBe(true);
  });

  it('selects initialWorkspaceCwd and switches when navigationRequest advances', async () => {
    workspaceState.current = {
      ...workspaceState.current,
      capabilities: {
        features: ['channel_management'],
        workspaces: [
          {
            id: 'primary',
            cwd: '/workspace/demo',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/workspace/other',
            primary: false,
            trusted: true,
          },
        ],
      },
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelsManagerPage
            onClose={vi.fn()}
            initialWorkspaceCwd="/workspace/other"
            navigationRequest={1}
          />
        </I18nProvider>,
      );
    });
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/other',
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelsManagerPage
            onClose={vi.fn()}
            initialWorkspaceCwd="/workspace/demo"
            navigationRequest={2}
          />
        </I18nProvider>,
      );
    });
    expect(useChannelsMock).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
      workspaceCwd: '/workspace/demo',
    });
  });

  it('omits the standalone header when embedded and exposes Logs on channel cards even in read-only mode', async () => {
    workspaceState.current.token = undefined;
    statusState.current.report = {
      security: {
        oauthEnabled: false,
        loopbackBind: true,
        tokenConfigured: true,
        requireAuth: true,
      },
    };
    const bot = {
      name: 'gh-bot',
      config: { type: 'github' },
      secrets: {},
      startsWithServe: true,
      runtime: { state: 'connected' as const },
    };
    channelState.current.snapshot = {
      revision: '1',
      instances: { 'gh-bot': bot },
    };
    channelState.current.channels = { 'gh-bot': bot };

    const onInspectLogs = vi.fn();
    await renderPage('en', {
      embedded: true,
      workspaceCwd: '/workspace/demo',
      onInspectLogs,
    });

    expect(container.querySelector('h1')).toBeNull();
    const logsButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity logs for gh-bot"]',
    );
    expect(logsButton).not.toBeNull();
    expect(logsButton?.disabled).toBe(false);

    await act(async () => {
      logsButton!.click();
    });
    expect(onInspectLogs).toHaveBeenCalledWith('gh-bot', '/workspace/demo');
  });
});
