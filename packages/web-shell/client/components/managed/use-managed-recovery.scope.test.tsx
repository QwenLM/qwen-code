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
});
