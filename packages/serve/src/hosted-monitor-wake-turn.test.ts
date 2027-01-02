/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  createMonitorWakeRunTurn,
  withChildAgentConsumption,
} from './hosted-monitor-wake-turn.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import {
  HostedMonitorWakeScheduler,
  MonitorWakeTransientReadError,
  type HostedMonitorWakeTurn,
} from './hosted-monitor-wake.js';
import type { HostedChildAgentSession } from './hosted-child-agent-session.js';

function world() {
  const agents = {
    markConsumed: vi.fn(async (_childRunId: string) => null),
  };
  const session = {
    blocked: false,
    childAgents: agents as unknown as HostedChildAgentSession,
    managed: {
      sink: {
        project: vi.fn(async () => [] as ChatRecord[]),
        write: vi.fn(async () => undefined),
      },
    },
  };
  return { session, agents };
}

const TURN: HostedMonitorWakeTurn = {
  turnId: 'run-1:accept:notify',
  text: 'the audit finished',
  source: 'child_agent',
};

function harness(
  session: ReturnType<typeof world>['session'],
  run: () => Promise<unknown>,
) {
  return createMonitorWakeRunTurn({
    session,
    sessionId: 'session-1',
    cwd: '/work',
    executeHostedTurn: () => run(),
    busy: () => false,
    needsRecovery: (cause) => cause instanceof HostedToolRecoveryRequiredError,
    writeStderr: () => {},
  });
}

