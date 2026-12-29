/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { render, cleanup, act, waitFor } from '@testing-library/react';
import process from 'node:process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ModelDialog, encodeAuxModelSelector } from './ModelDialog.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { DescriptiveRadioButtonSelect } from './shared/DescriptiveRadioButtonSelect.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { DEFAULT_QWEN_MODEL } from '@qwen-code/qwen-code-core/utils/default-qwen-model.js';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { getFilteredQwenModels } from '../models/availableModels.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';

const account = vi.hoisted(() => ({
  signedIn: true,
  listeners: new Set<() => void>(),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => account.signedIn;
    onChange = (listener: () => void) => {
      account.listeners.add(listener);
      return () => account.listeners.delete(listener);
    };
  },
}));

vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));
const mockedUseKeypress = vi.mocked(useKeypress);

vi.mock('./shared/DescriptiveRadioButtonSelect.js', () => ({
  DescriptiveRadioButtonSelect: vi.fn(() => null),
}));

// Helper to create getAvailableModelsForAuthType mock
const createMockGetAvailableModelsForAuthType = () =>
  vi.fn((t: AuthType) => {
    if (t === AuthType.QWEN_OAUTH) {
      return getFilteredQwenModels().map((m) => ({
        id: m.id,
        label: m.label,
        authType: AuthType.QWEN_OAUTH,
      }));
    }
    return [];
  });
const mockedSelect = vi.mocked(DescriptiveRadioButtonSelect);

const renderComponent = (
  props: Partial<React.ComponentProps<typeof ModelDialog>> = {},
  contextValue: Partial<Config> | undefined = undefined,
  settingsValue: Partial<LoadedSettings> | undefined = undefined,
) => {
  const defaultProps = {
    onClose: vi.fn(),
  };
  const combinedProps = { ...defaultProps, ...props };

  const mockSettings = {
    merged: {},
    isTrusted: true,
    user: { settings: {}, originalSettings: {} },
    workspace: { settings: {}, originalSettings: {} },
    forScope: (scope: SettingScope) => {
      const file =
        scope === SettingScope.User
          ? mockSettings.user
          : scope === SettingScope.Workspace
            ? mockSettings.workspace
            : { settings: {}, originalSettings: {} };
      return {
        ...file,
        originalSettings: file.originalSettings ?? file.settings,
      };
    },
    recomputeMerged: vi.fn(),
    setValue: vi.fn(),
    ...(settingsValue ?? {}),
  } as unknown as LoadedSettings;

  const recordSlashCommand = vi.fn();

  const mockConfig = {
    refreshSubscriptionModels: vi.fn().mockResolvedValue({ cached: false }),
    refreshSubscriptionScenes: vi.fn().mockResolvedValue({ cached: false }),
    // --- Functions used by ModelDialog ---
    getModel: vi.fn(() => DEFAULT_QWEN_MODEL),
    setModel: vi.fn().mockResolvedValue(undefined),
    switchModel: vi.fn().mockResolvedValue(undefined),
    getAuthType: vi.fn(() => 'qwen-oauth'),
    getAllConfiguredModels: vi.fn(() =>
      getFilteredQwenModels().map((m) => ({
        id: m.id,
        label: m.label,
        description: m.description || '',
        authType: AuthType.QWEN_OAUTH,
      })),
    ),
    getModelsConfig: vi.fn(() => ({
      getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
    })),
    getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
    getAdvisorModel: vi.fn(() => undefined),
    setAdvisorModel: vi.fn().mockResolvedValue(undefined),
    getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),

    // --- Functions used by ClearcutLogger ---
    getUsageStatisticsEnabled: vi.fn(() => true),
    getSessionId: vi.fn(() => 'mock-session-id'),
    getDebugMode: vi.fn(() => false),
    getContentGeneratorConfig: vi.fn(() => ({
      authType: AuthType.QWEN_OAUTH,
      model: DEFAULT_QWEN_MODEL,
    })),
    getUseModelRouter: vi.fn(() => false),
    getProxy: vi.fn(() => undefined),

    // --- Spread test-specific overrides ---
    ...(contextValue ?? {}),
  } as unknown as Config;

  // ModelDialog only reads historyManager off the UI state; mock just that so
  // selection notices (e.g. the non-image-capable vision warning) are assertable.
  const mockHistoryManager = {
    addItem: vi.fn(),
  } as unknown as UIState['historyManager'];

  const renderResult = render(
    <SettingsContext.Provider value={mockSettings}>
      <ConfigContext.Provider value={mockConfig}>
        <UIStateContext.Provider
          value={{ historyManager: mockHistoryManager } as unknown as UIState}
        >
          <ModelDialog {...combinedProps} />
        </UIStateContext.Provider>
      </ConfigContext.Provider>
    </SettingsContext.Provider>,
  );

  return {
    ...renderResult,
    props: combinedProps,
    mockConfig,
    mockSettings,
    mockHistoryManager,
    recordSlashCommand,
  };
};

