// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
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
  useSettingsModelDefaults,
  type ModelManagementProps,
} from './ModelManagementSection';
import { SettingsWorkspaceSelector } from './SettingsWorkspaceSelector';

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
  const find = <T extends HTMLElement>(label: string) => {
    const result = container.querySelector<T>(`[aria-label="${label}"]`);
    if (!result) throw new Error(`Missing field ${label}`);
    return result;
  };
  const button = (label: string) => {
    const result = [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    if (!result) throw new Error(`Missing button ${label}`);
    return result;
  };
  const windowInput = () => find<HTMLInputElement>('Chat · Context window');
  return {
    container,
    scope,
    find,
    button,
    saveButton: () => button('Save settings'),
    cancel: () => button('Cancel'),
    save,
    reload,
    windowInput,
  };
}

async function choose(trigger: HTMLElement, label: string) {
  const enter = (target: Element) =>
    act(async () => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
  await enter(trigger);
  const options = [...document.querySelectorAll('[role="option"]')];
  await enter(options.find((option) => option.textContent === label)!);
  return options.map((option) => option.textContent);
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

/** The live wiring SettingsMessage uses: bridge-loaded defaults plus guard. */
function SettingsModelDefaultsHost({
  props,
  workspaceCwd,
  workspaceControl,
}: {
  props: ModelManagementProps;
  workspaceCwd: string;
  workspaceControl?: ReactNode;
}) {
  const defaults = useSettingsModelDefaults({
    enabled: true,
    props,
    workspaceCwd,
    workspaceControl,
    scope: 'workspace',
    isFiltering: false,
    normalizedQuery: '',
    modifiedOnly: false,
  });
  return (
    <>
      {defaults.overlays}
      {defaults.guardedWorkspaceControl}
      <ModelManagementSection
        {...props}
        defaults={defaults.defaultsState}
        defaultsController={defaults.controller}
      />
    </>
  );
}

async function renderBridge(
  options: {
    providers?: DaemonWorkspaceProviderStatus[];
    workspaceCwd?: string;
    catalogVersion?: number;
    workspaceControl?: ReactNode;
  } = {},
) {
  const { container, root } = mount();
  const providers = options.providers ?? providersFor([chat]);
  const workspaceCwd = options.workspaceCwd ?? '/test/workspace';
  const draw = async (
    catalogVersion?: number,
    nextProviders?: DaemonWorkspaceProviderStatus[],
  ) => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SettingsModelDefaultsHost
            props={{
              ...baseProps(nextProviders ?? providers),
              catalogVersion,
            }}
            workspaceCwd={workspaceCwd}
            workspaceControl={options.workspaceControl}
          />
        </I18nProvider>,
      ),
    );
  };
  await draw(options.catalogVersion);
  return { container, draw };
}

