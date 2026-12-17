// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceProviderStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  ModelManagementSection,
  type ModelManagementProps,
} from './ModelManagementSection';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

function providers(): DaemonWorkspaceProviderStatus[] {
  return [
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'gpt-4o(openai)',
          baseModelId: 'gpt-4o',
          name: 'GPT-4o',
          baseUrl: 'https://api.openai.com',
          isCurrent: true,
          isRuntime: false,
        },
        {
          modelId: 'deepseek-v4(openai)',
          baseModelId: 'deepseek-v4',
          name: 'DeepSeek V4',
          isCurrent: false,
          isRuntime: false,
        },
        {
          modelId: 'runtime-model(openai)',
          baseModelId: 'runtime-model',
          name: 'Runtime Model',
          isCurrent: false,
          isRuntime: true,
        },
      ],
    },
  ];
}

function renderSection(overrides: Partial<ModelManagementProps> = {}) {
  const props: ModelManagementProps = {
    providers: providers(),
    currentModelId: 'gpt-4o(openai)',
    loading: false,
    error: undefined,
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    onAddModel: vi.fn(),
    ...overrides,
  };
  const container = render(
    <I18nProvider language="en">
      <ModelManagementSection {...props} />
    </I18nProvider>,
  );
  return { container, props };
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button'),
  ).find((b) => b.textContent?.trim() === text);
  if (!button) throw new Error(`button "${text}" not found`);
  return button;
}

