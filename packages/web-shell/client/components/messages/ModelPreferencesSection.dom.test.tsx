// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DaemonHttpError,
  type DaemonModelPreferenceRow,
  type DaemonModelPreferenceScope,
} from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceProviderStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  ModelManagementSection,
  WorkspaceModelSettings,
  type ModelManagementProps,
} from './ModelManagementSection';

const preferencesApi = vi.hoisted(() => ({
  modelPreferences: vi.fn(),
  updateModelPreferences: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useWorkspace: () => ({
    client: { workspaceByCwd: () => preferencesApi },
    baseUrl: 'http://127.0.0.1:3000/',
  }),
}));

vi.mock('../../daemon/session/DaemonSessionProvider', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
});

const chat: DaemonModelPreferenceRow = {
  key: 'openai/chat',
  name: 'Chat',
  modelId: 'chat',
  authType: 'openai',
  provider: 'primary.test',
  isCurrent: true,
  contextLimit: 200_000,
  reasoning: {
    canEnable: true,
    canDisable: true,
    efforts: ['low', 'high'],
    effortEnablesThinking: true,
  },
  locked: [],
  values: {
    user: { contextWindow: 128_000, reasoning: { effort: 'high' } },
    workspace: { contextWindow: 96_000 },
    userEffective: {
      contextWindow: 128_000,
      reasoning: { enabled: true, effort: 'high' },
    },
    effective: {
      contextWindow: 96_000,
      reasoning: { enabled: true, effort: 'high' },
    },
    inherited: {
      user: {
        contextWindow: 200_000,
        reasoning: { enabled: true, effort: 'low' },
      },
      workspace: {
        contextWindow: 128_000,
        reasoning: { enabled: true, effort: 'high' },
      },
    },
  },
  sources: { contextWindow: 'workspace', enabled: 'model', effort: 'user' },
  inheritedSources: {
    user: { contextWindow: 'model', enabled: 'model', effort: 'model' },
    workspace: { contextWindow: 'user', enabled: 'model', effort: 'user' },
  },
};

function providersFor(
  rows: DaemonModelPreferenceRow[],
): DaemonWorkspaceProviderStatus[] {
  return [
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'openai',
      current: true,
      models: rows.map((row) => ({
        modelId: `${row.modelId}(openai)`,
        baseModelId: row.modelId,
        name: row.name,
        baseUrl: `https://${row.provider ?? 'primary.test'}/v1`,
        preferenceKey: row.key,
        isCurrent: row.isCurrent,
        isRuntime: false,
      })),
    },
  ];
}

function baseProps(
  providers: DaemonWorkspaceProviderStatus[],
): ModelManagementProps {
  return {
    providers,
    currentModelId: undefined,
    loading: false,
    error: undefined,
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    onAddModel: vi.fn(),
  };
}

function mount() {
  const container = document.createElement('div');
  document.body.append(container);
  const root: Root = createRoot(container);
  cleanup.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return { container, root };
}

function render(
  models = [chat],
  save = vi.fn().mockResolvedValue(undefined),
  reload = vi.fn(),
  providers = providersFor(models),
) {
  const { container, root } = mount();
  let data = { workspaceWritable: true, models };
  const scope = (
    value: DaemonModelPreferenceScope,
    nextModels?: DaemonModelPreferenceRow[],
  ) => {
    if (nextModels) data = { ...data, models: nextModels };
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ModelManagementSection
            {...baseProps(providers)}
            defaults={{ scope: value, data, onReload: reload, onSave: save }}
          />
        </I18nProvider>,
      ),
    );
  };
  scope('workspace');
  const open = (name: string) => {
    const trigger = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-slot="collapsible-trigger"]',
      ),
    ].find(
      (candidate) =>
        candidate.querySelector('[class*="nameText"]')?.textContent === name,
    );
    if (!trigger) throw new Error(`Missing row ${name}`);
    if (trigger.dataset['state'] === 'closed') act(() => trigger.click());
  };
  const find = <T extends HTMLElement>(label: string) => {
    const result = container.querySelector<T>(`[aria-label="${label}"]`);
    if (!result) throw new Error(`Missing field ${label}`);
    return result;
  };
  const save_ = (name = 'Chat') =>
    container.querySelector<HTMLButtonElement>(
      `button[aria-label="Save · ${name}"]`,
    );
  const cancel = (name = 'Chat') =>
    container.querySelector<HTMLButtonElement>(
      `button[aria-label="Cancel · ${name}"]`,
    );
  const button = (label: string) => {
    const result = [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    if (!result) throw new Error(`Missing button ${label}`);
    return result;
  };
  const windowInput = () => find<HTMLInputElement>('Chat · Context window');
  if (models.some(({ name }) => name === 'Chat')) open('Chat');
  return {
    container,
    scope,
    open,
    find,
    button,
    saveButton: save_,
    cancel,
    save,
    reload,
    windowInput,
  };
}