describe('withChildAgentConsumption', () => {
  it('retries a transient cancellation read before claiming or starting a wake', async () => {
    const { session } = world();
    const execute = vi.fn();
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: execute,
      busy: () => false,
      needsRecovery: () => false,
      writeStderr: () => {},
      cancelled: async () => {
        throw new MonitorWakeTransientReadError('offline');
      },
    });
    await expect(runTurn(TURN)).resolves.toBe('busy');
    expect(execute).not.toHaveBeenCalled();
    expect(session.blocked).toBe(false);
    expect(session.managed.sink.write).not.toHaveBeenCalled();
  });
  it('waits for the settings before anything of the turn is written', async () => {
    const { session } = world();
    const readSettings = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(new MonitorWakeTransientReadError('offline'));
    const execute = vi.fn(async () => ({
      systemPayload: { state: 'completed' },
    }));
    const params = {
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: execute,
      busy: () => false,
      needsRecovery: () => false,
      writeStderr: () => {},
      readSettings,
    };
    const runTurn = createMonitorWakeRunTurn(params);
    await expect(runTurn(TURN)).resolves.toBe('busy');
    expect(execute).not.toHaveBeenCalled();
    expect(session.blocked).toBe(false);
    expect(session.managed.sink.write).not.toHaveBeenCalled();
    await expect(runTurn(TURN)).resolves.toBe('settled');
    expect(readSettings).toHaveBeenCalledWith(TURN.turnId);

    // A cancelled turn runs nothing, so it asks for nothing.
    readSettings.mockClear();
    await createMonitorWakeRunTurn({ ...params, cancelled: () => true })(TURN);
    expect(readSettings).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'waits for the settings before it resumes an interrupted turn (cancelled: %s)',
    async (cancelled) => {
      const { session } = world();
      const writeStderr = vi.fn();
      session.managed.sink.project.mockResolvedValue([
        { daemonPromptId: TURN.turnId } as unknown as ChatRecord,
      ]);
      const resume = vi.fn(async () => ({
        systemPayload: { state: 'completed' },
      }));
      const runTurn = createMonitorWakeRunTurn({
        session,
        sessionId: 'session-1',
        cwd: '/work',
        executeHostedTurn: vi.fn(),
        busy: () => false,
        needsRecovery: () => false,
        writeStderr,
        cancelled: () => cancelled,
        resumeInterrupted: async () => resume,
        readSettings: vi
          .fn(async () => undefined)
          .mockRejectedValueOnce(new MonitorWakeTransientReadError('offline')),
      });
      await expect(runTurn(TURN)).resolves.toBe('busy');
      expect(resume).not.toHaveBeenCalled();
      expect(session.blocked).toBe(false);
      // The reads report the wait themselves, once per turn.
      expect(writeStderr).not.toHaveBeenCalled();
      await expect(runTurn(TURN)).resolves.toBe('settled');
    },
  );

  it('settles a queued cancellation without entering the model', async () => {
    const { session } = world();
    const execute = vi.fn();
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: execute,
      busy: () => false,
      needsRecovery: () => false,
      writeStderr: () => {},
      cancelled: () => true,
    });
    await expect(runTurn(TURN)).resolves.toBe('settled_incomplete');
    expect(execute).not.toHaveBeenCalled();
    expect(session.managed.sink.write).toHaveBeenCalledOnce();
    expect(session.managed.sink.write).toHaveBeenCalledWith(
      expect.objectContaining({
        subtype: 'turn_result',
        systemPayload: expect.objectContaining({
          promptId: TURN.turnId,
          state: 'cancelled',
        }),
      }),
    );
  });

  it('ends a turn without its input, and asks for no settings or model run', async () => {
    const { session, agents } = world();
    const cancelled = vi.fn(() => false);
    const readSettings = vi.fn();
    const execute = vi.fn();
    const runTurn = withChildAgentConsumption(
      createMonitorWakeRunTurn({
        session,
        sessionId: 'session-1',
        cwd: '/work',
        executeHostedTurn: execute,
        busy: () => false,
        needsRecovery: () => false,
        writeStderr: () => {},
        cancelled,
        readSettings,
      }),
      session,
    );
    const turn = { ...TURN, text: '', unreadable: new Error('gone') };
    session.managed.sink.write.mockRejectedValueOnce(new Error('offline'));
    await expect(runTurn(turn)).resolves.toBe('busy');
    await expect(runTurn(turn)).resolves.toBe('settled_incomplete');
    expect(session.managed.sink.write).toHaveBeenLastCalledWith(
      expect.objectContaining({
        subtype: 'turn_result',
        systemPayload: expect.objectContaining({
          promptId: TURN.turnId,
          state: 'error',
          stopReason: 'input_unreadable',
        }),
      }),
    );
    expect(cancelled).toHaveBeenCalledWith(turn);
    for (const call of [readSettings, execute, agents.markConsumed])
      expect(call).not.toHaveBeenCalled();
    expect(session.blocked).toBe(false);
  });

  it('prefers cancellation over an unreadable input', async () => {
    const { session, agents } = world();
    const readSettings = vi.fn();
    const execute = vi.fn();
    const writeStderr = vi.fn();
    const runTurn = withChildAgentConsumption(
      createMonitorWakeRunTurn({
        session,
        sessionId: 'session-1',
        cwd: '/work',
        executeHostedTurn: execute,
        busy: () => false,
        needsRecovery: () => false,
        writeStderr,
        cancelled: () => true,
        readSettings,
      }),
      session,
    );
    const turn = { ...TURN, text: '', unreadable: new Error('gone') };
    await expect(runTurn(turn)).resolves.toBe('settled_incomplete');
    expect(session.managed.sink.write).toHaveBeenCalledWith(
      expect.objectContaining({
        subtype: 'turn_result',
        systemPayload: expect.objectContaining({
          promptId: TURN.turnId,
          state: 'cancelled',
          stopReason: 'cancelled',
        }),
      }),
    );
    expect(writeStderr).not.toHaveBeenCalled();
    for (const call of [readSettings, execute, agents.markConsumed])
      expect(call).not.toHaveBeenCalled();
    expect(session.blocked).toBe(false);
  });

  it('leaves a started turn without its input to the crash recovery', async () => {
    const { session } = world();
    session.managed.sink.project.mockResolvedValue([
      { daemonPromptId: TURN.turnId } as unknown as ChatRecord,
    ]);
    const resumeInterrupted = vi.fn();
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: vi.fn(),
      busy: () => false,
      needsRecovery: () => false,
      writeStderr: () => {},
      resumeInterrupted,
    });
    await expect(
      runTurn({ ...TURN, text: '', unreadable: new Error('gone') }),
    ).resolves.toBe('recovery');
    expect(resumeInterrupted).not.toHaveBeenCalled();
    expect(session.managed.sink.write).not.toHaveBeenCalled();
  });

  it('rechecks cancellation after awaiting the attempt read', async () => {
    const { session } = world();
    let cancelled = false;
    session.managed.sink.project.mockImplementationOnce(async () => {
      cancelled = true;
      return [];
    });
    const execute = vi.fn();
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: execute,
      busy: () => false,
      needsRecovery: () => false,
      writeStderr: () => {},
      cancelled: () => cancelled,
    });
    await expect(runTurn(TURN)).resolves.toBe('settled_incomplete');
    expect(execute).not.toHaveBeenCalled();
  });

  it('retries a failed queued-cancel commit through the scheduler and continues later work', async () => {
    const { session } = world();
    const queue = [TURN, { ...TURN, turnId: 'later-turn' }];
    session.managed.sink.write
      .mockRejectedValueOnce(new Error('store unavailable'))
      .mockImplementationOnce(async () => {
        queue.shift();
      });
    const execute = vi.fn(async () => {
      queue.shift();
      return { systemPayload: { state: 'completed' } };
    });
    const writeStderr = vi.fn();
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: execute,
      busy: () => false,
      needsRecovery: () => false,
      writeStderr,
      cancelled: (turn) => turn.turnId === TURN.turnId,
    });
    const failed = vi.fn(() => {
      session.blocked = true;
    });
    const scheduler = new HostedMonitorWakeScheduler(
      {
        next: async () => queue[0],
        state: () => (session.blocked ? 'blocked' : 'idle'),
        runTurn,
        failed,
      },
      10,
    );
    vi.useFakeTimers();
    try {
      scheduler.kick();
      await vi.advanceTimersByTimeAsync(50);
      expect(session.blocked).toBe(false);
      expect(failed).not.toHaveBeenCalled();
      expect(queue).toEqual([]);
      expect(session.managed.sink.write).toHaveBeenCalledTimes(2);
      expect(session.managed.sink.write).toHaveBeenCalledWith(
        expect.objectContaining({
          systemPayload: expect.objectContaining({
            promptId: TURN.turnId,
            state: 'cancelled',
          }),
        }),
      );
      expect(execute).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledWith(
        'later-turn',
        TURN.text,
        expect.any(AbortController),
      );
      expect(writeStderr).toHaveBeenCalledWith(
        expect.stringContaining('store unavailable'),
      );
    } finally {
      scheduler.close();
      vi.useRealTimers();
    }
  });

  it('marks the result consumed after the wake turn settles durably', async () => {
    const { session, agents } = world();
    const turn = withChildAgentConsumption(
      harness(session, async () => ({
        systemPayload: { state: 'completed' },
      })),
      session,
    );
    await expect(turn(TURN)).resolves.toBe('settled');
    expect(agents.markConsumed).toHaveBeenCalledWith('run-1');
    expect(agents.markConsumed).toHaveBeenCalledTimes(1);
  });

  // #13803 (K2): a workflow child's acceptance notification consumes
  // through the same gate — its wake source names the record's own kind.
  it('marks a workflow child result consumed the same way', async () => {
    const { session, agents } = world();
    const turn = withChildAgentConsumption(
      harness(session, async () => ({
        systemPayload: { state: 'completed' },
      })),
      session,
    );
    await expect(turn({ ...TURN, source: 'workflow' })).resolves.toBe(
      'settled',
    );
    expect(agents.markConsumed).toHaveBeenCalledWith('run-1');
    expect(agents.markConsumed).toHaveBeenCalledTimes(1);
  });

  it('consumes the original child notification after its continuation completes', async () => {
    const { session, agents } = world();
    const turn = withChildAgentConsumption(
      harness(session, async () => ({ systemPayload: { state: 'completed' } })),
      session,
    );
    await expect(
      turn({
        ...TURN,
        turnId: 'wake-recovery:replacement',
        notificationTurnId: TURN.turnId,
      }),
    ).resolves.toBe('settled');
    expect(agents.markConsumed).toHaveBeenCalledExactlyOnceWith('run-1');
  });

  // R1-74: a cancelled or errored wake burns the input, so the pump still
  // advances — but the acceptance stays at accepting: the consumption
  // gate only fires for a turn that actually completed.
  it('consumes nothing when the wake settles cancelled', async () => {
    const { session, agents } = world();
    const turn = withChildAgentConsumption(
      harness(session, async () => ({
        systemPayload: { state: 'cancelled' },
      })),
      session,
    );
    await expect(turn(TURN)).resolves.toBe('settled_incomplete');
    expect(session.blocked).toBe(false);
    expect(agents.markConsumed).not.toHaveBeenCalled();
  });

  // R1-4's sibling arm: a rejected consume commit must never turn the
  // completed wake into a Session block — the acceptance stays owed and
  // the refusal only logs.
  it('isolates a rejected consume commit behind the settled wake', async () => {
    const { session, agents } = world();
    agents.markConsumed.mockRejectedValueOnce(new Error('store lost'));
    const lines: string[] = [];
    const turn = withChildAgentConsumption(
      harness(session, async () => ({
        systemPayload: { state: 'completed' },
      })),
      session,
      (line) => lines.push(line),
    );
    await expect(turn(TURN)).resolves.toBe('settled');
    expect(session.blocked).toBe(false);
    expect(lines.join('\n')).toContain('consumption faltered');
  });

  it('consumes nothing when the helper parks the turn for recovery', async () => {
    const { session, agents } = world();
    const turn = withChildAgentConsumption(
      harness(session, async () => {
        throw new HostedToolRecoveryRequiredError(new Error('tool lost'));
      }),
      session,
    );
    await expect(turn(TURN)).resolves.toBe('recovery');
    expect(session.blocked).toBe(true);
    expect(agents.markConsumed).not.toHaveBeenCalled();
  });

  it('consumes nothing when a prior attempt already ran and died', async () => {
    const { session, agents } = world();
    session.managed.sink.project.mockResolvedValue([
      { daemonPromptId: TURN.turnId } as unknown as ChatRecord,
    ]);
    const turn = withChildAgentConsumption(
      harness(session, async () => {
        throw new Error('never driven');
      }),
      session,
    );
    await expect(turn(TURN)).resolves.toBe('recovery');
    expect(session.blocked).toBe(true);
    expect(agents.markConsumed).not.toHaveBeenCalled();
  });

  it('never consumes a non-notification source or a plain answer', async () => {
    const { session, agents } = world();
    const turn = withChildAgentConsumption(
      harness(session, async () => ({
        systemPayload: { state: 'completed' },
      })),
      session,
    );
    await expect(turn({ ...TURN, source: 'monitor' })).resolves.toBe('settled');
    await expect(turn({ ...TURN, turnId: 'run-1' })).resolves.toBe('settled');
    expect(agents.markConsumed).not.toHaveBeenCalled();
  });
});