describe('WorkspaceModelDefaultsBridge', () => {
  it('displays the saved snapshot even when a follow-up read would fail', async () => {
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
    const { container } = await renderBridge();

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

  it('shows a restart notice instead of plain Saved when updateModelPreferences returns requiresRestart', async () => {
    preferencesApi.modelPreferences
      .mockReset()
      .mockResolvedValueOnce({ workspaceWritable: true, models: [chat] });
    preferencesApi.updateModelPreferences.mockReset().mockResolvedValueOnce({
      workspaceWritable: true,
      requiresRestart: true,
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
    const { container } = await renderBridge();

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
    const statusText = container.querySelector('[role="status"]')?.textContent;
    expect(statusText).toBe('This change requires a restart to take effect.');
    expect(statusText).not.toBe('Saved');
    expect(container.querySelector('[role="alert"]')).toBeNull();

    input(editor, '170000');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      '1 modified · This change requires a restart to take effect.',
    );
  });

  it('reloads modelPreferences when catalogVersion increments so deleted secondary models do not linger as ghost rows', async () => {
    const removedRow = {
      ...chat,
      key: 'openai/removed',
      modelId: 'removed',
      name: 'Removed Model',
    };
    preferencesApi.modelPreferences
      .mockReset()
      .mockResolvedValueOnce({
        workspaceWritable: true,
        models: [chat, removedRow],
      })
      .mockResolvedValueOnce({ workspaceWritable: true, models: [chat] });

    const { container, draw } = await renderBridge({
      providers: providersFor([chat, removedRow]),
      catalogVersion: 0,
    });
    expect(preferencesApi.modelPreferences).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Removed Model');

    await draw(1, providersFor([chat]));
    expect(preferencesApi.modelPreferences).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('Removed Model');
  });

  it('runs a queued workspace switch once an external reload clears the dirty draft', async () => {
    const onWorkspaceChange = vi.fn();
    preferencesApi.modelPreferences
      .mockReset()
      .mockResolvedValueOnce({ workspaceWritable: true, models: [chat] })
      .mockResolvedValueOnce({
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
    const { container, draw } = await renderBridge({
      workspaceCwd: '/repo/a',
      catalogVersion: 0,
      workspaceControl: (
        <SettingsWorkspaceSelector
          value="/repo/a"
          onValueChange={onWorkspaceChange}
          ariaLabel="Workspace selector"
          workspaces={[
            { id: 'ws-a', cwd: '/repo/a', trusted: true },
            { id: 'ws-b', cwd: '/repo/b', trusted: true },
          ]}
          getLabel={(entry) => entry.cwd}
        />
      ),
    });

    input(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Chat · Context window"]',
      )!,
      '160000',
    );
    await choose(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Workspace selector"]',
      )!,
      '/repo/b',
    );
    expect(onWorkspaceChange).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    // The reload saves exactly the drafted value, so nothing is left to discard.
    await draw(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onWorkspaceChange).toHaveBeenCalledExactlyOnceWith('/repo/b');
  });

  it.each([false, true])(
    'defers a discard during an in-flight save until the save settles (failure: %s)',
    async (fails) => {
      const snapshot = { workspaceWritable: true, models: [chat] };
      const pending = Promise.withResolvers<typeof snapshot>();
      const onWorkspaceChange = vi.fn();
      preferencesApi.modelPreferences.mockReset().mockResolvedValue(snapshot);
      preferencesApi.updateModelPreferences
        .mockReset()
        .mockReturnValueOnce(pending.promise);
      const { container } = await renderBridge({
        workspaceCwd: '/repo/a',
        workspaceControl: (
          <SettingsWorkspaceSelector
            value="/repo/a"
            onValueChange={onWorkspaceChange}
            ariaLabel="Workspace selector"
            workspaces={[
              { id: 'ws-a', cwd: '/repo/a', trusted: true },
              { id: 'ws-b', cwd: '/repo/b', trusted: true },
            ]}
            getLabel={(entry) => entry.cwd}
          />
        ),
      });
      const button = (selector: string) =>
        container.querySelector<HTMLButtonElement>(selector)!;
      input(
        container.querySelector<HTMLInputElement>(
          '[aria-label="Chat · Context window"]',
        )!,
        '160000',
      );
      await act(async () => button('button[type="submit"]').click());
      await choose(
        button('button[aria-label="Workspace selector"]'),
        '/repo/b',
      );
      const discard = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[role="alertdialog"] button',
        ),
      ).find((button) => button.textContent === 'Discard changes')!;
      await act(async () => discard.click());
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(onWorkspaceChange).not.toHaveBeenCalled();
      await act(async () => {
        if (fails) pending.reject(new Error('save failed'));
        else pending.resolve(snapshot);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(onWorkspaceChange).toHaveBeenCalledExactlyOnceWith('/repo/b');
    },
  );
});

describe('model defaults in the settings model list', () => {
  it('keeps independent drafts per scope and saves only the changed fields', async () => {
    const view = render();
    expect(view.windowInput().value).toBe('96000');
    expect(view.windowInput().placeholder).toBe('128,000');
    expect(view.saveButton().disabled).toBe(true);
    input(view.windowInput(), '160000');
    expect(view.windowInput().value).toBe('160000');
    expect(view.saveButton().disabled).toBe(false);
    view.scope('user');
    expect(view.windowInput().value).toBe('128000');
    expect(view.saveButton().disabled).toBe(true);
    await choose(view.find('Chat · Thinking'), 'Off');
    expect(view.find('Chat · Thinking').textContent).toBe('Off');

    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledWith({
      scope: 'user',
      changes: [{ key: chat.key, reasoning: { enabled: false } }],
    });
    view.scope('workspace');
    expect(view.windowInput().value).toBe('160000');
    act(() => view.cancel().click());
    expect(view.windowInput().value).toBe('96000');
    expect(view.saveButton().disabled).toBe(true);
  });

  it('keeps the saving row read-only and the other scope editable', async () => {
    const pending = Promise.withResolvers<void>();
    const view = render(
      [chat],
      vi.fn(() => pending.promise),
    );
    input(view.windowInput(), '160000');
    act(() => view.saveButton().click());
    expect(view.windowInput().disabled).toBe(true);
    expect(view.find('Chat · Thinking').hasAttribute('disabled')).toBe(true);

    view.scope('user');
    expect(view.windowInput().disabled).toBe(false);
    input(view.windowInput(), '150000');
    expect(view.windowInput().value).toBe('150000');
    expect(view.saveButton().disabled).toBe(true);

    await act(async () => pending.resolve());
    expect(view.windowInput().value).toBe('150000');
    expect(view.saveButton().disabled).toBe(false);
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
    expect(view.container.textContent).not.toContain('Limit 200,000');
    const info = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Limit 200,000"]',
    )!;
    await act(async () => info.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
      'Limit 200,000 tokens.',
    );
    await act(async () => info.blur());
    for (const invalid of ['0', '12.5', '1e5', '200001']) {
      input(editor, invalid);
      expect(editor.getAttribute('aria-invalid')).toBe('true');
      expect(view.saveButton().disabled).toBe(true);
    }
    input(editor, '199999');
    expect(editor.getAttribute('aria-invalid')).toBe('false');
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: 199_999 }],
    });
    expect(view.container.textContent).toContain('Settings file unavailable');
    expect(view.windowInput().value).toBe('199999');

    act(() => view.find('Chat · Context window · Reset to inherited').click());
    expect(view.windowInput().value).toBe('');
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenLastCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: null }],
    });

    input(view.windowInput(), '');
    expect(view.windowInput().getAttribute('aria-invalid')).toBe('false');
    await act(async () => view.saveButton().click());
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
    await act(async () => view.saveButton().click());

    expect(
      view.container.querySelector('[role="alert"]')?.textContent ?? '',
    ).toMatch(/model catalog changed\./i);
    expect(view.button('Reload models').disabled).toBe(false);
    expect(view.saveButton().disabled).toBe(true);
    act(() => view.button('Reload models').click());
    expect(view.reload).toHaveBeenCalledOnce();

    view.scope('workspace', [chat]);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.windowInput().value).toBe('160000');
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledTimes(2);
    expect(view.save).toHaveBeenLastCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: 160_000 }],
    });
  });

  it('shows defaults without expansion and only offers supported thinking choices', async () => {
    const models = [
      {
        ...chat,
        key: 'mandatory',
        modelId: 'mandatory',
        name: 'Mandatory',
        reasoning: { ...chat.reasoning!, canDisable: false },
      },
      {
        ...chat,
        key: 'always',
        modelId: 'always',
        name: 'Always',
        reasoning: { ...chat.reasoning!, canDisable: false, efforts: [] },
      },
      {
        ...chat,
        key: 'toggle',
        modelId: 'toggle',
        name: 'Toggle',
        reasoning: { ...chat.reasoning!, efforts: [] },
      },
      {
        ...chat,
        key: 'plain',
        modelId: 'plain',
        name: 'Plain',
        reasoning: undefined,
      },
    ];
    const view = render(models);
    expect(
      [...view.container.querySelectorAll('[role="columnheader"]')].map(
        (header) => header.textContent,
      ),
    ).toEqual(['Model name', 'Thinking', 'Context window', 'Current']);
    expect(view.container.querySelector('[role="switch"]')).toBeNull();
    expect(view.container.textContent).toContain('Always on');
    expect(
      view.container.querySelector('[aria-label="Plain · Thinking"]'),
    ).toBeNull();
    expect(await choose(view.find('Mandatory · Thinking'), 'Low')).toEqual([
      'Low',
      'High',
    ]);
    expect(await choose(view.find('Toggle · Thinking'), 'Off')).toEqual([
      'Off',
      'On',
    ]);
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledExactlyOnceWith({
      scope: 'workspace',
      changes: [
        { key: 'mandatory', reasoning: { effort: 'low' } },
        { key: 'toggle', reasoning: { enabled: false } },
      ],
    });
  });

  it('enables thinking when picking a tier from Off and resets both overrides together', async () => {
    const view = render([
      {
        ...chat,
        values: {
          ...chat.values,
          workspace: { reasoning: { enabled: false, effort: 'low' } },
          effective: { reasoning: { enabled: false, effort: 'low' } },
        },
      },
    ]);
    const control = view.find('Chat · Thinking');
    expect(control.textContent).toBe('Off');
    expect(await choose(control, 'High')).toEqual(['Off', 'Low', 'High']);
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledWith({
      scope: 'workspace',
      changes: [
        { key: chat.key, reasoning: { enabled: true, effort: 'high' } },
      ],
    });
    act(() => view.find('Chat · Thinking · Reset to inherited').click());
    expect(control.textContent).toBe('High');
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenLastCalledWith({
      scope: 'workspace',
      changes: [{ key: chat.key, reasoning: { enabled: null, effort: null } }],
    });
  });

  it('respects locked fields, including a locked switch with editable effort', async () => {
    const view = render([
      { ...chat, locked: ['enabled', 'contextWindow'] },
      {
        ...chat,
        key: 'off',
        modelId: 'off',
        name: 'Off',
        locked: ['enabled'],
        values: {
          ...chat.values,
          effective: { reasoning: { enabled: false } },
        },
      },
      {
        ...chat,
        key: 'fixed',
        modelId: 'fixed',
        name: 'Fixed',
        locked: ['effort'],
      },
      {
        ...chat,
        key: 'blocked',
        modelId: 'blocked',
        name: 'Blocked',
        reasoning: { ...chat.reasoning!, canEnable: false },
        values: {
          ...chat.values,
          effective: { reasoning: { enabled: false } },
        },
      },
    ]);
    expect(view.windowInput().disabled).toBe(true);
    expect(view.find('Off · Thinking').hasAttribute('disabled')).toBe(true);
    expect(view.find('Blocked · Thinking').hasAttribute('disabled')).toBe(true);
    expect(await choose(view.find('Chat · Thinking'), 'Low')).toEqual([
      'Low',
      'High',
    ]);
    expect(await choose(view.find('Fixed · Thinking'), 'Off')).toEqual([
      'Off',
      'High',
    ]);
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledExactlyOnceWith({
      scope: 'workspace',
      changes: [
        { key: chat.key, reasoning: { effort: 'low' } },
        { key: 'fixed', reasoning: { enabled: false } },
      ],
    });
  });

  it('validates filtered drafts and saves all edited models in one request', async () => {
    const view = render([
      chat,
      ...Array.from({ length: 8 }, (_, index) => ({
        ...chat,
        key: 'other-' + index,
        modelId: 'other-' + index,
        name: 'Other ' + index,
        isCurrent: false,
      })),
    ]);
    const search =
      view.container.querySelector<HTMLInputElement>('input[type=search]')!;
    input(view.windowInput(), '200001');
    input(search, 'Other 1');
    input(view.find('Other 1 · Context window'), '45000');
    expect(view.saveButton().disabled).toBe(true);
    expect(view.container.querySelector('[role=alert]')?.textContent).toContain(
      'Chat',
    );
    input(search, 'Chat');
    input(view.windowInput(), '123000');
    expect(
      view.container.querySelector('[role=status]')?.textContent,
    ).toContain('2 modified');
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledExactlyOnceWith({
      scope: 'workspace',
      changes: [
        { key: chat.key, contextWindow: 123000 },
        { key: 'other-1', contextWindow: 45000 },
      ],
    });
  });

  it('drops removed models from the batch and skips edits reverted to saved values', async () => {
    const view = render([
      chat,
      { ...chat, key: 'other', modelId: 'other', name: 'Other' },
    ]);
    input(view.windowInput(), '128000');
    input(view.windowInput(), '96000');
    expect(view.saveButton().disabled).toBe(true);
    input(view.find('Other · Context window'), '45000');
    input(view.windowInput(), '105000');
    view.scope('workspace', [chat]);
    await act(async () => view.saveButton().click());
    expect(view.save).toHaveBeenCalledExactlyOnceWith({
      scope: 'workspace',
      changes: [{ key: chat.key, contextWindow: 105000 }],
    });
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
      expect(view.find('Selected route · Context window').tagName).toBe(
        'INPUT',
      );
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
      const rows = view.container.querySelectorAll(
        '[role="row"]:has([role="rowheader"])',
      );
      const editor = rows[0].querySelector('[aria-label$=" · Context window"]');
      if (sameRoute) {
        expect(rows).toHaveLength(1);
        expect(editor?.tagName).toBe('INPUT');
      } else {
        expect(editor).toBeNull();
      }
    },
  );

  it('labels and filters models by the effective host before defaults load', () => {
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
    expect(view.container.querySelector('[class*="host"]')?.textContent).toBe(
      'proxy.example',
    );
    expect(
      view.container.querySelector('[class*="nameText"]')?.textContent,
    ).toBe('Chat');
    expect(view.container.querySelectorAll('[role="rowheader"]')).toHaveLength(
      1,
    );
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
