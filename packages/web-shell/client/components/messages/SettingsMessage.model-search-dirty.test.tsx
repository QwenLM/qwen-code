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
import { I18nProvider } from '../../i18n';
import type { WebShellSettingsOptions } from '../../settings';
import { SettingsMessage } from './SettingsMessage';
import { SettingsWorkspaceSelector } from './SettingsWorkspaceSelector';
import type { ModelManagementProps } from './ModelManagementSection';
import {
  boolSetting,
  clickUserTab,
  clickWorkspaceTab,
  makeModelManagement,
  makeState,
  noop,
  subDialogSetting,
} from '../../test/settingsMessageHarness';

const workspaceMock = vi.hoisted(() => {
  const modelPreferences = vi.fn();
  const updateModelPreferences = vi.fn();
  return {
    baseUrl: 'http://127.0.0.1:8080/',
    token: 'test-token',
    client: {
      workspaceByCwd: () => ({ modelPreferences, updateModelPreferences }),
    },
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

type ModelPref = DaemonModelPreferenceRow['values']['effective'];
type ProviderModel = NonNullable<
  DaemonWorkspaceProviderStatus['models']
>[number];

function pref(
  contextWindow: number,
  enabled: boolean,
  effort: NonNullable<ModelPref['reasoning']>['effort'],
): ModelPref {
  return { contextWindow, reasoning: { enabled, effort } };
}

const low = () => pref(200_000, true, 'low');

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
      userEffective: low(),
      effective: low(),
      inherited: { user: low(), workspace: low() },
    },
    sources: { contextWindow: 'model', enabled: 'model', effort: 'model' },
    inheritedSources: {
      user: { contextWindow: 'model', enabled: 'model', effort: 'model' },
      workspace: { contextWindow: 'model', enabled: 'model', effort: 'model' },
    },
    ...overrides,
  };
}

function providerModel(
  row: DaemonModelPreferenceRow,
  baseUrl: string,
): ProviderModel {
  return {
    modelId: `${row.modelId}(${row.authType})`,
    baseModelId: row.modelId,
    name: row.name,
    baseUrl,
    preferenceKey: row.key,
    isCurrent: row.isCurrent,
    isRuntime: false,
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
      userEffective: pref(200_000, false, 'low'),
      effective: pref(128_000, false, 'low'),
      inherited: { user: low(), workspace: pref(200_000, false, 'low') },
    },
    sources: { contextWindow: 'workspace', enabled: 'user', effort: 'model' },
    inheritedSources: {
      user: { contextWindow: 'model', enabled: 'model', effort: 'model' },
      workspace: {
        contextWindow: 'model',
        enabled: 'user',
        effort: 'model',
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
      userEffective: pref(64_000, true, 'low'),
      effective: pref(64_000, true, 'low'),
      inherited: { user: low(), workspace: low() },
    },
    sources: { contextWindow: 'system', enabled: 'model', effort: 'model' },
    inheritedSources: {
      user: { contextWindow: 'system', enabled: 'model', effort: 'model' },
      workspace: { contextWindow: 'system', enabled: 'model', effort: 'model' },
    },
  });

  const providers: DaemonWorkspaceProviderStatus[] = [
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'anthropic',
      current: true,
      models: [providerModel(claude, 'https://api.anthropic.com/v1')],
    },
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'openai',
      current: false,
      models: [
        providerModel(
          qwen,
          'https://dashscope.aliyuncs.com/compatible-mode/v1',
        ),
        providerModel(lockedOnly, 'https://policy.example.com/v1'),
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
): ModelManagementProps {
  return {
    ...makeModelManagement(),
    providers,
    currentModelId: 'claude-3-7-sonnet(anthropic)',
    ...(defaultsData
      ? {
          defaults: {
            scope: 'workspace',
            data: defaultsData,
            onSave: vi.fn().mockResolvedValue(undefined),
          },
        }
      : {}),
  };
}