describe('interrupted approval resume', () => {
  function attempted() {
    const { session, agents } = world();
    session.managed.sink.project.mockResolvedValue([
      { daemonPromptId: TURN.turnId } as unknown as ChatRecord,
    ]);
    return { session, agents };
  }

  function resuming(
    session: ReturnType<typeof world>['session'],
    resume: (abort: AbortController) => Promise<unknown>,
    cancelled = false,
  ) {
    const fresh = vi.fn();
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: fresh,
      busy: () => false,
      cancelled: async () => cancelled,
      needsRecovery: (cause) =>
        cause instanceof HostedToolRecoveryRequiredError,
      resumeInterrupted: async () => resume,
      writeStderr: () => {},
    });
    return { runTurn, fresh };
  }

  it('runs the saved continuation instead of the crash path and consumes on completion', async () => {
    const { session, agents } = attempted();
    let active: unknown;
    const { runTurn, fresh } = resuming(session, async () => {
      active = (session as { active?: { promptId: string } }).active;
      return { systemPayload: { state: 'completed' } };
    });
    await expect(
      withChildAgentConsumption(runTurn, session)(TURN),
    ).resolves.toBe('settled');
    expect(active).toMatchObject({ promptId: TURN.turnId });
    expect(fresh).not.toHaveBeenCalled();
    expect(session.blocked).toBe(false);
    expect(agents.markConsumed).toHaveBeenCalledOnce();
  });

  it('resumes a cancelled source already aborted and blocks a resume that needs recovery again', async () => {
    const cancelled = attempted();
    let aborted: boolean | undefined;
    await expect(
      resuming(
        cancelled.session,
        async (abort) => {
          aborted = abort.signal.aborted;
          return { systemPayload: { state: 'cancelled' } };
        },
        true,
      ).runTurn(TURN),
    ).resolves.toBe('settled_incomplete');
    expect(aborted).toBe(true);
    const lost = attempted();
    await expect(
      resuming(lost.session, async () => {
        throw new HostedToolRecoveryRequiredError(new Error('tool lost'));
      }).runTurn(TURN),
    ).resolves.toBe('recovery');
    expect(lost.session.blocked).toBe(true);
  });

  it('retries on the busy cadence when the continuation cannot be read', async () => {
    const { session } = attempted();
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: vi.fn(),
      busy: () => false,
      needsRecovery: () => false,
      resumeInterrupted: async () => {
        throw new Error('Store offline');
      },
      writeStderr: () => {},
    });
    await expect(runTurn(TURN)).resolves.toBe('busy');
    expect(session.blocked).toBe(false);
  });
});

