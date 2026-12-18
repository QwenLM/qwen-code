// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonModelPreferenceRow,
  DaemonModelPreferences,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonSettingDescriptor,
  DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type { WebShellSettingsOptions } from '../../settings';
import {
  SettingsMessage,
  type SettingsMessageSettingsState,
} from './SettingsMessage';
import { SettingsWorkspaceSelector } from './SettingsWorkspaceSelector';
import type { ModelManagementProps } from './ModelManagementSection';
import {
  boolSetting,
  clickUserTab,
  clickWorkspaceTab,
  makeState,
  noop,
  subDialogSetting,
} from '../../test/settingsMessageHarness';

const workspaceMock = vi.hoisted(() => {
  const modelPreferences = vi.fn();
  const updateModelPreferences = vi.fn();
  const client = {
    workspaceByCwd: () => ({
      modelPreferences,
      updateModelPreferences,
    }),
  };
  return {
    baseUrl: 'http://127.0.0.1:8080/',
    token: 'test-token',
    client,
    modelPreferences,
    updateModelPreferences,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useWorkspace: () => ({
    baseUrl: workspaceMock.baseUrl,
    token: workspaceMock.token,
    client: workspaceMock.client,
  }),
}));

vi.mock('../../daemon/session/DaemonSessionProvider', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  workspaceMock.modelPreferences.mockReset();
  workspaceMock.updateModelPreferences.mockReset();
});

function makePreferenceRow(
  overrides: Partial<DaemonModelPreferenceRow> & {
    key: string;
    name: string;
    modelId: string;
    provider: string;
  },
): DaemonModelPreferenceRow {
  return {
    authType: 'openai',
    isCurrent: false,
    contextLimit: 200_000,
    reasoning: {
      canEnable: true,
      canDisable: true,
      efforts: ['low', 'high'],
      effortEnablesThinking: true,
    },
    locked: [],
    values: {
      user: {},
      workspace: {},
      userEffective: {
        contextWindow: 200_000,
        reasoning: { enabled: true, effort: 'low' },
      },
      effective: {
        contextWindow: 200_000,
        reasoning: { enabled: true, effort: 'low' },
      },
      inherited: {
        user: {
          contextWindow: 200_000,
          reasoning: { enabled: true, effort: 'low' },
        },
        workspace: {
          contextWindow: 200_000,
          reasoning: { enabled: true, effort: 'low' },
        },
      },
    },
    sources: { contextWindow: 'model', enabled: 'model', effort: 'model' },
    inheritedSources: {
      user: { contextWindow: 'model', enabled: 'model', effort: 'model' },
      workspace: { contextWindow: 'model', enabled: 'model', effort: 'model' },
    },
    ...overrides,
  };
}