function input(target: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set?.call(target, value);
    target.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('WorkspaceModelSettings', () => {
  it('displays the saved snapshot even when a follow-up read would fail', async () => {
    const { container, root } = mount();
    preferencesApi.modelPreferences
      .mockReset()
      .mockResolvedValueOnce({ workspaceWritable: true, models: [chat] })
      .mockRejectedValue(new Error('Settings reload failed'));
    preferencesApi.updateModelPreferences.mockReset().mockResolvedValueOnce({
      workspaceWritable: true,
      models: [
        {
          ...chat,
          values: {
            ...chat.values,
            workspace: { contextWindow: 160_000 },
            effective: { ...chat.values.effective, contextWindow: 160_000 },
          },
        },
      ],
    });
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WorkspaceModelSettings
            {...baseProps(providersFor([chat]))}
            workspaceCwd="/test/workspace"
            scope="workspace"
          />
        </I18nProvider>,
      ),
    );
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!
        .click(),
    );

    const editor = container.querySelector<HTMLInputElement>(
      '[aria-label="Chat · Context window"]',
    )!;
    input(editor, '160000');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[type="submit"]')!
        .click(),
    );

    expect(editor.value).toBe('160000');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Saved',
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(preferencesApi.modelPreferences).toHaveBeenCalledOnce();
  });
});