describe('loop fire-time delivery path', () => {
  const LOOP_TURN: HostedMonitorWakeTurn = {
    turnId: 'loop:wakeup-1',
    text: '<<autonomous-loop-dynamic>>',
    source: 'loop',
  };

  function loopHarness(
    session: ReturnType<typeof world>['session'],
    opts: {
      expandLoopFire: (
        turnId: string,
        text: string,
      ) => Promise<{ text: string; expanded: boolean } | null>;
      markLoopDelivered: () => void;
      run: () => Promise<unknown>;
    },
  ) {
    return createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: (_promptId, text) => {
        void text;
        return opts.run();
      },
      expandLoopFire: opts.expandLoopFire,
      markLoopDelivered: opts.markLoopDelivered,
      busy: () => false,
      needsRecovery: (cause) =>
        cause instanceof HostedToolRecoveryRequiredError,
      writeStderr: () => {},
    });
  }

  it('expands a loop sentinel at delivery and commits the cache (M4)', async () => {
    const { session } = world();
    const expandLoopFire = vi.fn(async () => ({
      text: '# Autonomous loop check',
      expanded: true,
    }));
    const markLoopDelivered = vi.fn();
    const delivered: string[] = [];
    const runTurn = createMonitorWakeRunTurn({
      session,
      sessionId: 'session-1',
      cwd: '/work',
      executeHostedTurn: async (_promptId, text) => {
        delivered.push(text);
        return { systemPayload: { state: 'completed' } };
      },
      expandLoopFire,
      markLoopDelivered,
      busy: () => false,
      needsRecovery: (cause) =>
        cause instanceof HostedToolRecoveryRequiredError,
      writeStderr: () => {},
    });
    await expect(runTurn(LOOP_TURN)).resolves.toBe('settled');
    expect(expandLoopFire).toHaveBeenCalledWith(
      'loop:wakeup-1',
      '<<autonomous-loop-dynamic>>',
    );
    expect(delivered).toEqual(['# Autonomous loop check']);
    expect(markLoopDelivered).toHaveBeenCalledOnce();
  });

  it('a denied re-review settles the input without running the turn (M5)', async () => {
    const { session } = world();
    const expandLoopFire = vi.fn(async () => null);
    const markLoopDelivered = vi.fn();
    const run = vi.fn(async () => ({ systemPayload: { state: 'completed' } }));
    const turn = loopHarness(session, {
      expandLoopFire,
      markLoopDelivered,
      run,
    });
    await expect(turn(LOOP_TURN)).resolves.toBe('settled');
    expect(run).not.toHaveBeenCalled();
    expect(markLoopDelivered).not.toHaveBeenCalled();
  });

  it('a non-sentinel loop turn does not commit the resolver cache (F7)', async () => {
    const { session } = world();
    const expandLoopFire = vi.fn(async (_turnId: string, text: string) => ({
      text,
      expanded: false,
    }));
    const markLoopDelivered = vi.fn();
    const turn = loopHarness(session, {
      expandLoopFire,
      markLoopDelivered,
      run: async () => ({ systemPayload: { state: 'completed' } }),
    });
    await expect(turn({ ...LOOP_TURN, text: '/loop tick' })).resolves.toBe(
      'settled',
    );
    expect(markLoopDelivered).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'error'] as const)(
    'a %s turn does not commit the resolver cache (R8-1)',
    async (state) => {
      const { session } = world();
      const expandLoopFire = vi.fn(async () => ({
        text: '# Autonomous loop check',
        expanded: true,
      }));
      const markLoopDelivered = vi.fn();
      const turn = loopHarness(session, {
        expandLoopFire,
        markLoopDelivered,
        run: async () => ({ systemPayload: { state } }),
      });
      await expect(turn(LOOP_TURN)).resolves.toBe('settled_incomplete');
      expect(expandLoopFire).toHaveBeenCalledOnce();
      expect(markLoopDelivered).not.toHaveBeenCalled();
    },
  );
});