function enterText(field: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Opens every collapsed row so its details render. */
function expandAll(container: HTMLElement) {
  for (const trigger of container.querySelectorAll<HTMLButtonElement>(
    '[data-slot="collapsible-trigger"][data-state="closed"]',
  ))
    act(() => trigger.click());
}

function actionsButton(container: HTMLElement, model: string) {
  return container.querySelector<HTMLButtonElement>(
    `button[aria-label="Model actions · ${model}"]`,
  );
}

/** Labels in a row's "⋯" menu; empty when the row has no menu. */
function menuItems(container: HTMLElement, model: string): string[] {
  const trigger = actionsButton(container, model);
  if (!trigger) return [];
  act(() => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const items = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
  const labels = items.map((item) => item.textContent?.trim() ?? '');
  act(() => {
    document
      .querySelector('[role="menu"]')
      ?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
  });
  return labels;
}

function chooseAction(container: HTMLElement, model: string, label: string) {
  const trigger = actionsButton(container, model);
  if (!trigger) throw new Error(`no actions for ${model}`);
  act(() => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((candidate) => candidate.textContent?.trim() === label);
  if (!item) throw new Error(`menu item "${label}" not found for ${model}`);
  act(() => {
    item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
  });
}

function deleteDialog(): HTMLElement | null {
  return document.querySelector('[role="alertdialog"]');
}

function confirmDelete() {
  act(() => buttonByText(deleteDialog()!, 'Delete').click());
}

describe('ModelManagementSection', () => {
  it.each([
    {
      result: { updated: true as const, requiresRestart: true },
      notice: 'Saved. Restart existing sessions to apply.',
    },
    {
      result: {
        updated: true as const,
        requiresRestart: true,
        runtimeSync: { status: 'applied' as const },
      },
      notice: 'Saved. Restart existing sessions to apply.',
    },
    {
      result: {
        updated: true as const,
        requiresRestart: true,
        runtimeSync: { status: 'failed' as const },
      },
      notice:
        'The change was saved, but running sessions could not be refreshed. Restart qwen serve before using the updated model list.',
    },
  ])(
    'reports the context-window save result ($result)',
    async ({ result, notice }) => {
      const onUpdateContextWindow = vi.fn().mockResolvedValue(result);
      const { container } = renderSection({
        providers: [],
        configurations: [
          {
            key: 'saved-model',
            authType: 'openai',
            modelId: 'gpt-4o',
            contextWindowSize: 65536,
            purpose: 'chat',
            canEditContextWindow: true,
          },
        ],
        onUpdateContextWindow,
      });
      expandAll(container);
      expect(container.textContent).toContain('Provider window limit 65,536');
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[aria-label="Provider window limit gpt-4o"]',
          )!
          .click(),
      );
      await act(async () => {
        container
          .querySelector('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      expect(onUpdateContextWindow).toHaveBeenCalledExactlyOnceWith(
        'saved-model',
        65536,
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        notice,
      );
    },
  );

  it('keeps the provider window limit draft when the row is collapsed', () => {
    const { container } = renderSection({
      providers: [],
      configurations: [
        {
          key: 'saved-model',
          authType: 'openai',
          modelId: 'gpt-4o',
          contextWindowSize: 65536,
          purpose: 'chat',
          canEditContextWindow: true,
        },
      ],
      onUpdateContextWindow: vi.fn(),
    });
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-slot="collapsible-trigger"]',
    )!;
    act(() => toggle.click());
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[aria-label="Provider window limit gpt-4o"]',
        )!
        .click(),
    );
    const field = () => container.querySelector<HTMLInputElement>('form input');
    enterText(field()!, '120000');
    expect(field()?.value).toBe('120000');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(field()?.value).toBe('120000');
  });

  it('labels an ambiguous saved row and keeps its exact delete action without an ineffective window editor', () => {
    const { container, props } = renderSection({
      onUpdateContextWindow: vi.fn(),
      configurations: [
        {
          key: 'alias-key',
          authType: 'openai',
          modelId: 'gpt-4o',
          name: 'Saved alias',
          baseUrl: 'https://api.openai.com/v1',
          purpose: 'chat',
          contextWindowSize: 8192,
          canEditContextWindow: false,
        },
      ],
    });
    expect(menuItems(container, 'GPT-4o')).toContain('Delete');
    expect(container.textContent).toContain('Saved configuration');
    expandAll(container);
    expect(container.textContent).toContain(
      'Multiple configurations share this route',
    );
    expect(
      container.querySelector(
        '[aria-label="Provider window limit Saved alias"]',
      ),
    ).toBeNull();
    chooseAction(container, 'Saved alias', 'Delete');
    expect(deleteDialog()?.textContent).toContain('Delete Saved alias?');
    confirmDelete();
    expect(props.onDeleteModel).toHaveBeenCalledWith({
      key: 'alias-key',
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
    });
  });

  it('pairs rows by persisted key even when their displayed endpoint differs', () => {
    const configured = providers();
    configured[0].models[0].configurationKey = 'exact-key';
    const { container } = renderSection({
      providers: configured,
      onUpdateContextWindow: vi.fn(),
      configurations: [
        {
          key: 'exact-key',
          authType: 'openai',
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          baseUrl: 'https://api.openai.com/v1',
          purpose: 'chat',
        },
      ],
    });
    expandAll(container);
    expect(
      container.querySelectorAll('[aria-label="Provider window limit GPT-4o"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[aria-label="Model actions · GPT-4o"]'),
    ).toHaveLength(1);
  });

  it('keeps distinct persisted service rows and deletes their exact key without selecting them', () => {
    const { container, props } = renderSection({
      providers: [],
      configurations: ['first', 'second'].map((key) => ({
        key,
        authType: 'openai',
        modelId: 'image',
        name: key,
        baseUrl: 'https://media.example/v1',
        purpose: 'image',
      })),
    });
    expect(menuItems(container, 'first')).toEqual(['Delete']);
    expect(menuItems(container, 'second')).toEqual(['Delete']);
    expandAll(container);
    expect(container.textContent).toContain('Image generation');
    chooseAction(container, 'second', 'Delete');
    confirmDelete();
    expect(props.onDeleteModel).toHaveBeenCalledWith({
      key: 'second',
      authType: 'openai',
      modelId: 'image',
      baseUrl: 'https://media.example/v1',
    });
    expect(props.onSelectModel).not.toHaveBeenCalled();
  });
  it.each([1, 2])(
    'deduplicates %s occurrences of a persisted key and labels empty names with the model ID',
    (count) => {
      const configuration = {
        key: 'same',
        authType: 'openai',
        modelId: 'image',
        name: '',
        purpose: 'image' as const,
      };
      const { container } = renderSection({
        providers: [],
        configurations: Array.from({ length: count }, () => configuration),
        onUpdateContextWindow: vi.fn().mockResolvedValue(undefined),
      });
      expect(
        container.querySelectorAll('[aria-label="Model actions · image"]'),
      ).toHaveLength(1);
      expandAll(container);
      expect(
        container.querySelectorAll(
          '[aria-label="Provider window limit image"]',
        ),
      ).toHaveLength(count === 1 ? 1 : 0);
    },
  );

  it('shows model configuration metadata and only declared input capabilities', () => {
    const configured = providers();
    Object.assign(configured[0].models[0], {
      description: 'A configured model',
      contextLimit: 131072,
      modalities: { image: true, audio: true, video: false },
      envKey: 'CUSTOM_MODEL_KEY',
    });
    const { container } = renderSection({ providers: configured });
    const row = container.querySelector('[data-slot="collapsible"]')!;
    expect(row.textContent).toContain('gpt-4o · 131K context · Image · Audio');
    expect(row.textContent).not.toContain('Video');
    expandAll(container);
    expect(container.textContent).toContain('A configured model');
    expect(container.textContent).toContain('https://api.openai.com');
    expect(container.textContent).toContain('CUSTOM_MODEL_KEY');
  });
  it('isolates model IDs and URLs without pinning display names', () => {
    const { container } = renderSection();
    expandAll(container);
    for (const marker of ['modelId', 'modelBaseUrl']) {
      const value = container.querySelector(`[class*="${marker}"]`);
      expect(value?.tagName).toBe('BDI');
      expect(value?.getAttribute('dir')).toBe('ltr');
    }
    expect(
      container.querySelector('[class*="modelName"]')?.hasAttribute('dir'),
    ).toBe(false);
  });
  it('groups models from an older daemon without URL.canParse', () => {
    const modelProviders = providers();
    modelProviders[0].models[1].baseUrl = 'not a URL';
    const canParse = Object.getOwnPropertyDescriptor(URL, 'canParse');
    Reflect.deleteProperty(URL, 'canParse');
    try {
      const { container } = renderSection({ providers: modelProviders });
      const groups = Array.from(
        container.querySelectorAll('[class*="groupName"]'),
      ).map((group) => group.textContent);
      expect(groups).toEqual(['api.openai.com', 'openai']);
      expect(container.textContent).toContain('GPT-4o');
      expect(container.textContent).toContain('DeepSeek V4');
    } finally {
      if (canParse) Object.defineProperty(URL, 'canParse', canParse);
    }
  });

  it('summarizes the count and current model in the header', () => {
    const { container } = renderSection();
    expect(container.textContent).toContain('3 models · Current: GPT-4o');
  });

  it('marks the current model and offers "set current" only on other selectable rows', () => {
    const { container } = renderSection();
    expect(menuItems(container, 'GPT-4o')).toEqual(['Delete']);
    expect(menuItems(container, 'DeepSeek V4')).toEqual([
      'Set current',
      'Delete',
    ]);
    // Runtime models are selectable but not deletable.
    expect(menuItems(container, 'Runtime Model')).toEqual(['Set current']);
  });

  it('selects a model via "set current"', () => {
    const { container, props } = renderSection();
    chooseAction(container, 'DeepSeek V4', 'Set current');
    expect(props.onSelectModel).toHaveBeenCalledWith('deepseek-v4(openai)');
  });

  it('deletes a model after confirmation, passing base id + baseUrl', () => {
    const { container, props } = renderSection();
    chooseAction(container, 'GPT-4o', 'Delete');
    expect(props.onDeleteModel).not.toHaveBeenCalled();
    confirmDelete();
    expect(props.onDeleteModel).toHaveBeenCalledWith({
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com',
    });
    expect(deleteDialog()).toBeNull();
  });

  it('cancels the delete confirmation without deleting', () => {
    const { container, props } = renderSection();
    chooseAction(container, 'DeepSeek V4', 'Delete');
    act(() => buttonByText(deleteDialog()!, 'Cancel').click());
    expect(props.onDeleteModel).not.toHaveBeenCalled();
    expect(deleteDialog()).toBeNull();
  });

  it('dismisses the delete confirmation on Escape', () => {
    const { container, props } = renderSection();
    chooseAction(container, 'DeepSeek V4', 'Delete');
    act(() => {
      deleteDialog()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(props.onDeleteModel).not.toHaveBeenCalled();
    expect(deleteDialog()).toBeNull();
  });

  it('triggers add', () => {
    const { container, props } = renderSection();
    act(() => buttonByText(container, '+ Add Model').click());
    expect(props.onAddModel).toHaveBeenCalled();
  });

  it('shows the empty state when there are no models', () => {
    const { container } = renderSection({ providers: [] });
    expect(container.textContent).toContain('No configured models');
  });

  it('offers a filter once the list has more than eight models', () => {
    const many = (count: number) => {
      const list = providers();
      list[0].models = Array.from({ length: count }, (_, index) => ({
        modelId: `model-${index}(openai)`,
        baseModelId: `model-${index}`,
        name: `Model ${index}`,
        baseUrl: index % 2 ? 'https://odd.example/v1' : undefined,
        isCurrent: false,
        isRuntime: false,
      }));
      return list;
    };
    expect(
      renderSection({ providers: many(8) }).container.querySelector(
        'input[type="search"]',
      ),
    ).toBeNull();
    const { container, props } = renderSection({ providers: many(9) });
    const filter = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter models"]',
    )!;
    const type = (value: string) => enterText(filter, value);
    const names = () =>
      Array.from(container.querySelectorAll('[class*="nameText"]')).map(
        (name) => name.textContent,
      );
    type('MODEL-7');
    expect(names()).toEqual(['Model 7']);
    type('odd.example');
    expect(names()).toEqual(['Model 1', 'Model 3', 'Model 5', 'Model 7']);
    type('nothing');
    expect(names()).toEqual([]);
    expect(container.textContent).toContain('No models match the filter.');

    type('Model 8');
    chooseAction(container, 'Model 8', 'Delete');
    confirmDelete();
    expect(props.onDeleteModel).toHaveBeenCalledWith({
      authType: 'openai',
      modelId: 'model-8',
    });
    const { root } = mounted.at(-1)!;
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ModelManagementSection {...props} providers={many(8)} />
        </I18nProvider>,
      ),
    );
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(names()).toHaveLength(8);
  });

  it('marks the current model by base id when currentModelId is the base form', () => {
    const { container } = renderSection({ currentModelId: 'deepseek-v4' });
    expect(menuItems(container, 'DeepSeek V4')).toEqual(['Delete']);
    expect(menuItems(container, 'GPT-4o')).toEqual(['Set current', 'Delete']);
    expect(container.textContent).toContain('Current: DeepSeek V4');
  });

  it('marks only the qualified variant current when base ids collide across endpoints', () => {
    // Two endpoints expose the same base id; the current id is provider/endpoint
    // qualified, so exactly one row must be current (not both).
    const dupProviders: DaemonWorkspaceProviderStatus[] = [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'gpt-4o(openai)',
            baseModelId: 'gpt-4o',
            name: 'GPT-4o Primary',
            baseUrl: 'https://a.example',
            isCurrent: false,
            isRuntime: false,
          },
        ],
      },
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'azure',
        current: false,
        models: [
          {
            modelId: 'gpt-4o(azure)',
            baseModelId: 'gpt-4o',
            name: 'GPT-4o Azure',
            baseUrl: 'https://b.example',
            isCurrent: false,
            isRuntime: false,
          },
        ],
      },
    ];
    const { container } = renderSection({
      providers: dupProviders,
      currentModelId: 'gpt-4o(openai)',
    });
    const currentBadges = Array.from(
      container.querySelectorAll<HTMLSpanElement>('[data-slot="badge"]'),
    ).filter((s) => s.textContent?.trim() === 'Current');
    expect(currentBadges).toHaveLength(1);
    // The Azure variant (same base id) stays selectable.
    expect(menuItems(container, 'GPT-4o Azure')).toContain('Set current');
    expect(menuItems(container, 'GPT-4o Primary')).not.toContain('Set current');
  });

  it('does not guess a current row for a bare id shared by variants', () => {
    const dupProviders: DaemonWorkspaceProviderStatus[] = [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'gpt-4o(openai)',
            baseModelId: 'gpt-4o',
            name: 'GPT-4o A',
            baseUrl: 'https://a.example',
            isCurrent: false,
            isRuntime: false,
          },
          {
            modelId: 'gpt-4o(openai)',
            baseModelId: 'gpt-4o',
            name: 'GPT-4o B',
            baseUrl: 'https://b.example',
            isCurrent: false,
            isRuntime: false,
          },
        ],
      },
    ];
    const { container } = renderSection({
      providers: dupProviders,
      currentModelId: 'gpt-4o',
    });
    const currentBadges = Array.from(
      container.querySelectorAll<HTMLSpanElement>('[data-slot="badge"]'),
    ).filter((s) => s.textContent?.trim() === 'Current');
    expect(currentBadges).toHaveLength(0);
  });

  it('labels each row menu with the model identity for screen readers', () => {
    const { container } = renderSection();
    expect(actionsButton(container, 'DeepSeek V4')).toBeTruthy();
    expect(actionsButton(container, 'GPT-4o')).toBeTruthy();
  });

  it('omits baseUrl from the delete target for a model without one', () => {
    const { container, props } = renderSection();
    chooseAction(container, 'DeepSeek V4', 'Delete');
    confirmDelete();
    expect(props.onDeleteModel).toHaveBeenCalledWith({
      authType: 'openai',
      modelId: 'deepseek-v4',
    });
    const arg = (props.onDeleteModel as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect('baseUrl' in arg).toBe(false);
  });
});