describe('<ModelDialog />', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    account.signedIn = true;
    account.listeners.clear();
    // Ensure env-based fallback models don't leak into this suite from the developer environment.
    delete process.env['OPENAI_MODEL'];
    delete process.env['ANTHROPIC_MODEL'];
  });

  afterEach(() => {
    cleanup();
  });

  it.each(['org/jk2', 'NDIG', 'OPENAI'])(
    'filters by %s and resets on Esc',
    (query) => {
      const models = [
        { id: 'alpha', label: 'First', authType: AuthType.USE_ANTHROPIC },
        { id: 'org/jk2', label: 'Indigo', authType: AuthType.USE_OPENAI },
      ];
      const config = {
        getAuthType: () => AuthType.USE_OPENAI,
        getAllConfiguredModels: () => models,
      };
      const { props } = renderComponent({}, config);
      const key = { ctrl: false, meta: false, shift: false, paste: false };
      const press = (name: string, sequence = name) =>
        act(() => {
          const handle = mockedUseKeypress.mock.calls.at(-1)![0];
          handle({ name, sequence, ...key });
        });
      const list = () => mockedSelect.mock.calls.at(-1)![0];
      for (const char of '/' + query) press(char);
      expect(list().items).toHaveLength(1);
      expect(list().items[0].value).toBe('openai::org/jk2');
      press('x');
      expect(list().items).toHaveLength(0);
      press('escape', '');
      expect(list().items).toHaveLength(2);
      expect(props.onClose).not.toHaveBeenCalled();
    },
  );

  it('renders the title', () => {
    const { getByText } = renderComponent();
    expect(getByText('Select Model')).toBeDefined();
  });

  it.each([
    [{}, 'refreshSubscriptionModels'],
    [{ isImageModelMode: true }, 'refreshSubscriptionScenes'],
    [{ isVoiceModelMode: true }, 'refreshSubscriptionScenes'],
  ] as const)(
    'refreshes the catalog on every picker opening: %j',
    async (props, method) => {
      const refresh = vi.fn().mockResolvedValue({ cached: false });
      const overrides = { [method]: refresh };
      const first = renderComponent(props, overrides);
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(first.queryByText('Loading models from provider…')).toBeNull(),
      );
      first.unmount();
      const second = renderComponent(props, overrides);
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(second.queryByText('Loading models from provider…')).toBeNull(),
      );
    },
  );

  it('keeps the existing list interactive without loading during the first directory request', async () => {
    let finish!: (value: { models: string[]; cached: boolean }) => void;
    const refresh = vi.fn(
      () =>
        new Promise<{ models: string[]; cached: boolean }>((resolve) => {
          finish = resolve;
        }),
    );
    const dialog = renderComponent(
      {},
      {
        refreshSubscriptionModels: refresh,
      },
    );
    expect(dialog.queryByText('Loading models from provider…')).toBeNull();
    expect(mockedSelect).toHaveBeenCalled();
    expect(mockedSelect.mock.calls.at(-1)![0].isFocused).toBe(true);
    await act(async () => finish({ models: [], cached: false }));
    expect(dialog.queryByText('Loading models from provider…')).toBeNull();
    expect(mockedSelect).toHaveBeenCalled();
  });

  it.each(['unchanged', 'changed', 'removed-highlight'] as const)(
    'keeps a cached directory interactive and reconciles the highlighted route during refresh (%s)',
    async (scenario) => {
      const changed = scenario !== 'unchanged';
      const api = {
        id: 'api',
        label: 'API',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://api.example/v1',
      };
      const subscription = {
        id: 'cached',
        label: 'Cached',
        authType: AuthType.QWEN_SUBSCRIPTION,
        baseUrl: 'https://subscription.example/v1',
      };
      let models = [subscription, api];
      let finish!: (value: { models: string[]; cached: boolean }) => void;
      const refresh = vi.fn(
        () =>
          new Promise<{ models: string[]; cached: boolean }>((resolve) => {
            finish = resolve;
          }),
      );
      const dialog = renderComponent(
        {},
        {
          getAllConfiguredModels: () => models,
          getSubscriptionModelIds: () =>
            models
              .filter((model) => model.authType === AuthType.QWEN_SUBSCRIPTION)
              .map(({ id }) => id),
          getAuthType: () => AuthType.USE_OPENAI,
          getModel: () => 'api',
          getModelsConfig: vi.fn().mockReturnValue({
            getGenerationConfig: () => ({ baseUrl: api.baseUrl }),
          }),
          refreshSubscriptionModels: refresh,
        },
      );
      const current = () => mockedSelect.mock.calls.at(-1)![0];
      expect(dialog.queryByText('Loading models from provider…')).toBeNull();
      expect(current().isFocused).toBe(true);
      const before = current().items.map(({ value }) => value);
      const apiValue = before.find((value) =>
        String(value).startsWith('openai:'),
      )!;
      const highlighted =
        scenario === 'removed-highlight' ? before[0]! : apiValue;
      act(() => current().onHighlight?.(highlighted));
      if (changed) models = [{ ...subscription, id: 'new', label: 'New' }, api];
      await act(async () =>
        finish({
          models: models
            .filter((model) => model.authType === AuthType.QWEN_SUBSCRIPTION)
            .map(({ id }) => id),
          cached: false,
        }),
      );
      expect(dialog.queryByText('Loading models from provider…')).toBeNull();
      expect(current().isFocused).toBe(true);
      expect(current().items[current().initialIndex!]?.value).toBe(
        scenario === 'removed-highlight' ? apiValue : highlighted,
      );
      expect(dialog.getByText(/Base URL/)).toBeDefined();
      if (changed) {
        expect(current().items.map(({ value }) => value)).not.toContain(
          before[0],
        );
        expect(
          current().items.some(({ value }) => String(value).includes(':new')),
        ).toBe(true);
      } else expect(current().items.map(({ value }) => value)).toEqual(before);
      expect(dialog.mockSettings.setValue).not.toHaveBeenCalled();
      expect(dialog.mockConfig.switchModel).not.toHaveBeenCalled();
    },
  );

  it('hides subscription entries on external logout without changing the selected model and restores them after login', () => {
    const { mockConfig, mockSettings, props } = renderComponent(
      {},
      {
        getModel: () => 'qwen3.8-max',
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        getAllConfiguredModels: () => [
          {
            id: 'qwen3.8-max',
            label: 'Subscription',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'qwen3.8-max',
            label: 'API key model',
            authType: AuthType.USE_OPENAI,
          },
        ],
      },
    );
    const values = () =>
      mockedSelect.mock.calls.at(-1)![0].items.map(({ value }) => value);
    expect(values()).toContain(`${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-max`);
    act(() => {
      account.signedIn = false;
      account.listeners.forEach((listener) => listener());
    });
    expect(values()).not.toContain(
      `${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-max`,
    );
    expect(values()).toContain(`${AuthType.USE_OPENAI}::qwen3.8-max`);
    expect(mockConfig.getModel()).toBe('qwen3.8-max');
    expect(mockConfig.getAuthType()).toBe(AuthType.QWEN_SUBSCRIPTION);
    expect(mockConfig.switchModel).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    act(() => {
      account.signedIn = true;
      account.listeners.forEach((listener) => listener());
    });
    expect(values()).toContain(`${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-max`);
  });

  it('confirms subscription model selection without exposing API configuration', async () => {
    const model = 'qwen3.8-max';
    const baseUrl = 'https://api.qwen.ai/compatible-mode/v1';
    const { mockConfig, mockHistoryManager, recordSlashCommand, props } =
      renderComponent(
        {},
        {
          getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
          getModel: () => model,
          getAllConfiguredModels: () => [
            {
              id: model,
              label: model,
              authType: AuthType.QWEN_SUBSCRIPTION,
              baseUrl,
            },
          ],
          getContentGeneratorConfig: () => ({
            authType: AuthType.QWEN_SUBSCRIPTION,
            model,
            baseUrl,
            apiKey: 'qwen-subscription-placeholder',
          }),
        },
      );
    const select = mockedSelect.mock.calls.at(-1)![0];
    const option = select.items.find(
      (item) =>
        typeof item.value === 'string' &&
        item.value.startsWith(`${AuthType.QWEN_SUBSCRIPTION}::`),
    );
    expect(option).toBeDefined();
    await act(async () => {
      await select.onSelect(option!.value);
    });
    expect(mockConfig.switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_SUBSCRIPTION,
      model,
      { baseUrl, initializeIfNeeded: true },
    );
    const feedback = vi
      .mocked(mockHistoryManager.addItem)
      .mock.calls.at(-1)![0];
    expect.soft(feedback).toEqual({ type: 'info', text: 'Model: qwen3.8-max' });
    expect
      .soft(JSON.stringify(feedback))
      .not.toMatch(/authType|Base URL|API key|compatible-mode|placeholder/);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [{ type: 'info', text: 'Model: qwen3.8-max' }],
    });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('passes all model options to DescriptiveRadioButtonSelect', () => {
    renderComponent();
    expect(mockedSelect).toHaveBeenCalledTimes(1);

    const props = mockedSelect.mock.calls[0][0];
    expect(props.items).toHaveLength(getFilteredQwenModels().length);
    // coder-model is the only model and it has vision capability
    expect(props.items[0].value).toBe(
      `${AuthType.QWEN_OAUTH}::${DEFAULT_QWEN_MODEL}`,
    );
    expect(props.showNumbers).toBe(true);
  });

  it('shows subscription models in gateway order ahead of other providers', () => {
    renderComponent(
      {},
      {
        getAuthType: () => AuthType.USE_OPENAI,
        getModel: () => 'api',
        getAllConfiguredModels: () => [
          {
            id: 'runtime',
            label: 'Runtime',
            authType: AuthType.USE_OPENAI,
            isRuntimeModel: true,
            runtimeSnapshotId: '$runtime|openai|runtime',
          },
          { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
          {
            id: 'qwen4',
            label: 'Qwen4',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'qwen3.8-flash',
            label: 'Flash',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'qwen3.8-max',
            label: 'Max',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
        ],
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    expect(select.items.map(({ value }) => value)).toEqual([
      'qwen-subscription::qwen4',
      'qwen-subscription::qwen3.8-flash',
      'qwen-subscription::qwen3.8-max',
      '$runtime|openai|runtime',
      'openai::api',
    ]);
    expect(select.items[select.initialIndex!]?.value).toBe('openai::api');
  });

  it('can turn Advisor off when no models are available', async () => {
    const { mockSettings, mockConfig, props } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: () => AuthType.USE_OPENAI,
        getAdvisorModel: () => 'unavailable-advisor',
        getAllConfiguredModels: () => [],
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    expect(select.items.map(({ value }) => value)).toEqual(['$advisor-off']);
    await act(async () => {
      await select.onSelect('$advisor-off');
    });
    expect(mockConfig.setAdvisorModel).toHaveBeenCalledWith(undefined);
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      '',
    );
    expect(mockConfig.switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalled();
  });

  it('persists and highlights the selected Advisor registry endpoint', async () => {
    const endpoint = 'https://advisor.example/v1';
    const selector = `openai:advisor\0${endpoint}`;
    const { mockSettings, mockConfig } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: () => AuthType.USE_OPENAI,
        getAdvisorModel: () => selector,
        getAllConfiguredModels: () => [
          {
            id: 'advisor',
            label: 'Default endpoint',
            authType: AuthType.USE_OPENAI,
            baseUrl: endpoint,
          },
          {
            id: 'advisor',
            label: 'Explicit endpoint',
            authType: AuthType.USE_OPENAI,
            baseUrl: endpoint,
            registryBaseUrl: endpoint,
          },
        ],
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    const selectedKey = `openai::advisor\0${endpoint}`;
    expect(select.items.map(({ value }) => value)).toEqual([
      '$advisor-off',
      'openai::advisor',
      selectedKey,
    ]);
    expect(select.initialIndex).toBe(2);
    await act(async () => {
      await select.onSelect(selectedKey);
    });
    expect(mockConfig.setAdvisorModel).toHaveBeenCalledWith(selector);
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      selector,
    );
  });

  it('lists Off and persists an Advisor model without switching the executor', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(undefined);
    const switchModel = vi.fn();
    const { mockSettings, props } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'executor-model'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'advisor-model',
            label: 'Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'vision-only',
            label: 'Vision Only',
            authType: AuthType.USE_OPENAI,
            visionOnly: true,
          },
        ]),
        setAdvisorModel,
        switchModel,
      },
      { merged: {} },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::advisor-model`,
    ]);
    await select.onSelect(`${AuthType.USE_OPENAI}::advisor-model`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      `${AuthType.USE_OPENAI}:advisor-model\0`,
    );
    expect(setAdvisorModel).toHaveBeenCalledWith(
      `${AuthType.USE_OPENAI}:advisor-model\0`,
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalled();
  });

  it('does not persist an Advisor model when the tool is disabled', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(false);
    const { mockSettings, props } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'executor-model'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'advisor-model',
            label: 'Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        setAdvisorModel,
      },
      { merged: {} },
    );
    const select = mockedSelect.mock.calls[0][0];

    await select.onSelect(`${AuthType.USE_OPENAI}::advisor-model`);

    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('refuses a runtime Advisor model the managed allowlist dropped (R5-3)', async () => {
    // The registry dropped the endpoint, but a runtime snapshot of the same
    // id is listed: selecting it must be refused, not dialed (issue #12805).
    const setAdvisorModel = vi.fn().mockResolvedValue(undefined);
    const { mockSettings, props, getByText } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        // The session dials the dropped model right now: its runtime
        // snapshot is the active one the picker lists.
        getModel: vi.fn(() => 'dropped-model'),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'dropped-model',
        })),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'dropped-model',
            label: 'Dropped Model',
            authType: AuthType.USE_OPENAI,
            isRuntimeModel: true,
            runtimeSnapshotId: '$runtime|openai|dropped-model',
          },
        ]),
        getAllowlistDroppedModels: vi.fn(() => [
          {
            id: 'dropped-model',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://off-list.example/v1',
          },
        ]),
        setAdvisorModel,
      },
      { merged: {} },
    );
    const select = mockedSelect.mock.calls[0][0];
    // The dropped model's runtime row must be LISTED first: otherwise the
    // refusal below could be the generic unknown-row branch, not the gate.
    expect(select.items.map((item) => item.value)).toContain(
      '$runtime|openai|dropped-model',
    );

    await act(async () => {
      await select.onSelect('$runtime|openai|dropped-model');
    });

    expect(setAdvisorModel).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(getByText('✕ Selected Advisor model is unavailable.')).toBeDefined();
  });

  it('does not default to Off when the configured Advisor model is unavailable', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(undefined);
    const { mockSettings } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'stale-advisor-model'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'available-advisor-model',
            label: 'Available Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        setAdvisorModel,
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.initialIndex).toBe(1);
    await select.onSelect(select.items[1]!.value);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      `${AuthType.USE_OPENAI}:available-advisor-model\0`,
    );
    expect(setAdvisorModel).toHaveBeenCalledWith(
      `${AuthType.USE_OPENAI}:available-advisor-model\0`,
    );
  });

  it('shows and selects the fast-only model configured as Advisor fast', () => {
    renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'fast'),
        getFastModel: vi.fn(() => `${AuthType.USE_OPENAI}:fast-advisor-model`),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'fast-advisor-model',
            label: 'Fast Advisor Model',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::fast-advisor-model`,
    ]);
    expect(select.initialIndex).toBe(1);
  });

  it('shows the active runtime model in Advisor mode', () => {
    renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'runtime-advisor'),
        getModel: vi.fn(() => 'runtime-advisor'),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'runtime-advisor',
        })),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'runtime-advisor',
            label: 'Runtime Advisor',
            authType: AuthType.USE_OPENAI,
            isRuntimeModel: true,
            runtimeSnapshotId: '$runtime|openai|runtime-advisor',
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      '$runtime|openai|runtime-advisor',
    ]);
    expect(select.initialIndex).toBe(1);
  });

  it('keeps the persisted fast-only Advisor model listed and highlighted', () => {
    renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(
          () => `${AuthType.USE_OPENAI}:fast-advisor-model`,
        ),
        getFastModel: vi.fn(() => `${AuthType.USE_OPENAI}:fast-advisor-model`),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'fast-advisor-model',
            label: 'Fast Advisor Model',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
          {
            id: 'regular-advisor-model',
            label: 'Regular Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::fast-advisor-model`,
      `${AuthType.USE_OPENAI}::regular-advisor-model`,
    ]);
    expect(select.initialIndex).toBe(1);
  });

  it('does not list or persist other fast-only models in Advisor mode', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(undefined);
    const { mockSettings } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'fast'),
        getFastModel: vi.fn(() => `${AuthType.USE_OPENAI}:fast-flash`),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'fast-flash',
            label: 'Fast Flash',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
          {
            id: 'fast-mini',
            label: 'Fast Mini',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
          {
            id: 'regular-advisor-model',
            label: 'Regular Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        setAdvisorModel,
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::fast-flash`,
      `${AuthType.USE_OPENAI}::regular-advisor-model`,
    ]);

    await select.onSelect(`${AuthType.USE_OPENAI}::fast-mini`);

    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(setAdvisorModel).not.toHaveBeenCalled();
  });

  it('caps visible model options to the available dialog height', () => {
    renderComponent(
      { availableTerminalHeight: 20 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.items).toHaveLength(12);
    expect(props.maxItemsToShow).toBe(6);
    // The picker deliberately leaves the ▲/▼ scroll indicators off: they are
    // two always-rendered chrome rows better spent on two more entries.
    expect(props.showScrollArrows).toBeUndefined();
  });

  it('floors visible model options to 1 when the terminal is very short', () => {
    renderComponent(
      { availableTerminalHeight: 5 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(1);
  });

  it('PR17541 R1-7 keeps model details at the standard terminal dialog budget', () => {
    const { queryByText } = renderComponent(
      { availableTerminalHeight: 19 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'model-1',
            label: 'Model 1',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://example.test/v1',
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls.at(-1)![0];
    act(() => select.onHighlight?.(select.items[0].value));
    expect(queryByText(/Base URL/)).not.toBeNull();
  });

  it('keeps model selection and shortcuts while omitting details on short screens', () => {
    const { queryByText, getByText } = renderComponent(
      { availableTerminalHeight: 11 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'model-1',
            label: 'Model 1',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://example.test/v1',
          },
        ]),
      },
    );
    expect(getByText('Select Model')).toBeDefined();
    expect(
      getByText('Enter to select, ↑↓ to navigate, Esc to close'),
    ).toBeDefined();
    expect(queryByText(/Base URL/)).toBeNull();
    expect(mockedSelect.mock.calls[0][0].maxItemsToShow).toBe(5);
  });

  it('accounts for the taller two-row option height when descriptions are present', () => {
    renderComponent(
      { availableTerminalHeight: 20 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: `Description ${i + 1}`,
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(3);
  });

  it('falls back to the default max item count when no terminal height is given', () => {
    renderComponent(
      {},
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(10);
  });

  it('clamps visible model options to the default max when the terminal is tall', () => {
    renderComponent(
      { availableTerminalHeight: 100 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    // floor((100 - 14) / 1) = 86 rows of budget, clamped to the 10-item max.
    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(10);
  });

  it('shrinks visible model options to leave room for a displayed error message', async () => {
    const switchModel = vi.fn().mockRejectedValue(new Error('network down'));

    renderComponent(
      { availableTerminalHeight: 20 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        switchModel,
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const initialProps = mockedSelect.mock.calls[0][0];
    expect(initialProps.maxItemsToShow).toBe(6);

    await act(async () => {
      await initialProps.onSelect(initialProps.items[0].value);
    });

    const propsAfterError =
      mockedSelect.mock.calls[mockedSelect.mock.calls.length - 1][0];
    // errorMessage = "Failed to switch model to 'model-1'.\n\nnetwork down"
    // (3 lines) -> errorMessageRows = 2 + 3 = 5 ->
    // max(1, floor((20 - 14 - 5) / 1)) = 1.
    expect(propsAfterError.maxItemsToShow).toBe(1);
  });

  it('compacts a standard-height model picker when a failed switch needs error rows', async () => {
    const { getByText, queryByText } = renderComponent(
      { availableTerminalHeight: 19 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        switchModel: vi.fn().mockRejectedValue(new Error('network down')),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'model-1',
            label: 'Model 1',
            description: '',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://example.test/v1',
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls.at(-1)![0];
    act(() => select.onHighlight?.(select.items[0].value));
    expect(queryByText(/Base URL/)).not.toBeNull();
    await act(async () => select.onSelect(select.items[0].value));
    expect(getByText(/network down/)).toBeDefined();
    expect(queryByText(/Base URL/)).toBeNull();
    expect(
      getByText('Enter to select, ↑↓ to navigate, Esc to close'),
    ).toBeDefined();
  });

  it('shows every discovered subscription model in the selector', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    renderComponent(
      {},
      {
        getAuthType: vi.fn(() => AuthType.QWEN_SUBSCRIPTION),
        getModel: vi.fn(() => 'independent-alpha'),
        getAllConfiguredModels: vi.fn(() =>
          ['independent-alpha', 'independent-beta'].map((id) => ({
            id,
            label: id,
            authType: AuthType.QWEN_SUBSCRIPTION,
          })),
        ),
        switchModel,
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    expect(select.items.map((item) => item.value)).toEqual([
      'qwen-subscription::independent-alpha',
      'qwen-subscription::independent-beta',
    ]);
    await act(async () => {
      await select.onSelect('qwen-subscription::independent-beta');
    });
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_SUBSCRIPTION,
      'independent-beta',
      expect.any(Object),
    );
  });

  it('hides discontinued qwen-oauth models for other auth types', () => {
    renderComponent(
      {},
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: DEFAULT_QWEN_MODEL,
            label: DEFAULT_QWEN_MODEL,
            authType: AuthType.QWEN_OAUTH,
          },
          {
            id: 'gpt-4',
            label: 'GPT-4',
            authType: AuthType.USE_OPENAI,
          },
        ]),
      },
    );

    const items = mockedSelect.mock.calls[0][0].items;
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(`${AuthType.USE_OPENAI}::gpt-4`);
  });

  it('initializes with the model from ConfigContext', () => {
    const mockGetModel = vi.fn(() => DEFAULT_QWEN_MODEL);
    renderComponent(
      {},
      {
        getModel: mockGetModel,
        getAvailableModelsForAuthType:
          createMockGetAvailableModelsForAuthType(),
      },
    );

    expect(mockGetModel).toHaveBeenCalled();
    // Calculate expected index dynamically based on model list
    const qwenModels = getFilteredQwenModels();
    const expectedIndex = qwenModels.findIndex(
      (m) => m.id === DEFAULT_QWEN_MODEL,
    );
    expect(mockedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        initialIndex: expectedIndex,
      }),
      undefined,
    );
  });

  it('initializes with default coder model if context is not provided', () => {
    renderComponent({}, undefined);

    expect(mockedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        initialIndex: 0,
      }),
      undefined,
    );
  });

  it('initializes with default coder model if getModel returns undefined', () => {
    const mockGetModel = vi.fn(() => undefined as unknown as string);
    renderComponent(
      {},
      {
        getModel: mockGetModel,
        getAvailableModelsForAuthType:
          createMockGetAvailableModelsForAuthType(),
      },
    );

    expect(mockGetModel).toHaveBeenCalled();

    // When getModel returns undefined, preferredModel falls back to DEFAULT_QWEN_MODEL
    // which has index 0, so initialIndex should be 0
    expect(mockedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        initialIndex: 0,
      }),
      undefined,
    );
    expect(mockedSelect).toHaveBeenCalledTimes(1);
  });

  it('blocks qwen-oauth model selection with an error message (discontinued)', async () => {
    const { props, mockConfig } = renderComponent(
      {},
      {
        getAvailableModelsForAuthType: vi.fn((t: AuthType) => {
          if (t === AuthType.QWEN_OAUTH) {
            return getFilteredQwenModels().map((m) => ({
              id: m.id,
              label: m.label,
              authType: AuthType.QWEN_OAUTH,
            }));
          }
          return [];
        }),
      },
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    expect(childOnSelect).toBeDefined();

    await childOnSelect(`${AuthType.QWEN_OAUTH}::${DEFAULT_QWEN_MODEL}`);

    // qwen-oauth is discontinued — switchModel should NOT be called
    expect(mockConfig?.switchModel).not.toHaveBeenCalled();
    // Dialog should NOT close (user stays in the dialog to see the error)
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('calls config.switchModel and onClose when selecting a non-OAuth model', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const getAuthType = vi.fn(() => AuthType.USE_OPENAI);
    const getAvailableModelsForAuthType = vi.fn((t: AuthType) => {
      if (t === AuthType.USE_OPENAI) {
        return [{ id: 'gpt-4', label: 'GPT-4', authType: t }];
      }
      if (t === AuthType.QWEN_OAUTH) {
        return getFilteredQwenModels().map((m) => ({
          id: m.id,
          label: m.label,
          authType: AuthType.QWEN_OAUTH,
        }));
      }
      return [];
    });

    const { props, mockSettings } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType,
      switchModel,
      getAvailableModelsForAuthType,
      getAllConfiguredModels: vi.fn(() => [
        ...getFilteredQwenModels().map((m) => ({
          id: m.id,
          label: m.label,
          description: m.description || '',
          authType: AuthType.QWEN_OAUTH,
        })),
        {
          id: 'gpt-4',
          label: 'GPT-4',
          description: 'GPT-4 model',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    expect(childOnSelect).toBeDefined();

    // Select a non-OAuth model (USE_OPENAI)
    await childOnSelect(`${AuthType.USE_OPENAI}::gpt-4`);

    expect(switchModel).toHaveBeenCalledWith(AuthType.USE_OPENAI, 'gpt-4', {
      baseUrl: undefined,
      initializeIfNeeded: true,
    });
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      'gpt-4',
    );
    // The selected provider has no baseUrl, so the disambiguator must be
    // cleared with an empty-string tombstone (overrides any lower-scope value).
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.baseUrl',
      '',
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'security.auth.selectedType',
      AuthType.USE_OPENAI,
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('persists model.baseUrl alongside model.name when the selected provider has a baseUrl', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const { props, mockSettings } = renderComponent({}, {
      getModel: vi.fn(() => 'qwen3.7-max'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'qwen3.7-max',
          label: '[Token Plan] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://token-plan.example.com/v1',
          envKey: 'TOKEN_PLAN_KEY',
        },
        {
          id: 'qwen3.7-max',
          label: '[IdeaLab] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://idealab.example.com/v1',
          envKey: 'IDEALAB_KEY',
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'qwen3.7-max',
        baseUrl: 'https://idealab.example.com/v1',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    // Select the IdeaLab entry (second provider with the same id).
    await childOnSelect(
      `${AuthType.USE_OPENAI}::qwen3.7-max\0https://idealab.example.com/v1`,
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3.7-max',
      {
        baseUrl: 'https://idealab.example.com/v1',
        initializeIfNeeded: true,
      },
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      'qwen3.7-max',
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.baseUrl',
      'https://idealab.example.com/v1',
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('falls back to the picker entry baseUrl when switchModel does not propagate it', async () => {
    // Regression guard for the `after?.baseUrl ?? selectedEntry?.model.baseUrl`
    // fallback: if switchModel succeeds but getContentGeneratorConfig returns a
    // config WITHOUT baseUrl, the disambiguator must still be persisted from the
    // selected picker entry's baseUrl — otherwise an empty-string tombstone would
    // be written and the wrong same-id provider would resolve on next launch.
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const { props, mockSettings } = renderComponent({}, {
      getModel: vi.fn(() => 'qwen3.7-max'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'qwen3.7-max',
          label: '[Token Plan] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://token-plan.example.com/v1',
          envKey: 'TOKEN_PLAN_KEY',
        },
        {
          id: 'qwen3.7-max',
          label: '[IdeaLab] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://idealab.example.com/v1',
          envKey: 'IDEALAB_KEY',
        },
      ]),
      // Resolved config has NO baseUrl, so `after?.baseUrl` is undefined and the
      // `?? selectedEntry?.model.baseUrl` fallback must supply the disambiguator.
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'qwen3.7-max',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    // Select the IdeaLab entry (second provider with the same id).
    await childOnSelect(
      `${AuthType.USE_OPENAI}::qwen3.7-max\0https://idealab.example.com/v1`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      'qwen3.7-max',
    );
    // baseUrl comes from the picker entry, not the (baseUrl-less) resolved config.
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.baseUrl',
      'https://idealab.example.com/v1',
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('shows MiniMax-M3 image + video modality and 1M context details', () => {
    const { getByText } = renderComponent({}, {
      getModel: vi.fn(() => 'MiniMax-M3'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'MiniMax-M3',
          label: '[MiniMax] MiniMax-M3',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.minimaxi.com/v1',
          envKey: 'MINIMAX_API_KEY',
          modalities: { image: true, video: true },
          contextWindowSize: 1000000,
        },
      ]),
      getModelsConfig: vi.fn(() => ({
        getGenerationConfig: vi.fn(() => ({
          baseUrl: 'https://api.minimaxi.com/v1',
        })),
      })),
    } as unknown as Partial<Config>);

    expect(getByText('Modality:')).toBeDefined();
    expect(getByText('text · image · video')).toBeDefined();
    expect(getByText('Context Window:')).toBeDefined();
    expect(getByText('1,000,000 tokens')).toBeDefined();
  });

  it('hydrates provider API key env from settings.env before switching', async () => {
    const previousMinimaxKey = process.env['MINIMAX_API_KEY'];
    delete process.env['MINIMAX_API_KEY'];

    try {
      const switchModel = vi.fn().mockImplementation(async () => {
        expect(process.env['MINIMAX_API_KEY']).toBe('sk-minimax-from-settings');
      });

      renderComponent(
        {},
        {
          getModel: vi.fn(() => 'MiniMax-M2.7'),
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          switchModel,
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'MiniMax-M3',
              label: '[MiniMax] MiniMax-M3',
              description: '',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://api.minimaxi.com/v1',
              envKey: 'MINIMAX_API_KEY',
              modalities: { image: true, video: true },
              contextWindowSize: 1000000,
            },
          ]),
          getModelsConfig: vi.fn(() => ({
            getGenerationConfig: vi.fn(() => ({
              baseUrl: 'https://api.minimaxi.com/v1',
            })),
          })),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'MiniMax-M3',
            apiKey: 'sk-minimax-from-settings',
            baseUrl: 'https://api.minimaxi.com/v1',
          })),
        } as unknown as Partial<Config>,
        {
          merged: {
            env: { MINIMAX_API_KEY: 'sk-minimax-from-settings' },
          },
        } as unknown as Partial<LoadedSettings>,
      );

      const selected = mockedSelect.mock.calls[0][0].items[0].value;
      await mockedSelect.mock.calls[0][0].onSelect(selected);

      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'MiniMax-M3',
        { baseUrl: 'https://api.minimaxi.com/v1', initializeIfNeeded: true },
      );
    } finally {
      if (previousMinimaxKey === undefined) {
        delete process.env['MINIMAX_API_KEY'];
      } else {
        process.env['MINIMAX_API_KEY'] = previousMinimaxKey;
      }
    }
  });

  it('stores authType-qualified selectors in fast model mode', async () => {
    const setFastModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isFastModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
        getModel: vi.fn(() => 'claude-opus-4-7'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'claude-opus-4-7',
            label: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_ANTHROPIC,
          model: 'claude-opus-4-7',
        })),
        setFastModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::deepseek-v4-flash`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'fastModel',
      'openai:deepseek-v4-flash',
    );
    expect(setFastModel).toHaveBeenCalledWith('openai:deepseek-v4-flash');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Fast Model: openai:deepseek-v4-flash' },
      ],
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the endpoint disambiguator when storing the fast model (#12760)', async () => {
    const setFastModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isFastModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'shared-fast',
            label: 'shared-fast (token plan)',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://exhausted-plan.example.com/v1',
          },
          {
            id: 'shared-fast',
            label: 'shared-fast (free quota)',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://free-quota.example.com/v1',
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
        setFastModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(
      `${AuthType.USE_OPENAI}::shared-fast\0https://free-quota.example.com/v1`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'fastModel',
      'openai:shared-fast\0https://free-quota.example.com/v1',
    );
    expect(setFastModel).toHaveBeenCalledWith(
      'openai:shared-fast\0https://free-quota.example.com/v1',
    );
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Fast Model: openai:shared-fast' },
      ],
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('stores authType-qualified selectors in vision model mode without switching models', async () => {
    const switchModel = vi.fn();
    const setVisionModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isVisionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
        getModel: vi.fn(() => 'claude-opus-4-7'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-vl-max',
            label: 'qwen-vl-max',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'claude-opus-4-7',
            label: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_ANTHROPIC,
          model: 'claude-opus-4-7',
        })),
        isCurrentPrimaryModel: (m: { id: string; authType?: string }) =>
          m.id === 'claude-opus-4-7' && m.authType === AuthType.USE_ANTHROPIC,
        setVisionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::qwen-vl-max`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'visionModel',
      'openai:qwen-vl-max',
    );
    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-vl-max');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Vision Model: openai:qwen-vl-max' },
      ],
    });
    expect(switchModel).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      expect.any(String),
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('stores compaction model selector without switching models', async () => {
    const switchModel = vi.fn();
    const setCompactionModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isCompactionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'gpt-4'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'compaction-model',
            label: 'compaction-model',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'gpt-4',
            label: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'gpt-4',
        })),
        isCurrentPrimaryModel: (m: { id: string; authType?: string }) =>
          m.id === 'gpt-4' && m.authType === AuthType.USE_OPENAI,
        setCompactionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::compaction-model`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'compactionModel',
      'openai:compaction-model',
    );
    expect(setCompactionModel).toHaveBeenCalledWith('openai:compaction-model');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        {
          type: 'success',
          text: 'Compaction Model: openai:compaction-model',
        },
      ],
    });
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('shows only image-generation models and stores the exact provider route', async () => {
    const setImageModel = vi.fn().mockResolvedValue(undefined);
    const baseUrl = 'https://images.example.com/api/v1';
    const persisted = `openai:dual-role-model\0${baseUrl}`;
    const { props, mockSettings, getByText, recordSlashCommand } =
      renderComponent({ isImageModelMode: true }, {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-plus',
            label: 'Qwen Plus',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'dual-role-model',
            label: 'Dual-role model',
            authType: AuthType.USE_OPENAI,
            baseUrl,
            envKey: 'IMAGE_API_KEY',
            supportsImageGeneration: true,
          },
          {
            id: 'qwen-image-2.0',
            label: 'Qwen Image 2.0',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://legacy-images.example.com/api/v1',
            envKey: 'IMAGE_API_KEY',
            imageOnly: true,
          },
          {
            id: 'vision-only-model',
            label: 'Vision-only model',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://vision.example.com/api/v1',
            envKey: 'IMAGE_API_KEY',
            visionOnly: true,
            imageOnly: true,
          },
          {
            id: 'image-without-credentials',
            label: 'Image without credentials',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://invalid.example.com/api/v1',
            imageOnly: true,
          },
        ]),
        resolveImageGenerationModel: vi.fn((selector: string) => {
          if (selector === persisted) {
            return {
              model: 'dual-role-model',
              baseUrl,
              apiKeyEnv: 'IMAGE_API_KEY',
            };
          }
          if (selector.includes('qwen-image-2.0')) {
            return {
              model: 'qwen-image-2.0',
              baseUrl: 'https://legacy-images.example.com/api/v1',
              apiKeyEnv: 'IMAGE_API_KEY',
            };
          }
          if (selector.includes('vision-only-model')) {
            return {
              model: 'vision-only-model',
              baseUrl: 'https://vision.example.com/api/v1',
              apiKeyEnv: 'IMAGE_API_KEY',
            };
          }
          return undefined;
        }),
        setImageModel,
      } as unknown as Partial<Config>);

    expect(getByText('Select Image Model')).toBeDefined();
    const selectProps = mockedSelect.mock.calls[0][0];
    expect(selectProps.items).toHaveLength(3);
    expect(selectProps.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: expect.stringContaining('vision-only-model'),
        }),
      ]),
    );
    await selectProps.onSelect(
      `${AuthType.USE_OPENAI}::dual-role-model\0${baseUrl}`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'imageModel',
      persisted,
    );
    expect(setImageModel).toHaveBeenCalledWith(persisted);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Image Model: openai:dual-role-model' },
      ],
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps dual-role models in the main dialog and excludes legacy image-only models', () => {
    renderComponent({}, {
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'dual-role-model',
          label: 'Dual-role model',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
        {
          id: 'qwen-image-2.0',
          label: 'Qwen Image 2.0',
          authType: AuthType.USE_OPENAI,
          imageOnly: true,
        },
      ]),
    } as unknown as Partial<Config>);

    const items = mockedSelect.mock.calls[0][0].items;
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(`${AuthType.USE_OPENAI}::dual-role-model`);
  });

  it.each([
    ['fast', { isFastModelMode: true }],
    ['voice', { isVoiceModelMode: true }],
    ['vision', { isVisionModelMode: true }],
    ['compaction', { isCompactionModelMode: true }],
  ] as const)('keeps dual-role models in the %s dialog', (_mode, modeProps) => {
    renderComponent(modeProps, {
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'dual-role-model',
          label: 'Dual-role model',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
        {
          id: 'qwen-image-2.0',
          label: 'Qwen Image 2.0',
          authType: AuthType.USE_OPENAI,
          imageOnly: true,
        },
      ]),
    } as unknown as Partial<Config>);

    const items = mockedSelect.mock.calls[0][0].items;
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(`${AuthType.USE_OPENAI}::dual-role-model`);
  });

  it('ignores duplicate input while an image model selection is in flight', async () => {
    let resolveSetImageModel: (() => void) | undefined;
    const setImageModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSetImageModel = resolve;
        }),
    );
    const baseUrl = 'https://images.example.com/api/v1';
    const persisted = `openai:qwen-image-2.0\0${baseUrl}`;
    const { props, mockSettings, mockHistoryManager, recordSlashCommand } =
      renderComponent({ isImageModelMode: true }, {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-image-2.0',
            label: 'Qwen Image 2.0',
            authType: AuthType.USE_OPENAI,
            baseUrl,
            envKey: 'IMAGE_API_KEY',
            imageOnly: true,
          },
        ]),
        resolveImageGenerationModel: vi.fn(() => ({
          model: 'qwen-image-2.0',
          baseUrl,
          apiKeyEnv: 'IMAGE_API_KEY',
        })),
        setImageModel,
      } as unknown as Partial<Config>);

    const onSelect = mockedSelect.mock.calls[0][0].onSelect;
    const selection = onSelect(
      `${AuthType.USE_OPENAI}::qwen-image-2.0\0${baseUrl}`,
    );
    await onSelect(`${AuthType.USE_OPENAI}::qwen-image-2.0\0${baseUrl}`);
    mockedUseKeypress.mock.calls[0][0]({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(setImageModel).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValue).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();

    resolveSetImageModel?.();
    await selection;

    expect(setImageModel).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValue).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'imageModel',
      persisted,
    );
  });

  it('keeps the selected baseUrl for same-provider duplicate vision model ids', async () => {
    const switchModel = vi.fn();
    const setVisionModel = vi.fn();
    // Credential-bearing on purpose. This dialog's `encodeVisionModelSelector`
    // is a private twin of the OpenTUI one, so no unit test can import it: the
    // only row that can pin its registry-exact persist is this one, and it can
    // only do so if the fixture carries a userinfo suffix. Re-adding a
    // write-path strip here (as this PR briefly did, then reverted in
    // `03ee72d7d7`) must red the assertions below.
    const selectedBaseUrl = 'https://user:sk-secret@token-plan.example.com/v1';
    const { props, mockSettings } = renderComponent(
      { isVisionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen3.7-plus',
            label: '[ModelStudio Standard] qwen3.7-plus',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            modalities: { image: true, video: true },
          },
          {
            id: 'qwen3.7-plus',
            label: '[ModelStudio Token Plan] qwen3.7-plus',
            authType: AuthType.USE_OPENAI,
            baseUrl: selectedBaseUrl,
            modalities: { image: true, video: true },
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        })),
        isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen3.7-max',
        setVisionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(
      `${AuthType.USE_OPENAI}::qwen3.7-plus\0${selectedBaseUrl}`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'visionModel',
      `openai:qwen3.7-plus\0${selectedBaseUrl}`,
    );
    expect(setVisionModel).toHaveBeenCalledWith(
      `openai:qwen3.7-plus\0${selectedBaseUrl}`,
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('warns in the history when a pinned vision model is not image-capable', async () => {
    // qwen-plus is text-only by name default, so the pin is honored but flagged.
    // The primary is a different model so the pin isn't rejected as the primary.
    const setVisionModel = vi.fn();
    const { mockHistoryManager } = renderComponent(
      { isVisionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-plus',
            label: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
        isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen3.7-max',
        setVisionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::qwen-plus`);

    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-plus');
    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'success',
        text: expect.stringContaining('not a known image-capable model'),
      }),
      expect.any(Number),
    );
  });

  it('stores the voice route without switching models', async () => {
    const switchModel = vi.fn();
    const setFastModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isVoiceModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen3-asr-flash',
            label: 'qwen3-asr-flash',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://dashscope.example/v1',
          },
          {
            id: 'qwen3.7-max',
            label: 'qwen3.7-max',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
        setFastModel,
      } as unknown as Partial<Config>,
    );

    const selectProps = mockedSelect.mock.calls[0][0];
    await selectProps.onSelect(selectProps.items[0].value);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'voiceModel',
      'openai:qwen3-asr-flash\0https://dashscope.example/v1',
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        {
          type: 'success',
          text: 'Voice Model: openai:qwen3-asr-flash (https://dashscope.example/v1)',
        },
      ],
    });
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      expect.any(String),
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('does not store a voice model without a transcription baseUrl', async () => {
    const switchModel = vi.fn();
    const { props, mockSettings } = renderComponent(
      { isVoiceModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen3-coder',
            label: 'qwen3-coder',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::qwen3-coder`);

    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('highlights the cross-auth row for a bare fast-model setting', () => {
    account.signedIn = false;
    // `/model --fast deepseek-v4-flash` validates across all providers and
    // persists the bare model id. When the dialog re-opens, it must locate
    // the right row even though the setting carries no authType prefix —
    // otherwise the highlight falls back to the current auth's first row
    // and Enter would silently overwrite the setting.
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      merged: { fastModel: 'deepseek-v4-flash' },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;

    const allModels = [
      {
        id: 'claude-opus-4-7',
        label: 'claude-opus-4-7',
        description: '',
        authType: AuthType.USE_ANTHROPIC,
      },
      {
        id: 'deepseek-v4-flash',
        label: 'deepseek-v4-flash',
        description: '',
        authType: AuthType.USE_OPENAI,
      },
    ];

    render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: vi.fn(() => 'claude-opus-4-7'),
              getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
              getAllConfiguredModels: vi.fn(() => allModels),
              getContentGeneratorConfig: vi.fn(() => ({
                authType: AuthType.USE_ANTHROPIC,
                model: 'claude-opus-4-7',
              })),
              getModelsConfig: vi.fn(() => ({
                getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
              })),
              getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
              getUsageStatisticsEnabled: vi.fn(() => false),
              getSessionId: vi.fn(() => 'session'),
              getDebugMode: vi.fn(() => false),
              getUseModelRouter: vi.fn(() => false),
              getProxy: vi.fn(() => undefined),
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} isFastModelMode={true} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    const items = mockedSelect.mock.calls[0][0].items;
    const deepseekIndex = items.findIndex((item) =>
      String(item.value).includes('deepseek-v4-flash'),
    );
    expect(deepseekIndex).toBeGreaterThanOrEqual(0);
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(deepseekIndex);
  });

  it('highlights the cross-auth row for a bare vision-model setting', () => {
    account.signedIn = false;
    // `/model --vision qwen-vl-max` validates across all providers and persists
    // the bare model id. When the dialog re-opens in vision mode, the
    // preferred-entry resolution must locate that row even though the setting
    // carries no authType prefix — otherwise the highlight falls back to the
    // current auth's first row and Enter would silently overwrite the setting.
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      merged: { visionModel: 'qwen-vl-max' },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;

    const allModels = [
      {
        id: 'claude-opus-4-7',
        label: 'claude-opus-4-7',
        description: '',
        authType: AuthType.USE_ANTHROPIC,
      },
      {
        id: 'qwen-vl-max',
        label: 'qwen-vl-max',
        description: '',
        authType: AuthType.USE_OPENAI,
      },
    ];

    render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: vi.fn(() => 'claude-opus-4-7'),
              getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
              getAllConfiguredModels: vi.fn(() => allModels),
              getContentGeneratorConfig: vi.fn(() => ({
                authType: AuthType.USE_ANTHROPIC,
                model: 'claude-opus-4-7',
              })),
              getModelsConfig: vi.fn(() => ({
                getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
              })),
              getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
              getUsageStatisticsEnabled: vi.fn(() => false),
              getSessionId: vi.fn(() => 'session'),
              getDebugMode: vi.fn(() => false),
              getUseModelRouter: vi.fn(() => false),
              getProxy: vi.fn(() => undefined),
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} isVisionModelMode={true} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    const items = mockedSelect.mock.calls[0][0].items;
    const visionIndex = items.findIndex((item) =>
      String(item.value).includes('qwen-vl-max'),
    );
    expect(visionIndex).toBeGreaterThanOrEqual(0);
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(visionIndex);
  });

  it('highlights the matching baseUrl for duplicate vision-model settings', () => {
    account.signedIn = false;
    const selectedBaseUrl = 'https://token-plan.example.com/v1';
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      merged: {
        visionModel: `openai:qwen3.7-plus\0${selectedBaseUrl}`,
      },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;

    const allModels = [
      {
        id: 'qwen3.7-plus',
        label: '[ModelStudio Standard] qwen3.7-plus',
        description: '',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      },
      {
        id: 'qwen3.7-plus',
        label: '[ModelStudio Token Plan] qwen3.7-plus',
        description: '',
        authType: AuthType.USE_OPENAI,
        baseUrl: selectedBaseUrl,
      },
    ];

    render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: vi.fn(() => 'qwen3.7-max'),
              getAuthType: vi.fn(() => AuthType.USE_OPENAI),
              getAllConfiguredModels: vi.fn(() => allModels),
              getContentGeneratorConfig: vi.fn(() => ({
                authType: AuthType.USE_OPENAI,
                model: 'qwen3.7-max',
                baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              })),
              getModelsConfig: vi.fn(() => ({
                getGenerationConfig: vi.fn(() => ({
                  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
                })),
              })),
              getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
              getUsageStatisticsEnabled: vi.fn(() => false),
              getSessionId: vi.fn(() => 'session'),
              getDebugMode: vi.fn(() => false),
              getUseModelRouter: vi.fn(() => false),
              getProxy: vi.fn(() => undefined),
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} isVisionModelMode={true} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    const items = mockedSelect.mock.calls[0][0].items;
    const visionIndex = items.findIndex(
      (item) =>
        String(item.value).includes('qwen3.7-plus') &&
        String(item.value).includes(selectedBaseUrl),
    );
    expect(visionIndex).toBeGreaterThanOrEqual(0);
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(visionIndex);
  });

  it.each(['fast', 'compaction', 'vision', 'image'] as const)(
    'highlights the matching baseUrl for duplicate %s-model settings',
    (mode) => {
      const selectedBaseUrl = 'https://token-plan.example.com/v1';
      const allModels = [
        {
          id: 'shared-fast',
          label: '[Free Quota] shared-fast',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://free-quota.example.com/v1',
          // Image mode lists only rows with image-generation capability.
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
        {
          id: 'shared-fast',
          label: '[Token Plan] shared-fast',
          authType: AuthType.USE_OPENAI,
          baseUrl: selectedBaseUrl,
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
      ];

      renderComponent(
        {
          isFastModelMode: mode === 'fast',
          isCompactionModelMode: mode === 'compaction',
          isVisionModelMode: mode === 'vision',
          isImageModelMode: mode === 'image',
        },
        {
          getModel: () => 'qwen3.7-max',
          getAuthType: () => AuthType.USE_OPENAI,
          getAllConfiguredModels: () => allModels,
          getContentGeneratorConfig: () => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
            baseUrl: 'https://free-quota.example.com/v1',
          }),
          resolveImageGenerationModel: (selector: string) => ({
            model: selector,
            baseUrl: 'https://images.example.com/v1',
            apiKeyEnv: 'IMAGE_API_KEY',
          }),
        } as unknown as Partial<Config>,
        {
          merged: {
            [`${mode}Model`]: `openai:shared-fast\0${selectedBaseUrl}`,
          },
        } as unknown as Partial<LoadedSettings>,
      );

      const select = mockedSelect.mock.calls[0][0];
      const selectedIndex = select.items.findIndex(
        (item) =>
          String(item.value).includes('shared-fast') &&
          String(item.value).includes(selectedBaseUrl),
      );
      expect(selectedIndex).toBeGreaterThan(0);
      expect(select.initialIndex).toBe(selectedIndex);
    },
  );

  it('highlights the pinned row for a whitespace-padded compaction setting (#12760)', () => {
    // Hand-edited or CRLF-synced settings can carry trailing whitespace; core
    // trims before routing, so the dialog must trim before matching or it
    // highlights a different provider than the one in use.
    const selectedBaseUrl = 'https://token-plan.example.com/v1';
    const allModels = [
      {
        id: 'shared-fast',
        label: '[Free Quota] shared-fast',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://free-quota.example.com/v1',
      },
      {
        id: 'shared-fast',
        label: '[Token Plan] shared-fast',
        authType: AuthType.USE_OPENAI,
        baseUrl: selectedBaseUrl,
      },
    ];

    renderComponent(
      { isCompactionModelMode: true },
      {
        getModel: () => 'qwen3.7-max',
        getAuthType: () => AuthType.USE_OPENAI,
        getAllConfiguredModels: () => allModels,
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
          baseUrl: 'https://free-quota.example.com/v1',
        }),
      } as unknown as Partial<Config>,
      {
        merged: {
          compactionModel: `openai:shared-fast\0${selectedBaseUrl} `,
        },
      } as unknown as Partial<LoadedSettings>,
    );

    const select = mockedSelect.mock.calls[0][0];
    const selectedIndex = select.items.findIndex(
      (item) =>
        String(item.value).includes('shared-fast') &&
        String(item.value).includes(selectedBaseUrl),
    );
    expect(selectedIndex).toBeGreaterThan(0);
    expect(select.initialIndex).toBe(selectedIndex);
  });

  it.each(['fast', 'compaction', 'vision', 'image'] as const)(
    'falls back to the same-id row when the pinned endpoint matches none (%s, #12760)',
    (mode) => {
      account.signedIn = false;
      // A project that declares its own `modelProviders` replaces the user's, so
      // a globally pinned endpoint can match no row here. Without a same-id
      // fallback the dialog highlights the current auth's first row and Enter
      // silently overwrites the setting.
      const mockSettings = {
        isTrusted: true,
        user: { settings: {} },
        workspace: { settings: {} },
        merged: {
          [`${mode}Model`]:
            'openai:shared-fast\0https://removed-provider.example.com/v1',
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      const allModels = [
        {
          id: 'qwen3.7-max',
          label: 'qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://free-quota.example.com/v1',
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
        {
          id: 'shared-fast',
          label: '[Free Quota] shared-fast',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://free-quota.example.com/v1',
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
        {
          id: 'shared-fast',
          label: '[Token Plan] shared-fast',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://token-plan.example.com/v1',
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
      ];

      render(
        <SettingsContext.Provider value={mockSettings}>
          <ConfigContext.Provider
            value={
              {
                getModel: vi.fn(() => 'qwen3.7-max'),
                getAuthType: vi.fn(() => AuthType.USE_OPENAI),
                getAllConfiguredModels: vi.fn(() => allModels),
                getContentGeneratorConfig: vi.fn(() => ({
                  authType: AuthType.USE_OPENAI,
                  model: 'qwen3.7-max',
                  // The primary's own endpoint owns no same-id row, so the
                  // documented fall-through key cannot resolve either.
                  baseUrl: 'https://primary-endpoint.example.com/v1',
                })),
                getModelsConfig: vi.fn(() => ({
                  getGenerationConfig: vi.fn(() => ({
                    baseUrl: 'https://primary-endpoint.example.com/v1',
                  })),
                })),
                // Image mode lists only rows with a resolvable image route.
                resolveImageGenerationModel: vi.fn((selector: string) => ({
                  model: selector,
                  baseUrl: 'https://images.example.com/v1',
                  apiKeyEnv: 'IMAGE_API_KEY',
                })),
                getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
                getUsageStatisticsEnabled: vi.fn(() => false),
                getSessionId: vi.fn(() => 'session'),
                getDebugMode: vi.fn(() => false),
                getUseModelRouter: vi.fn(() => false),
                getProxy: vi.fn(() => undefined),
              } as unknown as Config
            }
          >
            <ModelDialog
              onClose={vi.fn()}
              isFastModelMode={mode === 'fast'}
              isCompactionModelMode={mode === 'compaction'}
              isVisionModelMode={mode === 'vision'}
              isImageModelMode={mode === 'image'}
            />
          </ConfigContext.Provider>
        </SettingsContext.Provider>,
      );

      const items = mockedSelect.mock.calls[0][0].items;
      const sameIdIndex = items.findIndex((item) =>
        String(item.value).includes('shared-fast'),
      );
      expect(sameIdIndex).toBeGreaterThan(0);
      expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(sameIdIndex);
    },
  );

  it('passes onHighlight to DescriptiveRadioButtonSelect', () => {
    renderComponent();

    const childOnHighlight = mockedSelect.mock.calls[0][0].onHighlight;
    expect(childOnHighlight).toBeDefined();
    expect(typeof childOnHighlight).toBe('function');
  });

  it('reports the unchanged model when "escape" closes the primary picker', () => {
    const { props, mockHistoryManager } = renderComponent();

    expect(mockedUseKeypress).toHaveBeenCalled();

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    const options = mockedUseKeypress.mock.calls[0][1];

    expect(options).toEqual({ isActive: true });

    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: `Kept model as ${DEFAULT_QWEN_MODEL}`,
      },
      expect.any(Number),
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // A second Escape byte in the same stdin chunk must not double-report.
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    keyPressHandler({
      name: 'a',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('records dismissal feedback for resumed history', () => {
    const recordSlashCommand = vi.fn();
    const { mockHistoryManager } = renderComponent({}, {
      getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
    } as unknown as Partial<Config>);

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'info', text: `Kept model as ${DEFAULT_QWEN_MODEL}` },
      ],
    });
  });

  it('does not close the primary picker on "left"', () => {
    const { props, mockHistoryManager } = renderComponent();

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'left',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it.each([
    [{ isFastModelMode: true }, 'escape'],
    [{ isVoiceModelMode: true }, 'escape'],
    [{ isVisionModelMode: true }, 'escape'],
    [{ isCompactionModelMode: true }, 'escape'],
    [{ isImageModelMode: true }, 'escape'],
    [{ isFastModelMode: true }, 'left'],
    [{ isVoiceModelMode: true }, 'left'],
    [{ isVisionModelMode: true }, 'left'],
    [{ isCompactionModelMode: true }, 'left'],
    [{ isImageModelMode: true }, 'left'],
  ])(
    'does not report the primary model when closing an auxiliary picker (%j, %s)',
    (modeProps, keyName) => {
      const { props, mockHistoryManager } = renderComponent(modeProps);

      const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
      keyPressHandler({
        name: keyName,
        ctrl: false,
        meta: false,
        shift: false,
        paste: false,
        sequence: '',
      });

      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(props.onClose).toHaveBeenCalledTimes(1);
    },
  );

  it('reports the active runtime model when closing the primary picker', () => {
    const { mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'configured-model'),
      getActiveRuntimeModelSnapshot: vi.fn(() => ({
        id: '$runtime|qwen-oauth|runtime-model',
        authType: AuthType.QWEN_OAUTH,
        modelId: 'runtime-model',
      })),
    } as unknown as Partial<Config>);

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      { type: 'info', text: 'Kept model as runtime-model' },
      expect.any(Number),
    );
  });

  it('does not report the unchanged model when a selection is made', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const { props, mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          description: 'GPT-4 model',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::gpt-4`);

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Kept model as'),
      }),
      expect.any(Number),
    );

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('records successful model-switch feedback for resumed history', async () => {
    const recordSlashCommand = vi.fn();
    const { mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel: vi.fn().mockResolvedValue(undefined),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
      getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
    } as unknown as Partial<Config>);

    await act(async () => {
      await mockedSelect.mock.calls[0][0].onSelect(
        `${AuthType.USE_OPENAI}::gpt-4`,
      );
    });

    const feedbackItem = vi.mocked(mockHistoryManager.addItem).mock.calls[0][0];
    expect(feedbackItem.text).toContain('Using model: gpt-4');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [feedbackItem],
    });
  });

  it('remains dismissible after a failed model switch', async () => {
    const { props, mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel: vi.fn().mockRejectedValue(new Error('network down')),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          authType: AuthType.USE_OPENAI,
        },
      ]),
    } as unknown as Partial<Config>);

    await act(async () => {
      await mockedSelect.mock.calls[0][0].onSelect(
        `${AuthType.USE_OPENAI}::gpt-4`,
      );
    });
    expect(props.onClose).not.toHaveBeenCalled();

    mockedUseKeypress.mock.calls[0][0]({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      { type: 'info', text: 'Kept model as gpt-4' },
      expect.any(Number),
    );
  });

  it('rejects shadowed subscription configuration before changing the primary runtime', async () => {
    const model = {
      id: 'selected',
      label: 'Selected',
      authType: AuthType.QWEN_SUBSCRIPTION,
      subscriptionChatModel: true,
    };
    const switchModel = vi.fn();
    const { props, mockSettings } = renderComponent(
      {},
      {
        getAllConfiguredModels: () => [model],
        getAuthType: () => AuthType.USE_OPENAI,
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
          model: 'previous',
        }),
        switchModel,
      },
      {
        forScope: (scope) =>
          scope === SettingScope.System
            ? ({
                settings: { modelProviders: { 'qwen-subscription': [] } },
                originalSettings: {},
                path: '/mock/settings.json',
              } as ReturnType<LoadedSettings['forScope']>)
            : ({ settings: {}, originalSettings: {} } as ReturnType<
                LoadedSettings['forScope']
              >),
      },
    );
    await act(async () => {
      await mockedSelect.mock.calls
        .at(-1)![0]
        .onSelect(`${AuthType.QWEN_SUBSCRIPTION}::selected`);
    });
    expect(switchModel).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('explains expired subscription selection and still permits another provider', async () => {
    const switchModel = vi.fn(async (authType: AuthType) => {
      if (authType === AuthType.QWEN_SUBSCRIPTION)
        throw new SubscriptionOAuthError('session_changed');
    });
    const { container, props, mockSettings } = renderComponent(
      {},
      {
        getModel: () => 'qwen3.8-max',
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        switchModel,
        getAllConfiguredModels: () => [
          {
            id: 'qwen3.8-flash',
            label: 'Qwen Flash',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'alternate',
            label: 'Alternate',
            authType: AuthType.USE_OPENAI,
          },
        ],
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
          model: 'alternate',
        }),
      },
    );
    await act(async () => {
      await mockedSelect.mock.calls
        .at(-1)![0]
        .onSelect(`${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-flash`);
    });
    expect(container.textContent).toContain(
      'Your login credentials are no longer valid. Run /auth to sign in again.',
    );
    expect(container.textContent).not.toContain('session_changed');
    expect(props.onClose).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    await act(async () => {
      await mockedSelect.mock.calls
        .at(-1)![0]
        .onSelect(`${AuthType.USE_OPENAI}::alternate`);
    });
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      'alternate',
    );
  });

  it('ignores escape while a model selection is in flight', async () => {
    let resolveSwitch: (() => void) | undefined;
    const switchModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const { props, mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          description: 'GPT-4 model',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
    } as unknown as Partial<Config>);

    const selection = mockedSelect.mock.calls[0][0].onSelect(
      `${AuthType.USE_OPENAI}::gpt-4`,
    );
    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Kept model as'),
      }),
      expect.any(Number),
    );
    expect(props.onClose).not.toHaveBeenCalled();

    resolveSwitch?.();
    await selection;
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores a second selection while a model switch is in flight', async () => {
    let resolveSwitch: (() => void) | undefined;
    const switchModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const { props, mockHistoryManager, recordSlashCommand } = renderComponent(
      {},
      {
        getModel: vi.fn(() => 'gpt-4'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'gpt-4',
            label: 'GPT-4',
            description: 'GPT-4 model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'gpt-4',
        })),
      } as unknown as Partial<Config>,
    );

    const onSelect = mockedSelect.mock.calls[0][0].onSelect;
    const firstSelection = onSelect(`${AuthType.USE_OPENAI}::gpt-4`);
    await onSelect(`${AuthType.USE_OPENAI}::gpt-4`);

    expect(switchModel).toHaveBeenCalledTimes(1);

    resolveSwitch?.();
    await firstSelection;

    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
  });

  it('does not retry or report an unchanged model after persistence fails', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const setValue = vi.fn(() => {
      const error = new Error('settings are read-only');
      Object.assign(error, { code: 'EACCES' });
      throw error;
    });
    const { props, getByText, mockHistoryManager, recordSlashCommand } =
      renderComponent(
        {},
        {
          getModel: vi.fn(() => 'old-model'),
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          switchModel,
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'gpt-4',
              label: 'GPT-4',
              description: 'GPT-4 model',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'gpt-4',
          })),
        } as unknown as Partial<Config>,
        { setValue },
      );

    const onSelect = mockedSelect.mock.calls[0][0].onSelect;
    await act(async () => {
      await onSelect(`${AuthType.USE_OPENAI}::gpt-4`);
    });

    expect(
      getByText((text) =>
        text.includes('Model switched, but the selection could not be saved.'),
      ),
    ).toBeDefined();

    await onSelect(`${AuthType.USE_OPENAI}::gpt-4`);
    mockedUseKeypress.mock.calls[0][0]({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(setValue).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('updates initialIndex when config context changes', () => {
    account.signedIn = false;
    const mockGetModel = vi.fn(() => DEFAULT_QWEN_MODEL);
    const mockGetAuthType = vi.fn(() => 'qwen-oauth');
    const mockGetModelsConfig = vi.fn(() => ({
      getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
    }));
    const mockGetActiveRuntimeModelSnapshot = vi.fn(() => undefined);
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const { rerender } = render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: mockGetModel,
              getAuthType: mockGetAuthType,
              getAvailableModelsForAuthType:
                createMockGetAvailableModelsForAuthType(),
              getAllConfiguredModels: vi.fn(() =>
                getFilteredQwenModels().map((m) => ({
                  id: m.id,
                  label: m.label,
                  description: m.description || '',
                  authType: AuthType.QWEN_OAUTH,
                })),
              ),
              getModelsConfig: mockGetModelsConfig,
              getActiveRuntimeModelSnapshot: mockGetActiveRuntimeModelSnapshot,
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    // DEFAULT_QWEN_MODEL (coder-model) is at index 0
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(0);

    mockGetModel.mockReturnValue(DEFAULT_QWEN_MODEL);
    const newMockConfig = {
      getModel: mockGetModel,
      getAuthType: mockGetAuthType,
      getAvailableModelsForAuthType: createMockGetAvailableModelsForAuthType(),
      getAllConfiguredModels: vi.fn(() =>
        getFilteredQwenModels().map((m) => ({
          id: m.id,
          label: m.label,
          description: m.description || '',
          authType: AuthType.QWEN_OAUTH,
        })),
      ),
      getModelsConfig: mockGetModelsConfig,
      getActiveRuntimeModelSnapshot: mockGetActiveRuntimeModelSnapshot,
    } as unknown as Config;

    rerender(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider value={newMockConfig}>
          <ModelDialog onClose={vi.fn()} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    // Should be called at least twice: initial render + re-render after context change
    expect(mockedSelect).toHaveBeenCalledTimes(2);
    // Calculate expected index for DEFAULT_QWEN_MODEL dynamically
    const qwenModels = getFilteredQwenModels();
    const expectedCoderIndex = qwenModels.findIndex(
      (m) => m.id === DEFAULT_QWEN_MODEL,
    );
    expect(mockedSelect.mock.calls[1][0].initialIndex).toBe(expectedCoderIndex);
  });

  // These five mirror the policy already pinned one layer down in
  // ui/opentui/dialog-data.test.ts. Workspace settings land in the committed
  // <project>/.qwen/settings.json, so `shareableAuxSelector` at the fast and
  // compaction call sites is what decides whether a credential endpoint
  // reaches disk. Nested here rather than at module scope so this suite's
  // clearAllMocks/cleanup hooks apply — `mockedSelect.mock.calls[0]` is only
  // this test's own render when they do.
  describe('workspace-scope persistence', () => {
    it('fast mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (corp proxy)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
            },
            {
              id: 'shared-fast',
              label: 'shared-fast (free quota)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://b.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://user:tok3n@proxy.corp.example/v1`,
      );

      // The shareable .qwen/settings.json only gets the bare selector.
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'openai:shared-fast',
      );
      // This session's in-memory pin still binds the row the user picked.
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text:
              'Fast Model: openai:shared-fast (this project)' +
              ' (endpoint not saved: project settings are shared)',
          },
        ],
      });
    });

    it('fast mode keeps a public endpoint disambiguator in workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (a)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://a.example/v1',
            },
            {
              id: 'shared-fast',
              label: 'shared-fast (b)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://b.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://b.example/v1`,
      );

      // A kept URL stays byte-identical, which Config.pinnedAuxEndpoint needs
      // to resolve the pin by exact compare.
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'openai:shared-fast\0https://b.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text: 'Fast Model: openai:shared-fast (this project)',
          },
        ],
      });
    });

    it('fast mode keeps a query-secret endpoint out of workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (gateway)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://gw.example/v1?key=sk-1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://gw.example/v1?key=sk-1`,
      );

      // Fail closed: a userinfo-stripping predicate alone would call this URL
      // clean and copy the query secret into the shared file.
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'openai:shared-fast',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text:
              'Fast Model: openai:shared-fast (this project)' +
              ' (endpoint not saved: project settings are shared)',
          },
        ],
      });
    });

    it('fast mode keeps a credential endpoint byte-identical at user scope', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'user' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (corp proxy)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        // User scope is never rewritten, so the trust fallback is not in play.
        { isTrusted: false },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://user:tok3n@proxy.corp.example/v1`,
      );

      // The private user file keeps the suffix untouched.
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'fastModel',
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          { type: 'success', text: 'Fast Model: openai:shared-fast (global)' },
        ],
      });
    });

    it('compaction mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setCompactionModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isCompactionModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'gpt-4'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (corp proxy)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'gpt-4',
          })),
          isCurrentPrimaryModel: vi.fn(() => false),
          setCompactionModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://user:tok3n@proxy.corp.example/v1`,
      );

      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'compactionModel',
        'openai:shared-fast',
      );
      expect(setCompactionModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text:
              'Compaction Model: openai:shared-fast (this project)' +
              ' (endpoint not saved: project settings are shared)',
          },
        ],
      });
    });
  });
});

describe('encodeAuxModelSelector', () => {
  it('encodes the "authType::modelId" key, keeping the baseUrl disambiguator', () => {
    // Same-id endpoints under one authType are distinct registry entries; the
    // persisted selector must carry the endpoint or resolution falls back to
    // a first-match scan that can bind the wrong provider's key (#12760).
    expect(
      encodeAuxModelSelector('openai::gpt-4o\0https://api.example.com'),
    ).toBe('openai:gpt-4o\0https://api.example.com');
    expect(encodeAuxModelSelector('openai::gpt-4o')).toBe('openai:gpt-4o');
  });

  it('encodes the "$runtime|authType|modelId" key by positional split', () => {
    expect(encodeAuxModelSelector('$runtime|openai|gpt-4o')).toBe(
      'openai:gpt-4o',
    );
  });

  it('passes a bare id (and a malformed runtime key) through unchanged', () => {
    expect(encodeAuxModelSelector('gpt-4o')).toBe('gpt-4o');
    expect(encodeAuxModelSelector('$runtime|openai')).toBe('$runtime|openai');
  });
});
