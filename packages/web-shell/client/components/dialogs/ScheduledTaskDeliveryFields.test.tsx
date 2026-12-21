// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonChannelDelivery,
  DaemonChannelTypeDescriptor,
} from '@qwen-code/sdk/daemon';

const { useChannels, actions } = vi.hoisted(() => ({
  useChannels: vi.fn(),
  actions: { listChannelObservedContacts: vi.fn() },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannels,
  useWorkspaceActions: () => actions,
}));

const { ScheduledTaskDeliveryFields } = await import(
  './ScheduledTaskDeliveryFields'
);
const { I18nProvider } = await import('../../i18n');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const configuredTarget = {
  type: 'chat' as const,
  id: 'default',
  label: 'Configured DingTalk group',
};
const webhookType: DaemonChannelTypeDescriptor = {
  type: 'dingtalk-webhook',
  displayName: 'DingTalk webhook',
  manageable: true,
  fields: [],
  outboundOnly: true,
  defaultDeliveryTarget: configuredTarget,
};
const instances = {
  'webhook-bot': { config: { type: 'dingtalk-webhook' } },
  'app-bot': { config: { type: 'dingtalk' } },
  receiver: { config: { type: 'generic-webhook' } },
};
const configuredDelivery: DaemonChannelDelivery = {
  kind: 'channel',
  target: { channelName: 'webhook-bot', type: 'chat', id: 'default' },
};

