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

function newSessionModelSetting(): DaemonSettingDescriptor {
  return {
    key: 'serve.newSessionModel',
    type: 'string',
    label: 'New session model',
    category: 'Model',
    requiresRestart: false,
    writableScopes: ['workspace'],
    default: '',
    options: [
      { value: '', label: 'Agent default' },
      { value: 'gpt-4o(openai)', label: 'GPT-4o' },
    ],
    values: { effective: '', workspace: '' },
  };
}

function subSessionModelSetting(): DaemonSettingDescriptor {
  return {
    key: 'serve.subSessionModel',
    type: 'string',
    label: 'Sub-session model',
    category: 'Model',
    requiresRestart: false,
    writableScopes: ['workspace'],
    default: '',
    options: [
      { value: '', label: 'Agent default' },
      { value: 'inherit', label: 'Parent’s current model' },
    ],
    values: { effective: '', workspace: '' },
  };
}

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

function findAdvancedTrigger(
  container: HTMLElement,
): HTMLButtonElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      '[data-slot="collapsible-trigger"]',
    ),
  ).find((button) => button.textContent?.trim() === 'Advanced settings');
}

describe('SettingsMessage Model category session defaults promotion', () => {
  it('shows New session model and Sub-session model by default in Session defaults above Auxiliary models while keeping low-frequency rows in Advanced settings', () => {
    const settings: DaemonSettingDescriptor[] = [
      newSessionModelSetting(),
      subSessionModelSetting(),
      subDialogSetting(),
      advancedModelSetting('modelFallbacks', 'Model Fallbacks'),
      advancedModelSetting('visionBridgeTimeoutMs', 'Vision Bridge Timeout', {
        type: 'integer',
        default: 30000,
        values: { effective: 30000 },
      }),
      advancedModelSetting('model.reasoningEffort', 'Reasoning Effort'),
      advancedModelSetting('advisorMaxUses', 'Advisor Session Call Limit', {
        type: 'integer',
        scopePolicy: 'user-only',
        default: 3,
        values: { effective: 3, user: 3 },
      }),
    ];
    const container = renderPanel(makeState(settings, vi.fn()), {
      modelManagementSectionProps: makeModelManagement(),
      initialCategory: 'Model',
      initialScope: 'workspace',
    });

    const text = container.textContent ?? '';
    expect(text).toContain('Session defaults');
    expect(text).toContain('New session model');
    expect(text).toContain('Sub-session model');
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

  it('omits Session defaults in User scope and when workspace settings are not writable', () => {
    const settings = [
      newSessionModelSetting(),
      subSessionModelSetting(),
      subDialogSetting(),
      advancedModelSetting('advisorMaxUses', 'Advisor Session Call Limit', {
        type: 'integer',
        scopePolicy: 'user-only',
        default: 3,
        values: { effective: 3, user: 3 },
      }),
    ];

    const userContainer = renderPanel(makeState(settings, vi.fn()), {
      modelManagementSectionProps: makeModelManagement(),
      initialCategory: 'Model',
      initialScope: 'user',
    });
    expect(userContainer.textContent).not.toContain('Session defaults');
    expect(userContainer.textContent).not.toContain('New session model');
    expect(userContainer.textContent).not.toContain('Sub-session model');
    expect(userContainer.textContent).toContain('Auxiliary models');
    // Advisor call limit stays collapsed in Advanced settings in User scope.
    expect(userContainer.textContent).not.toContain(
      'Advisor Session Call Limit',
    );
    act(() => findAdvancedTrigger(userContainer)!.click());
    expect(userContainer.textContent).toContain('Advisor Session Call Limit');

    const readOnlyContainer = renderPanel(makeState(settings, vi.fn()), {
      modelManagementSectionProps: makeModelManagement(),
      initialCategory: 'Model',
      initialScope: 'workspace',
      workspaceSettingsWritable: false,
    });
    expect(readOnlyContainer.textContent).not.toContain('Session defaults');
    expect(readOnlyContainer.textContent).not.toContain('New session model');
  });

  it('handles workspace scope when all auxiliary models are excluded while Session defaults and Advanced settings remain', () => {
    const settings = [
      newSessionModelSetting(),
      subDialogSetting(),
      advancedModelSetting('modelFallbacks', 'Model Fallbacks'),
    ];
    const container = renderPanel(makeState(settings, vi.fn()), {
      modelManagementSectionProps: makeModelManagement(),
      initialCategory: 'Model',
      initialScope: 'workspace',
      presentation: { excludeItems: ['setting:fast-model'] },
    });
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

    const container = renderPanel(makeState(settings, vi.fn()), {
      modelManagementSectionProps: modelProps,
      initialCategory: 'Model',
      initialScope: 'workspace',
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
    const modelProps = makeModelManagement();
    const container = renderPanel(makeState(settings, vi.fn()), {
      modelManagementSectionProps: modelProps,
      initialCategory: 'Model',
      initialScope: 'workspace',
    });
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).not.toBeNull();

    const { root } = mounted[0]!;
    // Simulate switching Settings workspace selector to a secondary workspace whose
    // settings are briefly loading with an empty descriptor list (showInitialLoading = true).
    act(() => {
      root.render(
        settingsPanel(
          { ...makeState([], vi.fn()), loading: true },
          {
            modelManagementSectionProps: modelProps,
            initialCategory: 'Model',
            initialScope: 'workspace',
          },
        ),
      );
    });
    act(() => {
      root.render(
        settingsPanel(makeState(settings, vi.fn()), {
          modelManagementSectionProps: modelProps,
          initialCategory: 'Model',
          initialScope: 'workspace',
        }),
      );
    });

    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Session defaults');
  });
});