describe('host model management controls', () => {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    'independently controls add=%s and delete=%s while retaining selection',
    (allowAdd, allowDelete) => {
      const { container, props } = renderSection({ allowAdd, allowDelete });
      expect(
        Array.from(container.querySelectorAll('button')).some(
          (button) => button.textContent === '+ Add Model',
        ),
      ).toBe(allowAdd);
      expect(menuItems(container, 'DeepSeek V4').includes('Delete')).toBe(
        allowDelete,
      );
      // The current model has nothing left to offer without delete.
      expect(actionsButton(container, 'GPT-4o') !== null).toBe(allowDelete);
      chooseAction(container, 'DeepSeek V4', 'Set current');
      expect(props.onSelectModel).toHaveBeenCalledWith('deepseek-v4(openai)');
      expect(props.onDeleteModel).not.toHaveBeenCalled();
    },
  );

  it('closes an open delete confirmation when deletion is disabled', () => {
    const { container, props } = renderSection();
    chooseAction(container, 'GPT-4o', 'Delete');
    const { root } = mounted.at(-1)!;
    const update = (allowDelete: boolean) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <ModelManagementSection {...props} allowDelete={allowDelete} />
          </I18nProvider>,
        ),
      );
    expect(deleteDialog()).not.toBeNull();
    update(false);
    expect(deleteDialog()).toBeNull();
    update(true);
    expect(deleteDialog()).toBeNull();
    expect(props.onDeleteModel).not.toHaveBeenCalled();
  });
});

