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
import { resetSessionConfigSync } from './session-config-sync.js';

describe('model catalog refresh races', () => {
  it('keeps a queued picker change separate from confirmation and cancels by id', async () => {
    const h = createModelRefreshHarness();
    const setSessionModel = vi
      .fn()
      .mockResolvedValueOnce({
        _meta: {
          modelBoundary: { id: 'one', modelId: 'new-model', revision: 1 },
        },
      })
      .mockResolvedValueOnce({ _meta: { modelBoundary: { revision: 2 } } });
    Object.assign(h.session.client, { setSessionModel });
    await h.actions.setModel('new-model', {});
    expect(setSessionModel).toHaveBeenCalledWith(
      'session-a',
      'new-model',
      h.session.clientId,
      { persistDefault: false, atTurnBoundary: true },
    );
    expect(h.getConnection().currentModel).toBe('old-model');
    expect(h.getConnection().modelBoundary?.id).toBe('one');
    await h.actions.setModel('new-model', { cancelPending: 'one' });
    expect(setSessionModel).toHaveBeenLastCalledWith(
      'session-a',
      '',
      h.session.clientId,
      expect.objectContaining({ cancelPending: 'one', persistDefault: false }),
    );
    expect(h.getConnection().modelBoundary?.id).toBeUndefined();
    expect(h.getConnection().currentModel).toBe('old-model');
    expect(h.session.setModel).not.toHaveBeenCalled();
  });
  it('keeps selections session-scoped and waits for the exact confirmed selector', async () => {
    const h = createModelRefreshHarness();
    const setSessionModel = vi.fn().mockResolvedValue({});
    Object.assign(h.session.client, { setSessionModel });
    await h.actions.setModel('new-model', {});
    expect(setSessionModel).toHaveBeenCalledWith(
      'session-a',
      'new-model',
      h.session.clientId,
      { persistDefault: false, atTurnBoundary: true, cancelPending: undefined },
    );
    expect(h.getConnection().currentModel).toBe('old-model');
    h.context.state.models = { currentModelId: 'new-model' };
    await h.actions.setModel('new-model', {});
    expect(h.getConnection().currentModel).toBe('new-model');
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
  it('applies context modelBoundary on getContext refresh', async () => {
    const h = createModelRefreshHarness();
    h.context.state.modelBoundary = {
      sessionId: 'session-a',
      revision: 3,
      id: 'next',
      modelId: 'new-model',
    };
    await h.actions.getContext({ silent: true });
    expect(h.getConnection().modelBoundary).toMatchObject({
      id: 'next',
      modelId: 'new-model',
      revision: 3,
    });
  });
});
