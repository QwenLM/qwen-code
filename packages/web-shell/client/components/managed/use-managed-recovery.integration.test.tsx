// @vitest-environment jsdom
import { useMemo } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionRecovery,
} from './managed-agent-provider';
import { useManagedRecovery } from './use-managed-recovery';
import {
  useManagedSession,
  type ManagedRequestClock,
} from './use-managed-session';
import { useManagedTurnCancel } from './use-managed-turn-cancel';

describe('useManagedRecovery with useManagedSession', () => {
  let root: Root | undefined;
  let latest:
    | {
        session: ReturnType<typeof useManagedSession>;
        recovery: ReturnType<typeof useManagedRecovery>;
        cancel: ReturnType<typeof useManagedTurnCancel>;
      }
    | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    vi.restoreAllMocks();
  });

  function summary(
    confirmReattach: boolean,
  ): ManagedAgentSessionSummary & { recovery: ManagedSessionRecovery } {
    return {
      sessionId: 's1',
      title: '',
      activeTurnId: 't1',
      phase: 'failed',
      createdAt: 1,
      admittedAt: 1,
      updatedAt: 2,
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: { canSend: true, canCancel: false },
      recovery: {
        state: 'ready',
        reasonCode: 'ready',
        turnId: 't1',
        nextTurnAllowed: true,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach,
        },
      },
    };
  }

  function Probe({
    provider,
    interactive = true,
  }: {
    provider: ManagedAgentProvider;
    interactive?: boolean;
  }) {
    const clock = useMemo<ManagedRequestClock>(() => {
      let seq = 0;
      return { next: () => ++seq, latest: () => seq };
    }, []);
    const session = useManagedSession(provider, 'client', 's1', clock);
    const recovery = useManagedRecovery(
      provider,
      'client',
      session.summary,
      interactive,
      session.refreshSummary,
      session.summaryRequestSeq,
      clock,
      session.summaryTurnConflictRef,
    );
    const cancel = useManagedTurnCancel(
      provider,
      'client',
      's1',
      session.summary,
      interactive,
      session.refreshSummary,
    );
    latest = { session, recovery, cancel };
    return null;
  }

  it('keeps the newer recovery when a stale summary arrives in the same render', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveR2!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(summary(true))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR2 = resolve;
          }),
      );
    const provider = {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    expect(latest!.session.summaryRequestSeq).toBe(1);
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    const r1 = latest!.session.refreshSummary();
    await act(async () => {
      latest!.recovery.invalidateActions();
    });
    const r2 = latest!.session.refreshSummary();
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(false);

    await act(async () => {
      resolveR2(summary(false));
      resolveR1(summary(true));
      await Promise.all([r2, r1]);
    });
    expect(latest!.session.summaryRequestSeq).toBe(3);
    expect(latest!.session.summary?.recovery.actions.confirmReattach).toBe(
      false,
    );
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(false);
  });

  it('keeps the newer turn when a stale summary arrives after it', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveR2!: (value: ManagedAgentSessionSummary) => void;
    const staleSummary: ManagedAgentSessionSummary = {
      ...summary(false),
      activeTurnId: 't1',
      phase: 'completed',
      updatedAt: 1,
      admittedAt: 1,
      runtimeReady: false,
      runtimeState: 'starting',
      failure: { code: 'old_failure', message: 'old turn failed' },
    };
    const runningSummary: ManagedAgentSessionSummary = {
      ...summary(false),
      activeTurnId: 't2',
      phase: 'agent_running',
      capabilities: { canSend: true, canCancel: true },
      recovery: undefined,
      updatedAt: 2,
      admittedAt: 5_000,
      runtimeReady: true,
      runtimeState: 'ready',
      failure: undefined,
    };
    const cancel = vi.fn().mockResolvedValue({ operationId: 'op-cancel' });
    const queryCancelOperation = vi.fn().mockResolvedValue({
      operationId: 'op-cancel',
      sessionId: 's1',
      type: 'cancel',
      status: 'completed',
    });
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(staleSummary)
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR2 = resolve;
          }),
      )
      .mockResolvedValue(runningSummary);
    const provider = {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      cancel,
      queryCancelOperation,
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });

    const r1 = latest!.session.refreshSummary();
    const r2 = latest!.session.refreshSummary();
    await act(async () => {
      resolveR2(runningSummary);
      await r2;
    });
    expect(latest!.session.summary?.activeTurnId).toBe('t2');
    expect(latest!.session.summary?.phase).toBe('agent_running');

    await act(async () => {
      resolveR1(staleSummary);
      await r1;
    });
    expect(latest!.session.summary).toMatchObject({
      activeTurnId: 't2',
      phase: 'agent_running',
      capabilities: { canCancel: true },
      admittedAt: 5_000,
      runtimeReady: true,
      runtimeState: 'ready',
    });
    expect(latest!.session.summary?.recovery).toBeUndefined();
    expect(latest!.session.summary?.failure).toBeUndefined();

    await act(async () => {
      await latest!.cancel.request();
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(
      's1',
      't2',
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  function sessionProvider(getSession: ReturnType<typeof vi.fn>) {
    return {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
  }

  it('adopts a newer server closed snapshot from an earlier request over a later request', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveR2!: (value: ManagedAgentSessionSummary) => void;
    const active = { ...summary(true), updatedAt: 10, lastSequence: 6 };
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(summary(true))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR2 = resolve;
          }),
      );
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={sessionProvider(getSession)} />);
    });
    const r1 = latest!.session.refreshSummary();
    const r2 = latest!.session.refreshSummary();
    await act(async () => {
      resolveR2({ ...active, activeTurnId: 't2' });
      await r2;
    });
    expect(latest!.session.summary?.activeTurnId).toBe('t2');
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);
    await act(async () => {
      resolveR1({
        ...summary(false),
        lifecycleStatus: 'closed',
        activeTurnId: undefined,
        phase: 'completed',
        updatedAt: 20,
        lastSequence: 7,
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'operator_required',
          reasonCode: 'session_not_active',
          turnId: 't2',
          nextTurnAllowed: false,
          actions: {
            recheck: false,
            cancel: false,
            continueInNewSession: true,
          },
        },
      });
      await r1;
    });
    expect(latest!.session.summary).toMatchObject({
      lifecycleStatus: 'closed',
      lastSequence: 7,
      updatedAt: 20,
      capabilities: { canSend: false, canCancel: false },
    });
    expect(latest!.recovery.value?.reasonCode).toBe('session_not_active');
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
  });

  it('adopts a newer server running snapshot from an earlier request over a later request', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveR2!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(summary(true))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR2 = resolve;
          }),
      );
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={sessionProvider(getSession)} />);
    });
    const r1 = latest!.session.refreshSummary();
    const r2 = latest!.session.refreshSummary();
    await act(async () => {
      resolveR2({
        ...summary(true),
        activeTurnId: 't2',
        phase: 'completed',
        updatedAt: 10,
        lastSequence: 6,
      });
      await r2;
    });
    await act(async () => {
      resolveR1({
        ...summary(false),
        activeTurnId: 't3',
        phase: 'agent_running',
        updatedAt: 20,
        lastSequence: 7,
        capabilities: { canSend: false, canCancel: true },
        recovery: undefined,
      });
      await r1;
    });
    expect(latest!.session.summary).toMatchObject({
      activeTurnId: 't3',
      phase: 'agent_running',
      lastSequence: 7,
      updatedAt: 20,
      capabilities: { canSend: false, canCancel: true },
    });
    expect(latest!.session.summary?.recovery).toBeUndefined();
    expect(latest!.recovery.value).toBeUndefined();
  });

  it('adopts a newer server recovery snapshot on the same turn from an earlier request', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveR2!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(summary(true))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR2 = resolve;
          }),
      );
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={sessionProvider(getSession)} />);
    });
    const r1 = latest!.session.refreshSummary();
    const r2 = latest!.session.refreshSummary();
    await act(async () => {
      resolveR2({ ...summary(true), updatedAt: 10 });
      await r2;
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);
    await act(async () => {
      resolveR1({ ...summary(false), updatedAt: 20 });
      await r1;
    });
    expect(latest!.session.summary?.recovery.actions.confirmReattach).toBe(
      false,
    );
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
  });

  it('disables actions and resyncs when turn conflict freshness is undecidable', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveR2!: (value: ManagedAgentSessionSummary) => void;
    const resyncPending = new Promise<ManagedAgentSessionSummary>(
      () => undefined,
    );
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(summary(true))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR2 = resolve;
          }),
      )
      .mockReturnValueOnce(resyncPending);
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={sessionProvider(getSession)} />);
    });
    const r1 = latest!.session.refreshSummary();
    const r2 = latest!.session.refreshSummary();
    await act(async () => {
      resolveR2({ ...summary(true) });
      await r2;
    });
    await act(async () => {
      resolveR1({
        ...summary(true),
        activeTurnId: 't2',
        phase: 'completed',
      });
      await r1;
    });
    expect(latest!.session.summary).toMatchObject({
      capabilities: { canSend: false, canCancel: false },
      recovery: { actions: { confirmReattach: false } },
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
    expect(getSession).toHaveBeenCalledTimes(4);
  });

  function blockedSummary(
    confirmReattach: boolean,
  ): ManagedAgentSessionSummary {
    return {
      ...summary(confirmReattach),
      capabilities: { canSend: false, canCancel: false },
      recovery: {
        state: 'operator_required',
        reasonCode: 'recovery_blocked',
        turnId: 't1',
        nextTurnAllowed: false,
        actions: {
          recheck: true,
          cancel: false,
          continueInNewSession: true,
          confirmReattach,
        },
      },
    };
  }

  it('does not restore a withdrawn confirmation from a summary read older than the applied snapshot', async () => {
    let interactive = false;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(blockedSummary(true))
      .mockResolvedValue({
        ...blockedSummary(true),
        updatedAt: 1,
        lastSequence: 1,
      });
    const provider = {
      ...sessionProvider(getSession),
      recovery: {
        query: vi.fn().mockResolvedValue(summary(false).recovery),
        recheck: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    const render = () =>
      act(async () => {
        root!.render(<Probe provider={provider} interactive={interactive} />);
      });
    await render();
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    interactive = true;
    await act(async () => {
      root!.render(<Probe provider={provider} interactive={interactive} />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();

    await act(async () => {
      await latest!.session.refreshSummary();
    });
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
  });

  it('does not let a pre-query summary with a newer stamp restore a withdrawn confirmation', async () => {
    let interactive = false;
    let resolveSummary!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(blockedSummary(true))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveSummary = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error('503'));
    const provider = {
      ...sessionProvider(getSession),
      recovery: {
        query: vi
          .fn()
          .mockResolvedValueOnce(summary(false).recovery)
          .mockReturnValue(
            new Promise<ManagedSessionRecovery>(() => undefined),
          ),
        recheck: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    const render = () =>
      act(async () => {
        root!.render(<Probe provider={provider} interactive={interactive} />);
      });
    await render();
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    const pending = latest!.session.refreshSummary();
    interactive = true;
    await act(async () => {
      root!.render(<Probe provider={provider} interactive={interactive} />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();

    await act(async () => {
      resolveSummary({
        ...blockedSummary(true),
        updatedAt: 3,
        lastSequence: 2,
      });
      await pending;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
  });

  it('does not let a pre-confirmation summary clear the confirmation block after a discarded read', async () => {
    const initial = { ...summary(true), updatedAt: 20, lastSequence: 2 };
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ...summary(false),
        updatedAt: 10,
        lastSequence: 1,
      });
    const provider = {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    const r1 = latest!.session.refreshSummary();
    await act(async () => {
      latest!.recovery.invalidateActions();
    });
    const r2 = latest!.session.refreshSummary();
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(false);

    await act(async () => {
      await r2;
    });
    await act(async () => {
      resolveR1({ ...summary(true), updatedAt: 25, lastSequence: 3 });
      await r1;
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(false);
  });

  it('keeps a newer turn confirmation when an older turn query returns without confirmation', async () => {
    let resolveQ!: (value: ManagedSessionRecovery) => void;
    const nextTurn = {
      ...blockedSummary(true),
      activeTurnId: 't2',
      phase: 'completed' as const,
      updatedAt: 5,
      lastSequence: 3,
      recovery: {
        state: 'ready' as const,
        reasonCode: 'ready',
        turnId: 't2',
        nextTurnAllowed: true,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach: true,
        },
      },
    };
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(blockedSummary(true))
      .mockResolvedValueOnce(nextTurn)
      .mockRejectedValue(new Error('503'));
    const query = vi.fn().mockImplementationOnce(
      () =>
        new Promise<ManagedSessionRecovery>((resolve) => {
          resolveQ = resolve;
        }),
    );
    const provider = {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
      recovery: { query, recheck: vi.fn() },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query).toHaveBeenCalledTimes(1);

    await act(async () => {
      await latest!.session.refreshSummary();
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    await act(async () => {
      resolveQ({
        state: 'operator_required',
        reasonCode: 'turn_active',
        turnId: 't1',
        nextTurnAllowed: false,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);
    expect(latest!.recovery.error).toBeUndefined();
  });

  it('does not restore a pre-confirmation summary after a newer post-confirm summary is adopted', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce({
        ...summary(true),
        updatedAt: 20,
        lastSequence: 6,
      })
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ...summary(false),
        updatedAt: 24,
        lastSequence: 6,
      });
    const provider = {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    const r1 = latest!.session.refreshSummary();
    await act(async () => {
      latest!.recovery.invalidateActions();
    });
    const r2 = latest!.session.refreshSummary();
    await act(async () => {
      await r2;
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();

    await act(async () => {
      resolveR1({ ...summary(true), updatedAt: 25, lastSequence: 6 });
      await r1;
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
  });

  it('ignores recovery queries during a turn conflict and reopens only after the summary reread', async () => {
    const blockedT2 = {
      ...blockedSummary(true),
      activeTurnId: 't2',
      phase: 'failed' as const,
      updatedAt: 20,
      lastSequence: 6,
      recovery: {
        state: 'operator_required' as const,
        reasonCode: 'recovery_blocked',
        turnId: 't2',
        nextTurnAllowed: false,
        actions: {
          recheck: true,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: true,
        },
      },
    };
    const runningT3 = {
      ...blockedT2,
      activeTurnId: 't3',
      phase: 'running' as const,
      recovery: undefined,
    };
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveResync!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(blockedT2)
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockResolvedValueOnce(blockedT2)
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveResync = resolve;
          }),
      );
    const query = vi.fn().mockResolvedValue(blockedT2.recovery);
    const provider = {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
      recovery: { query, recheck: vi.fn() },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} interactive={false} />);
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    let r1!: Promise<ManagedAgentSessionSummary | undefined>;
    act(() => {
      r1 = latest!.session.refreshSummary();
    });
    await act(async () => {
      await latest!.session.refreshSummary();
    });
    await act(async () => {
      resolveR1(runningT3);
      await r1;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest!.session.summaryTurnConflict).toBe(true);
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();

    await act(async () => {
      root!.render(<Probe provider={provider} interactive />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query).not.toHaveBeenCalled();
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();

    await act(async () => {
      resolveResync(blockedT2);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest!.session.summaryTurnConflict).toBe(false);
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);
  });

  it('lets the resync restore confirmation when refresh itself discovers a turn conflict', async () => {
    const first = Promise.withResolvers<ManagedAgentSessionSummary>();
    const resync = Promise.withResolvers<ManagedAgentSessionSummary>();
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(summary(true))
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(summary(false))
      .mockReturnValueOnce(resync.promise);
    const query = vi.fn().mockResolvedValue(summary(true).recovery);
    const provider = {
      ...sessionProvider(getSession),
      recovery: { query, recheck: vi.fn() },
    };
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });

    let refresh!: Promise<void>;
    await act(async () => {
      latest!.recovery.invalidateActions();
      refresh = latest!.recovery.refresh();
      await latest!.session.refreshSummary();
    });
    await act(async () => {
      first.resolve({
        ...summary(false),
        activeTurnId: 't2',
        recovery: { ...summary(false).recovery, turnId: 't2' },
      });
      await refresh;
    });
    expect(latest!.session.summaryTurnConflict).toBe(true);
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
    expect(query).not.toHaveBeenCalled();

    await act(async () => resync.resolve(summary(true)));
    expect(latest!.session.summaryTurnConflict).toBe(false);
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);
  });

  it('does not restore a pre-query summary after a post-query summary updates the stamp', async () => {
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    const initial = { ...blockedSummary(true), updatedAt: 20, lastSequence: 6 };
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ...summary(false),
        updatedAt: 24,
        lastSequence: 6,
      });
    const query = vi.fn().mockResolvedValue({
      state: 'operator_required',
      reasonCode: 'turn_active',
      turnId: 't1',
      nextTurnAllowed: false,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
      },
    });
    const provider = {
      storageKey: 'tenant:actor',
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
      recovery: { query, recheck: vi.fn() },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} interactive={false} />);
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBe(true);

    const r1 = latest!.session.refreshSummary();
    await act(async () => {
      root!.render(<Probe provider={provider} interactive />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();

    await act(async () => {
      await latest!.session.refreshSummary();
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();

    await act(async () => {
      resolveR1({ ...summary(true), updatedAt: 25, lastSequence: 6 });
      await r1;
    });
    expect(latest!.recovery.value?.actions.confirmReattach).toBeFalsy();
  });
});
