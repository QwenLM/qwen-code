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

describe('useManagedRecovery with useManagedSession', () => {
  let root: Root | undefined;
  let latest:
    | {
        session: ReturnType<typeof useManagedSession>;
        recovery: ReturnType<typeof useManagedRecovery>;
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

  function Probe({ provider }: { provider: ManagedAgentProvider }) {
    const clock = useMemo<ManagedRequestClock>(() => {
      let seq = 0;
      return { next: () => ++seq, latest: () => seq };
    }, []);
    const session = useManagedSession(provider, 'client', 's1', clock);
    const recovery = useManagedRecovery(
      provider,
      'client',
      session.summary,
      true,
      session.refreshSummary,
      session.summaryRequestSeq,
      clock,
    );
    latest = { session, recovery };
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
});
