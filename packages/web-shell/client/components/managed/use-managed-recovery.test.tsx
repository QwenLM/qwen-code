// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionRecovery,
} from './managed-agent-provider';
import type { ManagedRequestClock } from './use-managed-session';
import { useManagedRecovery } from './use-managed-recovery';

describe('useManagedRecovery', () => {
  let root: Root;
  let provider: ManagedAgentProvider;
  let summary: ManagedAgentSessionSummary;
  let current: ReturnType<typeof useManagedRecovery>;
  let refresh: ReturnType<typeof vi.fn>;
  let interactive: boolean;
  let summaryRequestSeq: number | undefined;
  let clock: ManagedRequestClock;
  const blocked: ManagedSessionRecovery = {
    state: 'awaiting_evidence',
    reasonCode: 'input_unsettled',
    turnId: 't1',
    nextTurnAllowed: false,
    actions: { recheck: true, cancel: false, continueInNewSession: true },
  };
  function Probe() {
    current = useManagedRecovery(
      provider,
      'client',
      summary,
      interactive,
      refresh,
      summaryRequestSeq,
      clock,
    );
    return null;
  }
  const render = () =>
    act(async () => {
      root.render(<Probe />);
    });
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    interactive = true;
    summaryRequestSeq = undefined;
    let seq = 0;
    clock = { next: () => ++seq, latest: () => seq };
    summary = {
      sessionId: 's1',
      title: '',
      activeTurnId: 't1',
      phase: 'failed',
      createdAt: 1,
      admittedAt: 1,
      updatedAt: 2,
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: { canSend: false, canCancel: false },
      recovery: blocked,
    };
    refresh = vi.fn();
    provider = {
      storageKey: 'tenant:actor',
      recovery: {
        query: vi.fn().mockResolvedValue(blocked),
        recheck: vi.fn().mockResolvedValue({ ...blocked, state: 'recovering' }),
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('polls every five seconds while visible and stops when inactive', async () => {
    await render();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    await tick();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(2);
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      state: 'recovering',
    });
    await tick();
    expect(current.value?.state).toBe('recovering');
    interactive = false;
    await render();
    const count = vi.mocked(provider.recovery!.query).mock.calls.length;
    await tick();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(count);
  });

  it('keeps restrictions after unreadable evidence and refreshes summary on affirmative settlement', async () => {
    vi.mocked(provider.recovery!.query).mockRejectedValueOnce(
      new Error('unreadable'),
    );
    await render();
    expect(current.value?.nextTurnAllowed).toBe(false);
    expect(current.error).toContain('unreadable');
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      state: 'ready',
      nextTurnAllowed: true,
    });
    await tick();
    expect(current.value?.state).toBe('ready');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('clears a failed read once a later read confirms the same verdict', async () => {
    vi.mocked(provider.recovery!.query).mockRejectedValueOnce(
      new Error('unreadable'),
    );
    await render();
    expect(current.error).toContain('unreadable');
    // The verdict is unchanged, so only the failure has to go: a latched
    // refusal would report a stale error for the rest of the Session.
    await tick();
    expect(current.value?.state).toBe('awaiting_evidence');
    expect(current.error).toBeUndefined();
  });

  it('keeps the poll interval when only the summary request sequence changes', async () => {
    summaryRequestSeq = clock.next();
    await render();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);

    summary = { ...summary, recovery: { ...blocked } };
    summaryRequestSeq = clock.next();
    await render();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);

    await tick();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(2);
  });

  it('does not surface a late poll failure after a newer verdict is accepted', async () => {
    summary.recovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'recovery_blocked',
      actions: { ...blocked.actions, confirmReattach: true },
    };
    summaryRequestSeq = clock.next();
    let rejectPoll!: (error: Error) => void;
    vi.mocked(provider.recovery!.query).mockReturnValueOnce(
      new Promise<ManagedSessionRecovery>((_resolve, reject) => {
        rejectPoll = reject;
      }),
    );
    await render();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);

    await act(async () => {
      current.invalidateActions();
    });
    summary = {
      ...summary,
      recovery: {
        ...ready,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
        },
      },
    };
    summaryRequestSeq = clock.next();
    await render();
    expect(current.value?.state).toBe('ready');

    await act(async () => {
      rejectPoll(new Error('HTTP 503'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(current.error).toBeUndefined();
    expect(current.value?.state).toBe('ready');
    expect(current.value?.actions.confirmReattach).toBeUndefined();
  });

  it('surfaces a failure from the newest poll after an earlier read succeeded', async () => {
    await render();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(current.error).toBeUndefined();

    vi.mocked(provider.recovery!.query).mockRejectedValueOnce(
      new Error('newest poll failed'),
    );
    await tick();
    expect(current.error).toContain('newest poll failed');
  });

  it('does not install stale evidence for a different Turn', async () => {
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      turnId: 'old',
      state: 'ready',
      nextTurnAllowed: true,
    });
    await render();
    expect(current.value?.nextTurnAllowed).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  const ready: ManagedSessionRecovery = {
    ...blocked,
    state: 'ready',
    reasonCode: 'ready',
    turnId: 't1',
    nextTurnAllowed: true,
    actions: { recheck: false, cancel: false, continueInNewSession: false },
  };
  const miss: ManagedSessionRecovery = {
    ...blocked,
    state: 'operator_required',
    reasonCode: 'recovery_evidence_unavailable',
    turnId: 't1',
  };

  it('surfaces a failure from the summary refresh triggered by a successful poll', async () => {
    summary.recovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'recovery_blocked',
    };
    summaryRequestSeq = clock.next();
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...ready });
    refresh.mockRejectedValueOnce(new Error('summary refresh failed'));
    await render();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(current.value?.state).toBe('ready');
    expect(current.error).toContain('summary refresh failed');
  });

  it('keeps a confirmed ready verdict when a summary miss is contradicted', async () => {
    summary.recovery = ready;
    summary.capabilities = { canSend: true, canCancel: false };
    // The confirming read reaches a replica that holds the attachment.
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...ready });
    await render();
    expect(current.value?.state).toBe('ready');
    summary = {
      ...summary,
      capabilities: { canSend: false, canCancel: false },
      recovery: { ...miss },
    };
    await render();
    expect(current.value?.state).toBe('ready');
    // The held verdict also keeps the send gate the summary no longer reports.
    expect(current.canSend).toBe(true);
    expect(current.value).not.toBe(summary.recovery);
  });

  it('adopts the miss once the recovery read agrees', async () => {
    summary.recovery = ready;
    summary.capabilities = { canSend: true, canCancel: false };
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...miss });
    await render();
    expect(current.value?.state).toBe('ready');
    summary = {
      ...summary,
      capabilities: { canSend: false, canCancel: false },
      recovery: { ...miss },
    };
    await render();
    expect(current.value?.state).toBe('operator_required');
    expect(current.canSend).toBeUndefined();
  });

  it('holds a first miss even when nothing has been published yet', async () => {
    summary.recovery = undefined;
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...ready });
    await render();
    expect(current.value).toBeUndefined();
    summary = { ...summary, recovery: { ...miss } };
    await render();
    expect(current.value?.state).toBe('ready');
    expect(provider.recovery!.query).toHaveBeenCalled();
  });

  it('keeps the summary send gate while a first miss is unconfirmed', async () => {
    // No trusted read exists yet, so the hold must not open sending: the
    // summary's own restriction is the only authorization on screen.
    summary.recovery = { ...miss };
    summary.capabilities = { canSend: false, canCancel: false };
    vi.mocked(provider.recovery!.query).mockReturnValue(
      new Promise<never>(() => undefined),
    );
    await render();
    expect(current.value).toBeUndefined();
    expect(current.canSend).toBe(false);
  });

  it('clears the verdict when a summary drops recovery', async () => {
    interactive = false;
    await render();
    expect(current.value?.state).toBe('awaiting_evidence');
    summary = { ...summary, recovery: undefined };
    await render();
    expect(current.value).toBeUndefined();
  });

  it('backs off while operator_required stays stable and caps at thirty seconds', async () => {
    const stable: ManagedSessionRecovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'recovery_blocked',
    };
    summary.recovery = stable;
    vi.mocked(provider.recovery!.query).mockImplementation(async () => ({
      ...stable,
    }));
    await render();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    await advance(5_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(2);
    await advance(10_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(3);
    await advance(20_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(4);
    await advance(30_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(5);
    await advance(30_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(6);
  });

  it('restarts the backoff when another Session becomes selected', async () => {
    const stable: ManagedSessionRecovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'recovery_blocked',
    };
    summary.recovery = stable;
    vi.mocked(provider.recovery!.query).mockImplementation(async () => ({
      ...stable,
    }));
    await render();
    await advance(35_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(4);
    summary = { ...summary, sessionId: 's2', recovery: { ...stable } };
    await render();
    const afterSwitch = vi.mocked(provider.recovery!.query).mock.calls.length;
    await advance(5_000);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(afterSwitch + 1);
  });

  it('stops polling once the Session is terminal', async () => {
    summary.recovery = {
      ...blocked,
      state: 'operator_required',
      reasonCode: 'session_not_active',
      actions: { recheck: false, cancel: false, continueInNewSession: true },
    };
    await render();
    expect(provider.recovery!.query).not.toHaveBeenCalled();
    await tick();
    expect(provider.recovery!.query).not.toHaveBeenCalled();
  });

  it('refreshes summary and recovery verdict on explicit refresh even when ready', async () => {
    const readyWithReattach: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
    const readyCleared: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: false,
      },
    };
    summary.recovery = readyWithReattach;
    vi.mocked(provider.recovery!.query).mockResolvedValue(readyCleared);
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    expect(provider.recovery!.query).not.toHaveBeenCalled();

    await act(async () => {
      await current.refresh();
    });

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    expect(current.value?.actions.confirmReattach).toBe(false);
  });

  it('ignores a refresh verdict for a different Turn', async () => {
    summary.recovery = ready;
    summary.capabilities = { canSend: true, canCancel: false };
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...ready,
      turnId: 'old',
      state: 'recovering',
      nextTurnAllowed: false,
    });
    await render();
    expect(current.value?.turnId).toBe('t1');
    const queriesAfterRender = vi.mocked(provider.recovery!.query).mock.calls
      .length;

    await act(async () => {
      await current.refresh();
    });

    expect(provider.recovery!.query).toHaveBeenCalledTimes(
      queriesAfterRender + 1,
    );
    expect(current.value?.turnId).toBe('t1');
    expect(current.value?.state).toBe('ready');
  });

  it('updates confirmReattach availability while holding a confirmed verdict', async () => {
    const readyWithReattach: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
    summary.recovery = readyWithReattach;
    summary.capabilities = { canSend: true, canCancel: false };
    vi.mocked(provider.recovery!.query).mockReturnValue(
      new Promise<never>(() => undefined),
    );
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);

    summary = {
      ...summary,
      capabilities: { canSend: false, canCancel: false },
      recovery: { ...miss },
    };
    await render();

    expect(current.value?.state).toBe('ready');
    expect(current.canSend).toBe(true);
    expect(current.value?.actions.confirmReattach).toBeUndefined();
  });

  it('ignores a stale refresh result after the summary moves to another Turn', async () => {
    summary.recovery = ready;
    summary.capabilities = { canSend: true, canCancel: false };
    let resolveQuery!: (value: ManagedSessionRecovery) => void;
    vi.mocked(provider.recovery!.query).mockReturnValue(
      new Promise<ManagedSessionRecovery>((resolve) => {
        resolveQuery = resolve;
      }),
    );
    const t1Summary = summary;
    refresh.mockResolvedValueOnce(t1Summary);
    await render();

    let pendingRefresh!: Promise<void>;
    await act(async () => {
      pendingRefresh = current.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);

    summary = {
      ...summary,
      activeTurnId: 't2',
      recovery: undefined,
    };
    await render();
    expect(current.value).toBeUndefined();

    await act(async () => {
      resolveQuery({
        ...ready,
        turnId: 't1',
        state: 'recovering',
        nextTurnAllowed: false,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach: true,
        },
      });
      await pendingRefresh;
    });

    expect(current.value).toBeUndefined();
  });

  it('discards a same-turn refresh query after the summary withdraws confirmReattach', async () => {
    const readyWithReattach: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
    summary.recovery = readyWithReattach;
    summary.capabilities = { canSend: true, canCancel: false };
    let resolveQuery!: (value: ManagedSessionRecovery) => void;
    vi.mocked(provider.recovery!.query).mockReturnValue(
      new Promise<ManagedSessionRecovery>((resolve) => {
        resolveQuery = resolve;
      }),
    );
    const t1Summary = summary;
    refresh.mockResolvedValueOnce(t1Summary);
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);

    let pendingRefresh!: Promise<void>;
    await act(async () => {
      pendingRefresh = current.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    summary = {
      ...summary,
      recovery: {
        ...readyWithReattach,
        actions: { ...readyWithReattach.actions, confirmReattach: false },
      },
    };
    await render();
    expect(current.value?.actions.confirmReattach).toBe(false);

    await act(async () => {
      resolveQuery(readyWithReattach);
      await pendingRefresh;
    });
    expect(current.value?.actions.confirmReattach).toBe(false);
  });

  it('ignores an older refresh result after a newer recovery result was published', async () => {
    const readyWithReattach: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
    summary.recovery = ready;
    summary.capabilities = { canSend: true, canCancel: false };
    let resolveFirst!: (value: ManagedSessionRecovery) => void;
    let resolveSecond!: (value: ManagedSessionRecovery) => void;
    vi.mocked(provider.recovery!.query)
      .mockReturnValueOnce(
        new Promise<ManagedSessionRecovery>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<ManagedSessionRecovery>((resolve) => {
          resolveSecond = resolve;
        }),
      );
    await render();

    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = current.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      second = current.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(provider.recovery!.query).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond({
        ...ready,
        actions: { ...ready.actions, confirmReattach: false },
      });
      await second;
    });
    expect(current.value?.actions.confirmReattach).toBe(false);

    await act(async () => {
      resolveFirst(readyWithReattach);
      await first;
    });
    expect(current.value?.actions.confirmReattach).toBe(false);
  });

  it('keeps confirmation invalidated after success until a newer read offers it', async () => {
    const readyWithReattach: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
    summary.recovery = readyWithReattach;
    summary.capabilities = { canSend: true, canCancel: false };
    await render();

    summary = {
      ...summary,
      recovery: {
        ...readyWithReattach,
        actions: { ...readyWithReattach.actions },
      },
    };
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);

    await act(async () => {
      current.invalidateActions();
    });
    expect(current.value?.actions.confirmReattach).toBe(false);

    vi.mocked(provider.recovery!.query).mockRejectedValue(new Error('503'));
    await act(async () => {
      await current.refresh();
    });
    expect(current.value?.actions.confirmReattach).toBe(false);

    summary = {
      ...summary,
      recovery: {
        ...readyWithReattach,
        actions: { ...readyWithReattach.actions, confirmReattach: true },
      },
    };
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
  });

  it('ignores a summary issued before confirmation success when it arrives late', async () => {
    const readyWithReattach: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
    summary.recovery = readyWithReattach;
    summary.capabilities = { canSend: true, canCancel: false };
    summaryRequestSeq = clock.next();
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);

    // A /sessions/get request R1 was issued while confirmation was pending.
    const r1Seq = clock.next();
    await act(async () => {
      current.invalidateActions();
    });
    expect(current.value?.actions.confirmReattach).toBe(false);

    // The post-success read R2 reports the action withdrawn.
    summary = {
      ...summary,
      recovery: {
        ...ready,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach: false,
        },
      },
    };
    summaryRequestSeq = clock.next();
    await render();
    expect(current.value?.actions.confirmReattach).toBe(false);

    // R1 finally arrives with its pre-confirmation snapshot and must not restore it.
    summary = {
      ...summary,
      recovery: {
        ...readyWithReattach,
        actions: { ...readyWithReattach.actions },
      },
    };
    summaryRequestSeq = r1Seq;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(false);
  });

  it('rejects a pre-confirmation summary after a post-success query clears the action block', async () => {
    const readyWithReattach: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
    const withdrawn: ManagedSessionRecovery = {
      ...ready,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
      },
    };
    summary.recovery = readyWithReattach;
    summary.capabilities = { canSend: true, canCancel: false };
    summaryRequestSeq = clock.next();
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);

    // R1 was issued during confirmation and is still pending.
    const r1Seq = clock.next();
    await act(async () => {
      current.invalidateActions();
    });
    expect(current.value?.actions.confirmReattach).toBe(false);

    // A newer summary read R2 fails; a post-success recovery query succeeds with withdrawal.
    clock.next();
    vi.mocked(provider.recovery!.query).mockResolvedValue(withdrawn);
    refresh.mockResolvedValueOnce(undefined);
    await act(async () => {
      await current.refresh();
    });
    expect(current.value?.actions.confirmReattach).toBeUndefined();

    // The pre-success summary arrives late after the block was cleared.
    summary = {
      ...summary,
      recovery: {
        ...readyWithReattach,
        actions: { ...readyWithReattach.actions },
      },
    };
    summaryRequestSeq = r1Seq;
    await render();
    expect(current.value?.actions.confirmReattach).toBeUndefined();
  });

  it.each(['Q-first', 'S-first'] as const)(
    'lets the later recovery query withdraw confirmation regardless of summary poll order (%s)',
    async (order) => {
      const summaryWithReattach: ManagedSessionRecovery = {
        ...blocked,
        state: 'operator_required',
        reasonCode: 'recovery_blocked',
        actions: { ...blocked.actions, confirmReattach: true },
      };
      const withdrawn: ManagedSessionRecovery = {
        ...ready,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
        },
      };
      summary.recovery = summaryWithReattach;
      summaryRequestSeq = clock.next();
      interactive = false;
      let resolveQuery!: (value: ManagedSessionRecovery) => void;
      vi.mocked(provider.recovery!.query).mockReturnValue(
        new Promise<ManagedSessionRecovery>((resolve) => {
          resolveQuery = resolve;
        }),
      );
      await render();
      expect(current.value?.actions.confirmReattach).toBe(true);

      // The summary poll request S is issued before the recovery query Q.
      const sSeq = clock.next();
      interactive = true;
      await render();
      await act(async () => {
        await Promise.resolve();
      });
      expect(provider.recovery!.query).toHaveBeenCalledTimes(1);

      if (order === 'Q-first') {
        await act(async () => {
          resolveQuery(withdrawn);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(current.value?.actions.confirmReattach).toBeUndefined();
        summary = {
          ...summary,
          recovery: {
            ...summaryWithReattach,
            actions: { ...summaryWithReattach.actions },
          },
        };
        summaryRequestSeq = sSeq;
        await render();
        expect(current.value?.actions.confirmReattach).toBeUndefined();
      } else {
        summary = {
          ...summary,
          recovery: {
            ...summaryWithReattach,
            actions: { ...summaryWithReattach.actions },
          },
        };
        summaryRequestSeq = sSeq;
        await render();
        expect(current.value?.actions.confirmReattach).toBe(true);
        await act(async () => {
          resolveQuery(withdrawn);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(current.value?.actions.confirmReattach).toBeUndefined();
      }
    },
  );

  it.each(['A-first', 'B-first'] as const)(
    'lets the newer poll query withdraw confirmation regardless of response order (%s)',
    async (order) => {
      const readyWithReattach: ManagedSessionRecovery = {
        ...ready,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach: true,
        },
      };
      summary.recovery = {
        ...blocked,
        actions: { ...blocked.actions, confirmReattach: true },
      };
      summary.capabilities = { canSend: false, canCancel: false };
      interactive = false;
      let resolveA!: (value: ManagedSessionRecovery) => void;
      let resolveB!: (value: ManagedSessionRecovery) => void;
      vi.mocked(provider.recovery!.query)
        .mockReturnValueOnce(
          new Promise<ManagedSessionRecovery>((resolve) => {
            resolveA = resolve;
          }),
        )
        .mockReturnValueOnce(
          new Promise<ManagedSessionRecovery>((resolve) => {
            resolveB = resolve;
          }),
        );
      refresh.mockResolvedValueOnce(summary);
      await render();
      expect(provider.recovery!.query).not.toHaveBeenCalled();

      let pendingRefresh!: Promise<void>;
      await act(async () => {
        pendingRefresh = current.refresh();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(provider.recovery!.query).toHaveBeenCalledTimes(1);

      interactive = true;
      await render();
      await act(async () => {
        await Promise.resolve();
      });
      expect(provider.recovery!.query).toHaveBeenCalledTimes(2);

      const withdrawn: ManagedSessionRecovery = {
        ...ready,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
        },
      };
      if (order === 'A-first') {
        await act(async () => {
          resolveA({ ...readyWithReattach });
          await pendingRefresh;
        });
        expect(current.value?.actions.confirmReattach).toBe(true);
        await act(async () => {
          resolveB(withdrawn);
          await Promise.resolve();
        });
        expect(current.value?.actions.confirmReattach).toBeUndefined();
      } else {
        await act(async () => {
          resolveB(withdrawn);
          await Promise.resolve();
        });
        expect(current.value?.actions.confirmReattach).toBeUndefined();
        await act(async () => {
          resolveA({ ...readyWithReattach });
          await pendingRefresh;
        });
        expect(current.value?.actions.confirmReattach).toBeUndefined();
      }
    },
  );
});