function makeFixtureModels() {
  const claude = makePreferenceRow({
    key: 'anthropic/claude-3-7-sonnet',
    name: 'Claude Sonnet',
    modelId: 'claude-3-7-sonnet',
    authType: 'anthropic',
    provider: 'api.anthropic.com',
    isCurrent: true,
    values: {
      user: { reasoning: { enabled: false } },
      workspace: { contextWindow: 128_000 },
      userEffective: {
        contextWindow: 200_000,
        reasoning: { enabled: false, effort: 'low' },
      },
      effective: {
        contextWindow: 128_000,
        reasoning: { enabled: false, effort: 'low' },
      },
      inherited: {
        user: {
          contextWindow: 200_000,
          reasoning: { enabled: true, effort: 'low' },
        },
        workspace: {
          contextWindow: 200_000,
          reasoning: { enabled: false, effort: 'low' },
        },
      },
    },
  });

  const qwen = makePreferenceRow({
    key: 'openai/qwen3-coder-plus',
    name: 'Qwen3 Coder',
    modelId: 'qwen3-coder-plus',
    authType: 'openai',
    provider: 'dashscope.aliyuncs.com',
  });

  const lockedOnly = makePreferenceRow({
    key: 'openai/policy-locked',
    name: 'Policy Model',
    modelId: 'policy-locked',
    authType: 'openai',
    provider: 'policy.example.com',
    locked: ['contextWindow'],
    values: {
      user: { contextWindow: 64_000 },
      workspace: { contextWindow: 64_000 },
      userEffective: {
        contextWindow: 64_000,
        reasoning: { enabled: true, effort: 'low' },
      },
      effective: {
        contextWindow: 64_000,
        reasoning: { enabled: true, effort: 'low' },
      },
      inherited: {
        user: {
          contextWindow: 200_000,
          reasoning: { enabled: true, effort: 'low' },
        },
        workspace: {
          contextWindow: 200_000,
          reasoning: { enabled: true, effort: 'low' },
        },
      },
    },
  });

  const providers: DaemonWorkspaceProviderStatus[] = [
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'anthropic',
      current: true,
      models: [
        {
          modelId: 'claude-3-7-sonnet(anthropic)',
          baseModelId: 'claude-3-7-sonnet',
          name: 'Claude Sonnet',
          baseUrl: 'https://api.anthropic.com/v1',
          preferenceKey: claude.key,
          isCurrent: true,
          isRuntime: false,
        },
      ],
    },
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'openai',
      current: false,
      models: [
        {
          modelId: 'qwen3-coder-plus(openai)',
          baseModelId: 'qwen3-coder-plus',
          name: 'Qwen3 Coder',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          preferenceKey: qwen.key,
          isCurrent: false,
          isRuntime: false,
        },
        {
          modelId: 'policy-locked(openai)',
          baseModelId: 'policy-locked',
          name: 'Policy Model',
          baseUrl: 'https://policy.example.com/v1',
          preferenceKey: lockedOnly.key,
          isCurrent: false,
          isRuntime: false,
        },
      ],
    },
  ];

  const preferences: DaemonModelPreferences = {
    workspaceWritable: true,
    models: [claude, qwen, lockedOnly],
  };

  return { claude, qwen, lockedOnly, providers, preferences };
}

function makeModelProps(
  providers: DaemonWorkspaceProviderStatus[],
  defaultsData?: DaemonModelPreferences,
  onSave = vi.fn().mockResolvedValue(undefined),
): ModelManagementProps {
  return {
    providers,
    currentModelId: 'claude-3-7-sonnet(anthropic)',
    loading: false,
    error: undefined,
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    onAddModel: vi.fn(),
    ...(defaultsData
      ? {
          defaults: {
            scope: 'workspace',
            data: defaultsData,
            onSave,
          },
        }
      : {}),
  };
}

function renderSettings(options: {
  settings?: DaemonSettingDescriptor[];
  state?: SettingsMessageSettingsState;
  modelManagementSectionProps?: ModelManagementProps;
  modelPreferencesWorkspaceCwd?: string;
  initialCategory?: string;
  initialScope?: 'workspace' | 'user';
  language?: WebShellLanguage;
  presentation?: WebShellSettingsOptions;
  workspaceControl?: ReactNode;
  onOpenDaemonStatus?: () => void;
}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const state =
    options.state ??
    makeState(options.settings ?? [boolSetting(), subDialogSetting()], vi.fn());
  const element = (overrides: Partial<typeof options> = {}) => {
    const merged = { ...options, ...overrides };
    return (
      <I18nProvider language={merged.language ?? 'en'}>
        <SettingsMessage
          settingsState={state}
          embedded
          initialCategory={merged.initialCategory}
          initialScope={merged.initialScope}
          presentation={merged.presentation}
          workspaceControl={merged.workspaceControl}
          onOpenDaemonStatus={merged.onOpenDaemonStatus}
          onLanguageChange={noop}
          onOutputLanguageChange={noop}
          onThemeChange={noop}
          onSubDialog={noop}
          chatWidthMode="1000"
          onChatWidthModeChange={noop}
          modelManagementSectionProps={merged.modelManagementSectionProps}
          modelPreferencesWorkspaceCwd={merged.modelPreferencesWorkspaceCwd}
        />
      </I18nProvider>
    );
  };
  act(() => root.render(element()));
  mounted.push({ root, container });
  return {
    container,
    rerender: (overrides: Partial<typeof options>) =>
      act(() => root.render(element(overrides))),
  };
}

