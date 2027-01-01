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

const blocked: ManagedSessionRecovery = {
  state: 'awaiting_evidence',
  reasonCode: 'input_unsettled',
  turnId: 't1',
  nextTurnAllowed: false,
  actions: { recheck: true, cancel: false, continueInNewSession: true },
};
const withReattach: ManagedSessionRecovery = {
  ...blocked,
  actions: { ...blocked.actions, confirmReattach: true },
};
const ready: ManagedSessionRecovery = {
  state: 'ready',
  reasonCode: 'ready',
  turnId: 't1',
  nextTurnAllowed: true,
  actions: {
    recheck: false,
    cancel: false,
    continueInNewSession: false,
    confirmReattach: false,
  },
};

describe('useManagedRecovery cross-scope ordering', () => {
  let root: Root;
  let provider: ManagedAgentProvider;
  let summary: ManagedAgentSessionSummary;
  let current: ReturnType<typeof useManagedRecovery>;
  let refresh: ReturnType<typeof vi.fn>;
  let interactive: boolean;
  let summaryRequestSeq: number | undefined;
  let clock: ManagedRequestClock;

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

  async function settlePoll() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function applyNewerSameTurnPoll() {
    summary = { ...summary, recovery: { ...withReattach } };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    const heldSummarySeq = clock.next();
    interactive = true;
    await render();
    await settlePoll();
    expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
    expect(current.value?.actions.confirmReattach).toBe(true);
    return heldSummarySeq;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    interactive = false;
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
        query: vi.fn().mockResolvedValue(withReattach),
        recheck: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('revokes a reattach action when a summary closes the session after a newer poll', async () => {
    const heldSummarySeq = await applyNewerSameTurnPoll();
    summary = {
      ...summary,
      lifecycleStatus: 'closed',
      capabilities: { canSend: false, canCancel: false },
      recovery: {
        state: 'operator_required',
        reasonCode: 'session_not_active',
        turnId: 't1',
        nextTurnAllowed: false,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
        },
      },
    };
    summaryRequestSeq = heldSummarySeq;
    await render();
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });

  it('replaces a reattach action when a later summary starts a new turn without recovery', async () => {
    const heldSummarySeq = await applyNewerSameTurnPoll();
    summary = {
      ...summary,
      activeTurnId: 't2',
      phase: 'agent_running',
      capabilities: { canSend: false, canCancel: true },
      recovery: undefined,
    };
    summaryRequestSeq = heldSummarySeq;
    await render();
    expect(current.value).toBeUndefined();
  });

  it('replaces a reattach action when a later summary withdraws it for a new turn', async () => {
    const heldSummarySeq = await applyNewerSameTurnPoll();
    summary = {
      ...summary,
      activeTurnId: 't2',
      phase: 'completed',
      capabilities: { canSend: true, canCancel: false },
      recovery: { ...ready, turnId: 't2' },
    };
    summaryRequestSeq = heldSummarySeq;
    await render();
    expect(current.value?.state).toBe('ready');
    expect(current.value?.actions.confirmReattach).toBe(false);
  });

  it('does not reopen a closed query with an older active summary', async () => {
    summary = { ...summary, recovery: { ...withReattach } };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    const heldSummarySeq = clock.next();
    vi.mocked(provider.recovery!.query)
      .mockReset()
      .mockResolvedValueOnce({
        ...blocked,
        state: 'operator_required',
        reasonCode: 'session_not_active',
      })
      .mockImplementation(() => new Promise(() => undefined));
    interactive = true;
    await render();
    await settlePoll();
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();

    summary = {
      ...summary,
      lifecycleStatus: 'active',
      recovery: { ...withReattach },
    };
    summaryRequestSeq = heldSummarySeq;
    await render();
    await settlePoll();
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });

  it('revokes a reattach action when a turnless summary closes the session', async () => {
    const turnless: ManagedSessionRecovery = {
      ...withReattach,
      turnId: undefined,
    };
    summary = {
      ...summary,
      activeTurnId: undefined,
      recovery: turnless,
    };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    const heldSummarySeq = clock.next();
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...turnless });
    interactive = true;
    await render();
    await settlePoll();
    expect(current.value?.actions.confirmReattach).toBe(true);

    summary = {
      ...summary,
      lifecycleStatus: 'closed',
      recovery: {
        ...blocked,
        state: 'operator_required',
        reasonCode: 'session_not_active',
        turnId: undefined,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
        },
      },
    };
    summaryRequestSeq = heldSummarySeq;
    await render();
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });

  it('revokes a turnless reattach action when the first turn starts', async () => {
    const turnless: ManagedSessionRecovery = {
      ...withReattach,
      turnId: undefined,
    };
    summary = {
      ...summary,
      activeTurnId: undefined,
      recovery: turnless,
    };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    const heldSummarySeq = clock.next();
    vi.mocked(provider.recovery!.query).mockResolvedValue({ ...turnless });
    interactive = true;
    await render();
    await settlePoll();
    expect(current.value?.actions.confirmReattach).toBe(true);

    summary = {
      ...summary,
      activeTurnId: 't1',
      phase: 'agent_running',
      capabilities: { canSend: false, canCancel: true },
      recovery: undefined,
    };
    summaryRequestSeq = heldSummarySeq;
    await render();
    expect(current.value).toBeUndefined();
  });

  it('keeps a closed query that arrives after a newer active summary', async () => {
    summary = { ...summary, recovery: { ...withReattach } };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    let resolveQuery!: (value: ManagedSessionRecovery) => void;
    vi.mocked(provider.recovery!.query).mockReturnValue(
      new Promise<ManagedSessionRecovery>((resolve) => {
        resolveQuery = resolve;
      }),
    );
    interactive = true;
    await render();
    summary = { ...summary, updatedAt: 3, recovery: { ...withReattach } };
    summaryRequestSeq = clock.next();
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);

    await act(async () => {
      resolveQuery({
        ...blocked,
        state: 'operator_required',
        reasonCode: 'session_not_active',
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });

  it('does not reopen a closed query when a later active summary arrives', async () => {
    summary = { ...summary, recovery: { ...withReattach } };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      state: 'operator_required',
      reasonCode: 'session_not_active',
    });
    interactive = true;
    await render();
    await settlePoll();
    expect(current.value?.reasonCode).toBe('session_not_active');

    summary = {
      ...summary,
      updatedAt: 4,
      recovery: { ...withReattach },
    };
    summaryRequestSeq = clock.next();
    await render();
    await settlePoll();
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });

  it.each(['summary first', 'poll first'])(
    'keeps a later summary grant when an older poll reports a different turn (%s)',
    async (order) => {
      const poll = Promise.withResolvers<ManagedSessionRecovery>();
      vi.mocked(provider.recovery!.query).mockReturnValueOnce(poll.promise);
      refresh.mockRejectedValue(new Error('HTTP 503'));
      summary = { ...summary, recovery: withReattach };
      summaryRequestSeq = clock.next();
      interactive = true;
      await render();
      expect(provider.recovery!.query).toHaveBeenCalledTimes(1);
      expect(current.value?.actions.confirmReattach).toBe(true);

      const seq = clock.next();
      const applySummary = async () => {
        summaryRequestSeq = seq;
        summary = {
          ...summary,
          updatedAt: 3,
          recovery: {
            ...ready,
            actions: { ...ready.actions, confirmReattach: true },
          },
        };
        await render();
      };
      if (order === 'summary first') await applySummary();
      await act(async () => poll.resolve({ ...ready, turnId: 't0' }));
      if (order === 'poll first') {
        expect(current.value?.actions.confirmReattach).toBeFalsy();
        await applySummary();
      }
      expect(current.value?.actions.confirmReattach).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(order === 'poll first' ? 1 : 0);
    },
  );

  it('revokes a ready confirmation when a newer query moves to another turn', async () => {
    summary = {
      ...summary,
      activeTurnId: 't2',
      recovery: { ...withReattach, turnId: 't2' },
    };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      state: 'operator_required',
      reasonCode: 'turn_active',
      turnId: 't3',
    });
    refresh.mockRejectedValueOnce(new Error('HTTP 503'));
    interactive = true;
    await render();
    await settlePoll();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });

  it('markSessionEnded closes the session and cannot be reopened by active summaries', async () => {
    summary = { ...summary, recovery: { ...withReattach } };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    await act(async () => {
      current.markSessionEnded();
      await Promise.resolve();
    });
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();
    expect(current.canSend).toBe(false);

    summary = {
      ...summary,
      updatedAt: 10,
      recovery: { ...withReattach },
    };
    summaryRequestSeq = clock.next();
    await render();
    await settlePoll();
    expect(current.value?.reasonCode).toBe('session_not_active');
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });

  it('revokes a turnless confirmation when a newer query starts the first turn', async () => {
    summary = {
      ...summary,
      activeTurnId: undefined,
      recovery: { ...withReattach, turnId: undefined },
    };
    summaryRequestSeq = clock.next();
    interactive = false;
    await render();
    expect(current.value?.actions.confirmReattach).toBe(true);
    vi.mocked(provider.recovery!.query).mockResolvedValue({
      ...blocked,
      state: 'operator_required',
      reasonCode: 'turn_active',
      turnId: 't1',
    });
    refresh.mockRejectedValueOnce(new Error('HTTP 503'));
    interactive = true;
    await render();
    await settlePoll();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(current.value?.actions.confirmReattach).toBeFalsy();
  });
});
