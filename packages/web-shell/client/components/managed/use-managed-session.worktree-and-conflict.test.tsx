// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { useManagedSession } from './use-managed-session';

function worktreeSummary(
  revision: number,
  state: 'preparing' | 'ready' | 'blocked',
  updatedAt: number,
): ManagedAgentSessionSummary {
  return {
    sessionId: 'session-1',
    title: 'Worktree session',
    createdAt: 1,
    updatedAt,
    lastSequence: revision,
    admittedAt: 1,
    phase: 'created',
    runtimeReady: state === 'ready',
    runtimeState: 'unknown',
    worktree: {
      id: 'worktree-a',
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      state,
      branch: 'worktree-managed-a',
      baseCommit: 'a'.repeat(40),
      cwdRelative: '.qwen-managed-session-worktrees/a',
      operationId: 'op-a',
      revision,
    },
    workspace: {
      workspaceId: 'ws-a',
      cwdRelative: '.qwen-managed-session-worktrees/a',
      contextRevision: 1,
      state:
        state === 'ready'
          ? 'ready'
          : state === 'preparing'
            ? 'changing'
            : 'recovery_blocked',
    },
    planModeSupported: state === 'ready',
    capabilities: {
      canSend: state === 'ready',
      canCancel: false,
      canRename: state === 'ready',
      workspaceTurns: state === 'ready',
      inputAttachments: state === 'ready',
      childAgents: state === 'ready',
      modelChange: state === 'ready',
      contextCompression: state === 'ready',
      approvalModeChange: state === 'ready',
    },
  };
}

function providerWith(
  getSession: ReturnType<typeof vi.fn>,
): ManagedAgentProvider {
  return {
    getSession,
    getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
    async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
      await new Promise((resolve) =>
        opts.signal.addEventListener('abort', resolve),
      );
      yield* [];
    },
  } as unknown as ManagedAgentProvider;
}

describe('useManagedSession worktree and turn conflict', () => {
  let root: Root | undefined;
  let latest: ReturnType<typeof useManagedSession> | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
  });

  function Probe({ provider }: { provider: ManagedAgentProvider }) {
    latest = useManagedSession(provider, 'client-1', 'session-1');
    return null;
  }

  it('restricts capabilities when a newer session read carries an older worktree version', async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(worktreeSummary(3, 'blocked', 20))
      .mockResolvedValueOnce(worktreeSummary(2, 'ready', 30));
    const provider = providerWith(getSession);
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    await act(async () => {
      await latest!.refreshSummary();
    });
    expect(latest!.summary).toMatchObject({
      worktree: { revision: 3, state: 'blocked' },
      workspace: { state: 'recovery_blocked' },
      planModeSupported: false,
      capabilities: {
        canSend: false,
        canRename: false,
        workspaceTurns: false,
        childAgents: false,
        modelChange: false,
        contextCompression: false,
        approvalModeChange: false,
        inputAttachments: false,
      },
    });
  });

  it('restricts capabilities when an older session read carries a newer blocked worktree version', async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(worktreeSummary(2, 'ready', 20))
      .mockResolvedValueOnce(worktreeSummary(3, 'blocked', 10));
    const provider = providerWith(getSession);
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    await act(async () => {
      await latest!.refreshSummary();
    });
    expect(latest!.summary).toMatchObject({
      worktree: { revision: 3, state: 'blocked' },
      workspace: { state: 'recovery_blocked' },
      planModeSupported: false,
      capabilities: {
        canSend: false,
        canRename: false,
        workspaceTurns: false,
        childAgents: false,
        modelChange: false,
        contextCompression: false,
        approvalModeChange: false,
        inputAttachments: false,
      },
    });
  });

  it('marks an unresolved turn conflict until a reread confirms the current turn', async () => {
    const turn = (turnId: string, phase: 'completed' | 'running') => ({
      sessionId: 'session-1',
      title: '',
      createdAt: 1,
      updatedAt: 20,
      lastSequence: 6,
      admittedAt: 1,
      activeTurnId: turnId,
      phase,
      runtimeReady: true,
      runtimeState: 'ready' as const,
      capabilities: { canSend: true, canCancel: false },
    });
    let resolveR1!: (value: ManagedAgentSessionSummary) => void;
    let resolveResync!: (value: ManagedAgentSessionSummary) => void;
    let resolveR4!: (value: ManagedAgentSessionSummary) => void;
    let resolveR6!: (value: ManagedAgentSessionSummary) => void;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(turn('t2', 'completed'))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR1 = resolve;
          }),
      )
      .mockResolvedValueOnce(turn('t2', 'completed'))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveResync = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR4 = resolve;
          }),
      )
      .mockResolvedValueOnce(turn('t2', 'completed'))
      .mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            resolveR6 = resolve;
          }),
      );
    const provider = providerWith(getSession);
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    expect(latest!.summaryTurnConflict).toBe(false);

    let r1!: Promise<ManagedAgentSessionSummary | undefined>;
    act(() => {
      r1 = latest!.refreshSummary();
    });
    await act(async () => {
      await latest!.refreshSummary();
    });
    expect(latest!.summaryTurnConflict).toBe(false);

    await act(async () => {
      resolveR1(turn('t3', 'running'));
      await r1;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest!.summaryTurnConflict).toBe(true);
    expect(latest!.summary).toMatchObject({
      activeTurnId: 't2',
      phase: 'completed',
      capabilities: { canSend: false, canCancel: false },
    });

    await act(async () => {
      resolveResync(turn('t2', 'completed'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest!.summaryTurnConflict).toBe(false);
    expect(latest!.summary).toMatchObject({
      activeTurnId: 't2',
      phase: 'completed',
      capabilities: { canSend: true },
    });

    let r4!: Promise<ManagedAgentSessionSummary | undefined>;
    act(() => {
      r4 = latest!.refreshSummary();
    });
    await act(async () => {
      await latest!.refreshSummary();
    });
    await act(async () => {
      resolveR4(turn('t3', 'running'));
      await r4;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest!.summaryTurnConflict).toBe(true);
    expect(getSession).toHaveBeenCalledTimes(7);

    await act(async () => {
      resolveR6(turn('t2', 'completed'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest!.summaryTurnConflict).toBe(false);
  });
});
