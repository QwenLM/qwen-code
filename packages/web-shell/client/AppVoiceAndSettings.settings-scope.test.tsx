// @vitest-environment jsdom
/**
 * Persist-scope gating for the Settings model pickers. Split out of
 * AppVoiceAndSettings.test.tsx so that file stays under the test-file size ceiling.
 */
import {
  voiceWorkspaceStatus,
  mockConnection,
  mockWorkspace,
  testState,
  rootWorkspaceVoice,
  qualifiedWorkspaceVoice,
  settingsSetValue,
  qualifiedSetWorkspaceSetting,
  renderApp,
  flush,
  clickSubmit,
  mockSessionActions,
  secondarySettingsReload,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';

function setting(
  key: string,
  values: { effective: unknown; user?: unknown; workspace?: unknown },
): DaemonSettingDescriptor {
  return {
    key,
    type: 'string',
    label: key,
    category: 'Model',
    requiresRestart: false,
    default: '',
    values,
  };
}

function twoWorkspaces() {
  mockWorkspace.workspaceCwd = '/work/primary';
  mockConnection.workspaceCwd = '/work/primary';
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
  mockWorkspace.capabilities = {
    workspaceCwd: '/work/primary',
    features: [
      'workspace_settings',
      'workspace_qualified_rest_core',
      'workspace_qualified_voice',
    ],
    workspaces: [
      { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
      {
        id: 'secondary',
        cwd: '/work/secondary',
        primary: false,
        trusted: true,
      },
    ],
  } as typeof mockWorkspace.capabilities;
  testState.providers = [
    {
      kind: 'model_provider',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'primary-only(openai)',
          baseModelId: 'primary-only',
          name: 'Primary Only',
        },
      ],
    } as unknown as (typeof testState.providers)[number],
  ];
  testState.providersByWorkspace['/work/secondary'] = [
    {
      kind: 'model_provider',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'secondary-only(openai)',
          baseModelId: 'secondary-only',
          name: 'Secondary Only',
        },
      ],
    } as unknown as (typeof testState.providers)[number],
  ];
  mockConnection.models = [
    {
      id: 'primary-only(openai)',
      baseModelId: 'primary-only',
      label: 'Primary Only',
      authType: 'openai',
    },
  ] as typeof mockConnection.models;
}

async function openSettingsOnSecondary(container: HTMLElement) {
  await flush();
  testState.prompt = '/settings';
  await clickSubmit(container);
  await flush();
  const workspaceSelect =
    testState.latestSettingsWorkspaceControl as ReactElement<{
      value: string;
      onValueChange: (cwd: string) => void;
    }>;
  act(() => workspaceSelect.props.onValueChange('/work/secondary'));
  await flush();
  const updatedControl = testState.latestSettingsWorkspaceControl as
    | ReactElement<{ value?: string }>
    | undefined;
  expect(updatedControl?.props.value).toBe('/work/secondary');
}

function offeredIds(container: HTMLElement, testId = 'model-select'): string[] {
  const el = container.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );
  return (
    JSON.parse(el?.getAttribute('data-models') ?? '[]') as Array<{ id: string }>
  ).map((m) => m.id);
}

async function click(container: HTMLElement, testId: string) {
  const el = container.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );
  // A missing open button must fail loudly: an all-negative assertion would
  // otherwise pass simply because the picker never rendered.
  if (!el) throw new Error(`click target not found: ${testId}`);
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  await flush();
}

