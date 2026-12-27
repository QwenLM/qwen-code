import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAndAttachSessionForPrompt } from './sessionPreparation';

type CreateSessionArgs = Parameters<typeof createAndAttachSessionForPrompt>[0];
const sessionResult = { sessionId: 'session-1' };
const modelResult = { model: 'qwen3' };

afterEach(() => vi.useRealTimers());

function createActions(
  overrides: Partial<CreateSessionArgs['sessionActions']> = {},
): CreateSessionArgs['sessionActions'] {
  return {
    createSession: vi.fn(async () => sessionResult),
    attachSession: vi.fn(async () => {}),
    clearSession: vi.fn(async () => {}),
    releaseSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => modelResult),
    setReasoningEffort: vi.fn(async () => {}),
    ...overrides,
  };
}

function prepareSession(
  args: Omit<CreateSessionArgs, 'getCurrentSessionId'> &
    Partial<Pick<CreateSessionArgs, 'getCurrentSessionId'>>,
) {
  return createAndAttachSessionForPrompt({
    getCurrentSessionId: () => sessionResult.sessionId,
    ...args,
  });
}

describe('createAndAttachSessionForPrompt', () => {
  it('folds the approval mode into createSession and applies the model after attach', async () => {
    const order: string[] = [];
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setModel: vi.fn(async () => {
        order.push('model');
        return modelResult;
      }),
    });

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3',
      modeId: 'yolo',
      workspaceCwd: '/ws/secondary',
    });

    // Approval mode rides along with creation — no follow-up round-trip.
    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: '/ws/secondary',
      approvalMode: 'yolo',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    // Model is still a post-create call, sequenced after attach.
    expect(order).toEqual(['create', 'attach', 'model']);
    expect(actions.setModel).toHaveBeenCalledWith('qwen3');
  });

  it('sends the authenticated draft model with the create request', async () => {
    const actions = createActions({
      createSession: vi.fn(async () => ({
        ...sessionResult,
        modelApplied: true,
      })),
    });
    const startupConfig = { modelServiceId: 'qwen3.8-max(qwen-subscription)' };
    await prepareSession({
      sessionActions: actions,
      startupConfig,
    });
    expect(actions.createSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ startupConfig }),
    );
    expect(actions.setModel).not.toHaveBeenCalled();
  });

  it('enables Plan with the selected execution permission after attach', async () => {
    const order: string[] = [];
    const actions = createActions({
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setApprovalMode: vi.fn(async () => {
        order.push('plan');
        return { mode: 'plan' };
      }),
    });
    await prepareSession({
      sessionActions: actions,
      modeId: 'yolo',
      planMode: true,
    });
    expect(actions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ approvalMode: 'yolo' }),
    );
    expect(actions.setApprovalMode).toHaveBeenCalledWith('yolo', {
      planMode: true,
    });
    expect(order).toEqual(['attach', 'plan']);
  });

  it.each(['rejected', 'unconfirmed'])(
    'releases the new session if Plan is %s',
    async (failure) => {
      const actions = createActions({
        setApprovalMode: vi.fn(async () => {
          if (failure === 'rejected') throw new Error('Denied');
          return { mode: 'yolo' };
        }),
      });
      await expect(
        prepareSession({
          sessionActions: actions,
          modeId: 'yolo',
          planMode: true,
          warn: vi.fn(),
        }),
      ).rejects.toThrow();
      expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
      expect(actions.clearSession).toHaveBeenCalled();
    },
  );

  it('does not enable Plan on a session selected during model preparation', async () => {
    let currentSession = 'session-1';
    const actions = createActions({
      setModel: vi.fn(async () => {
        currentSession = 'session-2';
        return modelResult;
      }),
      setApprovalMode: vi.fn(async () => ({ mode: 'plan' })),
    });
    await expect(
      prepareSession({
        sessionActions: actions,
        modeId: 'yolo',
        modelId: 'qwen3',
        planMode: true,
        getCurrentSessionId: () => currentSession,
        warn: vi.fn(),
      }),
    ).rejects.toThrow('Session changed');
    expect(actions.setApprovalMode).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  it('creates standalone sessions without workspace-only fields', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3.8-max(USE_OPENAI)',
      reasoningEffort: 'high',
      modeId: 'yolo',
      workspaceCwd: '/must-not-leak',
      sessionContext: { kind: 'standalone' },
      worktree: { slug: 'must-not-leak' },
      branch: { name: 'must-not-leak' },
      sessionSourceType: 'must-not-leak',
    });

    expect(actions.createSession).toHaveBeenCalledWith({
      sessionContext: { kind: 'standalone' },
      modelServiceId: 'qwen3.8-max(USE_OPENAI)',
      approvalMode: 'yolo',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(actions.setReasoningEffort).toHaveBeenCalledWith('high', {
      persistModelPreference: false,
    });
  });

  it('releases the standalone session when the create landed on the wrong model with a reasoning effort bound', async () => {
    const warn = vi.fn();
    const actions = createActions({
      createSession: vi.fn(async () => ({
        sessionId: 'session-1',
        modelApplied: false,
      })),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max(USE_OPENAI)',
        reasoningEffort: 'high',
        sessionContext: { kind: 'standalone' },
        warn,
      }),
    ).rejects.toThrow(/was not applied to the standalone session/);

    expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
  });

  it('warns and keeps a standalone session that landed on the default model', async () => {
    const warn = vi.fn();
    const actions = createActions({
      createSession: vi.fn(async () => ({
        sessionId: 'session-1',
        modelApplied: false,
      })),
    });

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3.8-max(USE_OPENAI)',
      sessionContext: { kind: 'standalone' },
      warn,
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('agent default model'),
    );
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  it('applies an explicit reasoning effort after the model and before resolving', async () => {
    const order: string[] = [];
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setModel: vi.fn(async () => {
        order.push('model');
        return modelResult;
      }),
      setReasoningEffort: vi.fn(async () => {
        order.push('reasoning');
      }),
    });

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3.8-max',
      reasoningEffort: 'medium',
      persistWelcomeReasoning: true,
    });

    expect(order).toEqual(['create', 'attach', 'model', 'reasoning']);
    expect(actions.setReasoningEffort).toHaveBeenCalledWith('medium', {
      persistModelPreference: true,
    });
  });

  it('releases and clears the session when an explicit reasoning effort cannot be applied', async () => {
    const error = new Error('reasoning failed');
    const warn = vi.fn();
    const actions = createActions({
      setReasoningEffort: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max',
        reasoningEffort: 'medium',
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to set reasoning effort:',
      error,
    );
  });

  it('fails closed when the target model cannot be set for an explicit reasoning effort', async () => {
    const error = new Error('model failed');
    const warn = vi.fn();
    const actions = createActions({
      setModel: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max',
        reasoningEffort: 'medium',
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to set model for new session:',
      error,
    );
  });

  it('omits approvalMode when the mode is not a recognized daemon approval mode', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      modeId: 'not-a-mode',
    });

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  it('creates the session without a model call when no model is selected', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      modeId: 'plan',
    });

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      approvalMode: 'plan',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    expect(actions.setModel).not.toHaveBeenCalled();
  });

  it('attaches without a callback while connection state catches up', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      getCurrentSessionId: () => undefined,
    });

    expect(actions.attachSession).toHaveBeenCalledOnce();
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  it('warns but resolves when the post-create model switch fails', async () => {
    const order: string[] = [];
    const error = new Error('model failed');
    const warn = vi.fn();
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setModel: vi.fn(async () => {
        order.push('model');
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        modeId: 'yolo',
        warn,
      }),
    ).resolves.toEqual({});

    expect(order).toEqual(['create', 'attach', 'model']);
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to set model for new session:',
      error,
    );
  });

  it('propagates a create failure (fail-closed approval mode) without attaching or setting the model', async () => {
    // The daemon tears the session down and rejects `POST /session` when the
    // requested approval mode can't be applied at spawn. That rejection must
    // abort the whole flow — no session, no model call — rather than leaving a
    // half-created session in the wrong mode.
    const error = new Error('approval_mode_initialization_failed');
    const actions = createActions({
      createSession: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        modeId: 'yolo',
      }),
    ).rejects.toThrow(error);

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      approvalMode: 'yolo',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.setModel).not.toHaveBeenCalled();
    // Nothing was created client-side, so there is nothing to release/clear.
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  it('releases and clears the created session when attach fails', async () => {
    const order: string[] = [];
    const error = new Error('attach failed');
    const warn = vi.fn();
    const actions = createActions({
      releaseSession: vi.fn(async () => {
        order.push('release');
      }),
      clearSession: vi.fn(async () => {
        order.push('clear');
      }),
      attachSession: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        modeId: 'yolo',
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(order).toEqual(['release', 'clear']);
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to attach new session:',
      error,
    );
  });

  it('preserves the original error when release and clear both fail', async () => {
    const attachError = new Error('attach failed');
    const releaseError = new Error('release failed');
    const clearError = new Error('clear failed');
    const warn = vi.fn();
    const actions = createActions({
      attachSession: vi.fn(async () => {
        throw attachError;
      }),
      releaseSession: vi.fn(async () => {
        throw releaseError;
      }),
      clearSession: vi.fn(async () => {
        throw clearError;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        warn,
      }),
    ).rejects.toThrow(attachError);

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to release unattached session:',
      releaseError,
    );
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to clear unattached session:',
      clearError,
    );
  });

  it('forwards workspaceCwd to createSession', async () => {
    const actions = createActions();
    await prepareSession({
      sessionActions: actions,
      workspaceCwd: '/ws/secondary',
    });
    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: '/ws/secondary',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  it('records the host source type so embedded channels stay attributable', async () => {
    const actions = createActions();
    await prepareSession({
      sessionActions: actions,
      sessionSourceType: 'vscode',
    });
    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      sourceType: 'vscode',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  it('forwards branch to createSession and returns the created branch', async () => {
    const actions = createActions({
      createSession: vi.fn(async () => ({
        ...sessionResult,
        branch: { name: 'feat/x', baseBranch: 'main' },
      })),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        branch: { name: 'feat/x' },
      }),
    ).resolves.toEqual({ branch: { name: 'feat/x', baseBranch: 'main' } });

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      sourceType: 'default',
      branch: { name: 'feat/x' },
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  it('waits for onSessionCreated before attaching the session', async () => {
    const order: string[] = [];
    const callbackFinished = createDeferred<void>();
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
    });

    const result = prepareSession({
      sessionActions: actions,
      onSessionCreated: vi.fn(async (sessionId) => {
        order.push(`callback:${sessionId}`);
        await callbackFinished.promise;
        order.push('callback-finished');
      }),
    });

    await vi.waitFor(() => {
      expect(order).toEqual(['create', 'callback:session-1']);
    });
    callbackFinished.resolve();
    await result;

    expect(order).toEqual([
      'create',
      'callback:session-1',
      'callback-finished',
      'attach',
    ]);
  });

  it('releases only the created session when the current session changes', async () => {
    let currentSessionId = 'session-1';
    const callbackFinished = createDeferred<void>();
    const actions = createActions();
    const warn = vi.fn();

    const result = prepareSession({
      sessionActions: actions,
      getCurrentSessionId: () => currentSessionId,
      onSessionCreated: () => callbackFinished.promise,
      warn,
    });
    await vi.waitFor(() => {
      expect(actions.createSession).toHaveBeenCalledOnce();
    });
    currentSessionId = 'session-2';
    callbackFinished.resolve();

    await expect(result).rejects.toThrow(
      'Session changed before attach: expected session-1, found session-2',
    );
    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] skipping clearSession: expected session-1, found session-2',
    );
  });

  it('does not set the model when the session changes during attach', async () => {
    let currentSessionId = 'session-1';
    const attachFinished = createDeferred<void>();
    const actions = createActions({
      attachSession: vi.fn(() => attachFinished.promise),
    });
    const warn = vi.fn();

    const result = prepareSession({
      sessionActions: actions,
      modelId: 'qwen3',
      getCurrentSessionId: () => currentSessionId,
      warn,
    });
    await vi.waitFor(() => {
      expect(actions.attachSession).toHaveBeenCalledOnce();
    });
    currentSessionId = 'session-2';
    attachFinished.resolve();

    await expect(result).rejects.toThrow(
      'Session changed while attaching: expected session-1, found session-2',
    );
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] skipping clearSession: expected session-1, found session-2',
    );
  });

  it('keeps the created session when the attach is superseded by a newer request', async () => {
    const superseded = new DOMException(
      'Session load superseded by a newer request',
      'AbortError',
    );
    const actions = createActions({
      attachSession: vi.fn(() => Promise.reject(superseded)),
    });
    const warn = vi.fn();

    await expect(
      prepareSession({
        sessionActions: actions,
        warn,
      }),
    ).rejects.toBe(superseded);

    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] first-prompt preparation superseded; keeping session for later attach:',
      'session-1',
    );
  });

  it('cleans up the created session when onSessionCreated rejects', async () => {
    const error = new Error('callback failed');
    const actions = createActions();
    const warn = vi.fn();

    await expect(
      prepareSession({
        sessionActions: actions,
        onSessionCreated: vi.fn(async () => {
          throw error;
        }),
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to run onSessionCreated:',
      error,
    );
  });

  it('clears a rejected session while connection state catches up', async () => {
    const actions = createActions();

    await expect(
      prepareSession({
        sessionActions: actions,
        getCurrentSessionId: () => undefined,
        onSessionCreated: vi.fn(async () => {
          throw new Error('callback failed');
        }),
        warn: vi.fn(),
      }),
    ).rejects.toThrow('callback failed');

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
  });

  it('cleans up when onSessionCreated times out', async () => {
    vi.useFakeTimers();
    const actions = createActions();

    const result = prepareSession({
      sessionActions: actions,
      onSessionCreated: () => new Promise<void>(() => {}),
      warn: vi.fn(),
    });
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(29_999);

    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(await rejection).toEqual(new Error('onSessionCreated timed out'));
    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
  });

  describe('detached creation (user navigated during create)', () => {
    function createDetachedClient() {
      return {
        sessionId: 'session-1',
        clientId: 'client-1',
        setModel: vi.fn(async () => modelResult),
        setConfigOption: vi.fn(async () => ({})),
        updateMetadata: vi.fn(async () => ({})),
        close: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        client: {
          setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })),
        },
      };
    }

    function createUnboundActions(
      client: ReturnType<typeof createDetachedClient>,
    ) {
      return createActions({
        createSession: vi.fn(async (options) => {
          if (options?.navigationOutcome) {
            options.navigationOutcome.bound = false;
          }
          return client;
        }),
      });
    }

    it('returns the unbound client without attaching or touching the connection', async () => {
      const client = createDetachedClient();
      const actions = createUnboundActions(client);
      const onSessionCreated = vi.fn();

      const result = await prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        getCurrentSessionId: () => 'session-2',
        onSessionCreated,
      });

      expect(result.detachedSession).toBe(client);
      expect(actions.attachSession).not.toHaveBeenCalled();
      expect(actions.setModel).not.toHaveBeenCalled();
      expect(client.setModel).toHaveBeenCalledWith('qwen3');
      expect(onSessionCreated).toHaveBeenCalledWith(
        'session-1',
        client,
        client,
      );
      expect(actions.releaseSession).not.toHaveBeenCalled();
      expect(actions.clearSession).not.toHaveBeenCalled();
    });

    it('keeps the authenticated draft model when the created session is detached', async () => {
      const client = { ...createDetachedClient(), modelApplied: true };
      const actions = createUnboundActions(client);
      const startupConfig = {
        modelServiceId: 'qwen3.8-max(qwen-subscription)',
      };

      await prepareSession({
        sessionActions: actions,
        startupConfig,
        getCurrentSessionId: () => 'session-2',
      });

      expect(actions.createSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ startupConfig }),
      );
      expect(actions.attachSession).not.toHaveBeenCalled();
      expect(client.setModel).not.toHaveBeenCalled();
    });

    it('keeps the startup effort when standalone creation is detached', async () => {
      const client = createDetachedClient();
      const actions = createUnboundActions(client);
      const modelId = 'qwen3.8-max(USE_OPENAI)';

      const result = await prepareSession({
        sessionActions: actions,
        modelId,
        reasoningEffort: 'none',
        supportsSessionStartupConfig: true,
        sessionContext: { kind: 'standalone' },
        getCurrentSessionId: () => 'session-2',
      });

      expect(actions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          startupConfig: { modelServiceId: modelId, reasoningEffort: 'none' },
        }),
      );
      expect(
        vi.mocked(actions.createSession).mock.calls[0]?.[0],
      ).not.toHaveProperty('persistReasoningPreference');
      expect(result.detachedSession).toBe(client);
      expect(client.setConfigOption).not.toHaveBeenCalled();
      expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    });

    it('requests persistReasoningPreference on workspace startupConfig for Welcome effort selection but not explicit draft startupConfig', async () => {
      const actions = createActions();
      await prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max(USE_OPENAI)',
        reasoningEffort: 'high',
        persistWelcomeReasoning: true,
        supportsSessionStartupConfig: true,
      });
      expect(actions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          startupConfig: {
            modelServiceId: 'qwen3.8-max(USE_OPENAI)',
            reasoningEffort: 'high',
          },
          persistReasoningPreference: true,
        }),
      );

      const policyEffortActions = createActions();
      await prepareSession({
        sessionActions: policyEffortActions,
        modelId: 'qwen3.8-max(USE_OPENAI)',
        reasoningEffort: 'high',
        supportsSessionStartupConfig: true,
      });
      expect(
        vi.mocked(policyEffortActions.createSession).mock.calls[0]?.[0],
      ).toMatchObject({
        startupConfig: {
          modelServiceId: 'qwen3.8-max(USE_OPENAI)',
          reasoningEffort: 'high',
        },
      });
      expect(
        vi.mocked(policyEffortActions.createSession).mock.calls[0]?.[0],
      ).not.toHaveProperty('persistReasoningPreference');

      const policyStartupActions = createActions();
      await prepareSession({
        sessionActions: policyStartupActions,
        startupConfig: { modelServiceId: 'qwen3.8-max(USE_OPENAI)' },
        reasoningEffort: 'high',
        persistWelcomeReasoning: true,
        supportsSessionStartupConfig: true,
      });
      expect(policyStartupActions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          startupConfig: {
            modelServiceId: 'qwen3.8-max(USE_OPENAI)',
            reasoningEffort: 'high',
          },
          persistReasoningPreference: true,
        }),
      );

      const draftActions = createActions();
      await prepareSession({
        sessionActions: draftActions,
        startupConfig: { modelServiceId: 'qwen3.8-max(qwen-subscription)' },
        reasoningEffort: 'high',
        supportsSessionStartupConfig: true,
      });
      expect(
        vi.mocked(draftActions.createSession).mock.calls[0]?.[0],
      ).not.toHaveProperty('persistReasoningPreference');
    });

    it('applies Plan and reasoning through the created client', async () => {
      const client = createDetachedClient();
      const setApprovalMode = vi.fn(async () => ({ mode: 'plan' }));
      const actions = {
        ...createUnboundActions(client),
        setApprovalMode,
      };

      await prepareSession({
        sessionActions: actions,
        modeId: 'yolo',
        planMode: true,
        reasoningEffort: 'medium',
        persistWelcomeReasoning: true,
        getCurrentSessionId: () => 'session-2',
      });

      expect(client.client.setSessionApprovalMode).toHaveBeenCalledWith(
        'session-1',
        'yolo',
        { clientId: 'client-1', planMode: true },
      );
      expect(client.setConfigOption).toHaveBeenCalledWith(
        'reasoning_effort',
        'medium',
        { persistModelPreference: true },
      );
      expect(setApprovalMode).not.toHaveBeenCalled();
      expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    });

    it('releases through the created client when detached preparation fails', async () => {
      const client = createDetachedClient();
      client.setModel.mockRejectedValue(new Error('model failed'));
      const actions = createUnboundActions(client);

      await expect(
        prepareSession({
          sessionActions: actions,
          modelId: 'qwen3',
          reasoningEffort: 'medium',
          getCurrentSessionId: () => 'session-2',
          warn: vi.fn(),
        }),
      ).rejects.toThrow('model failed');

      expect(client.close).toHaveBeenCalledOnce();
      expect(actions.releaseSession).not.toHaveBeenCalled();
      expect(actions.clearSession).not.toHaveBeenCalled();
      expect(client.setConfigOption).not.toHaveBeenCalled();
    });
  });

  describe('startup config merge and planMode at create', () => {
    it('sends workspace model-only as top-level modelServiceId and skips post-create setModel when applied', async () => {
      const actions = createActions({
        createSession: vi.fn(async () => ({
          ...sessionResult,
          modelApplied: true,
        })),
      });

      await prepareSession({
        sessionActions: actions,
        modelId: 'qwen4-max',
        modeId: 'yolo',
        supportsSessionStartupConfig: true,
      });

      expect(actions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          modelServiceId: 'qwen4-max',
          approvalMode: 'yolo',
        }),
      );
      expect(actions.createSession).toHaveBeenCalledWith(
        expect.not.objectContaining({ startupConfig: expect.anything() }),
      );
      expect(actions.setModel).not.toHaveBeenCalled();
    });

    it('warns and keeps the session when workspace modelServiceId reports modelApplied: false', async () => {
      const warn = vi.fn();
      const actions = createActions({
        createSession: vi.fn(async () => ({
          ...sessionResult,
          modelApplied: false,
        })),
      });

      await prepareSession({
        sessionActions: actions,
        modelId: 'stale-model',
        supportsSessionStartupConfig: true,
        warn,
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('failed to apply stale-model at spawn'),
      );
      expect(actions.setModel).not.toHaveBeenCalled();
      expect(actions.releaseSession).not.toHaveBeenCalled();
    });

    it('falls back to post-create setModel when workspace create omits modelApplied', async () => {
      const actions = createActions({
        createSession: vi.fn(async () => ({ ...sessionResult })),
      });

      await prepareSession({
        sessionActions: actions,
        modelId: 'qwen4-max',
        supportsSessionStartupConfig: true,
      });

      expect(actions.setModel).toHaveBeenCalledWith('qwen4-max');
    });

    it('merges workspace model + reasoningEffort + planMode into createSession with zero post-create setters', async () => {
      const setApprovalMode = vi.fn(async () => ({ mode: 'plan' }));
      const actions = createActions({
        createSession: vi.fn(async () => ({
          ...sessionResult,
          planModeApplied: true,
        })),
        setApprovalMode,
      });

      await prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max',
        reasoningEffort: 'high',
        persistWelcomeReasoning: true,
        modeId: 'yolo',
        planMode: true,
        supportsSessionStartupConfig: true,
      });

      expect(actions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          startupConfig: {
            modelServiceId: 'qwen3.8-max',
            reasoningEffort: 'high',
          },
          approvalMode: 'yolo',
          planMode: true,
        }),
      );
      expect(actions.setModel).not.toHaveBeenCalled();
      expect(setApprovalMode).not.toHaveBeenCalled();
      expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    });

    it('falls back to post-create setApprovalMode when daemon omits planModeApplied', async () => {
      const setApprovalMode = vi.fn(async () => ({ mode: 'plan' }));
      const actions = createActions({
        createSession: vi.fn(async () => ({ ...sessionResult })),
        setApprovalMode,
      });

      await prepareSession({
        sessionActions: actions,
        modeId: 'yolo',
        planMode: true,
      });

      expect(actions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ approvalMode: 'yolo', planMode: true }),
      );
      expect(setApprovalMode).toHaveBeenCalledWith('yolo', { planMode: true });
    });
  });
});

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
} {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = (value) => res(value as T | PromiseLike<T>);
  });
  return { promise, resolve };
}
