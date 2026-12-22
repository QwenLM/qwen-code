import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionContextStatus,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import {
  createDeferred,
  createModelRefreshHarness,
  reasoningConfigOptions,
} from '../../test/daemon-session-actions';
import {
  beginModelStateRead,
  isModelsOnlyContext,
  mapReasoningControls,
  recordModelStateOrder,
} from './mappers.js';
import { applyModelRefreshToConnection } from './session-model-sync.js';

describe('model catalog refresh races', () => {
  it('forwards a session-only return and reconciles the recorded history', async () => {
    const h = createModelRefreshHarness();
    const models = {
      currentModelId: 'previous',
      _meta: { modelHistory: [{ id: 'old-model' }, { id: 'previous' }] },
    };
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { models },
    });
    await h.actions.setModel('previous', { persistDefault: false });
    expect(h.session.setModel).toHaveBeenCalledWith('previous', {
      persistDefault: false,
    });
    expect(h.getConnection().context?.state.models).toEqual(models);
  });

  it('invalidates a previous selector when its endpoint disappeared but its name survived', async () => {
    const h = createModelRefreshHarness();
    const models = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model' }, { modelId: 'same' }],
      _meta: { modelHistory: [{ name: 'same' }, { id: 'old-model' }] },
    };
    h.replaceConnection({
      ...h.getConnection(),
      context: {
        ...h.context,
        state: {
          models: {
            ...models,
            _meta: { modelHistory: [{ id: 'same' }, { id: 'old-model' }] },
          },
        },
      },
    });
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { models },
    });
    await h.actions.refreshModels();
    expect(h.getConnection().context?.state.models).toEqual(models);
  });

  it('keeps the old catalog and selection during a failed provider readback', async () => {
    const h = createModelRefreshHarness();
    h.replaceConnection({
      ...h.getConnection(),
      workflowModeStatus: 'unsupported',
    });
    const before = h.getConnection();
    const providers = createDeferred<DaemonWorkspaceProvidersStatus>();
    h.workspace.workspaceProviders.mockReturnValue(providers.promise);
    const refresh = h.actions.refreshModels();
    await vi.waitFor(() =>
      expect(h.workspace.workspaceProviders).toHaveBeenCalledOnce(),
    );
    const pending = h.getConnection();
    providers.reject(new Error('providers offline'));
    await expect(refresh).rejects.toThrow('providers offline');
    for (const state of [pending, h.getConnection()]) {
      expect(state.models).toBe(before.models);
      expect(state.currentModel).toBe(before.currentModel);
    }
    expect(h.session.context).toHaveBeenCalledOnce();
  });

  it('keeps a model and its reasoning selected during a background reload', async () => {
    const h = createModelRefreshHarness();
    h.replaceConnection({
      ...h.getConnection(),
      models: [{ id: 'old-model' }, { id: 'new-model' }],
    });
    const reload = createDeferred<{ status: string }>();
    h.workspace.reloadModelProviders.mockReturnValue(reload.promise);
    const refresh = h.actions.refreshModels();
    await vi.waitFor(() =>
      expect(h.workspace.reloadModelProviders).toHaveBeenCalledOnce(),
    );
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: {
        models: {
          currentModelId: 'new-model',
          availableModels: [{ modelId: 'new-model' }],
        },
        configOptions: reasoningConfigOptions('medium'),
      },
    });
    await h.actions.setModel('new-model');
    const pending = h.getConnection();
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { models: { currentModelId: 'old-model', availableModels: [] } },
    });
    reload.resolve({ status: 'applied' });
    await refresh;
    expect(h.getConnection().models).toEqual([]);
    for (const state of [pending, h.getConnection()]) {
      expect(state.currentModel).toBe('new-model');
      expect(state.reasoning?.effort).toBe('medium');
    }
    expect(
      (
        h.getConnection().context?.state.models as
          | { currentModelId?: string }
          | undefined
      )?.currentModelId,
    ).toBe('new-model');
  });

  it('ignores an older context selection after refreshing the catalog', async () => {
    const h = createModelRefreshHarness();
    const stale = createDeferred<DaemonSessionContextStatus>();
    const staleModels = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model' }],
      _meta: { modelHistory: [{ id: 'old-model', name: 'stale' }] },
    };
    const freshModels = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model' }],
      _meta: {
        modelHistory: [
          { id: 'previous', name: 'previous' },
          { id: 'old-model', name: 'fresh' },
        ],
      },
    };
    const staleConfigOptions = reasoningConfigOptions('low');
    const freshConfigOptions = reasoningConfigOptions('medium');
    h.replaceConnection({
      ...h.getConnection(),
      context: {
        ...h.context,
        state: { ...h.context.state, models: staleModels },
      },
    });
    h.session.context.mockReturnValueOnce(stale.promise);
    const read = h.actions.getContext({ silent: true });
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { ...h.context.state, models: freshModels },
    });
    await h.actions.refreshModels();
    expect(h.getConnection().currentModel).toBe('old-model');
    expect(h.getConnection().context?.state.models).toEqual(freshModels);
    const refreshed = h.getConnection();
    recordModelStateOrder(freshModels, beginModelStateRead());
    h.replaceConnection({
      ...refreshed,
      currentMode: 'code',
      reasoning: mapReasoningControls(freshConfigOptions),
      context: refreshed.context
        ? {
            ...refreshed.context,
            state: {
              ...refreshed.context.state,
              configOptions: freshConfigOptions,
              modes: { currentModeId: 'code' },
            },
          }
        : undefined,
    });
    stale.resolve({
      ...h.context,
      state: {
        ...h.context.state,
        models: staleModels,
        configOptions: staleConfigOptions,
        modes: {
          currentModeId: 'plan',
          _meta: { planExecutionMode: 'on-request' },
        },
      },
    });
    await read;
    const settled = h.getConnection();
    expect(settled.currentModel).toBe('old-model');
    expect(settled.context?.state.models).toEqual(freshModels);
    expect(settled.context?.state.configOptions).toEqual(freshConfigOptions);
    expect(settled.reasoning?.effort).toBe('medium');
    expect(settled.currentMode).toBe('code');
    expect(settled.planExecutionMode).toBeUndefined();
  });

  it('keeps a refreshed catalog when an older config read finishes', async () => {
    const h = createModelRefreshHarness();
    h.replaceConnection({
      ...h.getConnection(),
      workflowModeStatus: 'unsupported',
      context: { ...h.context, state: {} },
    });
    h.context.state.models = {
      currentModelId: 'old-model',
      _meta: { modelHistory: [{ name: 'gone' }, { id: 'old-model' }] },
      availableModels: [
        { modelId: 'old-model', contextLimit: 4096 },
        { modelId: 'new-model' },
      ],
    };
    const stale = createDeferred<DaemonSessionContextStatus>();
    h.session.context.mockReturnValueOnce(stale.promise);
    await h.actions.setReasoningEffort('medium');
    expect(h.session.context).toHaveBeenCalledOnce();
    await h.actions.refreshModels();
    const refreshed = h.getConnection();
    expect(refreshed.models?.map((model) => model.id)).toEqual([
      'old-model',
      'new-model',
    ]);
    expect(refreshed.contextWindow).toBe(4096);
    stale.resolve({
      ...h.context,
      state: {
        configOptions: reasoningConfigOptions('low'),
        models: {
          currentModelId: 'new-model',
          availableModels: [{ modelId: 'new-model', contextLimit: 8192 }],
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.getConnection().reasoning?.effort).toBe('medium');
    expect(h.getConnection().models).toBe(refreshed.models);
    expect(h.getConnection().context?.state.models).toEqual(
      h.context.state.models,
    );
    expect(h.getConnection().currentModel).toBe('old-model');
    expect(h.getConnection().contextWindow).toBe(4096);
  });

  it('keeps a newer catalog when a provider refresh finishes with an older context', async () => {
    const h = createModelRefreshHarness();
    const oldModels = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model' }],
      _meta: { modelHistory: [{ id: 'old-model', name: 'old' }] },
    };
    h.replaceConnection({
      ...h.getConnection(),
      context: {
        ...h.context,
        state: { ...h.context.state, models: oldModels },
      },
    });
    const providers = createDeferred<DaemonWorkspaceProvidersStatus>();
    h.workspace.workspaceProviders.mockReturnValueOnce(providers.promise);
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { ...h.context.state, models: oldModels },
    });
    const refresh = h.actions.refreshModels();
    await vi.waitFor(() => expect(h.session.context).toHaveBeenCalledOnce());
    const newModels = {
      currentModelId: 'new-model',
      availableModels: [{ modelId: 'new-model' }],
      _meta: {
        modelHistory: [
          { id: 'old-model', name: 'old' },
          { id: 'new-model', name: 'new' },
        ],
      },
    };
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { ...h.context.state, models: newModels },
    });
    await h.actions.setModel('new-model');
    expect(h.getConnection().context?.state.models).toEqual(newModels);
    providers.resolve({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      providers: [],
    } as unknown as DaemonWorkspaceProvidersStatus);
    await refresh;
    expect(h.getConnection().models?.map((model) => model.id)).toEqual([
      'new-model',
    ]);
    expect(h.getConnection().currentModel).toBe('new-model');
    expect(h.getConnection().context?.state.models).toEqual(newModels);
  });

  it('keeps the selected context when a refresh read ties the current order', () => {
    const h = createModelRefreshHarness();
    const selectedModels = {
      currentModelId: 'new-model',
      availableModels: [{ modelId: 'new-model' }],
    };
    const statusModels = {
      currentModelId: 'new-model',
      availableModels: [{ modelId: 'status-model' }],
    };
    h.replaceConnection({
      ...h.getConnection(),
      currentModel: 'new-model',
      context: {
        ...h.context,
        state: { ...h.context.state, models: selectedModels },
      },
    });
    recordModelStateOrder(selectedModels, 5);
    const result = applyModelRefreshToConnection(h.getConnection(), {
      isCurrent: () => true,
      sessionId: 'session-a',
      readOnly: false,
      status: {
        ...h.context,
        state: {
          ...h.context.state,
          models: statusModels,
        },
      },
      providers: {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        providers: [],
      } as unknown as DaemonWorkspaceProvidersStatus,
      refreshed: { models: [], currentModel: 'new-model' },
      models: { models: [] },
      currentModel: 'new-model',
      priorModelMutation: 0,
      modelMutationGeneration: 0,
      modelReadOrder: 5,
    });
    expect(result.context?.state.models).toBe(selectedModels);
    expect(result.context?.state.models).not.toBe(statusModels);
  });

  it('keeps merged provider metadata when an older refresh is ignored', () => {
    const h = createModelRefreshHarness();
    const selectedModels = {
      currentModelId: 'new-model',
      availableModels: [{ modelId: 'new-model' }],
    };
    h.replaceConnection({
      ...h.getConnection(),
      currentModel: 'new-model',
      context: {
        ...h.context,
        state: { ...h.context.state, models: selectedModels },
      },
    });
    recordModelStateOrder(selectedModels, 5);
    const result = applyModelRefreshToConnection(h.getConnection(), {
      isCurrent: () => true,
      sessionId: 'session-a',
      readOnly: false,
      status: {
        ...h.context,
        state: {
          ...h.context.state,
          models: { currentModelId: 'old-model', availableModels: [] },
        },
      },
      providers: {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        providers: [
          {
            authType: 'openai',
            models: [
              {
                modelId: 'new-model',
                name: 'New Model',
                description: 'Provider description',
                isCurrent: true,
              },
            ],
          },
        ],
      } as unknown as DaemonWorkspaceProvidersStatus,
      refreshed: { models: [], currentModel: 'old-model' },
      models: { models: [] },
      currentModel: 'old-model',
      priorModelMutation: 0,
      modelMutationGeneration: 0,
      modelReadOrder: 4,
    });
    expect(result.models?.[0]).toMatchObject({
      id: 'new-model',
      description: 'Provider description',
    });
  });

  it('keeps workflow mode ready when a stale setModel context is ignored', async () => {
    const h = createModelRefreshHarness();
    const pendingSetContext = createDeferred<DaemonSessionContextStatus>();
    h.session.context.mockReturnValueOnce(pendingSetContext.promise);
    const setPromise = h.actions.setModel('new-model');
    await vi.waitFor(() => expect(h.session.context).toHaveBeenCalledOnce());
    const newerModels = {
      currentModelId: 'new-model',
      availableModels: [{ modelId: 'new-model' }],
    };
    recordModelStateOrder(newerModels, beginModelStateRead());
    h.replaceConnection({
      ...h.getConnection(),
      workflowModeStatus: 'ready',
      workflowMode: { requested: false, available: true, effective: false },
      context: {
        ...h.context,
        state: { ...h.context.state, models: newerModels },
      },
    });
    pendingSetContext.resolve({
      ...h.context,
      state: { ...h.context.state, models: { currentModelId: 'new-model' } },
    });
    await setPromise;
    expect(h.getConnection().workflowModeStatus).toBe('ready');
    expect(h.getConnection().context?.state.models).toBe(newerModels);
  });

  it('reconciles model history after a rewind', async () => {
    const h = createModelRefreshHarness();
    const models = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'previous' }, { modelId: 'old-model' }],
      _meta: {
        modelHistory: [{ id: 'previous' }, { id: 'old-model' }],
      },
    };
    h.session.rewind.mockResolvedValueOnce({
      rewound: true,
      targetTurnIndex: 1,
      filesChanged: [],
      filesFailed: [],
    });
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { ...h.context.state, models },
    });
    await h.actions.rewindSession('prompt-1', { rewindFiles: false });
    await vi.waitFor(() =>
      expect(h.getConnection().context?.state.models).toEqual(models),
    );
  });

  it('does not let a delayed rewind context overwrite a newer model switch', async () => {
    const h = createModelRefreshHarness();
    const rewindContext = createDeferred<DaemonSessionContextStatus>();
    const setContext = createDeferred<DaemonSessionContextStatus>();
    h.session.context
      .mockReturnValueOnce(rewindContext.promise)
      .mockReturnValueOnce(setContext.promise);
    h.session.rewind.mockResolvedValueOnce({
      rewound: true,
      targetTurnIndex: 1,
      filesChanged: [],
      filesFailed: [],
    });
    await h.actions.rewindSession('prompt-1', { rewindFiles: false });
    await vi.waitFor(() => expect(h.session.context).toHaveBeenCalledTimes(1));
    const setPromise = h.actions.setModel('new-model');
    await vi.waitFor(() =>
      expect(h.getConnection().currentModel).toBe('new-model'),
    );
    rewindContext.resolve({
      ...h.context,
      state: {
        ...h.context.state,
        models: {
          currentModelId: 'old-model',
          availableModels: [{ modelId: 'old-model' }],
          _meta: { modelHistory: [{ id: 'old-model' }] },
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.getConnection().currentModel).toBe('new-model');
    const setModels = {
      currentModelId: 'new-model',
      availableModels: [{ modelId: 'new-model' }],
      _meta: { modelHistory: [{ id: 'old-model' }, { id: 'new-model' }] },
    };
    setContext.resolve({
      ...h.context,
      state: { ...h.context.state, models: setModels },
    });
    await setPromise;
    expect(h.getConnection().currentModel).toBe('new-model');
    expect(h.getConnection().context?.state.models).toEqual(setModels);
  });

  it('still applies reasoning and config when catalog-only refreshModels finishes on the same model', async () => {
    const h = createModelRefreshHarness();
    const setContext = createDeferred<DaemonSessionContextStatus>();
    const refreshedModels = {
      currentModelId: 'new-model',
      availableModels: [
        { modelId: 'old-model' },
        { modelId: 'new-model', contextLimit: 8192 },
      ],
      _meta: { modelHistory: [{ id: 'old-model' }, { id: 'new-model' }] },
    };
    h.session.context
      .mockReturnValueOnce(setContext.promise)
      .mockResolvedValueOnce({
        ...h.context,
        state: { ...h.context.state, models: refreshedModels },
      });
    const setPromise = h.actions.setModel('new-model');
    await vi.waitFor(() =>
      expect(h.getConnection().currentModel).toBe('new-model'),
    );
    expect(h.getConnection().reasoning).toBeUndefined();
    await h.actions.refreshModels();
    expect(h.getConnection().context?.state.models).toEqual(refreshedModels);
    setContext.resolve({
      ...h.context,
      state: {
        configOptions: reasoningConfigOptions('xhigh'),
        models: {
          currentModelId: 'new-model',
          availableModels: [{ modelId: 'new-model' }],
        },
      },
    });
    await setPromise;
    expect(h.getConnection().reasoning?.effort).toBe('xhigh');
    expect(h.getConnection().context?.state.models).toEqual(refreshedModels);

    // Same-model config read after catalog-only refresh still updates steady
    // state (including ready -> unsupported / mode / reasoning) and raises the
    // full-context watermark so an even older read cannot overwrite it later.
    const olderRead = createDeferred<DaemonSessionContextStatus>();
    const configRead = createDeferred<DaemonSessionContextStatus>();
    const newerCatalog = {
      currentModelId: 'new-model',
      availableModels: [{ modelId: 'new-model', contextLimit: 16384 }],
      _meta: { modelHistory: [{ id: 'old-model' }, { id: 'new-model' }] },
    };
    h.replaceConnection({
      ...h.getConnection(),
      workflowModeStatus: 'ready',
      currentMode: 'default',
    });
    h.session.context
      .mockReturnValueOnce(olderRead.promise)
      .mockReturnValueOnce(configRead.promise)
      .mockResolvedValueOnce({
        ...h.context,
        state: { ...h.context.state, models: newerCatalog },
      });
    const olderPromise = h.actions.getContext({ silent: true });
    const ctxPromise = h.actions.getContext();
    await h.actions.refreshModels();
    configRead.resolve({
      ...h.context,
      state: {
        modes: { currentModeId: 'plan' },
        configOptions: [],
        models: {
          currentModelId: 'new-model',
          availableModels: [{ modelId: 'new-model', contextLimit: 4096 }],
        },
      },
    });
    await ctxPromise;
    expect(h.getConnection().workflowModeStatus).toBe('unsupported');
    expect(h.getConnection().currentMode).toBe('plan');
    expect(h.getConnection().reasoning).toBeUndefined();
    expect(h.getConnection().context?.state.models).toEqual(newerCatalog);
    // An even older full-context read arriving after refreshModels cannot
    // resurrect stale reasoning/mode once fullContextOrder has advanced.
    olderRead.resolve({
      ...h.context,
      state: {
        modes: { currentModeId: 'default' },
        configOptions: reasoningConfigOptions('low'),
        models: { currentModelId: 'new-model' },
      },
    });
    await olderPromise;
    expect(h.getConnection().currentMode).toBe('plan');
    expect(h.getConnection().reasoning).toBeUndefined();
    // Coalesced silent getContext joining an older in-flight read retains the
    // original read order and cannot overwrite a newer setModel/refreshModels.
    const coalesced = createDeferred<DaemonSessionContextStatus>();
    h.session.context.mockReturnValueOnce(coalesced.promise);
    const firstSilent = h.actions.getContext({ silent: true });
    const freshAfterSilent = {
      currentModelId: 'brand-new',
      availableModels: [{ modelId: 'brand-new' }],
      _meta: { modelHistory: [{ id: 'new-model' }, { id: 'brand-new' }] },
    };
    h.session.context.mockResolvedValueOnce({
      ...h.context,
      state: { ...h.context.state, models: freshAfterSilent },
    });
    await h.actions.setModel('brand-new');
    const secondSilent = h.actions.getContext({ silent: true });
    coalesced.resolve({
      ...h.context,
      state: {
        modes: { currentModeId: 'default' },
        configOptions: reasoningConfigOptions('low'),
        models: { currentModelId: 'old-model' },
      },
    });
    await Promise.all([firstSilent, secondSilent]);
    expect(h.getConnection().currentModel).toBe('brand-new');
    expect(h.getConnection().context?.state.models).toEqual(freshAfterSilent);
  });

  it('keeps a repeated models-only refresh unhydrated so a later read restores recovery', async () => {
    const h = createModelRefreshHarness();
    h.replaceConnection({ ...h.getConnection(), context: undefined });
    h.session.context.mockResolvedValue({
      ...h.context,
      state: {
        ...h.context.state,
        models: {
          currentModelId: 'old-model',
          availableModels: [{ modelId: 'old-model' }],
        },
      },
    });
    await h.actions.refreshModels();
    expect(isModelsOnlyContext(h.getConnection().context)).toBe(true);
    await h.actions.refreshModels();
    expect(isModelsOnlyContext(h.getConnection().context)).toBe(true);
    const recovery = {
      kind: 'interrupted_prompt' as const,
      canContinue: true,
    };
    h.session.context.mockResolvedValueOnce({ ...h.context, recovery });
    await h.actions.getContext();
    expect(h.getConnection().context?.recovery).toEqual(recovery);
  });
});
