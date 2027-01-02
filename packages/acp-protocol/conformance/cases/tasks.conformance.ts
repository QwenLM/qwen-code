/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, vi } from 'vitest';
import {
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
} from '../../src/child/meta-keys.js';
import {
  PREPARE_SHUTDOWN_EXT_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  WORKFLOW_ANCESTOR_TRUST_METHOD,
} from '../../src/child/methods.js';
import type {
  ServeSessionSavedWorkflowStatus,
  ServeSessionTaskStatus,
  ServeSessionTasksStatus,
} from '../../src/child/families/tasks.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';

type Params = Record<string, unknown>;

const { sessionSavedWorkflow, sessionTaskRuntime, sessionTasks } =
  SERVE_STATUS_EXT_METHODS;
const {
  createCurrentSessionScheduledTask,
  retryVideoDownload,
  sessionRecoveredShellsDelivered,
  sessionTaskCancel,
  sessionWorkflowTaskAction,
  workspaceSessionWorkflow,
} = SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };
const WAIT = { timeout: 30_000 };
// Half a year away: a child refuses a time that never comes.
const LATER = {
  cron: `0 0 1 ${((new Date().getMonth() + 6) % 12) + 1} *`,
  prompt: 'Say hello',
};

const tasksOf = async (
  daemon: Daemon,
  sessionId: string,
  params: Params = {},
): Promise<ServeSessionTasksStatus> =>
  (await daemon.request(sessionTasks, {
    sessionId,
    ...params,
  })) as unknown as ServeSessionTasksStatus;

/** A workflow that ends at once, without an agent. */
const workflow = (name: string) => `export const meta = {
  name: '${name}',
  description: 'Logs what it was given',
  phases: [{ title: 'Only', detail: 'the only one' }],
}
phase('Only')
log(JSON.stringify(args))
`;

const saveWorkflow = async (project: string, name: string): Promise<string> => {
  const dir = path.join(project, '.qwen', 'workflows');
  const file = path.join(dir, `${name}.js`);
  await mkdir(dir, { recursive: true });
  await writeFile(file, workflow(name));
  return file;
};