describe('ModelManagementSection issue #13965 discontinued OAuth model', () => {
  // The provider list the daemon serves enumerates every auth type, so the
  // built-in `qwen-oauth` group reaches Settings even when the session runs on
  // an OpenAI-compatible provider. The composer already hides it; Settings did
  // not.
  function oauthProvider(isCurrent = false): DaemonWorkspaceProviderStatus {
    return {
      kind: 'model_provider',
      status: 'ok',
      authType: 'qwen-oauth',
      current: isCurrent,
      models: [
        {
          modelId: 'coder-model(qwen-oauth)',
          baseModelId: 'coder-model',
          name: 'coder-model',
          baseUrl: 'DYNAMIC_QWEN_OAUTH_BASE_URL',
          isCurrent,
          isRuntime: false,
        },
      ],
    };
  }

  it('hides the built-in OAuth group and its registry row', () => {
    const { container } = renderSection({
      providers: [...providers(), oauthProvider()],
    });
    expect(container.textContent).not.toContain('qwen-oauth');
    expect(actionsButton(container, 'coder-model')).toBeNull();
    // The unrelated OpenAI-compatible rows are untouched.
    expect(container.textContent).toContain('GPT-4o');
  });

  it('keeps the row when the session is running that model', () => {
    // The daemon's provider list skips runtime rows and hardcodes
    // `isRuntime: false`, so `isCurrent` is the only signal that the running
    // model must stay listed; otherwise Settings would empty the group while
    // that very model is serving the session.
    const { container } = renderSection({
      providers: [...providers(), oauthProvider(true)],
    });
    expect(container.textContent).toContain('qwen-oauth');
    expect(menuItems(container, 'coder-model')).toContain('Delete');
  });

  it('keeps the running OAuth model when it is the only provider group', () => {
    // A qwen-oauth-only session: hiding the registry row must not empty the
    // section and fall through to the empty state.
    const { container } = renderSection({
      providers: [oauthProvider(true)],
      currentModelId: 'coder-model(qwen-oauth)',
    });
    expect(container.textContent).toContain('qwen-oauth');
    expect(menuItems(container, 'coder-model')).toContain('Delete');
  });

  it('does not resurrect the row through the saved-configuration merge', () => {
    // The merge creates a provider group for an authType that is absent from
    // the live list, so filtering the provider input alone is not enough.
    const { container } = renderSection({
      providers: providers(),
      configurations: [
        {
          key: 'oauth-coder',
          authType: 'qwen-oauth',
          modelId: 'coder-model',
          name: 'coder-model',
          baseUrl: 'DYNAMIC_QWEN_OAUTH_BASE_URL',
          purpose: 'chat',
        },
      ],
    });
    expandAll(container);
    expect(container.textContent).not.toContain('qwen-oauth');
    expect(container.textContent).not.toContain('DYNAMIC_QWEN_OAUTH_BASE_URL');
    expect(actionsButton(container, 'coder-model')).toBeNull();
  });

  it('renders the selected workspace notice and hides session-bound actions', () => {
    const { container: flagged } = renderSection({
      currentModelId: undefined,
    });
    expect(flagged.textContent).toContain('Current');

    const { container } = renderSection({
      allowAdd: false,
      allowDelete: false,
      allowSelect: false,
      otherWorkspaceNotice: true,
      suppressCurrent: true,
      currentModelId: undefined,
    });
    expect(container.textContent).toContain(
      'Showing the selected workspace’s models.',
    );
    expect(
      container.querySelector(
        '[data-testid="model-management-other-workspace"]',
      ),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Current');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === '+ Add Model',
      ),
    ).toBe(false);
    expect(menuItems(container, 'DeepSeek V4')).toEqual([]);
    expect(menuItems(container, 'Runtime Model')).toEqual([]);
  });

  it('keeps another provider’s model that is also called coder-model', () => {
    const openaiCoder = providers();
    openaiCoder[0].models.push({
      modelId: 'coder-model(openai)',
      baseModelId: 'coder-model',
      name: 'coder-model',
      baseUrl: 'https://api.openai.com/v1',
      isCurrent: false,
      isRuntime: false,
    });
    const { container } = renderSection({
      providers: [...openaiCoder, oauthProvider()],
      currentModelId: 'gpt-4o(openai)',
    });
    expandAll(container);
    // Dropping the hidden entry must not be a name-based filter.
    expect(container.textContent).toContain('coder-model');
    expect(container.textContent).toContain('https://api.openai.com/v1');
    expect(container.textContent).not.toContain('qwen-oauth');
  });
});
