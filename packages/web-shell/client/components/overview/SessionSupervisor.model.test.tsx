// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionSupervisor } from './SessionSupervisor';

const daemon = vi.hoisted(() => ({
  baseUrl: 'https://user:secret@daemon.invalid/proxy?token=private',
  client: { workspaceById: vi.fn(), triageSessions: vi.fn() },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => daemon,
}));

it('isolates manual preferences and never restores an ambiguous or changed route', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  const model = {
    name: 'Private label',
    modelId: 'private-model',
    registryRouteKey: 'route',
    preferenceKey: 'route',
    endpointHost: 'host.invalid',
    envKey: 'SECRET_KEY',
    isRuntime: false,
  };
  const other = { ...model, registryRouteKey: 'other', preferenceKey: 'other' };
  let models = [other, model];
  let cwd = '/private';
  let id = 'trusted';
  let status = 'ok';
  daemon.client.workspaceById.mockImplementation(() => ({
    workspaceProviders: async () => ({
      workspaceCwd: cwd,
      providers: [{ authType: 'openai', status, models }],
    }),
  }));
  const select = (index: number, value: string) =>
    act(async () => {
      const el = host.querySelectorAll('select')[index]!;
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
  const open = async (expected: string) => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SessionSupervisor
            workspaces={[{ id, cwd, trusted: true, primary: false }]}
            cards={[
              {
                sessionId: 'private-session',
                workspaceCwd: cwd,
                status: 'idle',
                label: 'Sensitive',
                isCurrent: false,
                isLive: false,
                hasActivePrompt: false,
                pendingPromptCount: 0,
                hasRunningBackgroundTasks: false,
                hasPrNeedsAction: false,
                hasPrMergedPendingCleanup: false,
              },
            ]}
            onOpen={vi.fn()}
            unavailable={false}
          />
        </I18nProvider>,
      ),
    );
    await select(0, '');
    await select(0, id);
    expect(host.querySelectorAll('select')[1]?.value).toBe(expected);
  };
  try {
    await open('');
    await select(1, 'route');
    expect([...store]).toEqual([
      [
        expect.stringMatching(/^qwen:supervisor-model:[a-f0-9]{64}$/),
        expect.stringMatching(/^[a-f0-9]{64}$/),
      ],
    ]);
    daemon.baseUrl = 'https://daemon.invalid/other';
    await open('');
    daemon.baseUrl = 'https://other.invalid/proxy';
    await open('');
    daemon.baseUrl = 'https://daemon.invalid/proxy/';
    id = 'different';
    await open('');
    id = 'trusted';
    cwd = '/different';
    await open('');
    cwd = '/private';
    await open('route');
    for (const changed of [
      [other],
      [other, { ...model, modelId: 'changed' }],
      [other, { ...model, endpointHost: 'changed.invalid' }],
      [other, model, model],
    ]) {
      models = changed;
      await open('');
      expect(host.textContent).toContain('Saved model unavailable');
    }
    models = [model, other];
    status = 'disabled';
    await select(0, '');
    await select(0, id);
    expect(host.querySelectorAll('select')).toHaveLength(1);
    status = 'ok';
    await open('route');
    await select(1, '');
    expect(store.size).toBe(0);
    await open('');
    vi.stubGlobal('localStorage', undefined);
    await open('');
    await select(1, 'other');
    expect(host.querySelectorAll('select')[1]?.value).toBe('other');
    expect(daemon.client.triageSessions).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('supports Anthropic routes with strict fingerprint isolation and no fallback to OpenAI', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  const cwd = '/anthropic-ws';
  const id = 'trusted-anthropic';
  const openaiModel = {
    name: 'Shared Name',
    modelId: 'shared(openai)',
    registryRouteKey: 'openai/shared#aaa',
    preferenceKey: 'openai/shared#aaa',
    endpointHost: 'proxy.invalid',
    envKey: 'KEY',
    isRuntime: false,
  };
  const anthropicModel = {
    name: 'Shared Name',
    modelId: 'shared(anthropic)',
    registryRouteKey: 'anthropic/shared#bbb',
    preferenceKey: 'anthropic/shared#bbb',
    endpointHost: 'proxy.invalid',
    envKey: 'KEY',
    isRuntime: false,
  };
  let providers: Array<{
    authType: string;
    status: string;
    models: unknown[];
  }> = [
    { authType: 'openai', status: 'ok', models: [openaiModel] },
    { authType: 'anthropic', status: 'ok', models: [anthropicModel] },
    {
      authType: 'gemini',
      status: 'ok',
      models: [
        {
          ...anthropicModel,
          modelId: 'gemini-pro(gemini)',
          registryRouteKey: 'gemini/gemini-pro#ccc',
          preferenceKey: 'gemini/gemini-pro#ccc',
        },
      ],
    },
  ];
  daemon.client.workspaceById.mockImplementation(() => ({
    workspaceProviders: async () => ({
      workspaceCwd: cwd,
      providers,
    }),
  }));
  const select = (index: number, value: string) =>
    act(async () => {
      const el = host.querySelectorAll('select')[index]!;
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
  const open = async (expected: string) => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SessionSupervisor
            workspaces={[{ id, cwd, trusted: true, primary: false }]}
            cards={[
              {
                sessionId: 's1',
                workspaceCwd: cwd,
                status: 'idle',
                label: 'S1',
                isCurrent: false,
                isLive: false,
                hasActivePrompt: false,
                pendingPromptCount: 0,
                hasRunningBackgroundTasks: false,
                hasPrNeedsAction: false,
                hasPrMergedPendingCleanup: false,
              },
            ]}
            onOpen={vi.fn()}
            unavailable={false}
          />
        </I18nProvider>,
      ),
    );
    await select(0, '');
    await select(0, id);
    expect(host.querySelectorAll('select')[1]?.value).toBe(expected);
  };
  try {
    await open('');
    const optionValues = [
      ...host.querySelectorAll('select')[1]!.querySelectorAll('option'),
    ].map((o) => o.value);
    expect(optionValues).toEqual([
      '',
      'openai/shared#aaa',
      'anthropic/shared#bbb',
    ]);
    await select(1, 'anthropic/shared#bbb');
    expect(store.size).toBe(1);
    await open('anthropic/shared#bbb');
    // Removing Anthropic route must never silently fall back to OpenAI route with same name/host
    providers = [{ authType: 'openai', status: 'ok', models: [openaiModel] }];
    await open('');
    expect(host.textContent).toContain('Saved model unavailable');
    // Changing Anthropic endpointHost invalidates saved fingerprint
    providers = [
      { authType: 'openai', status: 'ok', models: [openaiModel] },
      {
        authType: 'anthropic',
        status: 'ok',
        models: [{ ...anthropicModel, endpointHost: 'other-proxy.invalid' }],
      },
    ];
    await open('');
    expect(host.textContent).toContain('Saved model unavailable');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
