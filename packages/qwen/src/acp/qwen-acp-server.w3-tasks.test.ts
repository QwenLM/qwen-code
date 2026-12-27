/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { TaskRegistry, type BashUnifiedTask } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const SID = '11111111-1111-4111-8111-11111111111a';
const tempDirs: string[] = [];

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('QwenAcpServer W3-B tasks and saved workflow wiring', () => {
  it('wires session/tasks, session/task_runtime, session/task/cancel, and session/saved_workflow', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'qwen-acp-w3-tasks-'));
    tempDirs.push(projectRoot);
    const workflowsDir = join(projectRoot, '.qwen', 'workflows');
    await mkdir(workflowsDir, { recursive: true });
    const scriptPath = join(workflowsDir, 'smoke.js');
    const script = `export const meta = {
  name: "smoke",
  description: "Smoke workflow",
  phases: [{ title: "Run" }]
};
return { ok: true };
`;
    await writeFile(scriptPath, script, 'utf8');

    const outputPath = join(projectRoot, 'bg-shell.output');
    await writeFile(outputPath, 'hello from shell\n', 'utf8');

    const registry = new TaskRegistry();
    const shellTask: BashUnifiedTask = {
      id: 'b-1',
      publicId: 'shell-bg-1',
      sessionId: SID,
      type: 'local_bash',
      kind: 'bash',
      status: 'running',
      description: 'Background server',
      command: 'sleep 30',
      startTime: Date.now() - 2_000,
      notified: false,
      executionId: 1,
      completionBehavior: 'notify',
      isBackgrounded: true,
      output: 'hello from shell\n',
      outputPath,
    };
    registry.register(shellTask);

    let wakeup: { scheduledAt: number; prompt: string } | null = {
      scheduledAt: Date.now() + 60_000,
      prompt: 'Check build',
    };
    const cronManager = {
      getSessionTasks: () => [],
      getWakeupDetails: () => wakeup,
      removeTasks: vi.fn(async () => {}),
      cancelWakeup: vi.fn(() => {
        if (!wakeup) return false;
        wakeup = null;
        return true;
      }),
    };

    const config = {
      getWorkingDir: () => projectRoot,
      getTargetDir: () => projectRoot,
      getSessionArtifactProjectRoot: () => projectRoot,
      getActiveSessionTranscriptPath: () => undefined,
      getCronManager: () => cronManager,
      getSkillManager: () => ({ getAllSkills: () => [] }),
    };

    const { server, live, manager } = setupQwenAcpServer();
    vi.spyOn(
      server as unknown as { getCallContext(id: string): unknown },
      'getCallContext',
    ).mockReturnValue({ signal: new AbortController().signal });
    live.add(SID);
    const stopTask = vi.fn(async (_ctx: unknown, _sid: string, id: string) => {
      const task = registry.getByPublicId(id) ?? registry.get(id);
      if (task) {
        registry.update(task.id, { status: 'killed', endTime: Date.now() });
      }
      return { payload: undefined, afterResponseSent: vi.fn() };
    });
    manager['get'] = (id: string) =>
      id === SID
        ? {
            taskRegistry: registry,
            requireConfig: () => config,
          }
        : undefined;
    manager['requireSession'] = (id: string) => {
      if (id !== SID) throw new Error(`Unknown session: ${id}`);
      return {
        taskRegistry: registry,
        requireConfig: () => config,
        persistSessionCheckpoint: vi.fn(async () => {}),
      };
    };
    manager['stopTask'] = stopTask;

    const tasksRes = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTasks,
      { sessionId: SID, includeWorkflows: true },
    );
    expect(tasksRes['tasks']).toEqual([
      expect.objectContaining({
        kind: 'shell',
        id: 'shell-bg-1',
        status: 'running',
        command: 'sleep 30',
        cwd: projectRoot,
        outputFile: outputPath,
      }),
    ]);
    expect(tasksRes['scheduledTasks']).toEqual([
      expect.objectContaining({
        source: 'wakeup',
        cronExpr: '@wakeup',
        prompt: 'Check build',
      }),
    ]);

    const runtimeRes = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
      { sessionId: SID, taskId: 'shell-bg-1' },
    );
    expect(runtimeRes['runtime']).toMatchObject({
      outputTail: 'hello from shell',
      outputBytes: Buffer.byteLength('hello from shell\n', 'utf8'),
    });

    const cancelShellRes = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTaskCancel,
      { sessionId: SID, taskId: 'shell-bg-1', taskKind: 'shell' },
    );
    expect(cancelShellRes).toEqual({ cancelled: true, status: 'cancelled' });
    expect(stopTask).toHaveBeenCalledWith(expect.anything(), SID, 'shell-bg-1');

    const cancelWakeupRes = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTaskCancel,
      {
        sessionId: SID,
        taskId: `wakeup:${SID}`,
        taskKind: 'cron',
        source: 'wakeup',
      },
    );
    expect(cancelWakeupRes).toEqual({ cancelled: true });

    const supportedCommands = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
      { sessionId: SID },
    );
    expect(supportedCommands['workflowsEnabled']).toBe(true);
    expect(supportedCommands['savedWorkflows']).toEqual(
      expect.arrayContaining([{ name: 'smoke', source: 'project' }]),
    );

    const savedWorkflowRes = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow,
      { sessionId: SID, name: 'smoke' },
    );
    expect(savedWorkflowRes['workflow']).toMatchObject({
      name: 'smoke',
      source: 'project',
      scriptPath,
      script,
      meta: {
        name: 'smoke',
        description: 'Smoke workflow',
        phases: [{ title: 'Run' }],
      },
    });
  });
});