describe('ScheduledTaskDeliveryFields configured destinations', () => {
  let root: Root;
  let container: HTMLDivElement;
  const onChange = vi.fn();
  let catalog: DaemonChannelTypeDescriptor[];

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    catalog = [webhookType];
    useChannels.mockImplementation(() => ({
      data: { catalog, snapshot: { instances } },
      catalog,
      channels: instances,
      loading: false,
      error: undefined,
    }));
    actions.listChannelObservedContacts.mockResolvedValue({
      users: [],
      groups: [],
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(
    delivery: DaemonChannelDelivery | null,
    overrides: Partial<ComponentProps<typeof ScheduledTaskDeliveryFields>> = {},
    language: 'en' | 'zh-CN' = 'en',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <ScheduledTaskDeliveryFields
            deliveries={delivery ? [delivery] : []}
            onChange={([next]) => onChange(next ?? null)}
            multiple={false}
            available
            observedContactsAvailable
            workspaceId="secondary"
            workspaceCwd="/repo/secondary"
            workspaceMissing={false}
            perRun={false}
            disabled={false}
            {...overrides}
          />
        </I18nProvider>,
      );
    });
  }

  function selectChannel(value: string) {
    const select = container.querySelector<HTMLSelectElement>(
      '#scheduled-task-delivery-channel',
    )!;
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  async function editTargetId(value: string) {
    const input = container.querySelector<HTMLInputElement>(
      '#scheduled-task-delivery-id',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await render(onChange.mock.lastCall![0]);
  }

  it('selects the declared target without requiring or fabricating contacts', async () => {
    await render(null);
    expect(onChange).not.toHaveBeenCalled();
    selectChannel('webhook-bot');
    expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
    await render(configuredDelivery);
    expect(container.textContent).toContain(
      'Messages are sent to the group configured for this Channel.',
    );
    expect(container.textContent).not.toContain(configuredTarget.label);
    expect(container.textContent).not.toContain('webhook-bot · Chat · default');
    expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
    expect(container.querySelector('#scheduled-task-delivery-type')).toBeNull();
    expect(
      container.querySelector('#scheduled-task-delivery-suggestion'),
    ).toBeNull();
    expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    expect(useChannels).toHaveBeenLastCalledWith({
      workspaceCwd: '/repo/secondary',
      enabled: true,
      autoLoad: true,
    });
  });

  it('round-trips a saved configured target without updating it', async () => {
    await render(configuredDelivery);
    expect(onChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLSelectElement>(
        '#scheduled-task-delivery-channel',
      )?.value,
    ).toBe('webhook-bot');
    expect(container.textContent).not.toContain('webhook-bot · Chat · default');
    selectChannel('');
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it.each([
    {
      language: 'en' as const,
      hint: 'Messages are sent to the endpoint configured for this Channel.',
      endpoint: 'Endpoint',
      group: 'Chat',
    },
    {
      language: 'zh-CN' as const,
      hint: '消息会发送到此频道配置的端点。',
      endpoint: '端点',
      group: '群聊',
    },
  ])(
    'uses endpoint wording for generic delivery in $language',
    async (copy) => {
      catalog.push({
        ...webhookType,
        type: 'generic-webhook',
        displayName: 'Generic Webhook',
        defaultDeliveryTarget: {
          ...configuredTarget,
          label: 'Configured endpoint',
        },
      });
      const delivery: DaemonChannelDelivery = {
        kind: 'channel',
        target: { channelName: 'receiver', type: 'chat', id: 'default' },
      };
      await render(null, {}, copy.language);
      selectChannel('receiver');
      expect(onChange).toHaveBeenLastCalledWith(delivery);
      onChange.mockClear();
      await render(delivery, {}, copy.language);
      expect(container.textContent).toContain(copy.hint);
      expect(container.textContent).not.toContain(copy.group);
      expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
      expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
      expect(onChange).not.toHaveBeenCalled();

      await render(
        { ...delivery, target: { ...delivery.target, id: 'saved-id' } },
        {},
        copy.language,
      );
      expect(container.textContent).toContain(
        `receiver · ${copy.endpoint} · saved-id`,
      );
      expect(container.textContent).not.toContain(copy.group);
      expect(
        container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
          ?.value,
      ).toBe('saved-id');
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it.each(['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
    'preserves the saved %s channel while discovery is pending or it is missing',
    async (channelName) => {
      const saved: DaemonChannelDelivery = {
        kind: 'channel',
        target: { channelName, type: 'chat', id: 'saved-id' },
      };
      for (const loading of [true, false]) {
        useChannels.mockReturnValue({
          data: loading ? undefined : { catalog, snapshot: { instances: {} } },
          catalog,
          channels: {},
          loading,
          error: undefined,
        });
        await render(saved);
        expect(
          container.querySelector<HTMLSelectElement>(
            '#scheduled-task-delivery-channel',
          )?.value,
        ).toBe(channelName);
        expect(
          container.querySelector<HTMLInputElement>(
            '#scheduled-task-delivery-id',
          )?.value,
        ).toBe('saved-id');
        expect(container.textContent).toContain(
          loading ? 'Loading Channels' : 'This Channel is unavailable',
        );
        expect(onChange).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['repair', 'reselect'])(
    'keeps the manual editor mounted until explicit %s',
    async (action) => {
      await render({
        ...configuredDelivery,
        target: { ...configuredDelivery.target, id: 'old' },
      });
      const input = container.querySelector<HTMLInputElement>(
        '#scheduled-task-delivery-id',
      )!;
      input.focus();
      await editTargetId('default');
      expect(container.querySelector('#scheduled-task-delivery-id')).toBe(
        input,
      );
      expect(document.activeElement).toBe(input);
      await editTargetId('default-2');
      expect(input.value).toBe('default-2');
      expect(onChange).toHaveBeenLastCalledWith({
        ...configuredDelivery,
        target: { ...configuredDelivery.target, id: 'default-2' },
      });
      if (action === 'repair') {
        const repair = Array.from(container.querySelectorAll('button')).find(
          (element) => element.textContent === 'Use configured destination',
        )!;
        act(() => repair.click());
      } else {
        selectChannel('app-bot');
        await render(onChange.mock.lastCall![0]);
        selectChannel('webhook-bot');
      }
      await render(onChange.mock.lastCall![0]);
      expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
      expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
    },
  );

  it('requires the configured target type as well as its ID to match', async () => {
    await render({
      ...configuredDelivery,
      target: { ...configuredDelivery.target, type: 'user' },
    });
    expect(
      container.querySelector<HTMLSelectElement>(
        '#scheduled-task-delivery-type',
      )?.value,
    ).toBe('user');
    expect(
      container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
        ?.value,
    ).toBe('default');
    expect(container.textContent).toContain('webhook-bot · User · default');
    const repair = Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === 'Use configured destination',
    )!;
    expect(repair).toBeDefined();
    act(() => repair.click());
    expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
  });

  it('does not claim a saved destination is unobserved before discovery finishes', async () => {
    const saved: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'app-bot', type: 'chat', id: 'group' },
    };
    for (const loading of [false, true]) {
      useChannels.mockReturnValue({
        data: undefined,
        catalog: [],
        channels: {},
        loading,
        error: undefined,
      });
      await render(saved);
      expect(container.textContent).not.toContain(
        'This destination is not in the recent suggestions',
      );
      expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    }
    expect(container.textContent).toContain('Loading Channels');
    useChannels.mockReturnValue({
      data: undefined,
      catalog: [],
      channels: {},
      loading: false,
      error: new Error('Channel discovery unavailable'),
    });
    await render(saved);
    expect(actions.listChannelObservedContacts).toHaveBeenCalledWith(
      'secondary',
    );
    expect(container.textContent).toContain(
      'This destination is not in the recent suggestions',
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it('waits for the catalog before discovering contacts for a saved target', async () => {
    useChannels.mockReturnValue({
      data: undefined,
      catalog: [],
      channels: {},
      loading: true,
      error: undefined,
    });
    await render(configuredDelivery);
    expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    useChannels.mockReturnValue({
      data: { catalog, snapshot: { instances } },
      catalog,
      channels: instances,
      loading: false,
      error: undefined,
    });
    await render(configuredDelivery);
    expect(actions.listChannelObservedContacts).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('preserves an unsupported saved ID until the user explicitly selects the configured destination', async () => {
    const saved: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'webhook-bot', type: 'user', id: ' old-id ' },
    };
    await render(saved);
    expect(onChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
        ?.value,
    ).toBe(' old-id ');
    expect(
      container.querySelector<HTMLSelectElement>(
        '#scheduled-task-delivery-type',
      )?.value,
    ).toBe('user');
    const button = Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === 'Use configured destination',
    )!;
    expect(button).toBeDefined();
    act(() => button.click());
    expect(onChange).toHaveBeenLastCalledWith(configuredDelivery);
    await render(configuredDelivery);
    expect(container.querySelector('#scheduled-task-delivery-id')).toBeNull();
  });

  it('does not rewrite a target when catalog metadata arrives after the draft', async () => {
    catalog = [];
    const saved: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'webhook-bot', type: 'chat', id: 'legacy-id' },
    };
    await render(saved);
    catalog = [webhookType];
    await render(saved);
    expect(onChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLInputElement>('#scheduled-task-delivery-id')
        ?.value,
    ).toBe('legacy-id');
    expect(container.textContent).toContain('Use configured destination');
  });

  it('keeps manual targets for older catalogs and application bots', async () => {
    catalog = [];
    await render(null);
    selectChannel('webhook-bot');
    expect(onChange).toHaveBeenLastCalledWith({
      kind: 'channel',
      target: { channelName: 'webhook-bot', type: 'chat', id: '' },
    });
    catalog = [webhookType];
    await render(configuredDelivery);
    selectChannel('app-bot');
    const manualDelivery: DaemonChannelDelivery = {
      kind: 'channel',
      target: { channelName: 'app-bot', type: 'chat', id: '' },
    };
    expect(onChange).toHaveBeenLastCalledWith(manualDelivery);
    for (const [language, chat] of [
      ['en', 'Chat'],
      ['zh-CN', '群聊'],
    ] as const) {
      await render(manualDelivery, {}, language);
      expect(
        container.querySelector(
          '#scheduled-task-delivery-type option[value="chat"]',
        )?.textContent,
      ).toBe(chat);
    }
    expect(
      container.querySelector('#scheduled-task-delivery-id'),
    ).not.toBeNull();
    expect(actions.listChannelObservedContacts).toHaveBeenCalledWith(
      'secondary',
    );
  });

  it('keeps configured target repair disabled when delivery changes are unavailable', async () => {
    await render(
      {
        ...configuredDelivery,
        target: { ...configuredDelivery.target, id: 'wrong-id' },
      },
      { disabled: true },
    );
    const button = Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === 'Use configured destination',
    )!;
    expect(button.disabled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});