type RenderOptions = {
  settings?: DaemonSettingDescriptor[];
  modelManagementSectionProps?: ModelManagementProps;
  modelPreferencesWorkspaceCwd?: string;
  initialCategory?: string;
  presentation?: WebShellSettingsOptions;
  workspaceControl?: ReactNode;
  onOpenDaemonStatus?: () => void;
};

function renderSettings(options: RenderOptions) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const state = makeState(
    options.settings ?? [boolSetting(), subDialogSetting()],
    vi.fn(),
  );
  const element = (overrides: RenderOptions = {}) => {
    const merged = { ...options, ...overrides };
    return (
      <I18nProvider language="en">
        <SettingsMessage
          settingsState={state}
          embedded
          initialCategory={merged.initialCategory}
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
    rerender: (overrides: RenderOptions) =>
      act(() => root.render(element(overrides))),
  };
}

function renderModels(options: RenderOptions & { bridge?: boolean } = {}) {
  const { bridge, ...rest } = options;
  const { providers, preferences } = makeFixtureModels();
  if (bridge) workspaceMock.modelPreferences.mockResolvedValue(preferences);
  return renderSettings({
    initialCategory: 'Model',
    modelManagementSectionProps: makeModelProps(
      providers,
      bridge ? undefined : preferences,
    ),
    ...rest,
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

function setSearchValue(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[role="searchbox"]',
  );
  if (!input) throw new Error('searchbox not found');
  setInputValue(input, value);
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

const SEL = {
  section: '[data-testid="model-management"]',
  inner: '[data-testid="model-management"] input[type="search"]',
  modified: '[data-filter-modified-only]',
  dialog: '[role="alertdialog"]',
  status: 'section [role="status"]',
};

function q<T extends Element>(root: ParentNode, selector: string) {
  return root.querySelector<T>(selector);
}

const modifiedFilter = (c: HTMLElement) =>
  q<HTMLButtonElement>(c, SEL.modified)!;
const indicator = (c: HTMLElement, name: string) =>
  q(c, `[data-unsaved-indicator="${name}"]`);
const windowInput = (c: HTMLElement, model: string) =>
  q<HTMLInputElement>(c, `input[aria-label="${model} · Context window"]`);
const editWindow = (c: HTMLElement, model: string, value: string) =>
  setInputValue(windowInput(c, model)!, value);

/** Reads the origin text node, excluding the sibling reset button. */
function originLabel(
  container: HTMLElement,
  model: string,
  field: 'Thinking' | 'Context window',
): string {
  const span = container
    .querySelector(`[aria-label="${model} · ${field}"]`)
    ?.closest('[role="cell"]')
    ?.querySelector('[class*="source"]');
  if (!span) throw new Error(`missing ${field} origin for ${model}`);
  return Array.from(span.childNodes)
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? '')
    .join('');
}

const alertDialog = () => q<HTMLElement>(document, SEL.dialog);
const statusText = (c: HTMLElement) => q(c, SEL.status)?.textContent;
const ALL_MODEL_NAMES = ['Claude Sonnet', 'Qwen3 Coder', 'Policy Model'];

async function flushBridge() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('SettingsMessage model search, modified-only, and unsaved draft guard', () => {
  it('matches model-management by keyword and by configured model name, id, or host without squeezing into FieldGroup', () => {
    const { container } = renderModels({ initialCategory: 'General' });

    // Generic keyword match shows all configured models outside FieldGroup.
    setSearchValue(container, 'context window');
    const section = q(container, SEL.section);
    expect(section).not.toBeNull();
    expect(section?.closest('[data-slot="field-group"]')).toBeNull();
    expect(visibleModelNames(container)).toEqual(ALL_MODEL_NAMES);
    expect(statusText(container)).toBe('1 matching setting');

    // Chinese keyword also matches and shows all models rather than 0 matches.
    setSearchValue(container, '上下文窗口');
    expect(visibleModelNames(container)).toEqual(ALL_MODEL_NAMES);

    // Searching by configured model name filters visible rows even with <= 8 models.
    setSearchValue(container, 'claude');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);
    expect(q(container, SEL.inner)).toBeNull();

    // Searching by modelId or endpoint host filters to that model.
    setSearchValue(container, 'qwen3-coder');
    expect(visibleModelNames(container)).toEqual(['Qwen3 Coder']);
    setSearchValue(container, 'dashscope.aliyuncs.com');
    expect(visibleModelNames(container)).toEqual(['Qwen3 Coder']);

    // Query matching both model-management and a regular Model setting renders both cleanly.
    setSearchValue(container, 'model');
    expect(q(container, SEL.section)).not.toBeNull();
    expect(container.textContent).toContain('Fast Model');

    // Unmatched query hides model-management and shows empty state.
    setSearchValue(container, 'no-such-model-xyz');
    expect(q(container, SEL.section)).toBeNull();
    expect(container.textContent).toContain(
      'No settings match your current search or filter.',
    );
  });

  it('never exposes model-management through search or modified-only when excluded by presentation', () => {
    const { container } = renderModels({
      initialCategory: 'General',
      presentation: { excludeItems: ['builtin:model-management'] },
    });

    expect(modifiedFilter(container).textContent).toContain('0');

    setSearchValue(container, 'claude');
    expect(q(container, SEL.section)).toBeNull();

    setSearchValue(container, 'context window');
    expect(q(container, SEL.section)).toBeNull();
  });

  it('includes active-scope per-model preference overrides in modifiedCount and modifiedOnly via WorkspaceModelDefaultsBridge', async () => {
    const generalOverride: DaemonSettingDescriptor = {
      ...boolSetting(),
      values: { effective: true, workspace: true },
    };
    const { container } = renderModels({
      bridge: true,
      settings: [generalOverride, subDialogSetting()],
      initialCategory: 'General',
      modelPreferencesWorkspaceCwd: '/repo/primary',
    });

    // Wait for bridge load even though the user has not opened the Model tab yet.
    await flushBridge();
    expect(workspaceMock.modelPreferences).toHaveBeenCalledTimes(1);

    // 1 regular workspace setting + 1 non-locked workspace model override (Claude; Policy Model is locked).
    const filterButton = modifiedFilter(container);
    expect(filterButton.textContent).toContain('2');

    act(() => filterButton.click());
    expect(statusText(container)).toBe('2 matching settings');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);

    // Searching an unmodified model while modifiedOnly is ON does not show an empty model card.
    setSearchValue(container, 'qwen3');
    expect(q(container, SEL.section)).toBeNull();

    // Searching the modified model filters cleanly.
    setSearchValue(container, 'claude');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);

    // Clear query and switch to User scope: Claude has falsy reasoning.enabled=false in user scope.
    setSearchValue(container, '');
    clickUserTab(container);
    expect(filterButton.textContent).toContain('1');
    expect(statusText(container)).toBe('1 matching setting');
    expect(visibleModelNames(container)).toEqual(['Claude Sonnet']);
  });

  it('tracks unsaved edits in modifiedCount without double-counting and preserves drafts across search and scope switches', () => {
    const { container } = renderModels();

    const filterButton = modifiedFilter(container);
    // Claude already has a saved workspace override (1).
    expect(filterButton.textContent).toContain('1');

    // Editing Claude (already overridden) must NOT double-count.
    editWindow(container, 'Claude Sonnet', '150000');
    expect(filterButton.textContent).toContain('1');

    // Editing Qwen (previously unmodified) increments modifiedCount to 2.
    editWindow(container, 'Qwen3 Coder', '96000');
    expect(filterButton.textContent).toContain('2');

    // Indicators appear on the Model category tab and Workspace scope tab.
    expect(indicator(container, 'model-category')).not.toBeNull();
    expect(indicator(container, 'scope-workspace')).not.toBeNull();
    expect(indicator(container, 'scope-user')).toBeNull();

    // Switching to User scope preserves Workspace drafts without prompting and keeps Workspace indicator visible.
    clickUserTab(container);
    expect(alertDialog()).toBeNull();
    expect(indicator(container, 'scope-workspace')).not.toBeNull();

    // Edit Qwen in User scope as well.
    editWindow(container, 'Qwen3 Coder', '80000');
    expect(indicator(container, 'scope-user')).not.toBeNull();

    // Typing an unmatched search query and clearing it preserves drafts across both scopes.
    setSearchValue(container, 'nonexistent-xyz');
    expect(q(container, SEL.section)).toBeNull();
    setSearchValue(container, '');
    expect(windowInput(container, 'Qwen3 Coder')?.value).toBe('80000');

    clickWorkspaceTab(container);
    expect(windowInput(container, 'Qwen3 Coder')?.value).toBe('96000');
  });

  it('guards category switch, workspace selector switch, daemon status exit, and beforeunload when unsaved drafts exist', () => {
    const onWorkspaceChange = vi.fn();
    const onOpenDaemonStatus = vi.fn();
    const { container } = renderModels({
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
    editWindow(container, 'Qwen3 Coder', '96000');
    clickUserTab(container);

    // beforeunload is prevented while dirty.
    const dirtyUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);

    // Switching category while dirty opens the AlertDialog.
    clickCategory(container, 'General');
    const dialog = alertDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Unsaved model default changes');

    // Continue editing keeps Model active and preserves the Workspace draft.
    act(() => buttonIn(dialog!, 'Continue editing').click());
    expect(alertDialog()).toBeNull();
    clickWorkspaceTab(container);
    expect(windowInput(container, 'Qwen3 Coder')?.value).toBe('96000');

    // Switching workspace via SettingsWorkspaceSelector is intercepted.
    const openAndChooseWorkspaceB = () => {
      const wsTrigger = q<HTMLButtonElement>(
        container,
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
      act(() => wsOptionB!.click());
    };
    openAndChooseWorkspaceB();
    expect(onWorkspaceChange).not.toHaveBeenCalled();
    const wsDialog = alertDialog();
    expect(wsDialog).not.toBeNull();
    act(() => buttonIn(wsDialog!, 'Continue editing').click());
    expect(onWorkspaceChange).not.toHaveBeenCalled();

    // Confirming Discard on workspace switch clears drafts and invokes onValueChange.
    openAndChooseWorkspaceB();
    const wsConfirmDialog = alertDialog();
    expect(wsConfirmDialog).not.toBeNull();
    act(() => buttonIn(wsConfirmDialog!, 'Discard changes').click());
    expect(onWorkspaceChange).toHaveBeenCalledExactlyOnceWith('/repo/b');
    expect(indicator(container, 'model-category')).toBeNull();

    // Edit again and verify Daemon status exit is also guarded.
    editWindow(container, 'Qwen3 Coder', '92000');
    setSearchValue(container, 'local control');
    act(() => buttonIn(container, 'Daemon status').click());
    expect(onOpenDaemonStatus).not.toHaveBeenCalled();
    const daemonDialog = alertDialog();
    expect(daemonDialog).not.toBeNull();
    act(() => buttonIn(daemonDialog!, 'Discard changes').click());
    expect(onOpenDaemonStatus).toHaveBeenCalledOnce();
    expect(indicator(container, 'model-category')).toBeNull();

    // After discarding, beforeunload is no longer prevented and switching to General proceeds directly.
    const afterDiscardUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterDiscardUnload);
    expect(afterDiscardUnload.defaultPrevented).toBe(false);
    clickCategory(container, 'General');
    expect(alertDialog()).toBeNull();
    expect(container.textContent).toContain('Test Flag');
  });

  it('discards drafts across both scopes on confirmed category switch and resets drafts when workspace changes', async () => {
    const { container, rerender } = renderModels({
      bridge: true,
      modelPreferencesWorkspaceCwd: '/repo/a',
    });

    await flushBridge();

    // Create unsaved drafts in both Workspace and User scopes.
    editWindow(container, 'Qwen3 Coder', '96000');
    clickUserTab(container);
    editWindow(container, 'Qwen3 Coder', '84000');

    // Switch category and confirm Discard changes -> clears BOTH scopes and navigates.
    clickCategory(container, 'General');
    const dialog = alertDialog()!;
    expect(dialog).not.toBeNull();
    act(() => buttonIn(dialog, 'Discard changes').click());
    expect(container.textContent).toContain('Test Flag');
    expect(indicator(container, 'model-category')).toBeNull();
    expect(indicator(container, 'scope-workspace')).toBeNull();
    expect(indicator(container, 'scope-user')).toBeNull();

    // Returning to Model shows saved values (both drafts cleared).
    clickCategory(container, 'Model');
    expect(windowInput(container, 'Qwen3 Coder')?.value).toBe('');
    clickWorkspaceTab(container);
    expect(windowInput(container, 'Qwen3 Coder')?.value).toBe('');

    // Edit on /repo/a, then externally switch modelPreferencesWorkspaceCwd to /repo/b -> drafts reset.
    editWindow(container, 'Qwen3 Coder', '75000');
    expect(indicator(container, 'model-category')).not.toBeNull();
    rerender({ modelPreferencesWorkspaceCwd: '/repo/b' });
    await flushBridge();
    expect(indicator(container, 'model-category')).toBeNull();
    expect(windowInput(container, 'Qwen3 Coder')?.value).toBe('');
  });

  it('allows leaving without confirmation once an edit is reverted back to its saved value', () => {
    const { container } = renderModels();

    const claudeWindow = windowInput(container, 'Claude Sonnet')!;
    setInputValue(claudeWindow, '150000');
    expect(indicator(container, 'model-category')).not.toBeNull();

    setInputValue(claudeWindow, '128000');
    expect(indicator(container, 'model-category')).toBeNull();

    clickCategory(container, 'General');
    expect(alertDialog()).toBeNull();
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
                userEffective: low(),
                effective: pref(200_000, true, 'high'),
                inherited: { user: low(), workspace: low() },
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
        models: extraRows.map((row) =>
          providerModel(row, 'https://extra.example.com/v1'),
        ),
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
    expect(modifiedFilter(container).textContent).toContain('2');

    // Keyword match across >8 models keeps the inner filter input visible.
    setSearchValue(container, 'context window');
    expect(q(container, SEL.inner)).not.toBeNull();

    // Model-specific match hides the redundant inner filter input even with >8 models.
    setSearchValue(container, 'extra-0');
    expect(visibleModelNames(container)).toEqual(['Extra Model 0']);
    expect(q(container, SEL.inner)).toBeNull();
  });

  it('labels each default with the scope its value actually comes from', () => {
    const { container } = renderModels();

    // Claude's workspace row inherits enabled=false from the User override,
    // while its context window is a workspace override of its own.
    expect(originLabel(container, 'Claude Sonnet', 'Thinking')).toBe('User');
    expect(originLabel(container, 'Claude Sonnet', 'Context window')).toBe(
      'Workspace',
    );
    expect(originLabel(container, 'Qwen3 Coder', 'Thinking')).toBe(
      'Model default',
    );
    expect(originLabel(container, 'Qwen3 Coder', 'Context window')).toBe(
      'Model default',
    );
    expect(originLabel(container, 'Policy Model', 'Context window')).toBe(
      'Policy',
    );

    // In User scope Claude's window has no override and inherits the model.
    clickUserTab(container);
    expect(originLabel(container, 'Claude Sonnet', 'Context window')).toBe(
      'Model default',
    );
  });

  it('lets a click on the active Model category through while a draft is dirty', () => {
    const { container } = renderModels();

    editWindow(container, 'Qwen3 Coder', '96000');
    expect(indicator(container, 'model-category')).not.toBeNull();

    clickCategory(container, 'Model');
    expect(alertDialog()).toBeNull();
    expect(windowInput(container, 'Qwen3 Coder')?.value).toBe('96000');

    // The guard is still armed for every other category.
    clickCategory(container, 'General');
    expect(alertDialog()).not.toBeNull();
  });
});
