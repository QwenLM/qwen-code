// @vitest-environment jsdom
/**
 * Focused DOM coverage for Slice S6 SettingsMessage Model category refinements:
 * - promotes serve.newSessionModel & serve.subSessionModel out of collapsed
 *   "Advanced settings" into a visible "Session defaults" card in workspace scope
 * - hides the Session defaults card in user scope or non-writable workspaces
 * - keeps low-frequency model settings collapsed under "Advanced settings"
 * - forwards settingsState.settings into ModelManagementSection for delete impact preview
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  cleanupMounted,
  makeModelManagement,
  makeState,
  mounted,
  renderPanel,
  settingsPanel,
  subDialogSetting,
} from '../../test/settingsMessageHarness';

afterEach(() => {
  cleanupMounted();
  vi.restoreAllMocks();
});

function sessionModelSetting(
  key: string,
  label: string,
  extraOption: { value: string; label: string },
  writableScopes: ReadonlyArray<'workspace' | 'user'> = ['workspace', 'user'],
): DaemonSettingDescriptor {
  return {
    key,
    type: 'enum',
    label,
    category: 'Model',
    requiresRestart: false,
    writableScopes,
    default: 'default',
    options: [{ value: 'default', label: 'Agent default' }, extraOption],
    values: { effective: 'default', workspace: 'default' },
  };
}

const newSessionModelSetting = (
  writableScopes: ReadonlyArray<'workspace' | 'user'> = ['workspace', 'user'],
) =>
  sessionModelSetting(
    'serve.newSessionModel',
    'New session model',
    {
      value: 'gpt-4o(openai)',
      label: 'GPT-4o',
    },
    writableScopes,
  );

const subSessionModelSetting = (
  writableScopes: ReadonlyArray<'workspace' | 'user'> = ['workspace', 'user'],
) =>
  sessionModelSetting(
    'serve.subSessionModel',
    'Sub-session model',
    {
      value: 'inherit',
      label: 'Parent’s current model',
    },
    writableScopes,
  );

const newSessionEffortSetting = () =>
  sessionModelSetting(
    'serve.newSessionEffort',
    'New session reasoning effort',
    {
      value: 'balanced',
      label: 'Balanced',
    },
  );

const subSessionEffortSetting = () =>
  sessionModelSetting(
    'serve.subSessionEffort',
    'Sub-session reasoning effort',
    {
      value: 'lowest',
      label: 'Lowest',
    },
  );

function advancedModelSetting(
  key: string,
  label: string,
  extra: Partial<DaemonSettingDescriptor> = {},
): DaemonSettingDescriptor {
  return {
    key,
    type: 'string',
    label,
    category: 'Model',
    requiresRestart: false,
    default: '',
    values: { effective: '' },
    ...extra,
  };
}

const advisorLimitSetting = () =>
  advancedModelSetting('advisorMaxUses', 'Advisor Session Call Limit', {
    type: 'integer',
    scopePolicy: 'user-only',
    default: 3,
    values: { effective: 3, user: 3 },
  });

function findAdvancedTrigger(container: HTMLElement) {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      '[data-slot="collapsible-trigger"]',
    ),
  ).find((button) => button.textContent?.trim() === 'Advanced settings');
}

type PanelOptions = NonNullable<Parameters<typeof renderPanel>[1]>;

function renderModelPanel(
  settings: DaemonSettingDescriptor[],
  overrides: PanelOptions = {},
) {
  return renderPanel(makeState(settings, vi.fn()), {
    modelManagementSectionProps: makeModelManagement(),
    initialCategory: 'Model',
    initialScope: 'workspace',
    ...overrides,
  });
}

describe('SettingsMessage Model category session defaults promotion', () => {
  it('shows all 4 session model and effort policies by default in Session defaults above Auxiliary models while keeping low-frequency rows in Advanced settings', () => {
    const settings: DaemonSettingDescriptor[] = [
      newSessionModelSetting(),
      subSessionModelSetting(),
      newSessionEffortSetting(),
      subSessionEffortSetting(),
      subDialogSetting(),
      advancedModelSetting('modelFallbacks', 'Model Fallbacks'),
      advancedModelSetting('visionBridgeTimeoutMs', 'Vision Bridge Timeout', {
        type: 'integer',
        default: 30000,
        values: { effective: 30000 },
      }),
      advancedModelSetting('model.reasoningEffort', 'Reasoning Effort'),
      advisorLimitSetting(),
    ];
    const container = renderModelPanel(settings);

    const text = container.textContent ?? '';
    expect(text).toContain('Session defaults');
    expect(text).toContain('New session model');
    expect(text).toContain('Sub-session model');
    expect(text).toContain('New session reasoning effort');
    expect(text).toContain('Sub-session reasoning effort');
    expect(text).toContain('Auxiliary models');
    expect(text).toContain('Fast Model');
    // Session defaults appears before Auxiliary models.
    expect(text.indexOf('Session defaults')).toBeLessThan(
      text.indexOf('Auxiliary models'),
    );

    // Low-frequency settings stay collapsed inside Advanced settings until expanded.
    expect(text).not.toContain('Model Fallbacks');
    expect(text).not.toContain('Vision Bridge Timeout');
    expect(text).not.toContain('Default reasoning effort');
    const advanced = findAdvancedTrigger(container);
    expect(advanced).toBeDefined();
    act(() => advanced!.click());
    expect(container.textContent).toContain('Model Fallbacks');
    expect(container.textContent).toContain('Vision Bridge Timeout');
    expect(container.textContent).toContain('Default reasoning effort');
  });

  it('shows Session defaults in User scope (even when workspace is read-only) and hides it for legacy workspace-only descriptors', () => {
    const settings = [
      newSessionModelSetting(),
      subSessionModelSetting(),
      newSessionEffortSetting(),
      subSessionEffortSetting(),
      subDialogSetting(),
      advisorLimitSetting(),
    ];

    const userContainer = renderModelPanel(settings, {
      initialScope: 'user',
      workspaceSettingsWritable: false,
    });
    const userText = userContainer.textContent ?? '';
    expect(userText).toContain('Session defaults');
    expect(userText).toContain('New session model');
    expect(userText).toContain('Sub-session model');
    expect(userText).toContain('New session reasoning effort');
    expect(userText).toContain('Sub-session reasoning effort');
    expect(userText).toContain('Auxiliary models');
    // Advisor call limit stays collapsed in Advanced settings in User scope.
    expect(userText).not.toContain('Advisor Session Call Limit');
    act(() => findAdvancedTrigger(userContainer)!.click());
    expect(userContainer.textContent).toContain('Advisor Session Call Limit');

    // When workspace is not writable, the panel lands on User scope; legacy
    // workspace-only descriptors stay hidden in both cases.
    const legacySettings = [
      newSessionModelSetting(['workspace']),
      subSessionModelSetting(['workspace']),
      subDialogSetting(),
    ];
    const readOnlyLegacyContainer = renderModelPanel(legacySettings, {
      workspaceSettingsWritable: false,
    });
    expect(readOnlyLegacyContainer.textContent).not.toContain(
      'Session defaults',
    );
    expect(readOnlyLegacyContainer.textContent).not.toContain(
      'New session model',
    );

    const legacyUserContainer = renderModelPanel(legacySettings, {
      initialScope: 'user',
    });
    expect(legacyUserContainer.textContent).not.toContain('Session defaults');
    expect(legacyUserContainer.textContent).not.toContain('New session model');
  });

  it('handles workspace scope when all auxiliary models are excluded while Session defaults and Advanced settings remain', () => {
    const container = renderModelPanel(
      [
        newSessionModelSetting(),
        subDialogSetting(),
        advancedModelSetting('modelFallbacks', 'Model Fallbacks'),
      ],
      { presentation: { excludeItems: ['setting:fast-model'] } },
    );
    expect(container.textContent).toContain('Session defaults');
    expect(container.textContent).toContain('New session model');
    expect(container.textContent).not.toContain('Auxiliary models');
    expect(container.textContent).not.toContain('Model Fallbacks');
    act(() => findAdvancedTrigger(container)!.click());
    expect(container.textContent).toContain('Model Fallbacks');
  });

  it('forwards settingsState.settings into ModelManagementSection for delete impact preview', () => {
    const settings: DaemonSettingDescriptor[] = [
      {
        ...subDialogSetting(),
        values: { effective: 'openai:gpt-4o', user: 'openai:gpt-4o' },
      },
    ];
    const modelProps = {
      ...makeModelManagement(),
      configurations: [
        {
          key: 'cfg-gpt4o',
          authType: 'openai',
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          scope: 'user' as const,
          purpose: 'chat' as const,
        },
      ],
    };
    modelProps.providers[0]!.models[0]!.configurationKey = 'cfg-gpt4o';

    const container = renderModelPanel(settings, {
      modelManagementSectionProps: modelProps,
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Model actions · GPT-4o"]',
    )!;
    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const deleteItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((candidate) => candidate.textContent?.trim() === 'Delete')!;
    act(() => {
      deleteItem.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    const impact = document.querySelector('[data-testid="delete-impact"]');
    expect(impact?.textContent).toContain('~/.qwen/settings.json');
    expect(impact?.textContent).toContain('Fast Model · User');
  });

  it('keeps the selected Model category across a secondary workspace initial loading transition', () => {
    const settings = [newSessionModelSetting(), subDialogSetting()];
    const options: PanelOptions = {
      modelManagementSectionProps: makeModelManagement(),
      initialCategory: 'Model',
      initialScope: 'workspace',
    };
    const container = renderModelPanel(settings, options);
    const section = () =>
      container.querySelector('[data-testid="model-management"]');
    expect(section()).not.toBeNull();

    const { root } = mounted[0]!;
    // A secondary workspace's first read has no status yet, so
    // showInitialLoading (loading && !status) is true and Model is not built.
    act(() => {
      root.render(
        settingsPanel(
          { ...makeState([], vi.fn()), status: undefined, loading: true },
          options,
        ),
      );
    });
    expect(section()).toBeNull();
    expect(
      Array.from(container.querySelectorAll('nav button')).some((button) =>
        button.textContent?.includes('Model'),
      ),
    ).toBe(false);
    act(() => {
      root.render(settingsPanel(makeState(settings, vi.fn()), options));
    });

    expect(section()).not.toBeNull();
    expect(container.textContent).toContain('Session defaults');
  });
});
