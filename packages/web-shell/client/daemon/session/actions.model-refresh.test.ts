import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionContextStatus,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import {
  createActionsHarness,
  createDeferred,
  createModelRefreshHarness,
  reasoningConfigOptions,
} from '../../test/daemon-session-actions';
import { resetSessionConfigSync } from './session-config-sync.js';

describe('model catalog refresh races', () => {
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
  });

  it('ignores an older context selection after refreshing the catalog', async () => {
    const h = createModelRefreshHarness();
    const stale = createDeferred<DaemonSessionContextStatus>();
    h.session.context.mockReturnValueOnce(stale.promise);
    const read = h.actions.getContext({ silent: true });
    await h.actions.refreshModels();
    expect(h.getConnection().currentModel).toBe('old-model');
    stale.resolve(h.context);
    await read;
    expect(h.getConnection().currentModel).toBe('old-model');
  });

  it('refreshes reasoning from the session context on a read-only refresh', async () => {
    const h = createModelRefreshHarness();
    h.context.state.models = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model', name: 'Old' }],
    };
    h.context.state.configOptions = reasoningConfigOptions('low');
    await h.actions.refreshModels(undefined, { reloadProviders: false });
    expect(h.getConnection().reasoning?.effort).toBe('low');
    expect(h.workspace.reloadModelProviders).not.toHaveBeenCalled();
  });

  it('does not drop an in-flight reasoning mutation response during a read-only refresh', async () => {
    const h = createModelRefreshHarness();
    h.context.state.models = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model', name: 'Old' }],
    };
    const gate = createDeferred<{
      configOptions: unknown[];
      persisted: boolean;
    }>();
    h.session.setConfigOption.mockReturnValueOnce(gate.promise as never);
    const mutation = h.actions.setReasoningEffort('xhigh', {
      persistModelPreference: true,
    });
    await vi.waitFor(() =>
      expect(h.session.setConfigOption).toHaveBeenCalled(),
    );
    h.context.state.configOptions = reasoningConfigOptions('low');
    await h.actions.refreshModels(undefined, {
      reloadProviders: false,
      observeConfig: false,
    });
    gate.resolve({
      configOptions: reasoningConfigOptions('xhigh'),
      persisted: true,
    });
    await mutation;
    expect(h.getConnection().reasoning?.effort).toBe('xhigh');
  });

  it('does not let a late read-only snapshot overwrite a newer reasoning mutation', async () => {
    const h = createModelRefreshHarness();
    h.context.state.models = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model', name: 'Old' }],
    };
    h.context.state.configOptions = reasoningConfigOptions('low');
    const oldContext = createDeferred<DaemonSessionContextStatus>();
    h.session.context.mockReturnValueOnce(oldContext.promise);
    const refresh = h.actions.refreshModels(undefined, {
      reloadProviders: false,
      observeConfig: false,
    });
    await vi.waitFor(() => expect(h.session.context).toHaveBeenCalled());
    resetSessionConfigSync(h.sessionConfigGeneration, h.session);
    h.session.setConfigOption.mockResolvedValueOnce({
      configOptions: reasoningConfigOptions('xhigh'),
      persisted: true,
    } as never);
    await h.actions.setReasoningEffort('xhigh', {
      persistModelPreference: true,
    });
    expect(h.getConnection().reasoning?.effort).toBe('xhigh');
    oldContext.resolve(h.context);
    await refresh;
    expect(h.getConnection().reasoning?.effort).toBe('xhigh');
  });

  it('does not let a pre-reconnect read-only snapshot overwrite a newer reasoning mutation', async () => {
    const h = createModelRefreshHarness();
    h.context.state.models = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model', name: 'Old' }],
    };
    h.context.state.configOptions = reasoningConfigOptions('low');
    const oldContext = createDeferred<DaemonSessionContextStatus>();
    h.session.context.mockReturnValueOnce(oldContext.promise);
    const refresh = h.actions.refreshModels(undefined, {
      reloadProviders: false,
      observeConfig: false,
    });
    await vi.waitFor(() => expect(h.session.context).toHaveBeenCalled());
    resetSessionConfigSync(h.sessionConfigGeneration, h.session);
    h.session.setConfigOption.mockResolvedValueOnce({
      configOptions: reasoningConfigOptions('xhigh'),
      persisted: true,
    } as never);
    await h.actions.setReasoningEffort('xhigh', {
      persistModelPreference: true,
    });
    expect(h.getConnection().reasoning?.effort).toBe('xhigh');
    oldContext.resolve(h.context);
    await refresh;
    expect(h.getConnection().reasoning?.effort).toBe('xhigh');
  });

  it('prevents an earlier config read from overwriting a read-only refresh', async () => {
    const h = createModelRefreshHarness();
    h.context.state.models = {
      currentModelId: 'old-model',
      availableModels: [{ modelId: 'old-model', name: 'Old' }],
    };
    const staleContext: DaemonSessionContextStatus = {
      ...h.context,
      state: {
        ...h.context.state,
        configOptions: reasoningConfigOptions('high'),
      },
    };
    const freshContext: DaemonSessionContextStatus = {
      ...h.context,
      state: {
        ...h.context.state,
        configOptions: reasoningConfigOptions('low'),
      },
    };
    const staleGate = createDeferred<DaemonSessionContextStatus>();
    h.session.context
      .mockReturnValueOnce(staleGate.promise)
      .mockResolvedValueOnce(freshContext);
    const staleRead = h.actions.getContext();
    await vi.waitFor(() => expect(h.session.context).toHaveBeenCalledTimes(1));

    await h.actions.refreshModels(undefined, {
      reloadProviders: false,
      observeConfig: false,
    });
    expect(h.getConnection().reasoning?.effort).toBe('low');

    staleGate.resolve(staleContext);
    await staleRead;
    expect(h.getConnection().reasoning?.effort).toBe('low');
  });

  it('keeps a refreshed catalog when an older config read finishes', async () => {
    const h = createModelRefreshHarness();
    h.replaceConnection({
      ...h.getConnection(),
      workflowModeStatus: 'unsupported',
    });
    h.context.state.models = {
      currentModelId: 'new-default',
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
    await vi.waitFor(() =>
      expect(h.getConnection().reasoning?.effort).toBe('low'),
    );
    expect(h.getConnection().models).toBe(refreshed.models);
    expect(h.getConnection().currentModel).toBe('old-model');
    expect(h.getConnection().contextWindow).toBe(4096);
  });

  it('reloads standalone draft options and clears a prior options error', async () => {
    const getStandaloneSessionOptions = vi.fn().mockResolvedValue({
      v: 1,
      initialized: true,
      approvalMode: 'auto-edit',
      current: { modelId: 'qwen3-max' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          current: true,
          models: [
            {
              modelId: 'qwen3-max',
              name: 'Qwen 3 Max',
              baseModelId: 'qwen3-max',
              isCurrent: true,
              contextLimit: 131_072,
            },
          ],
        },
      ],
    });
    const client = { getStandaloneSessionOptions } as never;
    const h = createActionsHarness({
      getClient: () => client,
      connection: {
        status: 'connected',
        sessionContext: { kind: 'standalone' },
        capabilities: {
          features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
        },
        standaloneSession: { optionsError: 'initial timeout' },
      },
    });

    await h.actions.refreshModels();

    expect(getStandaloneSessionOptions).toHaveBeenCalledOnce();
    expect(h.getConnection()).toMatchObject({
      models: [
        expect.objectContaining({
          id: 'qwen3-max',
          label: 'Qwen 3 Max',
          contextWindow: 131_072,
        }),
      ],
      currentModel: 'qwen3-max',
      currentMode: 'auto-edit',
      contextWindow: 131_072,
    });
    expect(h.getConnection().standaloneSession).toBeUndefined();
  });

  it('preserves existing standalone models when a retry fails and surfaces the error', async () => {
    const getStandaloneSessionOptions = vi
      .fn()
      .mockRejectedValue(new Error('upstream unavailable'));
    const client = { getStandaloneSessionOptions } as never;
    const h = createActionsHarness({
      getClient: () => client,
      connection: {
        status: 'connected',
        sessionContext: { kind: 'standalone' },
        capabilities: {
          features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
        },
        models: [{ id: 'default-model', label: 'Default' }],
        currentModel: 'default-model',
        currentMode: 'auto-edit',
      },
    });

    await expect(h.actions.refreshModels()).rejects.toThrow(
      'upstream unavailable',
    );

    expect(h.getConnection().models).toEqual([
      { id: 'default-model', label: 'Default' },
    ]);
    expect(h.getConnection().currentModel).toBe('default-model');
    expect(h.getConnection().currentMode).toBe('auto-edit');
    expect(h.getConnection().standaloneSession).toEqual({
      optionsError: 'upstream unavailable',
    });
  });

  it('discards stale standalone refresh results after a session attaches', async () => {
    const gate = createDeferred<Record<string, unknown>>();
    const getStandaloneSessionOptions = vi.fn(() => gate.promise);
    const client = { getStandaloneSessionOptions } as never;
    const h = createActionsHarness({
      getClient: () => client,
      connection: {
        status: 'connected',
        sessionContext: { kind: 'standalone' },
        capabilities: {
          features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
        },
        standaloneSession: { optionsError: 'initial error' },
      },
    });

    const refresh = h.actions.refreshModels();
    await vi.waitFor(() =>
      expect(getStandaloneSessionOptions).toHaveBeenCalledOnce(),
    );
    h.replaceConnection({
      status: 'connected',
      sessionId: 'standalone-1',
      sessionContext: { kind: 'standalone' },
      models: [{ id: 'session-model', label: 'Session Model' }],
      currentModel: 'session-model',
    });

    gate.resolve({
      v: 1,
      initialized: true,
      current: { modelId: 'stale-model' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          models: [
            {
              modelId: 'stale-model',
              name: 'Stale',
              baseModelId: 'stale-model',
              isCurrent: true,
            },
          ],
        },
      ],
    });
    await refresh;

    expect(h.getConnection().currentModel).toBe('session-model');
    expect(h.getConnection().models).toEqual([
      { id: 'session-model', label: 'Session Model' },
    ]);
  });
});
