// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonModelPreferenceRow } from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceProviderStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  buildModelEntries,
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

function providerDetails(container: HTMLElement, name: string) {
  chooseAction(container, name, 'Provider configuration');
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

function closeDetails() {
  act(() =>
    buttonByText(document.querySelector('[role="dialog"]')!, 'Close').click(),
  );
}

function radio(container: HTMLElement, name: string) {
  return container.querySelector<HTMLInputElement>(
    `input[aria-label^="${name} · Current"]`,
  )!;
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
      const dialog = providerDetails(container, 'gpt-4o');
      expect(dialog.textContent).toContain('Provider window limit 65,536');
      act(() =>
        dialog
          .querySelector<HTMLButtonElement>(
            '[aria-label="Provider window limit gpt-4o"]',
          )!
          .click(),
      );
      await act(async () => {
        dialog
          .querySelector('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      expect(onUpdateContextWindow).toHaveBeenCalledExactlyOnceWith(
        'saved-model',
        65536,
      );
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(notice);
    },
  );

  it('keeps the provider window limit draft when reopening provider configuration', () => {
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
    const dialog = providerDetails(container, 'gpt-4o');
    act(() =>
      dialog
        .querySelector<HTMLButtonElement>(
          '[aria-label="Provider window limit gpt-4o"]',
        )!
        .click(),
    );
    enterText(dialog.querySelector<HTMLInputElement>('form input')!, '120000');
    closeDetails();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(
      providerDetails(container, 'gpt-4o').querySelector<HTMLInputElement>(
        'form input',
      )?.value,
    ).toBe('120000');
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
    const dialog = providerDetails(container, 'Saved alias');
    expect(dialog.textContent).toContain(
      'Multiple configurations share this route',
    );
    expect(
      dialog.querySelector('[aria-label="Provider window limit Saved alias"]'),
    ).toBeNull();
    closeDetails();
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
    expect(
      providerDetails(container, 'GPT-4o').querySelectorAll(
        '[aria-label="Provider window limit GPT-4o"]',
      ),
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
    expect(menuItems(container, 'first')).toEqual([
      'Provider configuration',
      'Delete',
    ]);
    const secondRadio = container.querySelector<HTMLInputElement>(
      'input[aria-label^="second · Current"]',
    )!;
    expect(secondRadio.disabled).toBe(true);
    expect(secondRadio.title).toContain('Image');
    expect(secondRadio.getAttribute('aria-label')).toContain('Image');
    expect(providerDetails(container, 'first').textContent).toContain(
      'Image generation',
    );
    closeDetails();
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
      expect(
        providerDetails(container, 'image').querySelectorAll(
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
    const row = providerDetails(container, 'GPT-4o');
    expect(row.textContent).toContain('gpt-4o · 131K context · Image · Audio');
    expect(row.textContent).not.toContain('Video');
    expect(row.textContent).toContain('A configured model');
    expect(row.textContent).toContain('https://api.openai.com');
    expect(row.textContent).toContain('CUSTOM_MODEL_KEY');
  });
  it('isolates model IDs and URLs without pinning display names', () => {
    const { container } = renderSection();
    const dialog = providerDetails(container, 'GPT-4o');
    for (const marker of ['modelId', 'modelBaseUrl']) {
      const value = dialog.querySelector(`[class*="${marker}"]`);
      expect(value?.tagName).toBe('BDI');
      expect(value?.getAttribute('dir')).toBe('ltr');
    }
    expect(
      container.querySelector('[class*="modelName"]')?.hasAttribute('dir'),
    ).toBe(false);
  });
  it('shows the host or auth type for an older daemon without URL.canParse', () => {
    const modelProviders = providers();
    modelProviders[0].models[1].baseUrl = 'not a URL';
    const canParse = Object.getOwnPropertyDescriptor(URL, 'canParse');
    Reflect.deleteProperty(URL, 'canParse');
    try {
      const { container } = renderSection({ providers: modelProviders });
      const groups = Array.from(
        container.querySelectorAll('[class*="host"]'),
      ).map((group) => group.textContent);
      expect(groups).toEqual(['api.openai.com', 'openai', 'openai']);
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

  it('keeps provider settings and permitted deletion in the menu and selects via radio', () => {
    const { container, props } = renderSection();
    expect(menuItems(container, 'DeepSeek V4')).toEqual([
      'Provider configuration',
      'Delete',
    ]);
    expect(menuItems(container, 'Runtime Model')).toEqual([
      'Provider configuration',
    ]);
    expect(radio(container, 'GPT-4o').checked).toBe(true);
    expect(radio(container, 'Runtime Model').disabled).toBe(false);
    act(() => radio(container, 'DeepSeek V4').click());
    expect(props.onSelectModel).toHaveBeenCalledExactlyOnceWith(
      'deepseek-v4(openai)',
    );
    expect(radio(container, 'GPT-4o').checked).toBe(true);
  });

  it('blocks a second selection while a model switch is pending', () => {
    const { container, props } = renderSection({ busy: true });
    expect(radio(container, 'DeepSeek V4').disabled).toBe(true);
    act(() => radio(container, 'DeepSeek V4').click());
    expect(props.onSelectModel).not.toHaveBeenCalled();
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
    expect(radio(container, 'DeepSeek V4').checked).toBe(true);
    expect(radio(container, 'GPT-4o').checked).toBe(false);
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
    expect(
      container.querySelectorAll('input[type=radio]:checked'),
    ).toHaveLength(1);
    expect(radio(container, 'GPT-4o Primary').checked).toBe(true);
    expect(radio(container, 'GPT-4o Azure').checked).toBe(false);
    expect(radio(container, 'GPT-4o Azure').disabled).toBe(false);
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
    expect(
      container.querySelectorAll('input[type=radio]:checked'),
    ).toHaveLength(0);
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
  it.each([
    ['workspace', '.qwen/settings.json'],
    ['user', '~/.qwen/settings.json'],
  ] as const)('pins the %s delete-impact path', (scope, path) => {
    const { container } = renderSection({
      configurations: [
        { key: 's', authType: 'openai', modelId: 'm', purpose: 'chat', scope },
      ],
    });
    chooseAction(container, 'm', 'Delete');
    expect(deleteDialog()!.querySelector('code')?.textContent).toBe(path);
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
      expect(menuItems(container, 'GPT-4o').includes('Delete')).toBe(
        allowDelete,
      );
      act(() => radio(container, 'DeepSeek V4').click());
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
    // This PR renamed the column to "Current", so the word is present as a
    // header; what must stay absent is any row flagged as the current model.
    expect(container.querySelector('[data-current="true"]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === '+ Add Model',
      ),
    ).toBe(false);
    expect(menuItems(container, 'DeepSeek V4')).toEqual([
      'Provider configuration',
    ]);
    expect(menuItems(container, 'Runtime Model')).toEqual([
      'Provider configuration',
    ]);
    const radios = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    expect(radios.length).toBeGreaterThan(0);
    expect(radios.every((radio) => radio.disabled)).toBe(true);
    expect(radios.some((radio) => radio.checked)).toBe(false);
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
    // Dropping the hidden entry must not be a name-based filter.
    expect(container.textContent).toContain('coder-model');
    expect(providerDetails(container, 'coder-model').textContent).toContain(
      'https://api.openai.com/v1',
    );
    expect(container.textContent).not.toContain('qwen-oauth');
  });
  const OAUTH: DaemonModelPreferenceRow = {
    key: 'pref-oauth',
    modelId: 'coder-model',
    authType: 'qwen-oauth',
    name: 'coder-model',
    isCurrent: false,
    contextLimit: 0,
    locked: [],
    values: {
      user: {},
      workspace: {},
      userEffective: {},
      effective: {},
      inherited: { user: {}, workspace: {} },
    },
    sources: { contextWindow: 'model', enabled: 'model', effort: 'model' },
    inheritedSources: {
      user: { contextWindow: 'model', enabled: 'model', effort: 'model' },
      workspace: { contextWindow: 'model', enabled: 'model', effort: 'model' },
    },
  };
  it.each([false, true])('OAuth preference row current=%s', (isCurrent) => {
    const joinable = providers();
    joinable[0].models[0].preferenceKey = 'pref-gpt';
    const models = [{ ...OAUTH, isCurrent }];
    const { container } = renderSection({
      providers: joinable,
      defaults: {
        scope: 'user',
        onSave: vi.fn(),
        data: { workspaceWritable: true, models },
      },
    });
    expect(container.textContent?.includes('qwen-oauth')).toBe(isCurrent);
    // The section pre-filters the same rows, so only a direct call pins this one.
    const entries = buildModelEntries(joinable, [], undefined, models);
    expect(entries.some((entry) => entry.host === 'qwen-oauth')).toBe(
      isCurrent,
    );
  });
});

describe('Current column semantics and disabled states', () => {
  it('labels the radio column Current instead of Default', () => {
    const { container } = renderSection();
    const headers = Array.from(
      container.querySelectorAll('[role="columnheader"]'),
    ).map((el) => el.textContent?.trim());
    expect(headers).toContain('Current');
    expect(headers).not.toContain('Default');
  });

  it('disables radios with tooltip and status hint when selectionDisabled is true', () => {
    const onSelectModel = vi.fn();
    const hint =
      'Model switching is temporarily unavailable while the session is loading or syncing.';
    const { container } = renderSection({
      selectionDisabled: true,
      selectionHint: hint,
      onSelectModel,
    });
    const gptRadio = radio(container, 'GPT-4o');
    const dsRadio = radio(container, 'DeepSeek V4');
    expect(gptRadio.disabled).toBe(true);
    expect(dsRadio.disabled).toBe(true);
    expect(dsRadio.title).toBe(hint);
    expect(dsRadio.closest('label')?.title).toBe(hint);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(hint);
    // Provider configuration and delete menu remain accessible while only switching is blocked.
    expect(actionsButton(container, 'GPT-4o')?.disabled).toBe(false);
    act(() => {
      dsRadio.click();
    });
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it('renders selectionHint for welcome pre-selection while keeping radios enabled, and hides hint when empty', () => {
    const hint =
      'Pre-selects the model for your next new session; settings.json is not updated until a session starts.';
    const { container } = renderSection({
      selectionDisabled: false,
      selectionHint: hint,
    });
    expect(radio(container, 'DeepSeek V4').disabled).toBe(false);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(hint);

    const { container: emptyContainer } = renderSection({
      providers: [],
      selectionDisabled: true,
      selectionHint: hint,
    });
    expect(emptyContainer.querySelector('[role="status"]')).toBeNull();
  });
  it('blocks selecting a provider-listed vision-only model', () => {
    const configured = providers();
    configured[0].models[1].configurationKey = 'vision';
    const { container, props } = renderSection({
      providers: configured,
      configurations: [
        { key: 'vision', authType: 'openai', modelId: 'ds', purpose: 'vision' },
      ],
    });
    expect(container.textContent).toContain('Vision');
    const visionRadio = radio(container, 'DeepSeek V4');
    expect(visionRadio.disabled).toBe(true);
    expect(visionRadio.title).toContain('Configured for Vision only');
    act(() => visionRadio.click());
    expect(props.onSelectModel).not.toHaveBeenCalled();
  });

  // A duplicated route makes the daemon omit `configurationKey`, and can also
  // list the same key twice. The purpose must still reach the row, otherwise an
  // ambiguous non-chat route becomes selectable as the chat model.
  it.each([
    ['omitted configurationKey', false],
    ['duplicated configuration key', true],
  ] as const)(
    'keeps the purpose guard when the route is ambiguous (%s)',
    (_label, keepKey) => {
      const ambiguous = providers();
      if (keepKey) ambiguous[0].models[1].configurationKey = 'dup';
      else delete ambiguous[0].models[1].configurationKey;
      const duplicate = {
        key: 'dup',
        authType: 'openai',
        modelId: 'deepseek-v4',
        purpose: 'vision' as const,
      };
      const { container, props } = renderSection({
        providers: ambiguous,
        configurations: [duplicate, { ...duplicate }],
      });
      expect(container.textContent).toContain('Vision');
      const visionRadio = radio(container, 'DeepSeek V4');
      expect(visionRadio.disabled).toBe(true);
      act(() => visionRadio.click());
      expect(props.onSelectModel).not.toHaveBeenCalled();
    },
  );

  // `ModelRegistry` serves the FIRST registered config for a duplicated route,
  // so conflicting purposes must resolve to the first entry in either order —
  // not to whichever the dedup happens to keep.
  it.each([
    ['vision first', 'vision', 'chat', true],
    ['chat first', 'chat', 'vision', false],
  ] as const)(
    'resolves a duplicated route to the first registered purpose (%s)',
    (_label, first, second, expectDisabled) => {
      const duplicated = providers();
      duplicated[0].models[1].configurationKey = 'dup';
      const base = { key: 'dup', authType: 'openai', modelId: 'deepseek-v4' };
      const { container, props } = renderSection({
        providers: duplicated,
        configurations: [
          { ...base, purpose: first },
          { ...base, purpose: second },
        ],
      });
      const rowRadio = radio(container, 'DeepSeek V4');
      expect(rowRadio.disabled).toBe(expectDisabled);
      expect(container.textContent.includes('Vision')).toBe(expectDisabled);
      act(() => rowRadio.click());
      expect(props.onSelectModel).toHaveBeenCalledTimes(expectDisabled ? 0 : 1);
    },
  );

  // The two sides of the route fallback reach the client through different
  // normalizers: the configuration endpoint gains a trailing slash on a bare
  // origin while the provider row keeps it verbatim.
  it('matches a duplicated bare-origin route despite endpoint normalization', () => {
    const bare = providers();
    delete bare[0].models[0].configurationKey;
    const duplicate = {
      key: 'dup',
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com/',
      purpose: 'vision' as const,
      scope: 'user' as const,
    };
    const { container, props } = renderSection({
      providers: bare,
      configurations: [duplicate, { ...duplicate }],
    });
    const rowRadio = radio(container, 'GPT-4o');
    expect(rowRadio.disabled).toBe(true);
    act(() => rowRadio.click());
    expect(props.onSelectModel).not.toHaveBeenCalled();
  });

  // Operator scopes (System/SystemDefaults) can shadow a writable route while
  // staying out of `configurations`. The provider row carries the registry's
  // effective purpose, which must win over the shadowed writable config.
  it.each([
    ['registry vision shadows writable chat', 'vision', 'chat', true],
    ['registry chat shadows writable vision', 'chat', 'vision', false],
  ] as const)(
    'uses the registry-resolved purpose over the writable configuration list (%s)',
    (_label, registryPurpose, writablePurpose, expectDisabled) => {
      const shadowed = providers();
      delete shadowed[0].models[1].configurationKey;
      shadowed[0].models[1].purpose = registryPurpose;
      const { container, props } = renderSection({
        providers: shadowed,
        configurations: [
          {
            key: 'writable-key',
            authType: 'openai',
            modelId: 'deepseek-v4',
            purpose: writablePurpose,
            scope: 'user',
          },
        ],
      });
      const rowRadio = radio(container, 'DeepSeek V4');
      expect(rowRadio.disabled).toBe(expectDisabled);
      // The synthesized row for the shadowed writable configuration carries its
      // own badge, so scope the badge assertion to the provider-backed row.
      expect(
        rowRadio.closest('[role="row"]')?.textContent?.includes('Vision'),
      ).toBe(expectDisabled);
      act(() => rowRadio.click());
      expect(props.onSelectModel).toHaveBeenCalledTimes(expectDisabled ? 0 : 1);
    },
  );

  // Two scopes can describe one route under different keys. The registry serves
  // the user-scope entry first, so that entry decides the purpose.
  it.each([
    ['user image, workspace chat', 'image', true],
    ['user chat, workspace image', 'chat', false],
  ] as const)(
    'follows registry precedence for one route described by two scopes (%s)',
    (_label, userPurpose, expectDisabled) => {
      const split = providers();
      delete split[0].models[0].configurationKey;
      split[0].models[0].baseUrl = 'https://api.openai.com/v1';
      // A checked radio does not fire onChange, so make this row non-current to
      // observe the selectable arm actually reaching the handler.
      split[0].models[0].isCurrent = false;
      split[0].current = false;
      const route = {
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://api.openai.com/v1',
      };
      const workspacePurpose = userPurpose === 'image' ? 'chat' : 'image';
      const { container, props } = renderSection({
        providers: split,
        currentModelId: undefined,
        configurations: [
          {
            ...route,
            key: 'ws-key',
            scope: 'workspace' as const,
            purpose: workspacePurpose,
          },
          {
            ...route,
            key: 'user-key',
            scope: 'user' as const,
            purpose: userPurpose,
          },
        ],
      });
      const rowRadio = radio(container, 'GPT-4o');
      expect(rowRadio.disabled).toBe(expectDisabled);
      act(() => rowRadio.click());
      expect(props.onSelectModel).toHaveBeenCalledTimes(expectDisabled ? 0 : 1);
    },
  );
});
