import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  createScheduledTaskCancellation,
  createScheduledTaskDrop,
  isScheduledTaskCancellation,
  isScheduledTaskDrop,
  runScheduledTaskManually,
} from './scheduledTaskManualRun';

describe('deliberate drop vs refusal taxonomy', () => {
  it('keeps a drop OUTSIDE the cancellation family so family-silencing consumers still report it', () => {
    const drop = createScheduledTaskDrop('superseded by another run');
    const refusal = createScheduledTaskCancellation(
      'Another scheduled run is already dispatching',
    );

    // A drop is deliberately OUTSIDE the family: consumers that silence the
    // family (Run now, stop paths) must keep reporting a run that never started.
    expect(isScheduledTaskCancellation(drop)).toBe(false);
    expect(isScheduledTaskCancellation(refusal)).toBe(true);

    // The in-session start silences only its own drop: a refusal of the click
    // just made starts nothing and must still be reported.
    expect(isScheduledTaskDrop(drop)).toBe(true);
    expect(isScheduledTaskDrop(refusal)).toBe(false);
    expect(isScheduledTaskDrop(new Error('superseded by another run'))).toBe(
      false,
    );
    expect(isScheduledTaskDrop(new DOMException('cleared', 'AbortError'))).toBe(
      false,
    );
  });
});

function makeTask(
  overrides: Partial<DaemonScheduledTask> = {},
): DaemonScheduledTask {
  return {
    id: 'shared-id',
    name: null,
    cron: '0 9 * * *',
    prompt: 'PROMPT_A',
    recurring: true,
    enabled: true,
    createdAt: 0,
    lastFiredAt: null,
    nextRunAt: null,
    sessionId: 'session-a',
    sessionMode: 'persistent',
    runs: [],
    workspaceId: 'ws-a',
    workspaceCwd: '/workspace/a',
    ...overrides,
  };
}

