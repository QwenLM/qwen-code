/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonChannelTypeDescriptor } from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider, WEB_SHELL_LANGUAGES } from '../../i18n';
import {
  ChannelEditorDialog,
  type ChannelEditorDialogProps,
} from './ChannelEditorDialog';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const descriptor: DaemonChannelTypeDescriptor = {
  type: 'dingtalk',
  displayName: 'DingTalk',
  manageable: true,
  fields: [
    { key: 'clientSecret', kind: 'secret', label: 'Secret', required: true },
    {
      key: 'sessionScope',
      kind: 'enum',
      label: 'Scope',
      required: true,
      default: 'user',
      options: [
        { value: 'user', label: 'Custom' },
        { value: 'single', label: 'Custom' },
      ],
    },
    {
      key: 'pollInterval',
      kind: 'number',
      label: 'Interval',
      exclusiveMinimum: 0,
    },
  ],
};
const instance = {
  name: 'private-name',
  config: {
    type: 'dingtalk',
    privatePolicy: 'allowlist',
    sessionScope: 'user',
    allowedUsers: ['private-user'],
  },
  secrets: {},
  startsWithServe: false,
  runtime: { state: 'stopped' as const },
};
let root: Root;
async function render(props: Partial<ChannelEditorDialogProps> = {}) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const onSave = vi
    .fn<ChannelEditorDialogProps['onSave']>()
    .mockResolvedValue(undefined);
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ChannelEditorDialog
          open
          descriptor={descriptor}
          expectedRevision="rev"
          existingNames={[]}
          workspaces={[]}
          workspaceCwd="/work"
          onWorkspaceChange={vi.fn()}
          onOpenChange={vi.fn()}
          onSave={onSave}
          onReload={vi.fn()}
          listPairingRequests={vi.fn()}
          listPairingApprovals={vi.fn()}
          approvePairingRequest={vi.fn()}
          revokePairingApproval={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    ),
  );
  return onSave;
}
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});
function field(key: string) {
  return document.querySelector<
    HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement
  >(`[id$="-${key}"]`)!;
}
function button(name: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === name,
  )!;
}
async function fill(key: string, value: string) {
  await act(async () => {
    const input = field(key);
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('keeps required credentials visible and restores a collapsed error without changing the save payload', async () => {
  const save = await render();
  const session = button('Conversation management');
  expect(session.getAttribute('aria-expanded')).toBe('false');
  expect(field('clientSecret').closest('[data-slot="collapsible"]')).toBeNull();
  expect(document.querySelector('output')).toBeNull();
  await fill('name', 'bot');
  await fill('clientSecret', 'sentinel');
  await act(async () => session.click());
  await act(async () => field('sessionScope-single').click());
  await act(async () => session.click());
  const advanced = button('Advanced settings');
  await act(async () => advanced.click());
  await fill('pollInterval', '0');
  await act(async () => advanced.click());
  await act(async () => button('Save').click());
  expect(save).not.toHaveBeenCalled();
  expect(advanced.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(field('pollInterval'));
  await fill('pollInterval', '42');
  await act(async () => button('Save').click());
  expect(save).toHaveBeenCalledExactlyOnceWith('bot', {
    expectedRevision: 'rev',
    config: {
      type: 'dingtalk',
      sessionScope: 'single',
      privatePolicy: 'pairing',
      pollInterval: 42,
    },
    secrets: { clientSecret: { operation: 'replace', value: 'sentinel' } },
  });
});

it('previews only translated draft choices as they change, never custom labels, identifiers or secret input', async () => {
  await render({ instance });
  expect(button('Conversation management').getAttribute('aria-expanded')).toBe(
    'true',
  );
  const preview = () => document.querySelector('output')?.textContent;
  expect(preview()).toContain('Draft');
  expect(preview()).toContain('Allowlist');
  expect(preview()).toContain('By user');
  await fill('clientSecret', 'sentinel');
  await act(async () => field('sessionScope-single').click());
  await act(async () =>
    document
      .querySelector<HTMLElement>('[role="radio"][value="open"]')!
      .click(),
  );
  expect(preview()).toContain('Share all');
  expect(preview()).toContain('Open');
  expect(preview()).not.toMatch(/Allowlist|By user|sentinel|private-|Custom/);
});

it('omits unsupported scope and private access on repositories', async () => {
  await render({
    descriptor: { ...descriptor, type: 'github' },
    instance: {
      ...instance,
      config: { ...instance.config, type: 'github', sessionScope: 'opaque' },
    },
  });
  expect(document.querySelector('output')).toBeNull();
});

it.each(['weixin', 'wecom-callback'] as const)(
  'omits direct-only group policy from the %s draft preview',
  async (type) => {
    await render({
      descriptor: {
        type,
        displayName: type,
        manageable: true,
        fields: [
          {
            key: 'privatePolicy',
            kind: 'enum',
            label: 'Private policy',
            required: true,
            options: [{ value: 'allowlist', label: 'Allowlist' }],
          },
          {
            key: 'groupPolicy',
            kind: 'enum',
            label: 'Group policy',
            required: true,
            options: [{ value: 'open', label: 'Open' }],
          },
        ],
      },
      instance: {
        ...instance,
        config: { type, privatePolicy: 'allowlist', groupPolicy: 'open' },
      },
    });
    const preview = document.querySelector('output')?.textContent ?? '';
    expect(preview).toContain('Allowlist');
    expect(preview).not.toContain('Group policy');
    expect(preview).not.toContain('Open');
  },
);

it('previews a conflicting isolation and reveals it on save without overwriting it', async () => {
  const save = await render({
    descriptor: {
      ...descriptor,
      fields: [
        ...descriptor.fields,
        {
          key: 'multiSession',
          kind: 'boolean',
          label: 'Named tasks',
        },
      ],
    },
    instance: {
      ...instance,
      config: {
        ...instance.config,
        multiSession: true,
        sessionScope: 'single',
      },
      secrets: { clientSecret: { present: true, source: 'literal' } },
    },
  });
  const panel = button('Conversation management');
  await act(async () => panel.click());
  await act(async () => button('Save').click());
  expect(save).not.toHaveBeenCalled();
  expect(panel.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(field('sessionScope-user'));
  expect(document.querySelector('output')?.textContent).toContain(
    'Conversation isolation: Share all',
  );
  await act(async () => field('sessionScope-user').click());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await act(async () => button('Save').click());
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0][1].config.sessionScope).toBe('user');
});

it.each([
  'channels.editor.draftPreview',
  'channels.editor.validation.requiresBoundDeliveryForActions',
  'channels.editor.validation.requiresUserScope',
])('translates %s in every locale', (key) => {
  const en = getTranslator('en')(key);
  for (const language of WEB_SHELL_LANGUAGES) {
    const value = getTranslator(language)(key);
    expect(value).not.toBe(key);
    if (language !== 'en') {
      expect(value).not.toBe(en);
    }
  }
});

it('reveals the invalid watch gate even after re-collapsing it', async () => {
  const save = await render({
    descriptor: {
      ...descriptor,
      type: 'github',
      fields: [
        { key: 'token', label: 'Token', kind: 'secret' },
        { key: 'requireBoundWatch', label: 'Watch', kind: 'boolean' },
      ],
    },
    instance: {
      ...instance,
      config: { type: 'github', requireBoundWatch: true },
      secrets: { token: { present: true, source: 'literal' } },
    },
  });
  const panel = button('PR-bound sessions');
  for (let attempt = 0; attempt < 2; attempt++) {
    await act(async () => panel.click());
    expect(panel.getAttribute('aria-expanded')).toBe('false');
    await act(async () => button('Save').click());
    expect(panel.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(field('requireBoundWatch'));
  }
  expect(save).not.toHaveBeenCalled();
});

it('reveals the delivery switch until the last nonblank action is cleared', async () => {
  const save = await render({
    descriptor: {
      type: 'github',
      displayName: 'GitHub',
      manageable: true,
      fields: [
        { key: 'useLocalGh', kind: 'boolean', label: 'Local gh' },
        { key: 'deliverToBoundSessions', kind: 'boolean', label: 'Deliver' },
        {
          key: 'boundSessionActions',
          kind: 'record',
          label: 'Actions',
          options: [{ value: 'comment', label: 'Comment' }],
        },
      ],
    },
    instance: {
      ...instance,
      config: {
        type: 'github',
        useLocalGh: true,
        deliverToBoundSessions: true,
        boundSessionActions: { comment: 'Review this' },
      },
    },
  });
  const panel = button('PR-bound sessions');
  const delivery = field('deliverToBoundSessions');
  expect(panel.getAttribute('aria-expanded')).toBe('true');
  await act(async () => delivery.click());
  await act(async () => panel.click());
  await act(async () => button('Save').click());
  expect(save).not.toHaveBeenCalled();
  expect(panel.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(delivery);
  expect(field('boundSessionActions-comment').value).toBe('Review this');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'templates',
  );
  await fill('boundSessionActions-comment', '   ');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await act(async () => button('Save').click());
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0][1].config).toEqual({
    type: 'github',
    useLocalGh: true,
    deliverToBoundSessions: false,
  });
});

it('focuses the server error on each rejection and preserves the draft', async () => {
  const save = await render();
  save.mockRejectedValue(new Error('Workspace revision changed'));
  await fill('name', 'bot');
  await fill('clientSecret', 'sentinel');
  for (let attempt = 1; attempt <= 2; attempt++) {
    await act(async () => {
      button('Save').focus();
      button('Save').click();
    });
    expect(save).toHaveBeenCalledTimes(attempt);
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Workspace revision changed');
    expect(document.activeElement).toBe(alert);
    expect(field('clientSecret').value).toBe('sentinel');
  }
});

it.each([0, 1, 2])(
  'focuses the first editable GitLab template or the empty picker with %i rows',
  async (count) => {
    const options = ['mentioned', 'assigned'].map((value) => ({
      value,
      label: value,
    }));
    const save = await render({
      descriptor: {
        type: 'gitlab',
        displayName: 'GitLab',
        manageable: true,
        fields: [
          {
            key: 'action_prompt_template',
            kind: 'record',
            label: 'Action Templates',
            required: true,
            options,
          },
        ],
      },
      instance: {
        ...instance,
        config: {
          type: 'gitlab',
          action_prompt_template: Object.fromEntries(
            options.slice(0, count).map(({ value }) => [value, ' ']),
          ),
        },
      },
    });
    const picker = field('action_prompt_template');
    expect(picker.disabled).toBe(count === options.length);
    await act(async () => {
      button('Save').focus();
      button('Save').click();
    });
    expect(save).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Action Templates is required');
    expect(document.activeElement).toBe(
      count ? field('action_prompt_template-mentioned') : picker,
    );
    expect(document.activeElement?.getAttribute('aria-describedby')).toBe(
      alert?.id,
    );
    if (count) {
      await fill('action_prompt_template-mentioned', 'Review');
      expect(document.querySelector('[role="alert"]')).toBeNull();
      await act(async () => button('Save').click());
      expect(save).toHaveBeenCalledOnce();
    }
  },
);