describe('model defaults in the settings model list', () => {
  it('keeps independent drafts per scope and saves only the changed fields', async () => {
    const view = render();
    expect(view.windowInput().value).toBe('96000');
    expect(view.windowInput().placeholder).toBe('128,000 (inherited)');
    expect(view.saveButton()).toBeNull();
    input(view.windowInput(), '160000');
    expect(view.windowInput().value).toBe('160000');
    expect(view.saveButton()?.disabled).toBe(false);
    view.scope('user');
    expect(view.windowInput().value).toBe('128000');
    expect(view.saveButton()).toBeNull();
    act(() => view.find('Chat · Thinking').click());
    expect(view.find('Chat · Effort').hasAttribute('disabled')).toBe(true);
    expect(view.find('Chat · Effort').textContent).toContain('High');

    await act(async () => view.saveButton()!.click());
    expect(view.save).toHaveBeenCalledWith({
      scope: 'user',
      changes: [{ key: chat.key, reasoning: { enabled: false } }],
    });
    view.scope('workspace');
    expect(view.windowInput().value).toBe('160000');
    act(() => view.cancel()!.click());
    expect(view.windowInput().value).toBe('96000');
    expect(view.saveButton()).toBeNull();
  });

  it('keeps the saving row read-only and the other scope editable', async () => {
    const pending = Promise.withResolvers<void>();
    const view = render(
      [chat],
      vi.fn(() => pending.promise),
    );
    input(view.windowInput(), '160000');
    act(() => view.saveButton()!.click());
    expect(view.windowInput().disabled).toBe(true);
    expect(view.find('Chat · Thinking').hasAttribute('disabled')).toBe(true);

    view.scope('user');
    expect(view.windowInput().disabled).toBe(false);
    input(view.windowInput(), '150000');
    expect(view.windowInput().value).toBe('150000');
    expect(view.saveButton()?.disabled).toBe(true);

    await act(async () => pending.resolve());
    expect(view.windowInput().value).toBe('150000');
    expect(view.saveButton()?.disabled).toBe(false);
  });

  it('keeps a failed draft, validates the window, and inherits when cleared', async () => {
    const view = render(
      [chat],
      vi
        .fn()
        .mockRejectedValueOnce(new Error('Settings file unavailable'))
        .mockResolvedValue(undefined),
    );
    const editor = view.windowInput();
    expect(view.container.textContent).toContain('Limit 200,000.');
    for (const invalid of ['0', '12.5', '1e5', '200001']) {
      input(editor, invalid);
      expect(editor.getAttribute('aria-invalid')).toBe('true');
      expect(view.saveButton()?.disabled).toBe(true);
    }
    input(editor, '199999');
    expect(editor.getAttribute('aria-invalid')).toBe('false');
    await act(async () => view.saveButton()!.click());
    expect(view.save).toHaveBeenCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: 199_999 }],
    });
    expect(view.container.textContent).toContain('Settings file unavailable');
    expect(view.windowInput().value).toBe('199999');

    act(() => view.find('Chat · Context window · Reset to inherited').click());
    expect(view.windowInput().value).toBe('');
    await act(async () => view.saveButton()!.click());
    expect(view.save).toHaveBeenLastCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: null }],
    });

    input(view.windowInput(), '');
    expect(view.windowInput().getAttribute('aria-invalid')).toBe('false');
    await act(async () => view.saveButton()!.click());
    expect(view.save).toHaveBeenLastCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: null }],
    });
  });

  it('reloads the catalog after a save conflict and keeps the draft for retry', async () => {
    const view = render(
      [chat],
      vi
        .fn()
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'invalid_model_preferences' },
            'Model catalog changed. Reload settings and retry.',
          ),
        )
        .mockResolvedValue(undefined),
    );
    input(view.windowInput(), '160000');
    await act(async () => view.saveButton()!.click());

    expect(
      view.container.querySelector('[role="alert"]')?.textContent ?? '',
    ).toMatch(/model catalog changed\./i);
    expect(view.button('Reload models').disabled).toBe(false);
    expect(view.saveButton()?.disabled).toBe(true);
    act(() => view.button('Reload models').click());
    expect(view.reload).toHaveBeenCalledOnce();

    view.scope('workspace', [chat]);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.windowInput().value).toBe('160000');
    await act(async () => view.saveButton()!.click());
    expect(view.save).toHaveBeenCalledTimes(2);
    expect(view.save).toHaveBeenLastCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: 160_000 }],
    });
  });

  it('renders thinking controls only where the route supports them', () => {
    const models = [
      {
        ...chat,
        key: 'mandatory',
        name: 'Mandatory',
        reasoning: { ...chat.reasoning!, canDisable: false },
      },
      {
        ...chat,
        key: 'toggle',
        name: 'Toggle',
        reasoning: { ...chat.reasoning!, efforts: [] },
      },
      { ...chat, key: 'plain', name: 'Plain', reasoning: undefined },
    ];
    const view = render(models, undefined, undefined, providersFor(models));
    for (const name of ['Mandatory', 'Toggle', 'Plain']) view.open(name);
    expect(view.container.textContent).toContain('Always on');
    expect(
      view.container.querySelector('[aria-label="Mandatory · Thinking"]'),
    ).toBeNull();
    expect(view.find('Toggle · Thinking').getAttribute('role')).toBe('switch');
    expect(
      view.container.querySelector('[aria-label="Toggle · Effort"]'),
    ).toBeNull();
    expect(
      view.container.querySelector('[aria-label="Plain · Thinking"]'),
    ).toBeNull();
  });

  it('labels only values that do not come from the model itself', () => {
    const view = render();
    const text = view.container.textContent ?? '';
    expect(text).toContain('Workspace');
    expect(text).toContain('User');
    expect(text).not.toContain('Model default');
  });

  it('summarizes customized defaults on the collapsed row', () => {
    const view = render();
    expect(
      view.container.querySelector('[class*="summaryText"]')?.textContent,
    ).toBe('Effort · High · Context window · 96,000');
    view.scope('user');
    expect(
      view.container.querySelector('[class*="summaryText"]')?.textContent,
    ).toBe('Effort · High · Context window · 128,000');
  });

  it.each([true, false])(
    'uses the catalog route for shared defaults when the status agrees about current = %s',
    (statusMatchesCatalog) => {
      const selected = {
        ...chat,
        name: 'Selected route',
        providerModelId: 'explicit-route',
        contextLimit: 128_000,
      };
      const [provider] = providersFor([selected]);
      const [current] = provider.models;
      provider.models = [
        {
          ...current,
          modelId: 'implicit-route',
          name: 'Implicit route',
          contextLimit: 200_000,
          isCurrent: !statusMatchesCatalog,
        },
        {
          ...current,
          modelId: 'explicit-route',
          isCurrent: statusMatchesCatalog,
        },
      ];
      const view = render([selected], undefined, undefined, [provider]);
      view.open('Selected route');
      expect(view.find('Selected route · Context window').tagName).toBe(
        'INPUT',
      );
      view.open('Implicit route');
      expect(
        view.container.querySelector(
          '[aria-label="Implicit route · Context window"]',
        ),
      ).toBeNull();
    },
  );

  it.each([true, false])(
    'keeps defaults with the surviving configuration when it matches = %s',
    (sameRoute) => {
      const selected = {
        ...chat,
        name: 'Explicit route',
        providerModelId: 'qwen-route:v1:explicit',
        registryRouteKey: 'openai/chat#explicit',
      };
      const [provider] = providersFor([selected]);
      const [remaining] = provider.models;
      remaining.name = sameRoute ? 'Explicit route' : 'Implicit route';
      remaining.registryRouteKey = sameRoute
        ? selected.registryRouteKey
        : 'openai/chat';
      const view = render([selected], undefined, undefined, [provider]);
      const rows = view.container.querySelectorAll('[data-slot="collapsible"]');
      view.open(remaining.name);
      const editor = rows[0].querySelector('[aria-label$=" · Context window"]');
      if (sameRoute) {
        expect(rows).toHaveLength(1);
        expect(editor?.tagName).toBe('INPUT');
      } else {
        expect(editor).toBeNull();
      }
    },
  );

  it('groups and filters models by the effective host before defaults load', () => {
    const others = Array.from({ length: 8 }, (_, index) => ({
      ...chat,
      key: 'openai/other-' + index,
      modelId: 'other-' + index,
      name: 'Other ' + index,
      isCurrent: false,
    }));
    const [provider] = providersFor([chat, ...others]);
    provider.models[0].baseUrl = 'https://api.openai.com/v1';
    provider.models[0].endpointHost = 'proxy.example';
    const view = render([], undefined, undefined, [provider]);
    const filter = view.container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    input(filter, 'proxy.example');
    expect(
      view.container.querySelector('[class*="groupName"]')?.textContent,
    ).toBe('proxy.example');
    expect(
      view.container.querySelector('[class*="nameText"]')?.textContent,
    ).toBe('Chat');
    expect(
      view.container.querySelectorAll('[data-slot="collapsible-trigger"]'),
    ).toHaveLength(1);
  });

  it.each(['coding-plan', 'coding-plan(beta)'])(
    'joins the refreshed subscription model %s to its defaults',
    (modelId) => {
      const subscription = {
        ...chat,
        authType: 'qwen-subscription',
        key: `qwen-subscription/${modelId}`,
        modelId,
        name: 'Coding Plan',
        isCurrent: false,
      };
      const providers = providersFor([chat]);
      const [status] = providersFor([subscription]);
      status.authType = subscription.authType;
      status.models[0].modelId = `${modelId}(qwen-subscription)`;
      status.models[0].baseModelId = 'coding-plan';
      delete status.models[0].preferenceKey;
      const view = render([chat, subscription], undefined, undefined, [
        ...providers,
        status,
      ]);
      const names = [...view.container.querySelectorAll('[class*="nameText"]')];
      expect(
        names.filter((name) => name.textContent === 'Coding Plan'),
      ).toHaveLength(1);
      view.open('Coding Plan');
      expect(view.find('Coding Plan · Context window').tagName).toBe('INPUT');
      expect(view.find('Model actions · Coding Plan').tagName).toBe('BUTTON');
    },
  );

  it('lists a defaults-only route once and skips defaults for daemons without keys', () => {
    const runtime = {
      ...chat,
      key: 'openai/runtime',
      name: 'Runtime only',
      modelId: 'runtime',
    };
    const joined = render(
      [chat, runtime],
      undefined,
      undefined,
      providersFor([chat]),
    );
    const names = () =>
      [...joined.container.querySelectorAll('[class*="nameText"]')].map(
        (name) => name.textContent,
      );
    expect(names()).toEqual(['Chat', 'Runtime only']);
    joined.open('Runtime only');
    expect(joined.find('Runtime only · Context window').tagName).toBe('INPUT');

    const legacy = providersFor([chat]);
    delete legacy[0].models[0].preferenceKey;
    const old = render([chat], undefined, undefined, legacy);
    expect(
      [...old.container.querySelectorAll('[class*="nameText"]')].map(
        (name) => name.textContent,
      ),
    ).toEqual(['Chat']);
    expect(
      old.container.querySelector('[aria-label="Chat · Context window"]'),
    ).toBeNull();
  });
});