describe('runScheduledTaskManually owner matching', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [
      'a different session',
      [makeTask({ sessionId: 'session-b', prompt: 'PROMPT_B' })],
    ],
    ['multiple records for one owner', [makeTask(), makeTask()]],
  ])('refuses a same-id fresh record matching %s', async (_label, tasks) => {
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue(tasks),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn();
    const onError = vi.fn();
    const reload = vi.fn();

    await runScheduledTaskManually(
      makeTask(),
      actions,
      onRunPrompt,
      (key) => key,
      {
        reload,
        onError,
      },
    );

    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('reports a Run now that was dropped before it started, instead of silencing it', async () => {
    const task = makeTask();
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    // The user asked for this run and it never reached the daemon. The drop tag
    // sits outside the cancellation family precisely so this consumer reports.
    const onRunPrompt = vi
      .fn()
      .mockRejectedValue(createScheduledTaskDrop('superseded by another run'));
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(onError).toHaveBeenCalledOnce();
  });

  it('checks owner selection before admitting a recurring prompt', async () => {
    const task = makeTask();
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi
        .fn()
        .mockRejectedValue(new Error('owner selection unsupported')),
    };
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(actions.assertScheduledTaskOwnerSelection).toHaveBeenCalledWith(
      'session-a',
    );
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'owner selection unsupported' }),
      'scheduledTasks.error.runFailed',
    );
  });

  it('does not admit a prompt after deletion during capability negotiation', async () => {
    const task = makeTask();
    let releaseCapability!: () => void;
    let deleted = false;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releaseCapability = resolve;
          }),
      ),
    };
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    const running = runScheduledTaskManually(
      task,
      actions,
      onRunPrompt,
      (key) => key,
      {
        reload: vi.fn(),
        onError,
        isStale: () => deleted,
      },
    );
    await vi.waitFor(() =>
      expect(actions.assertScheduledTaskOwnerSelection).toHaveBeenCalledOnce(),
    );
    deleted = true;
    releaseCapability();
    await running;

    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    { deleted: true, expectedRecordings: 0 },
    { deleted: false, expectedRecordings: 1 },
  ])(
    'checks confirmed deletion ($deleted) after recurring prompt resolution before recording',
    async ({ deleted, expectedRecordings }) => {
      const task = makeTask();
      let stale = false;
      let releaseAdmission!: () => void;
      const admission = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      const actions = {
        listScheduledTasks: vi.fn().mockResolvedValue([task]),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn().mockReturnValue(admission);
      const onError = vi.fn();

      const running = runScheduledTaskManually(
        task,
        actions,
        onRunPrompt,
        (key) => key,
        {
          reload: vi.fn(),
          onError,
          isStale: () => stale,
        },
      );
      await vi.waitFor(() => expect(onRunPrompt).toHaveBeenCalledOnce());
      stale = deleted;
      releaseAdmission();
      await running;

      expect(actions.runScheduledTask).toHaveBeenCalledTimes(
        expectedRecordings,
      );
      const replayGuard = onRunPrompt.mock.calls[0]?.[3] as
        | (() => boolean)
        | undefined;
      expect(replayGuard?.()).toBe(deleted);
      expect(onRunPrompt).toHaveBeenCalledWith(
        'PROMPT_A',
        'session-a',
        '/workspace/a',
        expect.any(Function),
        expect.any(Function),
      );
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it('passes only confirmed deletion as the replay admission guard', async () => {
    const task = makeTask();
    let current = true;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const isStale = vi.fn().mockReturnValue(false);
    const onRunPrompt = vi.fn(async () => {
      current = false;
    });

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      isCurrent: () => current,
      isStale,
    });

    expect(onRunPrompt.mock.calls[0]?.[3]).toBe(isStale);
    expect(isStale()).toBe(false);
    expect(actions.runScheduledTask).toHaveBeenCalledExactlyOnceWith(
      'shared-id',
      'ws-a',
      'session-a',
    );
  });

  it('retains HTTP revalidation when confirmed deletion is omitted', async () => {
    const task = makeTask();
    let remoteTask: DaemonScheduledTask | undefined = task;
    const actions = {
      listScheduledTasks: vi.fn(async () => (remoteTask ? [remoteTask] : [])),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onError = vi.fn();
    const onRunPrompt = vi.fn(
      async (
        _prompt: string,
        _sessionId: string | null,
        _workspaceCwd?: string,
        taskIsStale?: () => boolean,
        beforeDispatch?: () => void | Promise<void>,
      ) => {
        expect(taskIsStale?.()).toBe(false);
        remoteTask = undefined;
        await beforeDispatch?.();
      },
    );

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(actions.listScheduledTasks).toHaveBeenCalledTimes(2);
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'AbortError' }),
      'scheduledTasks.error.runFailed',
    );
  });

  it('R22 records an admitted recurring run after an owner change', async () => {
    const task = makeTask();
    let current = true;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn().mockImplementation(async () => {
      current = false;
    });

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      isCurrent: () => current,
      isStale: () => false,
    });

    expect(actions.runScheduledTask).toHaveBeenCalledExactlyOnceWith(
      'shared-id',
      'ws-a',
      'session-a',
    );
  });

  it.each([
    { error: new Error('admission failed'), current: true, reported: true },
    {
      error: new DOMException('target changed', 'AbortError'),
      current: false,
      reported: false,
    },
    {
      error: createScheduledTaskCancellation('runtime replaced'),
      current: true,
      reported: false,
    },
  ])(
    'reports recurring admission failure with cancellation isolation ($reported)',
    async ({ error, current, reported }) => {
      const task = makeTask();
      const actions = {
        listScheduledTasks: vi.fn().mockResolvedValue([task]),
        runScheduledTask: vi.fn(),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onError = vi.fn();
      let scopeCurrent = true;
      const onRunPrompt = vi.fn(async () => {
        scopeCurrent = current;
        throw error;
      });

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isCurrent: () => scopeCurrent,
        isStale: () => false,
      });

      expect(actions.runScheduledTask).not.toHaveBeenCalled();
      if (reported) {
        expect(onError).toHaveBeenCalledExactlyOnceWith(
          error,
          'scheduledTasks.error.runFailed',
        );
      } else {
        expect(onError).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { remainsCurrent: true, admissions: 1, recordings: 1 },
    { remainsCurrent: false, admissions: 0, recordings: 0 },
  ])(
    'checks caller scope across queued revalidation ($remainsCurrent)',
    async ({ remainsCurrent, admissions, recordings }) => {
      const task = makeTask();
      let current = true;
      let releaseRevalidation!: () => void;
      const revalidation = new Promise<void>((resolve) => {
        releaseRevalidation = resolve;
      });
      const actions = {
        listScheduledTasks: vi
          .fn()
          .mockResolvedValueOnce([task])
          .mockImplementationOnce(async () => {
            await revalidation;
            return [task];
          }),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      let admitted = 0;
      const onRunPrompt = vi.fn(async (...args: unknown[]) => {
        const beforeDispatch = args[4] as
          | (() => void | Promise<void>)
          | undefined;
        await beforeDispatch?.();
        admitted += 1;
      });
      const onError = vi.fn();

      const running = runScheduledTaskManually(
        task,
        actions,
        onRunPrompt,
        (key) => key,
        {
          reload: vi.fn(),
          onError,
          isCurrent: () => current,
          isStale: () => false,
        },
      );
      await vi.waitFor(() => expect(onRunPrompt).toHaveBeenCalledOnce());
      current = remainsCurrent;
      releaseRevalidation();
      await running;

      expect(admitted).toBe(admissions);
      expect(actions.runScheduledTask).toHaveBeenCalledTimes(recordings);
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it('allows bound one-shot admission across a same-session SDK reload while still rejecting scope changes', async () => {
    const task = makeTask({ recurring: false });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    let ownerCurrent = true;
    let scopeCurrent = true;
    const onError = vi.fn();
    const onOneShotError = vi.fn();
    const onRunPrompt = vi.fn(
      async (
        _prompt: string,
        _sessionId: string | null,
        _workspaceCwd?: string,
        taskIsStale?: () => boolean,
      ) => {
        // Simulates App.runTaskManually -> loadSidebarSession replacing the
        // SDK DaemonSessionClient instance for the same session/workspace.
        ownerCurrent = false;
        expect(taskIsStale?.()).toBe(false);
        scopeCurrent = false;
        expect(taskIsStale?.()).toBe(true);
      },
    );

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      onOneShotError,
      isCurrent: () => scopeCurrent,
      isOwnerCurrent: () => ownerCurrent,
      isStale: () => false,
    });

    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
    expect(onRunPrompt).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(onOneShotError).not.toHaveBeenCalled();
  });

  it('uses fresh.recurring when surfacing onRunPrompt failure after a concurrent flip to recurring', async () => {
    const staleOneShot = makeTask({ recurring: false });
    const freshRecurring = makeTask({ recurring: true });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([freshRecurring]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    let ownerCurrent = true;
    const failure = new Error('Timed out waiting for session replay');
    const onRunPrompt = vi.fn(async () => {
      ownerCurrent = false;
      throw failure;
    });
    const onError = vi.fn();

    await runScheduledTaskManually(
      staleOneShot,
      actions,
      onRunPrompt,
      (key) => key,
      {
        reload: vi.fn(),
        onError,
        isCurrent: () => true,
        isOwnerCurrent: () => ownerCurrent,
        isStale: () => false,
      },
    );

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      failure,
      'scheduledTasks.error.runFailed',
    );
  });

  it('surfaces recurring recording failure when the scope remains current', async () => {
    const task = makeTask();
    const recordError = new Error('record failed');
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockRejectedValue(recordError),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn(async () => {});
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      isCurrent: () => true,
      isStale: () => false,
    });

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      recordError,
      'scheduledTasks.error.runFailed',
    );
  });

  it('runs the unique task from the expected session', async () => {
    const task = makeTask();
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(onRunPrompt).toHaveBeenCalledWith(
      'PROMPT_A',
      'session-a',
      '/workspace/a',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onRunPrompt.mock.calls[0]?.[3]?.()).toBe(false);
    expect(actions.runScheduledTask).toHaveBeenCalledWith(
      'shared-id',
      'ws-a',
      'session-a',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    { crossClientDeleted: true, expectedRecordings: 0 },
    { crossClientDeleted: false, expectedRecordings: 1 },
  ])(
    'revalidates a recurring task before dispatch (crossClientDeleted=$crossClientDeleted)',
    async ({ crossClientDeleted, expectedRecordings }) => {
      const task = makeTask();
      const actions = {
        listScheduledTasks: vi
          .fn()
          .mockResolvedValueOnce([task])
          .mockResolvedValueOnce(crossClientDeleted ? [] : [task]),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn(async (...args: unknown[]) => {
        const beforeDispatch = args[4] as
          | (() => void | Promise<void>)
          | undefined;
        await beforeDispatch?.();
      });
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isStale: () => false,
      });

      expect(actions.listScheduledTasks).toHaveBeenCalledTimes(2);
      expect(actions.listScheduledTasks).toHaveBeenNthCalledWith(2, 'ws-a');
      expect(actions.runScheduledTask).toHaveBeenCalledTimes(
        expectedRecordings,
      );
      if (crossClientDeleted) {
        expect(onError).toHaveBeenCalledOnce();
      } else {
        expect(onError).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ['sessionMode', makeTask({ sessionMode: 'per_run' })],
    ['recurring', makeTask({ recurring: false })],
  ])(
    'rejects the old dispatch when %s changes during replay',
    async (_change, changedTask) => {
      const task = makeTask();
      let controllerDispatches = 0;
      const actions = {
        listScheduledTasks: vi
          .fn()
          .mockResolvedValueOnce([task])
          .mockResolvedValueOnce([changedTask]),
        runScheduledTask: vi.fn(),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn(async (...args: unknown[]) => {
        const beforeDispatch = args[4] as
          | (() => void | Promise<void>)
          | undefined;
        await beforeDispatch?.();
        controllerDispatches++;
      });
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isStale: () => false,
      });

      expect(controllerDispatches).toBe(0);
      expect(actions.runScheduledTask).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { directCurrent: true, expectedRuns: 1 },
    { directCurrent: false, expectedRuns: 0 },
  ])(
    'guards per_run direct dispatch with isDirectDispatchCurrent ($directCurrent)',
    async ({ directCurrent, expectedRuns }) => {
      const task = makeTask({ sessionMode: 'per_run' });
      const actions = {
        listScheduledTasks: vi.fn().mockResolvedValue([task]),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn();
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isCurrent: () => true,
        isDirectDispatchCurrent: () => directCurrent,
        isStale: () => false,
      });

      expect(actions.runScheduledTask).toHaveBeenCalledTimes(expectedRuns);
      expect(onRunPrompt).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it('does not confirm or dispatch a persistent one-shot once the caller is gone', async () => {
    const task = makeTask({ sessionMode: 'persistent', recurring: false });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const onRunPrompt = vi.fn();
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      isCurrent: () => true,
      isDirectDispatchCurrent: () => false,
      isStale: () => false,
    });

    expect(confirm).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onRunPrompt).not.toHaveBeenCalled();
  });

  it('does not run refusal callbacks after the caller is gone during owner selection', async () => {
    const task = makeTask({ recurring: false });
    let directCurrent = true;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn(async () => {
        directCurrent = false;
      }),
    };
    const onOverloadRefused = vi.fn();
    const onError = vi.fn();
    const onRunPrompt = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      isCurrent: () => true,
      isDirectDispatchCurrent: () => directCurrent,
      shouldRefuseManualRun: () => true,
      onOverloadRefused,
      isStale: () => false,
    });

    expect(onOverloadRefused).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onRunPrompt).not.toHaveBeenCalled();
  });

  it('reports a consumed one-shot instead of resuming its prompt when unmounted during reload', async () => {
    const task = makeTask({ recurring: false });
    let directCurrent = true;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const reload = vi.fn(async () => {
      directCurrent = false;
    });
    const onRunPrompt = vi.fn();
    const onError = vi.fn();
    const onOneShotError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload,
      onError,
      onOneShotError,
      isCurrent: () => true,
      isDirectDispatchCurrent: () => directCurrent,
      isStale: () => false,
    });

    expect(reload).toHaveBeenCalledOnce();
    expect(onOneShotError).toHaveBeenCalledWith(
      expect.any(Error),
      'scheduledTasks.error.oneShotConsumedButFailed',
    );
    expect(onRunPrompt).not.toHaveBeenCalled();
  });

  it('does not reload or report when the caller unmounts while refreshing a disabled task', async () => {
    const task = makeTask({ enabled: false });
    let directCurrent = true;
    const reload = vi.fn();
    const onError = vi.fn();
    const actions = {
      listScheduledTasks: vi.fn().mockImplementation(async () => {
        directCurrent = false;
        return [task];
      }),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn(),
    };

    await runScheduledTaskManually(task, actions, vi.fn(), (key) => key, {
      reload,
      onError,
      isCurrent: () => true,
      isDirectDispatchCurrent: () => directCurrent,
      isStale: () => false,
    });

    expect(reload).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
  });

  it('does not report when the caller unmounts while reloading a disabled task', async () => {
    const task = makeTask({ enabled: false });
    let directCurrent = true;
    const reload = vi.fn(async () => {
      directCurrent = false;
    });
    const onError = vi.fn();
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn(),
    };

    await runScheduledTaskManually(task, actions, vi.fn(), (key) => key, {
      reload,
      onError,
      isCurrent: () => true,
      isDirectDispatchCurrent: () => directCurrent,
      isStale: () => false,
    });

    expect(reload).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
  });

  it('returns without recording or prompting when a one-shot confirmation is cancelled', async () => {
    const task = makeTask({ recurring: false });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const reload = vi.fn();
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn();
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload,
      onError,
      isCurrent: () => true,
      isStale: () => false,
    });

    expect(confirm).toHaveBeenCalledOnce();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    { ownerRemainsCurrent: true, expectedRuns: 1, expectedPrompts: 1 },
    { ownerRemainsCurrent: false, expectedRuns: 0, expectedPrompts: 0 },
  ])(
    'guards one-shot consumption with isOwnerCurrent after fresh read ($ownerRemainsCurrent)',
    async ({ ownerRemainsCurrent, expectedRuns, expectedPrompts }) => {
      const task = makeTask({ recurring: false });
      let ownerCurrent = true;
      const actions = {
        listScheduledTasks: vi.fn().mockImplementation(async () => {
          ownerCurrent = ownerRemainsCurrent;
          return [task];
        }),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn().mockResolvedValue(undefined);
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isCurrent: () => true,
        isOwnerCurrent: () => ownerCurrent,
        isStale: () => false,
      });

      expect(actions.runScheduledTask).toHaveBeenCalledTimes(expectedRuns);
      expect(onRunPrompt).toHaveBeenCalledTimes(expectedPrompts);
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it('does not re-list a consumed one-shot before prompt dispatch', async () => {
    const task = makeTask({ recurring: false });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValueOnce([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn(async (...args: unknown[]) => {
      const beforeDispatch = args[4] as
        | (() => void | Promise<void>)
        | undefined;
      await beforeDispatch?.();
    });
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(actions.listScheduledTasks).toHaveBeenCalledOnce();
    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
    expect(onRunPrompt).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it('preserves one-shot owner cancellation separately from deletion', async () => {
    const task = makeTask({ recurring: false });
    let current = true;
    let deleted = false;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn(async () => {
      current = false;
    });

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      isCurrent: () => current,
      isStale: () => deleted,
    });

    const replayGuard = onRunPrompt.mock.calls[0]?.[3] as
      | (() => boolean)
      | undefined;
    expect(replayGuard?.()).toBe(true);
    deleted = true;
    current = true;
    expect(replayGuard?.()).toBe(true);
    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
  });

  it('refuses a manual run before consuming a one-shot when shouldRefuseManualRun returns true', async () => {
    const task = makeTask({ recurring: false, sessionMode: 'per_run' });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn();
    const onOverloadRefused = vi.fn();
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      shouldRefuseManualRun: () => true,
      onOverloadRefused,
    });

    expect(onOverloadRefused).toHaveBeenCalledOnce();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('proceeds with a manual run when shouldRefuseManualRun returns false', async () => {
    const task = makeTask({ recurring: true, sessionMode: 'per_run' });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onOverloadRefused = vi.fn();

    await runScheduledTaskManually(task, actions, vi.fn(), (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      shouldRefuseManualRun: () => false,
      onOverloadRefused,
    });

    expect(onOverloadRefused).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
  });
});