conformance.daemonToChildRequest(
  sessionTasks,
  async ({ daemon, project, act, take }) => {
    const sessionId = await daemon.newSession();
    expect(await tasksOf(daemon, sessionId)).toEqual({
      v: 1,
      sessionId,
      now: expect.any(Number),
      tasks: [],
      scheduledTasks: [],
    });

    const command = 'sleep 60';
    await take(sessionId, act('runInBackground', { command }));
    await take(sessionId, act('promptLater', LATER));

    const { tasks, scheduledTasks, now } = await tasksOf(daemon, sessionId);
    expect(tasks).toEqual([
      expect.objectContaining({
        kind: 'shell',
        id: expect.stringMatching(/./),
        label: expect.any(String),
        description: expect.any(String),
        status: 'running',
        startTime: expect.any(Number),
        runtimeMs: expect.any(Number),
        command,
        cwd: project,
      }),
    ]);
    expect(tasks[0]!.startTime).toBeLessThanOrEqual(now);
    expect(scheduledTasks).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/./),
        source: 'cron',
        cronExpr: LATER.cron,
        prompt: LATER.prompt,
        recurring: true,
        createdAt: expect.any(Number),
        lastFiredAt: expect.toSatisfy(
          (time) => time === null || typeof time === 'number',
        ),
      }),
    ]);
    // Another session has none of them.
    expect(await tasksOf(daemon, await daemon.newSession())).toMatchObject({
      tasks: [],
      scheduledTasks: [],
    });
    await expect(daemon.request(sessionTasks, {})).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.daemonToChildRequest(
  sessionTaskRuntime,
  async ({ daemon, act, take }) => {
    const sessionId = await daemon.newSession();
    const runtime = (params: Params) =>
      daemon.request(sessionTaskRuntime, { sessionId, ...params });
    expect(await runtime({ taskId: 'none' })).toEqual({
      v: 1,
      sessionId,
      taskId: 'none',
      runtime: null,
    });

    const command = 'echo PING; echo PONG; sleep 60';
    await take(sessionId, act('runInBackground', { command }));
    const taskId = (await tasksOf(daemon, sessionId)).tasks[0]!.id;

    await vi.waitFor(
      async () =>
        expect(await runtime({ taskId })).toMatchObject({
          v: 1,
          sessionId,
          taskId,
          runtime: {
            outputTail: expect.stringMatching(/PING\s+PONG/),
            outputBytes: 10,
          },
        }),
      WAIT,
    );
    // Only the end of the output.
    expect(await runtime({ taskId, tailBytes: 5 })).toMatchObject({
      runtime: {
        outputTail: expect.stringMatching(/^PONG\s*$/),
        outputTailTruncated: true,
      },
    });
    for (const refused of [{}, { taskId, tailBytes: 0 }]) {
      await expect(
        runtime(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  sessionTaskCancel,
  async ({ daemon, act, take }) => {
    const sessionId = await daemon.newSession();
    const cancel = (params: Params) =>
      daemon.request(sessionTaskCancel, { sessionId, ...params });
    expect(await cancel({ taskId: 'none', taskKind: 'shell' })).toEqual({
      cancelled: false,
      reason: 'not_found',
    });

    const command = 'sleep 60';
    await take(sessionId, act('runInBackground', { command }));
    await take(sessionId, act('promptLater', LATER));
    const { tasks, scheduledTasks } = await tasksOf(daemon, sessionId);
    const shell = { taskId: tasks[0]!.id, taskKind: 'shell' };
    const cron = { taskId: scheduledTasks![0]!.id, taskKind: 'cron' };

    // The id alone does not do it.
    expect(await cancel({ ...shell, taskKind: 'monitor' })).toEqual({
      cancelled: false,
      reason: 'not_found',
    });
    expect(await cancel(shell)).toMatchObject({ cancelled: true });
    await vi.waitFor(
      async () =>
        expect((await tasksOf(daemon, sessionId)).tasks).toEqual([
          expect.objectContaining({ id: shell.taskId, status: 'cancelled' }),
        ]),
      WAIT,
    );
    expect(await cancel(shell)).toEqual({
      cancelled: false,
      reason: 'not_running',
      status: 'cancelled',
    });

    expect(await cancel({ ...cron, source: 'wakeup' })).toEqual({
      cancelled: false,
      reason: 'not_found',
    });
    expect(await cancel({ ...cron, source: 'cron' })).toEqual({
      cancelled: true,
    });
    expect((await tasksOf(daemon, sessionId)).scheduledTasks).toEqual([]);

    for (const refused of [
      { taskKind: 'shell' },
      { ...shell, taskKind: 'unknown' },
      { ...shell, source: 'cron' },
    ]) {
      await expect(
        cancel(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  sessionRecoveredShellsDelivered,
  async ({ daemon, act, take, restart }) => {
    const sessionId = await daemon.newSession();
    expect(
      await daemon.request(sessionRecoveredShellsDelivered, { sessionId }),
    ).toEqual({ flushed: 0 });
    await take(sessionId, act('runInBackground', { command: 'sleep 60' }));
    const taskId = (await tasksOf(daemon, sessionId)).tasks[0]!.id;
    await daemon.request(PREPARE_SHUTDOWN_EXT_METHOD, {});

    const next = await restart();
    // The daemon asks for the history in one piece, and takes the id from there.
    const { _meta } = await next.loadSession(sessionId, {
      [LOAD_REPLAY_MODE_META_KEY]: 'bulk',
    });
    expect(_meta?.[LOAD_REPLAY_META_KEY]).toMatchObject({
      updates: expect.arrayContaining([
        expect.objectContaining({
          _meta: expect.objectContaining({
            source: 'background_task_completed',
            backgroundTask: expect.objectContaining({
              taskId,
              displayOnly: true,
            }),
          }),
        }),
      ]),
    });
    const delivered = (params: Params) =>
      next.request(sessionRecoveredShellsDelivered, { sessionId, ...params });
    expect(await delivered({ taskIds: ['none'] })).toEqual({ flushed: 0 });
    expect(await delivered({ taskIds: [taskId] })).toEqual({ flushed: 1 });
    expect(await delivered({ taskIds: [taskId] })).toEqual({ flushed: 0 });
    for (const invalid of [
      { sessionId: undefined },
      { taskIds: taskId },
      { taskIds: [''] },
    ]) {
      await expect(
        delivered(invalid),
        JSON.stringify(invalid),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(retryVideoDownload, async ({ daemon }) => {
  const sessionId = await daemon.newSession();
  // A child tries a download for most of a minute before it gives up, so this
  // case has no video whose download failed.
  expect(
    await daemon.request(retryVideoDownload, { sessionId, taskId: 'none' }),
  ).toEqual({ retried: false });
  await expect(
    daemon.request(retryVideoDownload, { sessionId }),
  ).rejects.toMatchObject(INVALID_PARAMS);
});

conformance.daemonToChildRequest(
  sessionSavedWorkflow,
  async ({ daemon, project }) => {
    const sessionId = await daemon.newSession();
    const saved = async (
      name?: string,
    ): Promise<ServeSessionSavedWorkflowStatus> =>
      (await daemon.request(sessionSavedWorkflow, {
        sessionId,
        name,
      })) as unknown as ServeSessionSavedWorkflowStatus;
    expect(await saved('none')).toEqual({
      v: 1,
      sessionId,
      name: 'none',
      workflow: null,
    });

    const name = 'saved';
    const scriptPath = await saveWorkflow(project, name);
    const result = await saved(name);
    expect(result).toEqual({
      v: 1,
      sessionId,
      name,
      workflow: {
        v: 1,
        sessionId,
        name,
        source: 'project',
        scriptPath,
        script: workflow(name),
        ...(result.workflow?.preview !== undefined && {
          preview: {
            agentCallSites: 0,
            argsMaxDepth: 64,
            ...(result.workflow.preview.defaultModels !== undefined && {
              defaultModels: ['openai:other-fake-model'],
            }),
            warningAgents: 15,
            warningTokens: 1_500_000,
          },
        }),
        meta: {
          name,
          description: 'Logs what it was given',
          phases: [{ title: 'Only', detail: 'the only one' }],
        },
      },
    });
    // A name is not a way to other files.
    expect(await saved(`../workflows/${name}`)).toMatchObject({
      workflow: null,
    });
    await expect(saved()).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  sessionWorkflowTaskAction,
  async ({ daemon, project }) => {
    const sessionId = await daemon.newSession();
    const control = (action: string, taskId: string, input: Params = {}) =>
      daemon.request(sessionWorkflowTaskAction, {
        sessionId,
        taskId,
        action,
        ...input,
      });
    for (const action of ['pause', 'resume', 'retry', 'rerun', 'run-saved']) {
      expect(await control(action, 'none'), action).toEqual({ changed: false });
    }

    const runs = async (): Promise<ServeSessionTaskStatus[]> =>
      (await tasksOf(daemon, sessionId, { includeWorkflows: true })).tasks;
    /** The run that this action started, once it is over. */
    const started = async (answer: Promise<Params>) => {
      const { changed, status, taskId } = await answer;
      expect(changed).toBe(true);
      expect(['running', 'completed']).toContain(status);
      return vi.waitFor(async () => {
        const run = (await runs()).find(({ id }) => id === taskId);
        expect(run).toMatchObject({ kind: 'workflow', status: 'completed' });
        return run!;
      }, WAIT);
    };

    const name = 'run-me';
    await saveWorkflow(project, name);
    const saved = await started(control('run-saved', name));
    expect(saved).toMatchObject({
      workflowName: name,
      agentsDispatched: 0,
      agentsCompleted: 0,
      currentPhase: 'Only',
      plannedPhases: [{ title: 'Only', detail: 'the only one' }],
      phaseVisits: [expect.objectContaining({ title: 'Only' })],
      dispatches: [],
      pendingApprovalCount: 0,
      tokensSpent: 0,
    });
    const limited = await started(
      control('run-saved-with-budget', name, {
        args: false,
        budget: { maxOutputTokens: 42 },
      }),
    );
    expect(limited).toMatchObject({
      workflowName: name,
      recentLogs: ['false'],
      tokenBudgetTotal: 42,
    });
    for (const [action, input] of [
      ['run-saved', { budget: { maxAgents: 1 } }],
      ['run-saved-with-budget', {}],
    ] as const) {
      await expect(control(action, name, input)).rejects.toMatchObject({
        ...INVALID_PARAMS,
        data: { errorKind: 'workflow_invalid_params' },
      });
    }
    const sourceRef = { id: 'flow-1', revision: '7' };
    const script = await started(
      control('run-script', randomUUID(), {
        script: workflow('scripted'),
        args: { answer: 42 },
        sourceRef,
      }),
    );
    const given = { sourceRef, recentLogs: ['{"answer":42}'] };
    expect(script).toMatchObject({
      ...given,
      parentSessionId: sessionId,
      captureAvailable: true,
    });
    expect(await control('preview-run', saved.id)).toEqual({ changed: false });
    const { preview } = await control('preview-run', script.id);
    expect(preview).toEqual({
      script: workflow('scripted'),
      digest: expect.any(String),
    });
    const capture = { name: 'captured', digest: (preview as Params)['digest'] };
    expect(await control('save-run', script.id, { capture })).toEqual({
      changed: true,
    });
    expect(
      await readFile(path.join(project, '.qwen/workflows/captured.js'), 'utf8'),
    ).toBe(workflow('scripted'));
    expect(await control('save-run', script.id, { capture })).toEqual({
      changed: false,
      exists: true,
    });
    const again = await started(control('rerun', script.id));
    expect(again).toMatchObject({
      ...given,
      sourceRunId: script.id,
      startMode: 'rerun',
    });
    expect(new Set([saved.id, script.id, again.id]).size).toBe(3);
    // Only a failed run can go on.
    expect(await control('retry', script.id)).toEqual({
      changed: false,
      status: 'completed',
    });

    // Without the flag, the tasks have no workflows.
    expect((await tasksOf(daemon, sessionId)).tasks).toEqual([]);
    // The daemon can read the history itself, and learns where it is.
    expect(
      await tasksOf(daemon, sessionId, {
        includeWorkflows: true,
        includeWorkflowHistory: false,
      }),
    ).toMatchObject({
      workflowHistoryAnchor: expect.stringMatching(/^(workspace|effective)$/),
    });

    expect(await control('delete-history', saved.id)).toEqual({
      changed: true,
    });
    expect((await runs()).map(({ id }) => id).sort()).toEqual(
      [limited.id, script.id, again.id].sort(),
    );

    await expect(control('unknown', saved.id)).rejects.toMatchObject(
      INVALID_PARAMS,
    );
    for (const refused of [
      {},
      { script: workflow('scripted'), sourceRef: { id: 'flow-1' } },
    ]) {
      await expect(
        control('run-script', randomUUID(), refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject({
        ...INVALID_PARAMS,
        data: { errorKind: 'workflow_invalid_params' },
      });
    }
  },
);

conformance.daemonToChildRequest(
  workspaceSessionWorkflow,
  async ({ daemon }) => {
    await daemon.newSession();
    const set = (enabled: unknown) =>
      daemon.request(workspaceSessionWorkflow, { enabled });
    for (const enabled of [true, false]) {
      expect(await set(enabled)).toEqual({
        enabled,
        sessionsUpdated: expect.toSatisfy((count) => count >= 1),
      });
      expect(await set(enabled)).toEqual({ enabled, sessionsUpdated: 0 });
    }
    await expect(set('yes')).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.childToDaemonRequest(
  createCurrentSessionScheduledTask,
  async ({ daemon, act, take }) => {
    const sessionId = await daemon.newSession();
    daemon.answer(createCurrentSessionScheduledTask, () => ({
      id: 'task-1',
      cron: LATER.cron,
      gate: null,
    }));
    const { promptId } = await take(sessionId, act('scheduleTask', LATER));
    expect(
      await daemon.nextRequest(
        createCurrentSessionScheduledTask,
        (params) => params['callerSessionId'] === sessionId,
      ),
    ).toEqual({
      callerSessionId: sessionId,
      promptId,
      ...LATER,
      recurring: true,
    });
  },
);

conformance.childToDaemonRequest(
  WORKFLOW_ANCESTOR_TRUST_METHOD,
  async ({ daemon, project }) => {
    const name = 'from-above';
    await saveWorkflow(project, name);
    const cwd = path.join(project, 'packages', 'nested');
    await mkdir(cwd, { recursive: true });
    const sessionId = await daemon.newSession(undefined, cwd);
    /** Whether the child finds the workflow when the daemon answers this. */
    const isFound = async (answer: Params) => {
      daemon.answer(WORKFLOW_ANCESTOR_TRUST_METHOD, () => answer);
      const saved = await daemon
        .request(sessionSavedWorkflow, { sessionId, name })
        .catch((): Params => ({}));
      expect(
        await daemon.nextRequest(
          WORKFLOW_ANCESTOR_TRUST_METHOD,
          (params) => params['sessionId'] === sessionId,
        ),
      ).toEqual({
        v: 1,
        sessionId,
        canonicalTargetDir: cwd,
        ancestorDirs: [path.dirname(cwd), project],
      });
      return saved['workflow'] !== null;
    };

    expect(await isFound({ v: 1, trusted: [true, true] })).toBe(true);
    expect(await isFound({ v: 1, trusted: [true, false] })).toBe(false);
    // An answer that does not fit the question grants nothing.
    expect(await isFound({ v: 1, trusted: [true] })).toBe(false);
  },
);