function setSearchValue(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[role="searchbox"]',
  );
  if (!input) throw new Error('searchbox not found');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function visibleModelNames(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-testid="model-management"] [role="rowheader"] [class*="nameText"]',
    ),
  ).map((node) => node.textContent?.trim() ?? '');
}

function clickCategory(container: HTMLElement, label: string) {
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('nav button'),
  ).find((candidate) => candidate.textContent?.includes(label));
  if (!button) throw new Error(`category ${label} not found`);
  act(() => button.click());
}

function buttonIn(root: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button'),
  ).find((candidate) => candidate.textContent?.trim() === text);
  if (!button) throw new Error(`button "${text}" not found`);
  return button;
}

describe('SettingsMessage model search, modified-only, and unsaved draft guard', () => {
  it('matches model-management by keyword and by configured model name, id, or host without squeezing into FieldGroup', () => {
    const { providers, preferences } = makeFixtureModels();
    const { container } = renderSettings({
      initialCategory: 'General',
      modelManagementSectionProps: makeModelProps(providers, preferences),
    });

    // Generic keyword match shows all configured models outside FieldGroup.
    setSearchValue(container, 'context window');
    const modelSection = container.querySelector(
      '[data-testid="model-management"]',
    );
    expect(modelSection).not.toBeNull();
    expect(modelSection?.closest('[data-slot="field-group"]')).toBeNull();
    expect(visibleModelNames(container)).toEqual([
      'Claude Sonnet',
      'Qwen3 Coder',
      'Policy Model',
    ]);
    expect(
      container.querySelector('section [role="status"]')?.textContent,
    ).toBe('1 matching setting');

    // Chinese keyword also matches and shows all models rather than 0 matches.
    setSearchValue(container, '上下文窗口');
    expect(visibleModelNames(container)).toEqual([
      'Claude Sonnet',
      'Qwen3 Coder',
      'Policy Model',
    ]);

    // Searching by configured model name filters visible rows even with <= 8 models.
    setSearchValue(container, 'claude');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);
    expect(
      container.querySelector(
        '[data-testid="model-management"] input[type="search"]',
      ),
    ).toBeNull();

    // Searching by modelId or endpoint host filters to that model.
    setSearchValue(container, 'qwen3-coder');
    expect(visibleModelNames(container)).toEqual(['Qwen3 Coder']);
    setSearchValue(container, 'dashscope.aliyuncs.com');
    expect(visibleModelNames(container)).toEqual(['Qwen3 Coder']);

    // Query matching both model-management and a regular Model setting renders both cleanly.
    setSearchValue(container, 'model');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Fast Model');

    // Unmatched query hides model-management and shows empty state.
    setSearchValue(container, 'no-such-model-xyz');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeNull();
    expect(container.textContent).toContain(
      'No settings match your current search or filter.',
    );
  });

  it('never exposes model-management through search or modified-only when excluded by presentation', () => {
    const { providers, preferences } = makeFixtureModels();
    const { container } = renderSettings({
      initialCategory: 'General',
      modelManagementSectionProps: makeModelProps(providers, preferences),
      presentation: { excludeItems: ['builtin:model-management'] },
    });

    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    )!;
    expect(filterButton.textContent).toContain('0');

    setSearchValue(container, 'claude');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeNull();

    setSearchValue(container, 'context window');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeNull();
  });

  it('includes active-scope per-model preference overrides in modifiedCount and modifiedOnly via WorkspaceModelDefaultsBridge', async () => {
    const { providers, preferences } = makeFixtureModels();
    workspaceMock.modelPreferences.mockResolvedValue(preferences);
    const generalOverride: DaemonSettingDescriptor = {
      ...boolSetting(),
      values: { effective: true, workspace: true },
    };

    const { container } = renderSettings({
      settings: [generalOverride, subDialogSetting()],
      initialCategory: 'General',
      modelManagementSectionProps: makeModelProps(providers),
      modelPreferencesWorkspaceCwd: '/repo/primary',
    });

    // Wait for bridge load even though the user has not opened the Model tab yet.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceMock.modelPreferences).toHaveBeenCalledTimes(1);

    // 1 regular workspace setting + 1 non-locked workspace model override (Claude; Policy Model is locked).
    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    )!;
    expect(filterButton.textContent).toContain('2');

    act(() => filterButton.click());
    expect(
      container.querySelector('section [role="status"]')?.textContent,
    ).toBe('2 matching settings');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);

    // Searching an unmodified model while modifiedOnly is ON does not show an empty model card.
    setSearchValue(container, 'qwen3');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeNull();

    // Searching the modified model filters cleanly.
    setSearchValue(container, 'claude');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);

    // Clear query and switch to User scope: Claude has falsy reasoning.enabled=false in user scope.
    setSearchValue(container, '');
    clickUserTab(container);
    expect(filterButton.textContent).toContain('1');
    expect(
      container.querySelector('section [role="status"]')?.textContent,
    ).toBe('1 matching setting');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);
  });

  it('tracks unsaved edits in modifiedCount without double-counting and preserves drafts across search and scope switches', () => {
    const { providers, preferences } = makeFixtureModels();
    const { container } = renderSettings({
      initialCategory: 'Model',
      modelManagementSectionProps: makeModelProps(providers, preferences),
    });

    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    )!;
    // Claude already has a saved workspace override (1).
    expect(filterButton.textContent).toContain('1');

    // Editing Claude (already overridden) must NOT double-count.
    const claudeWindow = container.querySelector<HTMLInputElement>(
      'input[aria-label="Claude Sonnet · Context window"]',
    )!;
    setInputValue(claudeWindow, '150000');
    expect(filterButton.textContent).toContain('1');

    // Editing Qwen (previously unmodified) increments modifiedCount to 2.
    const qwenWindow = container.querySelector<HTMLInputElement>(
      'input[aria-label="Qwen3 Coder · Context window"]',
    )!;
    setInputValue(qwenWindow, '96000');
    expect(filterButton.textContent).toContain('2');

    // Indicators appear on the Model category tab and Workspace scope tab.
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-unsaved-indicator="scope-workspace"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-unsaved-indicator="scope-user"]'),
    ).toBeNull();

    // Switching to User scope preserves Workspace drafts without prompting and keeps Workspace indicator visible.
    clickUserTab(container);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      container.querySelector('[data-unsaved-indicator="scope-workspace"]'),
    ).not.toBeNull();

    // Edit Qwen in User scope as well.
    const userQwenWindow = container.querySelector<HTMLInputElement>(
      'input[aria-label="Qwen3 Coder · Context window"]',
    )!;
    setInputValue(userQwenWindow, '80000');
    expect(
      container.querySelector('[data-unsaved-indicator="scope-user"]'),
    ).not.toBeNull();

    // Typing an unmatched search query and clearing it preserves drafts across both scopes.
    setSearchValue(container, 'nonexistent-xyz');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeNull();
    setSearchValue(container, '');
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )?.value,
    ).toBe('80000');

    clickWorkspaceTab(container);
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )?.value,
    ).toBe('96000');
  });

  it('guards category switch, workspace selector switch, daemon status exit, and beforeunload when unsaved drafts exist', () => {
    const { providers, preferences } = makeFixtureModels();
    const onWorkspaceChange = vi.fn();
    const onOpenDaemonStatus = vi.fn();
    const { container } = renderSettings({
      initialCategory: 'Model',
      modelManagementSectionProps: makeModelProps(providers, preferences),
      onOpenDaemonStatus,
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

    // Clean state: beforeunload is not prevented and category switches immediately.
    const cleanUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);

    // Edit a draft on Workspace scope, then switch to User scope so only the opposite scope is dirty.
    const qwenWindow = container.querySelector<HTMLInputElement>(
      'input[aria-label="Qwen3 Coder · Context window"]',
    )!;
    setInputValue(qwenWindow, '96000');
    clickUserTab(container);

    // beforeunload is prevented while dirty.
    const dirtyUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);

    // Switching category while dirty opens the AlertDialog.
    clickCategory(container, 'General');
    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Unsaved model default changes');

    // Continue editing keeps Model active and preserves the Workspace draft.
    act(() => buttonIn(dialog!, 'Continue editing').click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    clickWorkspaceTab(container);
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )?.value,
    ).toBe('96000');

    // Switching workspace via SettingsWorkspaceSelector is intercepted.
    const openAndChooseWorkspaceB = () => {
      const wsTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Workspace selector"]',
      )!;
      act(() => {
        wsTrigger.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      const wsOptionB = Array.from(
        document.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((option) => option.textContent?.trim() === '/repo/b');
      expect(wsOptionB).toBeTruthy();
      act(() => {
        wsOptionB!.click();
      });
    };
    openAndChooseWorkspaceB();
    expect(onWorkspaceChange).not.toHaveBeenCalled();
    const wsDialog = document.querySelector<HTMLElement>(
      '[role="alertdialog"]',
    );
    expect(wsDialog).not.toBeNull();
    act(() => buttonIn(wsDialog!, 'Continue editing').click());
    expect(onWorkspaceChange).not.toHaveBeenCalled();

    // Confirming Discard on workspace switch clears drafts and invokes onValueChange.
    openAndChooseWorkspaceB();
    const wsConfirmDialog = document.querySelector<HTMLElement>(
      '[role="alertdialog"]',
    );
    expect(wsConfirmDialog).not.toBeNull();
    act(() => buttonIn(wsConfirmDialog!, 'Discard changes').click());
    expect(onWorkspaceChange).toHaveBeenCalledExactlyOnceWith('/repo/b');
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).toBeNull();

    // Edit again and verify Daemon status exit is also guarded.
    setInputValue(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )!,
      '92000',
    );
    setSearchValue(container, 'local control');
    act(() => buttonIn(container, 'Daemon status').click());
    expect(onOpenDaemonStatus).not.toHaveBeenCalled();
    const daemonDialog = document.querySelector<HTMLElement>(
      '[role="alertdialog"]',
    );
    expect(daemonDialog).not.toBeNull();
    act(() => buttonIn(daemonDialog!, 'Discard changes').click());
    expect(onOpenDaemonStatus).toHaveBeenCalledOnce();
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).toBeNull();

    // After discarding, beforeunload is no longer prevented and switching to General proceeds directly.
    const afterDiscardUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterDiscardUnload);
    expect(afterDiscardUnload.defaultPrevented).toBe(false);
    clickCategory(container, 'General');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).toContain('Test Flag');
  });

  it('discards drafts across both scopes on confirmed category switch and resets drafts when workspace changes', async () => {
    const { providers, preferences } = makeFixtureModels();
    workspaceMock.modelPreferences.mockResolvedValue(preferences);
    const { container, rerender } = renderSettings({
      initialCategory: 'Model',
      modelManagementSectionProps: makeModelProps(providers),
      modelPreferencesWorkspaceCwd: '/repo/a',
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Create unsaved drafts in both Workspace and User scopes.
    setInputValue(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )!,
      '96000',
    );
    clickUserTab(container);
    setInputValue(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )!,
      '84000',
    );

    // Switch category and confirm Discard changes -> clears BOTH scopes and navigates.
    clickCategory(container, 'General');
    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    act(() => buttonIn(dialog, 'Discard changes').click());
    expect(container.textContent).toContain('Test Flag');
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-unsaved-indicator="scope-workspace"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-unsaved-indicator="scope-user"]'),
    ).toBeNull();

    // Returning to Model shows saved values (both drafts cleared).
    clickCategory(container, 'Model');
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )?.value,
    ).toBe('');
    clickWorkspaceTab(container);
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )?.value,
    ).toBe('');

    // Edit on /repo/a, then externally switch modelPreferencesWorkspaceCwd to /repo/b -> drafts reset.
    setInputValue(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )!,
      '75000',
    );
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).not.toBeNull();
    rerender({ modelPreferencesWorkspaceCwd: '/repo/b' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).toBeNull();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Qwen3 Coder · Context window"]',
      )?.value,
    ).toBe('');
  });

  it('allows leaving without confirmation once an edit is reverted back to its saved value', () => {
    const { providers, preferences } = makeFixtureModels();
    const { container } = renderSettings({
      initialCategory: 'Model',
      modelManagementSectionProps: makeModelProps(providers, preferences),
    });

    const claudeWindow = container.querySelector<HTMLInputElement>(
      'input[aria-label="Claude Sonnet · Context window"]',
    )!;
    setInputValue(claudeWindow, '150000');
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).not.toBeNull();

    setInputValue(claudeWindow, '128000');
    expect(
      container.querySelector('[data-unsaved-indicator="model-category"]'),
    ).toBeNull();

    clickCategory(container, 'General');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).toContain('Test Flag');
  });

  it('hides the inner model filter only for external model queries on >8 models and counts effort-only overrides', () => {
    const { providers, preferences } = makeFixtureModels();
    const extraRows = Array.from({ length: 7 }, (_, index) =>
      makePreferenceRow({
        key: `openai/extra-${index}`,
        name: `Extra Model ${index}`,
        modelId: `extra-${index}`,
        provider: 'extra.example.com',
        ...(index === 0
          ? {
              values: {
                user: {},
                workspace: { reasoning: { effort: 'high' } },
                userEffective: {
                  contextWindow: 200_000,
                  reasoning: { enabled: true, effort: 'low' },
                },
                effective: {
                  contextWindow: 200_000,
                  reasoning: { enabled: true, effort: 'high' },
                },
                inherited: {
                  user: {
                    contextWindow: 200_000,
                    reasoning: { enabled: true, effort: 'low' },
                  },
                  workspace: {
                    contextWindow: 200_000,
                    reasoning: { enabled: true, effort: 'low' },
                  },
                },
              },
            }
          : {}),
      }),
    );
    const largeProviders: DaemonWorkspaceProviderStatus[] = [
      ...providers,
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: false,
        models: extraRows.map((row) => ({
          modelId: `${row.modelId}(openai)`,
          baseModelId: row.modelId,
          name: row.name,
          baseUrl: 'https://extra.example.com/v1',
          preferenceKey: row.key,
          isCurrent: false,
          isRuntime: false,
        })),
      },
    ];
    const largePreferences: DaemonModelPreferences = {
      workspaceWritable: true,
      models: [...preferences.models, ...extraRows],
    };

    const { container } = renderSettings({
      initialCategory: 'General',
      modelManagementSectionProps: makeModelProps(
        largeProviders,
        largePreferences,
      ),
    });

    // Claude (contextWindow) + Extra Model 0 (effort-only) = 2 workspace overrides.
    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    )!;
    expect(filterButton.textContent).toContain('2');

    // Keyword match across >8 models keeps the inner filter input visible.
    setSearchValue(container, 'context window');
    expect(
      container.querySelector(
        '[data-testid="model-management"] input[type="search"]',
      ),
    ).not.toBeNull();

    // Model-specific match hides the redundant inner filter input even with >8 models.
    setSearchValue(container, 'extra-0');
    expect(visibleModelNames(container)).toEqual(['Extra Model 0']);
    expect(
      container.querySelector(
        '[data-testid="model-management"] input[type="search"]',
      ),
    ).toBeNull();
  });
});