describe('Settings model pickers honour the persist scope', () => {
  it('keeps the session catalog for a User-tab fast pick even with a secondary workspace selected', async () => {
    twoWorkspaces();
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-fast-model-user');

    const ids = offeredIds(container);
    expect(ids).toContain('primary-only(openai)');
    expect(ids).not.toContain('secondary-only(openai)');
  });

  it('keeps the session catalog for User-tab Model Fallbacks', async () => {
    twoWorkspaces();
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-modelFallbacks-user');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    );
    const baseIds = (
      JSON.parse(el?.getAttribute('data-models') ?? '[]') as Array<{
        baseId: string;
      }>
    ).map((m) => m.baseId);
    expect(baseIds).toContain('primary-only');
    expect(baseIds).not.toContain('secondary-only');
  });

  it('does not inherit the workspace image model as the current user value', async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('imageModel', {
        effective: 'openai:secondary-image',
        workspace: 'openai:secondary-image',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-imageModel-user');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    // Assert the picker rendered first: `?? ''` would otherwise let a missing
    // element satisfy a `not.toBe(...)` assertion.
    expect(el).not.toBeNull();
    expect(el?.getAttribute('data-current-model-id')).toBe('');
  });

  it('routes a User-tab voice pick through the shared legacy target, not the selected workspace', async () => {
    twoWorkspaces();
    rootWorkspaceVoice.mockResolvedValue(voiceWorkspaceStatus('/work/primary'));
    qualifiedWorkspaceVoice.mockResolvedValue(
      voiceWorkspaceStatus('/work/secondary'),
    );
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    rootWorkspaceVoice.mockClear();
    qualifiedWorkspaceVoice.mockClear();
    await click(container, 'open-voice-model-user');

    expect(rootWorkspaceVoice).toHaveBeenCalled();
    expect(qualifiedWorkspaceVoice).not.toHaveBeenCalled();

    // Drive a real selection: without it the persist scope is never exercised.
    settingsSetValue.mockClear();
    qualifiedSetWorkspaceSetting.mockClear();
    await click(container, 'model-select');
    expect(settingsSetValue).toHaveBeenCalledWith(
      'user',
      'voiceModel',
      expect.any(String),
    );
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
  });

  it('preserves the voice model channelKey in the picker catalog', async () => {
    twoWorkspaces();
    const channelKey = 'a'.repeat(64);
    rootWorkspaceVoice.mockResolvedValue({
      ...voiceWorkspaceStatus('/work/primary'),
      availableVoiceModels: [
        { id: 'voice-channel', name: 'Voice Channel', channelKey },
      ],
    });
    qualifiedWorkspaceVoice.mockResolvedValue(
      voiceWorkspaceStatus('/work/secondary'),
    );
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-voice-model-user');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const models = JSON.parse(
      el?.getAttribute('data-models') ?? '[]',
    ) as Array<{ id: string; channelKey?: string }>;
    expect(models).toEqual([
      expect.objectContaining({ id: 'voice-channel', channelKey }),
    ]);
  });

  it('pins a stored vision model the scoped catalog no longer offers instead of highlighting row 0', async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('visionModel', {
        effective: 'openai:old-vision',
        workspace: 'openai:old-vision',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-visionModel-workspace');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const models = JSON.parse(
      el?.getAttribute('data-models') ?? '[]',
    ) as Array<{ id: string; disabled?: boolean }>;
    const stored = models.find((m) => m.id === 'old-vision(openai)');
    expect(stored).toBeDefined();
    expect(stored?.disabled).toBe(true);
    expect(el?.getAttribute('data-current-model-id')).toBe(
      'old-vision(openai)',
    );
  });

  it('keeps the session catalog for a User-tab advisor pick', async () => {
    twoWorkspaces();
    mockWorkspace.client.modelConfigurations = vi.fn().mockResolvedValue({
      models: [
        {
          key: 'cfg-primary',
          modelId: 'primary-only',
          authType: 'openai',
          advisorModel: 'openai:primary-only',
        },
      ],
    });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      modelConfigurations: vi.fn().mockResolvedValue({
        models: [
          {
            key: 'cfg-secondary',
            modelId: 'secondary-only',
            authType: 'openai',
            advisorModel: 'openai:secondary-only',
          },
        ],
      }),
    }));
    testState.providers = [
      {
        kind: 'model_provider',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'primary-only(openai)',
            baseModelId: 'primary-only',
            name: 'Primary Only',
            configurationKey: 'cfg-primary',
          },
        ],
      } as unknown as (typeof testState.providers)[number],
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-advisorModel-user');

    const ids = offeredIds(container);
    expect(ids).toContain('openai:primary-only');
    expect(ids).not.toContain('openai:secondary-only');
  });

  it('does not offer a secondary-only image model at user scope', async () => {
    twoWorkspaces();
    const secondaryImage = vi.fn().mockResolvedValue({
      models: [
        {
          modelId: 'qwen-image-2',
          imageModel: 'openai:qwen-image-2',
          authType: 'openai',
          name: 'Secondary Image',
        },
      ],
    });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      imageModelConfigurations:
        cwd === '/work/secondary'
          ? secondaryImage
          : vi.fn().mockResolvedValue({
              models: [
                {
                  modelId: 'qwen-image-session',
                  imageModel: 'openai:qwen-image-session',
                  authType: 'openai',
                  name: 'Session Image',
                },
              ],
            }),
    }));
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    secondaryImage.mockClear();
    await click(container, 'open-imageModel-user');

    // Positive guard: the picker rendered with the SESSION image catalog, so
    // the negative assertions below cannot pass by the picker being absent.
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    expect(offeredIds(container)).toContain('openai:qwen-image-session');
    expect(offeredIds(container)).not.toContain('openai:qwen-image-2');
    expect(secondaryImage).not.toHaveBeenCalled();
  });

  it('resolves the User-tab fast current value against the offered session catalog', async () => {
    twoWorkspaces();
    // The User tab reads the user-scope value; seed it in the bare stored form
    // so resolution has to map it onto a row the dialog offers.
    testState.settings = [
      setting('fastModel', { effective: 'primary-only', user: 'primary-only' }),
    ];
    // User-scope values appear in every workspace snapshot, so seed the
    // secondary one too: the fixture no longer falls back to the session payload.
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('fastModel', { effective: 'primary-only', user: 'primary-only' }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-fast-model-user');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const offered = offeredIds(container);
    // The resolved current value must be a row the dialog actually offers, or
    // nothing is highlighted and Enter is inert.
    expect(offered).toContain(el?.getAttribute('data-current-model-id'));
  });

  it("does not show the other role's stored value as a phantom row", async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('visionModel', {
        effective: 'openai:ghost-vision',
        workspace: 'openai:ghost-vision',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-fast-model');

    // Positive guard first: the picker rendered and offers the secondary
    // catalog, so the negative assertion below is about phantom rows only.
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    expect(offeredIds(container)).toContain('secondary-only(openai)');
    // The pinned row's id is the raw stored value, not the ACP form.
    expect(
      offeredIds(container).some((id) => id.includes('ghost-vision')),
    ).toBe(false);
  });

  it('keeps pinned placeholder rows out of the Model Fallbacks candidates', async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('fastModel', {
        effective: 'openai:stale\u0000https://host/v1',
        workspace: 'openai:stale\u0000https://host/v1',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-modelFallbacks-workspace');

    const el = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    );
    const baseIds = (
      JSON.parse(el?.getAttribute('data-models') ?? '[]') as Array<{
        baseId: string;
      }>
    ).map((m) => m.baseId);
    expect(baseIds).toContain('secondary-only');
    expect(baseIds.some((id) => id.includes('stale'))).toBe(false);
    expect(baseIds.some((id) => id.includes('\u0000'))).toBe(false);
  });

  it('does not show the fast model as a phantom row in the Vision picker', async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('fastModel', {
        effective: 'openai:ghost-fast',
        workspace: 'openai:ghost-fast',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-visionModel-workspace');

    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    expect(offeredIds(container)).toContain('secondary-only(openai)');
    expect(offeredIds(container).some((id) => id.includes('ghost-fast'))).toBe(
      false,
    );
  });

  it('disables the fallbacks Confirm while the scoped catalog is loading', async () => {
    twoWorkspaces();
    // Asymmetric on purpose: the session catalogue has settled, so feeding the
    // dialog the session state instead of the scoped one must fail this case.
    testState.providersLoading = false;
    testState.providersLoadingByWorkspace['/work/secondary'] = true;
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-modelFallbacks-workspace');
    const confirm = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    )!;
    expect(confirm.getAttribute('data-loading')).toBe('true');
    expect(confirm.disabled).toBe(true);
  });

  it('surfaces a scoped catalog error in the fallbacks dialog and blocks Confirm', async () => {
    twoWorkspaces();
    testState.providersError = undefined;
    testState.providersErrorByWorkspace['/work/secondary'] = new Error(
      'catalog unavailable',
    );
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-modelFallbacks-workspace');
    const confirm = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    )!;
    expect(confirm.getAttribute('data-error')).toBe('catalog unavailable');
    expect(confirm.disabled).toBe(true);
  });

  it('keeps the fallbacks Confirm enabled once the scoped catalog settles', async () => {
    twoWorkspaces();
    // The session catalogue is still unresolved; only the scoped one settled.
    testState.providersLoading = true;
    testState.providersError = new Error('session catalogue down');
    testState.providersLoadingByWorkspace['/work/secondary'] = false;
    testState.providersErrorByWorkspace['/work/secondary'] = undefined;
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-modelFallbacks-workspace');
    const confirm = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    )!;
    expect(confirm.getAttribute('data-loading')).toBe('false');
    expect(confirm.getAttribute('data-error')).toBe('');
    expect(confirm.disabled).toBe(false);
  });

  it('cannot select the pinned disabled vision row when no enabled row is offered', async () => {
    twoWorkspaces();
    // Empty catalogue: the only offered row is the stored value, pinned and
    // disabled. The real confirm() refuses it, so the click must write nothing.
    testState.providersByWorkspace['/work/secondary'] = [];
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('visionModel', {
        effective: 'openai:old-vision',
        workspace: 'openai:old-vision',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    qualifiedSetWorkspaceSetting.mockClear();
    await click(container, 'open-visionModel-workspace');
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    )!;
    const offered = JSON.parse(
      picker.getAttribute('data-models') ?? '[]',
    ) as Array<{ id: string; disabled?: boolean }>;
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.every((m) => m.disabled)).toBe(true);

    // Force-select calls App's onSelect directly with the disabled pinned id,
    // exercising the production refusal in handleVisionModelSelect rather than
    // the fixture mock's `!m.disabled` filter.
    qualifiedSetWorkspaceSetting.mockClear();
    settingsSetValue.mockClear();
    await click(container, 'model-select-force');
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('cannot select a pinned disabled fast model even when onSelect is forced', async () => {
    twoWorkspaces();
    testState.providersByWorkspace['/work/secondary'] = [];
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('fastModel', {
        effective: 'openai:old-fast',
        workspace: 'openai:old-fast',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-fast-model');
    qualifiedSetWorkspaceSetting.mockClear();
    settingsSetValue.mockClear();
    await click(container, 'model-select-force');
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('keeps an in-flight User-tab voice pick alive across a capabilities refresh on a secondary workspace', async () => {
    twoWorkspaces();
    let resolveVoice!: (value: ReturnType<typeof voiceWorkspaceStatus>) => void;
    rootWorkspaceVoice.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveVoice = resolve;
        }),
    );
    qualifiedWorkspaceVoice.mockResolvedValue(
      voiceWorkspaceStatus('/work/secondary'),
    );
    const { container, rerender } = renderApp();
    await openSettingsOnSecondary(container);

    // Start the User-tab voice pick while modelSettingScope is still
    // 'workspace' (default before any model dialog opens).
    await click(container, 'open-voice-model-user');
    expect(rootWorkspaceVoice).toHaveBeenCalledTimes(1);

    // Refresh capabilities with an equal-content fresh object mid-flight:
    // the invalidation effect must resolve against the opening scope ('user'),
    // not modelSettingScope ('workspace'), so the in-flight pick survives.
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities!,
      features: [...(mockWorkspace.capabilities?.features ?? [])],
      workspaces: [...(mockWorkspace.capabilities?.workspaces ?? [])],
    };
    rerender();
    await flush();

    await act(async () => {
      resolveVoice({
        ...voiceWorkspaceStatus('/work/primary'),
        availableVoiceModels: [
          { id: 'voice-primary-custom', name: 'Primary Voice' },
        ],
      });
    });
    await flush();

    const dialog = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(dialog).not.toBeNull();
    const models = JSON.parse(
      dialog?.getAttribute('data-models') ?? '[]',
    ) as Array<{ id: string }>;
    expect(models.map((m) => m.id)).toEqual(['voice-primary-custom']);
  });

  it('keeps an in-flight Workspace-tab voice pick alive across a capabilities refresh on a secondary workspace', async () => {
    twoWorkspaces();
    let resolveSecondaryVoice!: (
      value: ReturnType<typeof voiceWorkspaceStatus>,
    ) => void;
    qualifiedWorkspaceVoice.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecondaryVoice = resolve;
        }),
    );
    const { container, rerender } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-voice-model');
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledTimes(1);

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities!,
      features: [...(mockWorkspace.capabilities?.features ?? [])],
      workspaces: [...(mockWorkspace.capabilities?.workspaces ?? [])],
    };
    rerender();
    await flush();

    await act(async () => {
      resolveSecondaryVoice({
        ...voiceWorkspaceStatus('/work/secondary'),
        availableVoiceModels: [
          { id: 'voice-secondary-custom', name: 'Secondary Voice' },
        ],
      });
    });
    await flush();

    const dialog = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(dialog).not.toBeNull();
    const models = JSON.parse(
      dialog?.getAttribute('data-models') ?? '[]',
    ) as Array<{ id: string }>;
    expect(models.map((m) => m.id)).toEqual(['voice-secondary-custom']);
  });

  it('cancels an in-flight Workspace-tab voice pick when the Settings workspace changes', async () => {
    twoWorkspaces();
    let resolveSecondaryVoice!: (
      value: ReturnType<typeof voiceWorkspaceStatus>,
    ) => void;
    qualifiedWorkspaceVoice.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecondaryVoice = resolve;
        }),
    );
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-voice-model');
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledTimes(1);

    // Switch the Settings workspace away while the secondary voice request is
    // still in flight: the pending pick must be invalidated instead of opening
    // the secondary catalog over the primary workspace.
    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/primary'));
    await flush();

    await act(async () => {
      resolveSecondaryVoice(voiceWorkspaceStatus('/work/secondary'));
    });
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('does not pin a stored model while the scoped catalog is loading or errored', async () => {
    twoWorkspaces();
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('visionModel', {
        effective: 'openai:old-vision',
        workspace: 'openai:old-vision',
      }),
      setting('fastModel', {
        effective: 'openai:old-fast',
        workspace: 'openai:old-fast',
      }),
    ];
    testState.providersByWorkspace['/work/secondary'] = [];
    testState.providersErrorByWorkspace['/work/secondary'] = new Error(
      'secondary catalog failed',
    );
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-visionModel-workspace');
    const errDialog = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(errDialog?.getAttribute('data-error')).toBe(
      'secondary catalog failed',
    );
    expect(JSON.parse(errDialog?.getAttribute('data-models') ?? '[]')).toEqual(
      [],
    );

    // Same for loading state on fastModel: empty list so ModelDialog renders loading.
    testState.providersErrorByWorkspace['/work/secondary'] = undefined;
    testState.providersLoadingByWorkspace['/work/secondary'] = true;
    await click(container, 'open-fast-model');
    const loadingDialog = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(loadingDialog?.getAttribute('data-loading')).toBe('true');
    expect(
      JSON.parse(loadingDialog?.getAttribute('data-models') ?? '[]'),
    ).toEqual([]);
  });

  it('matches an opaque route ID in the scoped vision catalog without pinning a phantom duplicate', async () => {
    twoWorkspaces();
    testState.providersByWorkspace['/work/secondary'] = [
      {
        kind: 'model_provider',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'qwen-route:v1:a',
            baseModelId: 'shared-vl',
            name: 'Shared VL (Endpoint A)',
            baseUrl: 'https://first.example/v1',
          },
          {
            modelId: 'custom-route:opaque-1',
            baseModelId: 'opaque-vl',
            name: 'Opaque VL',
          },
        ],
      } as unknown as (typeof testState.providers)[number],
    ];
    testState.settingsByWorkspace['/work/secondary'] = [
      setting('visionModel', {
        effective: 'openai:shared-vl\0https://first.example/v1',
        workspace: 'openai:shared-vl\0https://first.example/v1',
      }),
    ];
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    await click(container, 'open-visionModel-workspace');
    const dialog = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const models = JSON.parse(
      dialog?.getAttribute('data-models') ?? '[]',
    ) as Array<{ id: string; disabled?: boolean }>;
    expect(models.map((m) => m.id)).toEqual([
      'qwen-route:v1:a',
      'custom-route:opaque-1',
    ]);
    expect(models.some((m) => m.disabled)).toBe(false);
    expect(dialog?.getAttribute('data-current-model-id')).toBe(
      'qwen-route:v1:a',
    );
  });

  it('gates the scoped image picker while loading or errored and refuses clearing to Disabled', async () => {
    twoWorkspaces();
    let resolveImage!: (value: { models: unknown[] }) => void;
    let rejectImage!: (error: Error) => void;
    const secondaryImage = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveImage = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectImage = reject;
          }),
      );
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      imageModelConfigurations:
        cwd === '/work/secondary'
          ? secondaryImage
          : vi.fn().mockResolvedValue({ models: [] }),
    }));
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    // While secondary image catalog is loading: empty models list, loading=true,
    // and no Disabled row to accidentally clear imageModel.
    await click(container, 'open-imageModel-workspace');
    const loadingDialog = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(loadingDialog?.getAttribute('data-loading')).toBe('true');
    expect(
      JSON.parse(loadingDialog?.getAttribute('data-models') ?? '[]'),
    ).toEqual([]);

    // Settle first load so we can close and reopen into an error load.
    await act(async () => {
      resolveImage({ models: [] });
    });
    await flush();
    expect(loadingDialog?.getAttribute('data-loading')).toBe('false');
    expect(offeredIds(container)).toEqual(['']);

    // Reopen into a failed secondary image catalog load: error surfaces,
    // models stay empty (no selectable Disabled row), and no write fires.
    await click(container, 'open-imageModel-workspace');
    // Force a reload failure by switching to a fresh render with a rejecting mock.
    const { container: errContainer } = renderApp();
    await openSettingsOnSecondary(errContainer);
    await click(errContainer, 'open-imageModel-workspace');
    await act(async () => {
      rejectImage(new Error('secondary image catalog failed'));
    });
    await flush();
    const errDialog = errContainer.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(errDialog?.getAttribute('data-error')).toBe(
      'secondary image catalog failed',
    );
    expect(JSON.parse(errDialog?.getAttribute('data-models') ?? '[]')).toEqual(
      [],
    );
    qualifiedSetWorkspaceSetting.mockClear();
    await click(errContainer, 'model-select');
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
  });

  it('does not reload the unmounted secondary bridge after a User-tab fast pick', async () => {
    twoWorkspaces();
    const { container } = renderApp();
    await openSettingsOnSecondary(container);

    secondarySettingsReload.mockClear();
    mockSessionActions.sendPrompt.mockClear();
    await click(container, 'open-fast-model-user');
    await click(container, 'model-select');

    // The global write goes through the live turn and closes the panel, which
    // unmounts the bridge owning the secondary reload. Calling that captured
    // reload would only setState on an unmounted resource and spend a GET;
    // reopening Settings remounts the bridge and refetches.
    expect(mockSessionActions.sendPrompt.mock.calls[0]?.[0]).toBe(
      '/model --fast fast-model-x --global',
    );
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).toBeNull();
    expect(secondarySettingsReload).not.toHaveBeenCalled();
  });
});
