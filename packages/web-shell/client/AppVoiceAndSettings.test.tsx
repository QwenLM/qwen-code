// @vitest-environment jsdom
import {
  activeGoalSnapshot,
  voiceSetting,
  voiceWorkspaceStatus,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockStore,
  testState,
  rawEnqueuePrompt,
  settingsReload,
  secondarySettingsReload,
  settingsSetValue,
  rootWorkspaceVoice,
  qualifiedWorkspaceVoice,
  qualifiedSetWorkspaceSetting,
  sessionCatalogController,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  armVoiceWorkspacePicker,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import type { DaemonProductSessionContext } from './daemon/session/types';

import {
  type DaemonCapabilities,
  type DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';

describe('App session callbacks', () => {
  it('reports unavailable direct voice selection without fetching or writing', async () => {
    armVoiceWorkspacePicker();
    mockWorkspace.capabilities!.features = [];
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    testState.prompt = '/model --voice qwen-subscription:server-asr';
    await clickSubmit(container);
    await flush();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining(
        'Voice model settings are unavailable for this workspace.',
      ),
    );
    expect(qualifiedWorkspaceVoice).not.toHaveBeenCalled();
    expect(rootWorkspaceVoice).not.toHaveBeenCalled();
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'refreshes models before a direct voice selection and guards workspace changes (%s)',
    async (changeWorkspace) => {
      const { voiceStatus, voiceResult } = armVoiceWorkspacePicker();
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/model --voice qwen-subscription:server-asr';
      await clickSubmit(container);
      expect(qualifiedWorkspaceVoice).toHaveBeenCalledWith(undefined, {
        refreshModels: true,
      });
      expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
      if (changeWorkspace) {
        mockConnection.workspaceCwd = '/work/primary';
        rerender();
        await flush();
      }
      await act(async () => {
        voiceResult.resolve(voiceStatus);
        await Promise.resolve();
      });
      await flush();
      if (changeWorkspace) {
        expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
      } else {
        expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
          'workspace',
          'voiceModel',
          'qwen-subscription:server-asr',
        );
      }
      expect(rootWorkspaceVoice).not.toHaveBeenCalled();
    },
  );

  it.each(['exclusion', 'allowlist'] as const)(
    'closes a settings fallbacks dialog when its item is hidden (%s)',
    async (filter) => {
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-modelFallbacks-workspace"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="fallbacks-confirm"]'),
      ).not.toBeNull();
      rerender({
        settings:
          filter === 'exclusion'
            ? { excludeItems: ['setting:model-fallbacks'] }
            : { includeItems: [] },
      });
      await flush();
      expect(
        container.querySelector('[data-testid="fallbacks-confirm"]'),
      ).toBeNull();
    },
  );

  it('forwards the host settings presentation to the settings panel', async () => {
    const settings = { excludeItems: ['setting:fast-model' as const] };
    const { container } = renderApp({ settings });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(testState.latestSettingsPresentation).toBe(settings);
  });

  it('shows the inherited image model in the settings picker without marking it disabled', async () => {
    mockConnection.workspaceCwd = '/workspace';
    mockWorkspace.capabilities = {
      workspaceCwd: '/workspace',
      features: ['workspace_settings'],
    } as typeof mockWorkspace.capabilities;
    const selected = 'qwen-subscription:qwen-image-3.0';
    testState.settings = [
      {
        ...voiceSetting(selected),
        key: 'imageModel',
        values: { effective: selected, user: selected },
      },
    ];
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-imageModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-testid="model-select"]')
        ?.getAttribute('data-current-model-id'),
    ).toBe(selected);
  });

  it('does not mark the current image model unavailable before its catalog request completes', async () => {
    mockConnection.workspaceCwd = '/workspace';
    mockWorkspace.capabilities = {
      workspaceCwd: '/workspace',
      features: ['workspace_settings'],
    } as typeof mockWorkspace.capabilities;
    const selected = 'qwen-subscription:qwen-image-3.0';
    testState.settings = [
      {
        ...voiceSetting(selected),
        key: 'imageModel',
        values: { effective: selected, user: selected },
      },
    ];
    const pending = deferred<{ models: [] }>();
    const scopedClient = {
      ...mockWorkspace.client.workspaceByCwd('/workspace'),
      imageModelConfigurations: vi.fn(() => pending.promise),
    };
    mockWorkspace.client.workspaceByCwd.mockReturnValue(scopedClient);
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-imageModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(scopedClient.imageModelConfigurations).toHaveBeenCalledOnce();
    const currentRow = () =>
      (
        JSON.parse(
          container
            .querySelector('[data-testid="model-select"]')
            ?.getAttribute('data-models') ?? '[]',
        ) as Array<{ id: string; disabled?: boolean }>
      ).find((model) => model.id === selected);
    expect(currentRow()?.disabled).not.toBe(true);
    await act(async () => pending.resolve({ models: [] }));
    await flush();
    expect(currentRow()?.disabled).toBe(true);
  });

  it.each([
    ['visionModel', 'setting:vision-model'],
    ['advisorModel', 'setting:advisor-model'],
    ['imageModel', 'setting:image-model'],
  ] as const)(
    'closes the settings-launched %s picker when %s is excluded',
    async (key, excludedId) => {
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="open-${key}-workspace"]`,
          )
          ?.click();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).not.toBeNull();
      rerender({ settings: { excludeItems: [excludedId] } });
      await flush();
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).toBeNull();
    },
  );

  it.each(['exclusion', 'allowlist'] as const)(
    'closes a settings-launched voice picker when its item is hidden (%s)',
    async (filter) => {
      const { voiceStatus, voiceResult } = armVoiceWorkspacePicker();
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
          ?.click();
        await Promise.resolve();
      });
      expect(qualifiedWorkspaceVoice).toHaveBeenCalledOnce();
      await act(async () => {
        voiceResult.resolve(voiceStatus);
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).not.toBeNull();
      rerender({
        settings:
          filter === 'exclusion'
            ? { excludeItems: ['setting:voice-model'] }
            : { includeItems: [] },
      });
      await flush();
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).toBeNull();
    },
  );

  it.each(['exclusion', 'allowlist'] as const)(
    'does not close a command-taken-over vision picker when its setting is hidden (%s)',
    async (filter) => {
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-visionModel-workspace"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).not.toBeNull();
      // The command takes over the vision surface and disarms the settings key.
      testState.prompt = '/model --vision';
      await clickSubmit(container);
      await flush();
      rerender({
        settings:
          filter === 'exclusion'
            ? { excludeItems: ['setting:vision-model'] }
            : { includeItems: [] },
      });
      await flush();
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).not.toBeNull();
    },
  );

  it('keeps a settings fallbacks dialog excludable across a bare /model command', async () => {
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-modelFallbacks-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="fallbacks-confirm"]'),
    ).not.toBeNull();
    // The bare command opens the main picker but owns no settings surface, so
    // the fallbacks dialog's exclusion key must stay armed.
    testState.prompt = '/model';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    rerender({ settings: { excludeItems: ['setting:model-fallbacks'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="fallbacks-confirm"]'),
    ).toBeNull();
  });

  it('keeps a settings-launched voice picker excludable when /model --voice cannot take over', async () => {
    const { voiceStatus, voiceResult } = armVoiceWorkspacePicker();
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      voiceResult.resolve(voiceStatus);
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();
    // The command's picker refuses to open over an open model dialog, so the
    // settings-launched picker keeps its exclusion key and still closes.
    testState.prompt = '/model --voice';
    await clickSubmit(container);
    await flush();
    rerender({ settings: { excludeItems: ['setting:voice-model'] } });
    await flush();
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it.each(['exclusion', 'allowlist'] as const)(
    'never opens a settings Voice picker whose item is hidden mid-flight (%s)',
    async (filter) => {
      mockConnection.workspaceCwd = '/work/secondary';
      mockWorkspace.capabilities = {
        workspaceCwd: '/work/primary',
        features: [
          'workspace_qualified_voice',
          'workspace_qualified_rest_core',
          'workspace_settings',
        ],
        workspaces: [
          {
            id: 'primary',
            cwd: '/work/primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary',
            cwd: '/work/secondary',
            primary: false,
            trusted: true,
          },
        ],
      } as typeof mockWorkspace.capabilities;
      const voiceStatus = voiceWorkspaceStatus('/work/secondary');
      const voiceResult = deferred<typeof voiceStatus>();
      qualifiedWorkspaceVoice.mockReturnValue(voiceResult.promise);
      const { container, rerender } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
          ?.click();
        await Promise.resolve();
      });
      expect(qualifiedWorkspaceVoice).toHaveBeenCalledOnce();
      rerender({
        settings:
          filter === 'exclusion'
            ? { excludeItems: ['setting:voice-model'] }
            : { includeItems: [] },
      });
      await flush();
      await act(async () => {
        voiceResult.resolve(voiceStatus);
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('[data-testid="model-select"]'),
      ).toBeNull();
    },
  );

  it('closes the panel, sends /model --fast, and reloads settings on fast-model pick', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    // Open the fast-model picker from Settings, then pick a model.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="dialog-shell"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      mockSessionActions.sendPrompt.mock.calls.some(
        // Workspace tab → the command carries the --project scope flag so the
        // fast-model choice persists to workspace settings, not the default.
        (c) => c[0] === '/model --fast fast-model-x --project',
      ),
    ).toBe(true);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/model --fast fast-model-x --project',
      expect.objectContaining({ suppressInputHistory: true }),
    );
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(settingsReload).toHaveBeenCalled();
  });

  it('matches a pinned fastModel to its exact ACP row before opening the picker (#12814)', async () => {
    const pinned = 'openai:shared-fast\0https://free-quota.example.com/v1';
    mockConnection.models = [
      {
        id: 'qwen-route:v1:a',
        baseModelId: 'shared-fast',
      },
      {
        id: 'qwen-route:v1:b',
        baseModelId: 'shared-fast',
      },
    ];
    testState.providers = [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: false,
        models: [
          {
            modelId: 'qwen-route:v1:a',
            baseModelId: 'shared-fast',
            name: 'A',
            baseUrl: 'https://exhausted-plan.example.com/v1',
            isCurrent: false,
            isRuntime: false,
          },
          {
            modelId: 'qwen-route:v1:b',
            baseModelId: 'shared-fast',
            name: 'B',
            baseUrl: 'https://free-quota.example.com/v1',
            isCurrent: false,
            isRuntime: false,
          },
        ],
      },
    ];
    testState.settings = [
      {
        key: 'fastModel',
        values: { effective: pinned, workspace: pinned },
      } as DaemonSettingDescriptor,
    ];
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const select = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(select?.getAttribute('data-current-model-id')).toBe(
      'qwen-route:v1:b',
    );
  });

  it.each([
    [
      'an active turn',
      () => {
        testState.sessionHasActivePrompt = true;
      },
    ],
    [
      'a streaming turn',
      () => {
        testState.streamingState = 'responding';
      },
    ],
    [
      'a Goal',
      () => {
        mockConnection.goalState = activeGoalSnapshot('keep working');
      },
    ],
  ])(
    'applies a settings UI language change during %s',
    async (_label, setup) => {
      const onToast = vi.fn();
      const onLanguageResolved = vi.fn();
      setup();
      const { container } = renderApp({ onToast, onLanguageResolved });
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="change-language-workspace"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await flush();

      expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
        'en',
        'workspace',
        expect.any(String),
      );
      // The switch has to reach the interface, not just the write: the
      // optimistic apply is what the user sees while the turn keeps running.
      expect(onLanguageResolved).toHaveBeenCalledWith('en');
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(onToast).not.toHaveBeenCalledWith('error', expect.anything());
    },
  );

  it.each([
    [
      'an active turn',
      () => {
        testState.sessionHasActivePrompt = true;
      },
      "The output language can't be changed while the session is busy. Try again when it's idle.",
    ],
    [
      'a streaming turn',
      () => {
        testState.streamingState = 'responding';
      },
      "The output language can't be changed while the session is busy. Try again when it's idle.",
    ],
    [
      'a Goal',
      () => {
        mockConnection.goalState = activeGoalSnapshot('keep working');
      },
      "The output language can't be changed while a Goal owns this session or its state is still loading.",
    ],
    [
      'a hydrating Goal state',
      () => {
        mockConnection.goalState = undefined;
      },
      "The output language can't be changed while a Goal owns this session or its state is still loading.",
    ],
  ])(
    'rejects a settings output language change during %s without a slash-command error',
    async (_label, setup, expectedToast) => {
      const onToast = vi.fn();
      setup();
      const { container } = renderApp({ onToast });
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="change-output-language"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await flush();

      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(onToast.mock.calls.filter(([level]) => level === 'error')).toEqual(
        [['error', expectedToast]],
      );
    },
  );

  it.each([['fast-model selection', ['open-fast-model', 'model-select']]])(
    'shows the Goal-specific rejection for a blocked %s',
    async (_label, actions) => {
      const onToast = vi.fn();
      mockConnection.goalState = activeGoalSnapshot('keep working');
      const { container } = renderApp({ onToast });
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();

      for (const action of actions) {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(`[data-testid="${action}"]`)
            ?.click();
          await Promise.resolve();
        });
      }

      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Slash commands are unavailable while a Goal owns the session or its state is loading.',
      );
    },
  );

  it.each([['fast-model selection', ['open-fast-model', 'model-select']]])(
    'blocks %s before the first stream event reaches the client',
    async (_label, actions) => {
      const onToast = vi.fn();
      testState.sessionHasActivePrompt = true;
      const { container } = renderApp({ onToast });
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();

      for (const action of actions) {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(`[data-testid="${action}"]`)
            ?.click();
          await Promise.resolve();
        });
      }

      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'error',
        "Slash commands can't be queued while a turn is running.",
      );
    },
  );

  it.each(['default(openai)', 'qwen-route:v1:opaque-route'])(
    'preserves the selected model route and display name after switching %s',
    async (modelId) => {
      mockConnection.models = [{ id: modelId, label: 'Auto' }];
      const summary = {
        authType: 'openai',
        modelId: 'default',
        baseUrl: 'https://models.example/v1',
        apiKey: '***',
        isRuntime: false,
      };
      mockSessionActions.setModel.mockResolvedValueOnce({
        _meta: { qwenModelSwitch: summary },
      });
      renderApp();
      await flush();

      act(() => testState.latestChatEditorProps?.onSelectModel?.(modelId));
      await flush();

      expect(mockSessionActions.setModel).toHaveBeenCalledWith(modelId);
      expect.soft(testState.latestChatEditorProps?.currentModel).toBe(modelId);
      expect(testState.latestChatEditorProps?.availableModels).toEqual([
        { id: modelId, label: 'Auto' },
      ]);
      expect(mockStore.dispatch).not.toHaveBeenCalled();
    },
  );

  it('updates the selected model without dispatching confirmation when the label is unavailable', async () => {
    mockConnection.models = [{ id: 'default(openai)' }];
    mockSessionActions.setModel.mockResolvedValueOnce({
      _meta: {
        qwenModelSwitch: {
          authType: 'openai',
          modelId: 'default',
          baseUrl: 'https://models.example/v1',
          apiKey: '***',
        },
      },
    });
    renderApp();
    await flush();

    act(() =>
      testState.latestChatEditorProps?.onSelectModel?.('default(openai)'),
    );
    await flush();

    expect(mockSessionActions.setModel).toHaveBeenCalledWith('default(openai)');
    expect(testState.latestChatEditorProps?.currentModel).toBe(
      'default(openai)',
    );
    expect(mockStore.dispatch).not.toHaveBeenCalled();
  });

  it('clears model selection busy state after a same-session reattach', async () => {
    const selection = deferred<void>();
    mockSessionActions.setModel.mockReturnValueOnce(selection.promise);
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    act(() => testState.latestModelManagement?.onSelectModel?.('qwen-next'));
    expect(testState.latestModelManagement?.busy).toBe(true);

    act(() => {
      testState.ownerVersion += 1;
      rerender();
    });
    await act(async () => {
      selection.resolve();
      await selection.promise;
    });

    expect(testState.latestModelManagement?.busy).toBe(false);
  });

  it('does not let an A-to-B-to-A model completion clear a newer selection', async () => {
    const firstSelection = deferred<void>();
    const secondSelection = deferred<void>();
    mockSessionActions.setModel
      .mockReturnValueOnce(firstSelection.promise)
      .mockReturnValueOnce(secondSelection.promise);
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    act(() => testState.latestModelManagement?.onSelectModel?.('model-a'));

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await flush();
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-1';
      rerender();
    });
    await flush();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    act(() => testState.latestModelManagement?.onSelectModel?.('model-b'));
    expect(testState.latestModelManagement?.busy).toBe(true);

    await act(async () => {
      firstSelection.resolve();
      await firstSelection.promise;
    });
    expect(testState.latestModelManagement?.busy).toBe(true);

    await act(async () => {
      secondSelection.resolve();
      await secondSelection.promise;
    });
    expect(testState.latestModelManagement?.busy).toBe(false);
  });

  it('does not let an A-to-B-to-A deletion affect the newer owner', async () => {
    const deletion = deferred<{
      removed: true;
      runtimeSync: { status: 'failed' };
    }>();
    const selection = deferred<void>();
    mockWorkspaceActions.deleteModel.mockReturnValueOnce(deletion.promise);
    mockSessionActions.setModel.mockReturnValueOnce(selection.promise);
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    act(() =>
      testState.latestModelManagement?.onDeleteModel?.({
        authType: 'api-key',
        modelId: 'old-model',
      }),
    );

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await flush();
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-1';
      rerender();
    });
    await flush();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    act(() => testState.latestModelManagement?.onSelectModel?.('model-b'));
    expect(testState.latestModelManagement?.busy).toBe(true);

    await act(async () => {
      deletion.resolve({
        removed: true,
        runtimeSync: { status: 'failed' },
      });
      await deletion.promise;
    });
    expect(testState.latestModelManagement?.busy).toBe(true);
    expect(mockStore.dispatch).not.toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        text: 'The change was saved, but running sessions could not be refreshed. Restart qwen serve before using the updated model list.',
      }),
    ]);

    await act(async () => {
      selection.resolve();
      await selection.promise;
    });
    expect(testState.latestModelManagement?.busy).toBe(false);
  });

  it('warns when a deleted model was saved but runtime sync failed', async () => {
    mockWorkspaceActions.deleteModel.mockResolvedValueOnce({
      removed: true,
      runtimeSync: { status: 'failed' },
    });
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      testState.latestModelManagement?.onDeleteModel?.({
        authType: 'api-key',
        modelId: 'old-model',
      });
      await Promise.resolve();
    });

    expect(mockStore.dispatch).toHaveBeenCalledWith([
      {
        type: 'status',
        promptId: expect.stringMatching(/^local-command:/),
        text: 'The change was saved, but running sessions could not be refreshed. Restart qwen serve before using the updated model list.',
      },
    ]);
  });

  it('does not publish stale deletion warnings into a replacement session', async () => {
    const deletion = deferred<{
      removed: true;
      requiresRestart: true;
      runtimeSync: { status: 'failed' };
    }>();
    mockWorkspaceActions.deleteModel.mockReturnValueOnce(deletion.promise);
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    act(() =>
      testState.latestModelManagement?.onDeleteModel?.({
        authType: 'api-key',
        modelId: 'old-model',
      }),
    );

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await flush();
    await act(async () => {
      deletion.resolve({
        removed: true,
        requiresRestart: true,
        runtimeSync: { status: 'failed' },
      });
      await deletion.promise;
    });

    expect(mockStore.dispatch).not.toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        text: 'The change was saved, but running sessions could not be refreshed. Restart qwen serve before using the updated model list.',
      }),
    ]);
    expect(mockStore.dispatch).not.toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        text: 'This change requires a restart to take effect.',
      }),
    ]);
  });

  it('does not report a stale deletion error in a replacement session', async () => {
    const deletion = deferred<never>();
    mockWorkspaceActions.deleteModel.mockReturnValueOnce(deletion.promise);
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    act(() =>
      testState.latestModelManagement?.onDeleteModel?.({
        authType: 'api-key',
        modelId: 'old-model',
      }),
    );

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await flush();
    await act(async () => {
      deletion.reject(new Error('delete failed'));
      await deletion.promise.catch(() => undefined);
    });

    expect(consoleError).not.toHaveBeenCalledWith(
      '[web-shell]',
      expect.stringContaining('delete failed'),
      expect.anything(),
    );
    consoleError.mockRestore();
  });

  it('sends /model --fast with --global when the fast-model picker is opened from the User tab', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-fast-model-user"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      mockSessionActions.sendPrompt.mock.calls.some(
        (c) => c[0] === '/model --fast fast-model-x --global',
      ),
    ).toBe(true);
  });

  it('keeps a secondary Voice user-scope write on the shared legacy setting route', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-voice-model-user"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(settingsSetValue).toHaveBeenCalledWith(
      'user',
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
  });

  it('syncs a workspace-scoped UI language without sending a prompt', async () => {
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    const onLanguageChange = vi.fn();
    const { container } = renderApp({ onLanguageChange });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(mockConnection.sessionId).toBe('session-1');
    mockSessionActions.refreshCommands.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-language-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'en',
      'workspace',
      '/work/secondary',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.refreshCommands).toHaveBeenCalledOnce();
    expect(onLanguageChange).not.toHaveBeenCalled();
  });

  it('offers the desktop Conversations folder section only inside the desktop shell', async () => {
    const browser = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(browser.container);
    await flush();
    expect(testState.latestSettingsDesktopConversationsSection).toBeNull();
    browser.unmount();

    (
      window as { __TAURI__?: { core?: { invoke?: () => Promise<unknown> } } }
    ).__TAURI__ = {
      core: {
        invoke: async () => ({ configuredDir: null, effectiveDir: null }),
      },
    };
    try {
      const desktop = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(desktop.container);
      await flush();
      expect(
        testState.latestSettingsDesktopConversationsSection,
      ).not.toBeNull();
      desktop.unmount();
    } finally {
      delete (window as { __TAURI__?: unknown }).__TAURI__;
    }
  });

  it('aligns the Settings workspace switcher with a secondary session and an explicit primary selection', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_settings', 'workspace_directories'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(mockConnection.sessionId).toBe('session-1');

    const workspaceSelect = () =>
      testState.latestSettingsWorkspaceControl as React.ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    const directories = () =>
      testState.latestSettingsWorkspaceDirectoriesSection as React.ReactElement<{
        workspaceCwd?: string;
      }>;

    // The default Settings surface reads the session workspace, not primary.
    expect(workspaceSelect().props.value).toBe('/work/secondary');
    expect(directories().props.workspaceCwd).toBe('/work/secondary');

    act(() => workspaceSelect().props.onValueChange('/work/primary'));
    await flush();
    expect(workspaceSelect().props.value).toBe('/work/primary');
    expect(directories().props.workspaceCwd).toBe('/work/primary');
    expect(testState.latestSettingsHookOptions).toEqual({
      workspaceCwd: '/work/primary',
      autoLoad: true,
      enabled: true,
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-language-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenLastCalledWith(
      'en',
      'workspace',
      '/work/primary',
    );

    act(() => workspaceSelect().props.onValueChange('/work/secondary'));
    await flush();
    expect(workspaceSelect().props.value).toBe('/work/secondary');
    expect(directories().props.workspaceCwd).toBe('/work/secondary');
    // Selecting the session workspace again unmounts the secondary bridge.
    expect(testState.latestSettingsHookOptions).toEqual({
      autoLoad: true,
      enabled: true,
    });
  });

  it('routes every workspace management selection to its clicked workspace', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/primary',
    } as DaemonProductSessionContext;
    Object.assign(mockWorkspace.capabilities, {
      v: 1,
      mode: 'native',
      workspaceCwd: '/work/primary',
      modelServices: [],
      features: [
        'workspace_settings',
        'workspace_skills_config_runtime',
        'channel_management',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as DaemonCapabilities);
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(mockConnection.sessionId).toBe('session-1');
    expect(testState.onOpenWorkspaceManagement).toBeTypeOf('function');

    for (const [index, target] of (
      ['mcp', 'skills', 'extensions'] as const
    ).entries()) {
      await act(async () => {
        testState.onOpenWorkspaceManagement?.(target, '/work/secondary');
      });
      await flush();
      expect(testState.latestPluginManagerProps).toMatchObject({
        initialTab: target,
        initialWorkspaceCwd: '/work/secondary',
        navigationRequest: index + 1,
      });
    }

    await act(async () => {
      testState.onOpenWorkspaceManagement?.('channels', '/work/secondary');
    });
    await flush();
    // Attribution no longer travels through props: the Channels page reads the
    // connection itself, so its own suite covers the client-id guard.
    expect(testState.latestChannelsManagerProps).toMatchObject({
      initialWorkspaceCwd: '/work/secondary',
      navigationRequest: 1,
    });

    await act(async () => {
      testState.onOpenWorkspaceManagement?.('settings', '/work/secondary');
    });
    await flush();
    expect(
      (
        testState.latestSettingsWorkspaceControl as React.ReactElement<{
          value: string;
        }>
      ).props.value,
    ).toBe('/work/secondary');

    const dialogTitles = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[data-dialog-title]'),
      ).map((node) => node.getAttribute('data-dialog-title'));

    await act(async () => {
      testState.onOpenWorkspaceManagement?.('context', '/work/secondary');
    });
    await flush();
    expect(dialogTitles()).toContain('Memory · secondary');

    await act(async () => {
      testState.onOpenWorkspaceManagement?.('hooks', '/work/secondary');
    });
    await flush();
    expect(dialogTitles()).toContain('Hooks · secondary');
  });

  it('maps a Chinese UI language choice to the daemon language code', async () => {
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/language ui zh-CN --project');
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'zh',
      'workspace',
      expect.any(String),
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('targets the settings workspace for a Live UI language change', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '/tmp/live';
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    const onError = vi.fn();
    const { container } = renderApp({ onError });
    await flush();
    await act(async () => {
      const settingsButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="open-sidebar-settings"]',
      );
      expect(settingsButton).not.toBeNull();
      settingsButton!.click();
    });
    await flush();

    await act(async () => {
      const languageButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="change-language-workspace"]',
      );
      expect(languageButton).not.toBeNull();
      languageButton!.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'en',
      'workspace',
      '/tmp/project',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('accepts project UI language changes in a Live session', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '/tmp/live';
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/tmp/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    act(() => {
      expect(
        testState.latestChatEditorProps?.onSubmit('/language ui en --project'),
      ).toBe(true);
    });
    await flush();

    expect(onToast).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'en',
      'workspace',
      '/tmp/project',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it.each(['live', 'standalone'] as const)(
    'refuses project UI language changes without a settings workspace (%s)',
    async (kind) => {
      mockConnection.sessionContext = { kind };
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();

      act(() => {
        testState.latestChatEditorProps?.onSubmit('/language ui en --project');
      });
      await flush();

      expect(onToast).toHaveBeenCalledWith(
        'info',
        'This action is available only in project conversations.',
      );
      expect(mockWorkspaceActions.setUiLanguage).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['/language ui --project en', 'en', 'workspace'],
    ['/language ui en --project', 'en', 'workspace'],
    ['/language ui --global ru', 'ru', 'user'],
    ['/language ui ru --global', 'ru', 'user'],
    ['/language ui --project ar', 'ar', 'workspace'],
    ['/language ui ar --global', 'ar', 'user'],
    ['/language ui zh-TW', 'zh-TW', 'user'],
  ])(
    'accepts UI language scope flags in %s',
    async (command, language, scope) => {
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();

      await act(async () => {
        expect(testState.latestChatEditorProps).toBeDefined();
        testState.latestChatEditorProps?.onSubmit(command);
        await Promise.resolve();
      });
      await flush();

      expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
        language,
        scope,
        expect.any(String),
      );
      expect(onToast).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );

  it.each([
    '/language ui --project --global en',
    '/language ui en --global --project',
  ])('rejects conflicting UI language scope flags in %s', async (command) => {
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(command);
      await Promise.resolve();
    });
    await flush();

    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Usage:'),
    );
    expect(mockWorkspaceActions.setUiLanguage).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('documents UI language scope flags in local command usage', async () => {
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/language');
      await Promise.resolve();
    });
    await flush();

    expect(mockStore.dispatch).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'status',
        text: expect.stringContaining('[--project|--global]'),
      }),
    ]);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('sends /language output for a model output language change from Settings', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-output-language"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      mockSessionActions.sendPrompt.mock.calls.some(
        (c) => c[0] === '/language output English',
      ),
    ).toBe(true);
  });

  it('sends auto when the model output language is cleared in Settings', async () => {
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-output-language-auto"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      mockSessionActions.sendPrompt.mock.calls.some(
        (c) => c[0] === '/language output auto',
      ),
    ).toBe(true);
  });

  it('does not create a session for a settings UI language change', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-language-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'en',
      'workspace',
      expect.any(String),
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.refreshCommands).not.toHaveBeenCalled();
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
  });

  it('does not name a session created by a settings output-language change', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-output-language"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      mockSessionActions.sendPrompt.mock.calls.some(
        (c) => c[0] === '/language output English',
      ),
    ).toBe(true);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/language output English',
      expect.objectContaining({ suppressInputHistory: true }),
    );
    expect(mockSessionActions.createSession).toHaveBeenCalled();
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
  });

  it.each([
    ['open-fast-model', '--project'],
    ['open-fast-model-user', '--global'],
  ] as const)(
    'does not name a session created by a fast-model change (%s)',
    async (openTestId, scopeFlag) => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      const { container } = renderApp();
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(`[data-testid="${openTestId}"]`)
          ?.click();
        await Promise.resolve();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
          ?.click();
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(
          mockSessionActions.sendPrompt.mock.calls.some(
            (c) => c[0] === `/model --fast fast-model-x ${scopeFlag}`,
          ),
        ).toBe(true);
      });

      expect(mockSessionActions.createSession).toHaveBeenCalled();
      expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
    },
  );

  it('resynchronizes the catalog when a settings prompt admission is ambiguous', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const lostResponse = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
      options?.onAdmissionStarted?.();
      return lostResponse.promise;
    });
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-output-language"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });

    await act(async () => {
      lostResponse.reject(new Error('response lost after admission started'));
      await Promise.resolve();
    });

    expect(
      sessionCatalogController.promptAdmissionUncertain,
    ).toHaveBeenCalledOnce();
    expect(
      sessionCatalogController.promptAdmissionUncertain,
    ).toHaveBeenCalledWith('/tmp/project');
  });

  it('marks the chat view aria-hidden while a panel is shown', async () => {
    const { container } = renderApp();
    await flush();
    expect(
      container
        .querySelector('[data-testid="submit"]')
        ?.closest('[aria-hidden="true"]'),
    ).toBeNull();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container
        .querySelector('[data-testid="submit"]')
        ?.closest('[aria-hidden="true"]'),
    ).not.toBeNull();
  });

  it('closes an open panel when resuming a session via /resume', async () => {
    // Resuming a session must surface that chat, not leave it hidden behind an
    // open Settings/Status panel — mirrors createNewSession / loadSidebarSession.
    const { container } = renderApp();
    await flush();

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();

    testState.prompt = '/resume session-2';
    await clickSubmit(container);
    await flush();

    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-2', {
      workspaceCwd: undefined,
    });
  });

  it('dispatches rename only after the current session name changes', async () => {
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({ onSessionChange });
    await flush();

    expect(onSessionChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'rename' }),
    );

    act(() => {
      mockConnection.displayName = 'Renamed Session';
      rerender({ onSessionChange });
    });

    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'rename',
      sessionId: 'session-1',
      newName: 'Renamed Session',
    });
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
      'Renamed Session',
    );

    onSessionChange.mockClear();
    act(() => {
      rerender({ onSessionChange });
    });
    expect(onSessionChange).not.toHaveBeenCalled();
  });

  it('does not report an existing title loaded during a session switch as a rename', async () => {
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({ onSessionChange });
    await flush();

    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.displayName = undefined;
      rerender({ onSessionChange });
    });
    act(() => {
      mockConnection.displayName = 'Existing Session';
      rerender({ onSessionChange });
    });

    expect(sessionCatalogController.renamed).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'rename' }),
    );
  });

  it('does not report an existing title when the same session id changes workspace', async () => {
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({ onSessionChange });
    await flush();

    act(() => {
      mockConnection.workspaceCwd = '/tmp/other';
      mockConnection.displayName = 'Existing Other Session';
      rerender({ onSessionChange });
    });

    expect(sessionCatalogController.renamed).not.toHaveBeenCalled();
    expect(onSessionChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'rename' }),
    );
  });

  it('handles a rename event before the session workspace is known', async () => {
    mockConnection.workspaceCwd = undefined;
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({ onSessionChange });
    await flush();

    act(() => {
      mockConnection.displayName = 'Renamed before workspace';
      rerender({ onSessionChange });
    });

    expect(sessionCatalogController.renamed).not.toHaveBeenCalled();
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'rename',
      sessionId: 'session-1',
      newName: 'Renamed before workspace',
    });
  });

  it('patches and resynchronizes the catalog after a confirmed /rename', async () => {
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionChange });
    await flush();

    testState.prompt = '/rename Catalog title';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.renameSession).toHaveBeenCalledWith(
      'Catalog title',
    );
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
      'Catalog title',
    );
    expect(onSessionChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'rename' }),
    );

    act(() => {
      mockConnection.displayName = 'Catalog title';
      rerender({ onSessionChange });
    });
    expect(sessionCatalogController.renamed).toHaveBeenCalledTimes(1);
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'rename',
      sessionId: 'session-1',
      newName: 'Catalog title',
    });
  });

  it('uses the exact standalone route for /rename in a standalone chat', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.displayName = 'Old standalone title';
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    testState.prompt = '/rename Standalone title';
    await clickSubmit(container);
    await flush();

    expect(mockWorkspace.client.renameStandaloneSession).toHaveBeenCalledWith(
      'session-1',
      'Standalone title',
    );
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.sessionName).toBe(
      'Standalone title',
    );
  });

  it('rejects programmatic attachments in a standalone chat', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    let accepted: boolean | void;
    act(() => {
      accepted = testState.latestChatEditorProps?.onSubmit('hello', [
        { data: 'image-data', media_type: 'image/png' },
      ]);
    });

    expect(accepted).toBe(false);
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('allows session attachments in a standalone chat when supported', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['session_attachments'];
    renderApp();
    await flush();

    let accepted: boolean | void;
    act(() => {
      accepted = testState.latestChatEditorProps?.onSubmit('hello', [
        { data: 'image-data', media_type: 'image/png' },
      ]);
    });
    await flush();

    expect(accepted).toBe(true);
    expect(testState.latestChatEditorProps?.attachmentsEnabled).toBe(true);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        images: [{ data: 'image-data', media_type: 'image/png' }],
      }),
    );
  });

  it('keeps project navigation without dispatching slash commands to workspace routes in a standalone chat', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();

    expect(testState.latestSettingsHookOptions).toEqual({
      autoLoad: true,
      enabled: true,
    });
    expect(testState.latestProvidersHookOptions).toEqual({
      autoLoad: false,
      enabled: false,
    });
    expect(testState.latestChatEditorProps).toMatchObject({
      builtinAtProviders: false,
      composerScopeKey: 'standalone',
      workspaceFeaturesEnabled: false,
    });
    mockWorkspaceActions.loadMcpStatus.mockClear();
    mockWorkspaceActions.loadPreflight.mockClear();
    mockWorkspaceActions.loadProviders.mockClear();
    mockWorkspaceActions.loadEnv.mockClear();

    for (const command of [
      '/mcp',
      '/skills',
      '/tools',
      '/agents',
      '/extensions manage',
      '/goal',
      '/model --vision qwen-vl',
      '/resume',
      '/delete',
      '/release',
    ]) {
      act(() => {
        expect(testState.latestChatEditorProps?.onSubmit(command)).toBe(true);
      });
    }
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-sidebar-theme"]',
        )
        ?.click();
    });
    act(() => {
      expect(testState.latestChatEditorProps?.onSubmit('/status')).toBe(true);
    });
    await flush();

    expect(mockWorkspaceActions.loadMcpStatus).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.loadPreflight).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.loadProviders).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.loadEnv).not.toHaveBeenCalled();
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledTimes(10);
  });

  it('allows ordinary shell commands in a standalone chat', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    renderApp();
    await flush();

    act(() => {
      expect(testState.latestChatEditorProps?.onSubmit('!pwd')).toBe(true);
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('pwd');
    });

    expect(sessionCatalogController.invalidateWorkspace).not.toHaveBeenCalled();
  });

  it('routes an exact /resume through the standalone context', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    renderApp();
    await flush();

    act(() => {
      expect(
        testState.latestChatEditorProps?.onSubmit(
          '/resume standalone-session-2',
        ),
      ).toBe(true);
    });
    await flush();

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'standalone-session-2',
      {
        workspaceCwd: undefined,
        sessionContext: { kind: 'standalone' },
      },
    );
  });

  it('routes /new through the existing Live-specific path', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    renderApp();
    await flush();

    act(() => {
      expect(testState.latestChatEditorProps?.onSubmit('/new')).toBe(true);
    });
    await flush();

    expect(mockWorkspace.client.startLive).toHaveBeenCalledOnce();
    expect(mockWorkspace.client.startLive).toHaveBeenCalledWith('new');
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('opens an ordinary task from the sidebar New task in a Live chat', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      workspaceCwd: '/workspace',
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/internal/conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.clearSession.mockImplementation(async () => {
      mockConnection.sessionId = undefined;
      mockConnection.sessionContext = undefined;
    });
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      rerender();
      await flush();
    });

    expect(mockWorkspace.client.startLive).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('task prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace',
        sessionContext: { kind: 'workspace', cwd: '/workspace' },
      }),
    );
  });

  it('opens a standalone draft from a Live chat when no primary is trusted', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: false },
        {
          id: 'live',
          cwd: '/internal/conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.clearSession.mockImplementation(async () => {
      mockConnection.sessionId = undefined;
    });
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      rerender();
      await flush();
    });

    expect(mockWorkspace.client.startLive).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('task prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionContext: { kind: 'standalone' } }),
    );
  });

  it('opens a plain draft from New task in a Live chat when no draft target exists', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: false },
        {
          id: 'live',
          cwd: '/internal/conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    } as typeof mockWorkspace.capabilities;
    // Mirrors production `clearSession`: the session id always goes, but the
    // connection's session context only goes when the caller asks to drop it
    // — which is exactly what the leave-Live fallback has to do, because an
    // undefined pending context means "inherit from the connection".
    mockSessionActions.clearSession.mockImplementation(
      async (options?: { dropSessionContext?: boolean }) => {
        mockConnection.sessionId = undefined;
        if (options?.dropSessionContext) {
          mockConnection.sessionContext = undefined;
        }
      },
    );
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      rerender();
      await flush();
    });

    expect(mockWorkspace.client.startLive).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      dropSessionContext: true,
      preserveFirstPrompt: true,
    });
    expect(mockConnection.sessionContext).toBeUndefined();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('task prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: undefined,
        sessionContext: undefined,
      }),
    );
  });

  it('keeps a legacy Live runtime cwd out of workspace product context', async () => {
    mockConnection.sessionContext = undefined;
    mockConnection.workspaceCwd = '/internal/conversations';
    mockWorkspace.capabilities = {
      workspaceCwd: '/workspace',
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          trusted: true,
        },
        {
          id: 'live',
          cwd: '/internal/conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    } as typeof mockWorkspace.capabilities;

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps).toMatchObject({
      atWorkspaceCwd: undefined,
      composerScopeKey: 'live',
      workspaceFeaturesEnabled: false,
    });
    expect(testState.latestSettingsHookOptions).toEqual({
      autoLoad: true,
      enabled: true,
    });
    expect(testState.latestProvidersHookOptions).toEqual({
      autoLoad: false,
      enabled: false,
    });
  });

  it('creates an explicit standalone draft without workspace-only fields', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first standalone prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith({
      sessionContext: { kind: 'standalone' },
      modelServiceId: 'qwen',
      approvalMode: 'default',
      keepOnNavigation: true,
      navigationOutcome: {
        bound: true,
        retainAttachedSession: expect.any(Function),
      },
      sourceVersion: expect.any(Number),
      getCurrentSourceVersion: expect.any(Function),
    });
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        'first standalone prompt',
        expect.any(Object),
      );
    });
  });

  it('keeps a pending standalone model selection when options hydrate late', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.currentModel = undefined;
    mockConnection.models = [];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/model qwen3-max');
      await Promise.resolve();
    });

    await act(async () => {
      mockConnection.currentModel = 'qwen-default';
      mockConnection.currentMode = 'yolo';
      rerender();
      await flush();
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first standalone prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith({
      sessionContext: { kind: 'standalone' },
      modelServiceId: 'qwen3-max',
      approvalMode: 'yolo',
      keepOnNavigation: true,
      navigationOutcome: {
        bound: true,
        retainAttachedSession: expect.any(Function),
      },
      sourceVersion: expect.any(Number),
      getCurrentSourceVersion: expect.any(Function),
    });
  });

  it('hydrates the standalone model from late options when nothing is pending', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.currentModel = undefined;
    mockConnection.models = [];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/workspace',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      mockConnection.currentModel = 'qwen-default';
      rerender();
      await flush();
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first standalone prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith({
      sessionContext: { kind: 'standalone' },
      modelServiceId: 'qwen-default',
      approvalMode: 'default',
      keepOnNavigation: true,
      navigationOutcome: {
        bound: true,
        retainAttachedSession: expect.any(Function),
      },
      sourceVersion: expect.any(Number),
      getCurrentSourceVersion: expect.any(Function),
    });
  });

  it('ignores a stale standalone unarchive result after navigation', async () => {
    const sourceSessionId = 'standalone-recovery-source';
    const nextSessionId = 'standalone-recovery-next';
    const unarchive = deferred<{
      unarchived: string[];
      alreadyActive: string[];
      notFound: string[];
      errors: Array<{ sessionId: string; message: string }>;
    }>();
    mockConnection.sessionId = sourceSessionId;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      creationRecovery: { state: 'creating', sessionId: sourceSessionId },
    };
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId: sourceSessionId,
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mockWorkspace.client.unarchiveStandaloneSessions.mockReturnValueOnce(
      unarchive.promise,
    );
    const { container, rerender } = renderApp();
    await flush();

    const buttonNamed = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === label,
      );
    await act(async () => {
      buttonNamed('Check status')?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(buttonNamed('Unarchive')).toBeDefined();
    });
    act(() => buttonNamed('Unarchive')?.click());
    expect(
      mockWorkspace.client.unarchiveStandaloneSessions,
    ).toHaveBeenCalledWith([sourceSessionId]);

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = nextSessionId;
      mockConnection.standaloneSession = {
        creationRecovery: { state: 'creating', sessionId: nextSessionId },
      };
      rerender();
    });
    await flush();
    await act(async () => {
      unarchive.resolve({
        unarchived: [],
        alreadyActive: [],
        notFound: [sourceSessionId],
        errors: [],
      });
      await unarchive.promise;
    });

    expect(container.textContent).toContain('Creation may have succeeded');
    expect(container.textContent).not.toContain(
      'No conversation exists for the reserved ID',
    );
  });

  it('reports a recovered standalone load failure without reverting to archived', async () => {
    const sessionId = 'standalone-recovery-source';
    mockConnection.sessionId = sessionId;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      creationRecovery: { state: 'creating', sessionId },
    };
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId,
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mockWorkspace.client.unarchiveStandaloneSessions.mockResolvedValue({
      unarchived: [sessionId],
      alreadyActive: [],
      notFound: [],
      errors: [],
    });
    mockSessionActions.loadSession.mockRejectedValue(new Error('load failed'));
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    const buttonNamed = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === label,
      );
    await act(async () => buttonNamed('Check status')?.click());
    await vi.waitFor(() => expect(buttonNamed('Unarchive')).toBeDefined());

    await act(async () => buttonNamed('Unarchive')?.click());

    expect(container.textContent).not.toContain(
      'The recovered conversation is archived',
    );
    expect(onToast).toHaveBeenCalledWith('error', 'load failed');
    expect(onToast).not.toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Failed to unarchive'),
    );
  });

  it('re-enables standalone directory repair after reload replaces the owner', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      errorCode: 'working_directory_missing',
    };
    mockSessionActions.reloadSession.mockImplementationOnce(async () => {
      testState.ownerVersion += 1;
    });
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();
    const repairButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Repair directory',
      );

    await act(async () => repairButton()?.click());

    expect(
      mockWorkspace.client.repairStandaloneSessionDirectory,
    ).toHaveBeenCalledWith('session-1');
    expect(repairButton()).toBeDefined();
    expect(repairButton()?.disabled).toBe(false);
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'The private working directory was repaired.',
    );
  });

  it('reconciles a confirmed rename after its source attachment is replaced', async () => {
    const rename = deferred<void>();
    mockSessionActions.renameSession.mockReturnValueOnce(rename.promise);
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/rename Delayed title';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.renameSession).toHaveBeenCalledWith(
        'Delayed title',
      );
    });

    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/other';
      rerender();
    });
    sessionCatalogController.renamed.mockClear();

    await act(async () => {
      rename.resolve();
      await rename.promise;
    });

    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
      'Delayed title',
    );
  });

  it('reconciles a name reused after the session loaded a different title', async () => {
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/rename Reused title';
    await clickSubmit(container);
    await flush();

    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.displayName = 'Other session';
      rerender();
    });
    act(() => {
      mockConnection.sessionId = 'session-1';
      mockConnection.displayName = 'Externally renamed';
      rerender();
    });
    sessionCatalogController.renamed.mockClear();

    testState.prompt = '/rename Reused title';
    await clickSubmit(container);
    await flush();

    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
      'Reused title',
    );
  });

  it('routes model sub-dialogs and liveSetup to the selected secondary workspace in Settings', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/primary',
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_settings',
        'workspace_qualified_rest_core',
        'workspace_qualified_voice',
        'live_setup',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;

    const makeModelSetting = (
      key: string,
      workspaceVal: string,
      userVal?: string,
    ): DaemonSettingDescriptor => ({
      key,
      type: 'string',
      label: key,
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: {
        effective: workspaceVal,
        workspace: workspaceVal,
        ...(userVal !== undefined ? { user: userVal } : {}),
      },
    });

    testState.settings = [
      makeModelSetting('fastModel', 'primary-fast'),
      makeModelSetting('visionModel', 'openai:primary-vision'),
      makeModelSetting('voiceModel', 'primary-voice'),
      makeModelSetting('imageModel', 'openai:primary-image'),
      makeModelSetting('modelFallbacks', 'primary-fb'),
      makeModelSetting('advisorModel', '', 'openai:user-advisor'),
    ];
    testState.settingsByWorkspace['/work/secondary'] = [
      makeModelSetting('fastModel', 'secondary-fast'),
      makeModelSetting('visionModel', 'openai:secondary-vision'),
      makeModelSetting('voiceModel', 'secondary-voice'),
      makeModelSetting('imageModel', 'openai:secondary-image'),
      makeModelSetting('modelFallbacks', 'secondary-fb-1,secondary-fb-2'),
      makeModelSetting('advisorModel', '', 'openai:user-advisor'),
    ];

    const secondarySetWorkspaceSetting = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const secondaryImageModelConfigurations = vi.fn().mockResolvedValue({
      models: [
        {
          modelId: 'qwen-image-2',
          imageModel: 'openai:qwen-image-2',
          authType: 'openai',
          name: 'Qwen Image 2',
        },
      ],
    });
    const baseWorkspaceByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseWorkspaceByCwd ? baseWorkspaceByCwd(cwd) : {}),
      setWorkspaceSetting:
        cwd === '/work/secondary'
          ? secondarySetWorkspaceSetting
          : vi.fn().mockResolvedValue({ requiresRestart: false }),
      imageModelConfigurations:
        cwd === '/work/secondary'
          ? secondaryImageModelConfigurations
          : vi.fn().mockResolvedValue({ models: [] }),
    }));

    mockWorkspace.client.modelConfigurations = vi.fn().mockResolvedValue({
      models: [
        {
          key: 'cfg-1',
          modelId: 'advisor-pro',
          authType: 'openai',
          advisorModel: 'openai:advisor-pro',
        },
      ],
    });
    testState.providers = [
      {
        authType: 'openai',
        models: [
          {
            modelId: 'advisor-pro',
            configurationKey: 'cfg-1',
          },
        ],
      } as unknown as (typeof testState.providers)[number],
    ];

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    // Primary settings panel starts with liveSetup wired.
    expect(testState.latestSettingsState?.liveSetup).toBeDefined();

    // Switch Settings workspaceControl to /work/secondary.
    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as React.ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    // Secondary bridge must preserve liveSetup instead of dropping it.
    expect(testState.latestSettingsState?.liveSetup).toBeDefined();

    // 1) fastModel in workspace scope: reads secondary, writes via workspaceByCwd,
    //    reloads secondary, does NOT close Settings or send /model --fast to chat.
    mockSessionActions.sendPrompt.mockClear();
    settingsSetValue.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    const fastPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(fastPicker?.getAttribute('data-current-model-id')).toBe(
      'secondary-fast',
    );
    await act(async () => {
      fastPicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'fastModel',
      'fast-model-x',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).not.toBeNull();

    // 2) modelFallbacks in workspace scope: reads secondary, writes secondary, reloads secondary.
    secondarySetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-modelFallbacks-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const fallbacksConfirm = container.querySelector<HTMLButtonElement>(
      '[data-testid="fallbacks-confirm"]',
    );
    expect(fallbacksConfirm?.getAttribute('data-current-fallbacks')).toBe(
      JSON.stringify(['secondary-fb-1', 'secondary-fb-2']),
    );
    await act(async () => {
      fallbacksConfirm?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'modelFallbacks',
      'fast-model-x',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 3) visionModel in workspace scope: reads secondary, writes secondary, reloads secondary.
    secondarySetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-visionModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const visionPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(visionPicker?.getAttribute('data-current-model-id')).toBe(
      'secondary-vision(openai)',
    );
    await act(async () => {
      visionPicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'visionModel',
      'fast-model-x',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 4) imageModel in workspace scope: loads catalog for /work/secondary, reads secondary,
    //    writes secondary, reloads secondary.
    secondarySetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-imageModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondaryImageModelConfigurations).toHaveBeenCalled();
    const imagePicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(imagePicker?.getAttribute('data-current-model-id')).toBe(
      'openai:secondary-image',
    );
    await act(async () => {
      imagePicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(secondarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'imageModel',
      'openai:qwen-image-2',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 5) voiceModel in workspace scope: routes through secondary voice target, reads secondary,
    //    writes secondary via workspaceById, reloads secondary.
    rootWorkspaceVoice.mockClear();
    qualifiedWorkspaceVoice.mockClear();
    qualifiedSetWorkspaceSetting.mockClear();
    secondarySettingsReload.mockClear();
    qualifiedWorkspaceVoice.mockResolvedValue(
      voiceWorkspaceStatus('/work/secondary'),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(mockWorkspace.client.workspaceById).toHaveBeenCalledWith(
      'secondary',
    );
    expect(qualifiedWorkspaceVoice).toHaveBeenCalledWith(undefined, {
      refreshModels: true,
    });
    expect(rootWorkspaceVoice).not.toHaveBeenCalled();
    const voicePicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(voicePicker?.getAttribute('data-current-model-id')).toBe(
      'secondary-voice',
    );
    await act(async () => {
      voicePicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();

    // 6) advisorModel in user scope: writes global user scope and reloads both secondary and primary.
    settingsSetValue.mockClear();
    settingsReload.mockClear();
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-advisorModel-user"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const advisorPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(advisorPicker?.getAttribute('data-current-model-id')).toBe(
      'openai:user-advisor',
    );
    await act(async () => {
      advisorPicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(settingsSetValue).toHaveBeenCalledWith(
      'user',
      'advisorModel',
      'openai:advisor-pro',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsReload).toHaveBeenCalledTimes(1);
  });

  it('routes model sub-dialogs to primary when a secondary session switches Settings to primary', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_settings',
        'workspace_qualified_rest_core',
        'workspace_qualified_voice',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.settingsByWorkspace['/work/primary'] = [
      {
        key: 'voiceModel',
        type: 'string',
        label: 'Voice Model',
        category: 'Model',
        requiresRestart: false,
        default: '',
        values: { effective: 'primary-voice', workspace: 'primary-voice' },
      },
    ];
    rootWorkspaceVoice.mockResolvedValue(voiceWorkspaceStatus('/work/primary'));

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as React.ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/primary'));
    await flush();

    rootWorkspaceVoice.mockClear();
    qualifiedWorkspaceVoice.mockClear();
    settingsSetValue.mockClear();
    settingsReload.mockClear();
    secondarySettingsReload.mockClear();
    qualifiedSetWorkspaceSetting.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(rootWorkspaceVoice).toHaveBeenCalledWith(undefined, {
      refreshModels: true,
    });
    expect(qualifiedWorkspaceVoice).not.toHaveBeenCalled();
    const voicePicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(voicePicker?.getAttribute('data-current-model-id')).toBe(
      'primary-voice',
    );
    await act(async () => {
      voicePicker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(settingsSetValue).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsReload).toHaveBeenCalledTimes(1);

    // A workspace-scope fastModel pick for the primary target must refresh the
    // primary settings too: the write went through the qualified client, so the
    // legacy primary cache would otherwise stay stale.
    const primarySetWorkspaceSetting = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      setWorkspaceSetting:
        cwd === '/work/primary'
          ? primarySetWorkspaceSetting
          : vi.fn().mockResolvedValue({ requiresRestart: false }),
    }));
    settingsSetValue.mockClear();
    settingsReload.mockClear();
    secondarySettingsReload.mockClear();
    mockSessionActions.sendPrompt.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(primarySetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'fastModel',
      'fast-model-x',
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(settingsReload).toHaveBeenCalledTimes(1);
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
  });

  it('closes an open model sub-dialog without writing when the Settings workspace changes', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/primary',
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_settings', 'workspace_qualified_rest_core'],
      workspaces: [
        { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
        { id: 'third', cwd: '/work/third', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const workspaceSelect = () =>
      testState.latestSettingsWorkspaceControl as React.ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect().props.onValueChange('/work/secondary'));
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();

    const secondarySetWorkspaceSetting = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const baseByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseByCwd ? baseByCwd(cwd) : {}),
      setWorkspaceSetting: secondarySetWorkspaceSetting,
    }));
    settingsSetValue.mockClear();

    // Switching the Settings workspace while the picker is open must close it:
    // the pending selection belongs to the workspace it was opened for.
    act(() => workspaceSelect().props.onValueChange('/work/third'));
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
    expect(secondarySetWorkspaceSetting).not.toHaveBeenCalled();
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('offers a model only the selected Settings workspace declares', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/primary',
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_settings', 'workspace_qualified_rest_core'],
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
        models: [{ modelId: 'primary-only(openai)', name: 'Primary Only' }],
      } as unknown as (typeof testState.providers)[number],
    ];
    testState.providersByWorkspace['/work/secondary'] = [
      {
        kind: 'model_provider',
        authType: 'openai',
        current: true,
        models: [{ modelId: 'secondary-only(openai)', name: 'Secondary Only' }],
      } as unknown as (typeof testState.providers)[number],
    ];

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as React.ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });

    expect(testState.latestScopedProvidersHookOptions?.workspaceCwd).toBe(
      '/work/secondary',
    );
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    const offered = (
      JSON.parse(picker?.getAttribute('data-models') ?? '[]') as Array<{
        id: string;
      }>
    ).map((model) => model.id);
    expect(offered).toContain('secondary-only(openai)');
    expect(offered).not.toContain('primary-only(openai)');
  });
});
