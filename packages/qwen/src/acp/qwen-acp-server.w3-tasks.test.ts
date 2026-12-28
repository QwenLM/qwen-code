/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
import { openReadOnlyNoFollow } from './ext/session-tasks.js';

const SID = '11111111-1111-4111-8111-11111111111a';
const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await disposeCreatedQwenAcpServers();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('QwenAcpServer W3-B tasks and saved workflow wiring', () => {
  it('wires session/tasks, session/task_runtime, session/task/cancel, and session/saved_workflow while keeping supported_commands workflowsEnabled false', async () => {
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
      isWorkflowToolAvailable: () => true,
    };

    const { server, live, manager } = setupQwenAcpServer();
    vi.spyOn(
      server as unknown as { getCallContext(id: string): unknown },
      'getCallContext',
    ).mockReturnValue({ signal: new AbortController().signal });
    live.add(SID);
    const afterResponseSent = vi.fn();
    const stopTask = vi.fn(async (_ctx: unknown, _sid: string, id: string) => {
      const task = registry.getByPublicId(id) ?? registry.get(id);
      if (task && task.status === 'running') {
        registry.update(task.id, { status: 'killed', endTime: Date.now() });
      }
      return { payload: undefined, afterResponseSent };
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
        id: 'b-1',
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
      { sessionId: SID, taskId: 'b-1' },
    );
    expect(runtimeRes['runtime']).toMatchObject({
      outputTail: 'hello from shell',
      outputBytes: Buffer.byteLength('hello from shell\n', 'utf8'),
    });

    const cancelShellRes = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTaskCancel,
      { sessionId: SID, taskId: 'b-1', taskKind: 'shell' },
    );
    expect(cancelShellRes).toEqual({ cancelled: true, status: 'cancelled' });
    expect(stopTask).toHaveBeenCalledWith(expect.anything(), SID, 'shell-bg-1');
    expect(afterResponseSent).toHaveBeenCalledTimes(1);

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

    // supported_commands keeps workflowsEnabled false while sessionWorkflowTaskAction is unregistered
    const supportedCommands = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
      { sessionId: SID },
    );
    expect(supportedCommands['workflowsEnabled']).toBe(false);
    expect(supportedCommands['savedWorkflows']).toEqual([]);
    await expect(
      server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId: SID,
      }),
    ).rejects.toMatchObject({ code: -32601 });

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

  it('clears wakeupFirstSeen on sessionClosed so a reopened session recomputes createdAt', async () => {
    vi.useFakeTimers();
    const T1 = 1_700_000_010_000;
    const T2 = 1_700_000_020_000;
    vi.setSystemTime(T1);

    const wakeup = { scheduledAt: T1 + 60_000, prompt: 'Keep watching' };
    const cronManager = {
      getSessionTasks: () => [],
      getWakeupDetails: () => wakeup,
      removeTasks: vi.fn(async () => {}),
      cancelWakeup: vi.fn(() => false),
    };
    const registry = new TaskRegistry();
    const config = {
      getWorkingDir: () => '/repo',
      getTargetDir: () => '/repo',
      getSessionArtifactProjectRoot: () => '/repo',
      getCronManager: () => cronManager,
    };

    const { server, live, manager, emitManagerEvent } = setupQwenAcpServer();
    live.add(SID);
    manager['get'] = (id: string) =>
      id === SID
        ? { taskRegistry: registry, requireConfig: () => config }
        : undefined;

    const first = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTasks,
      { sessionId: SID },
    );
    expect(
      (first['scheduledTasks'] as Array<Record<string, unknown>>)[0]?.[
        'createdAt'
      ],
    ).toBe(T1);

    // Close session, advance clock to T2, and reopen the same session id
    live.delete(SID);
    emitManagerEvent({ type: 'sessionClosed', sessionId: SID });
    vi.setSystemTime(T2);
    live.add(SID);

    const reopened = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTasks,
      { sessionId: SID },
    );
    expect(
      (reopened['scheduledTasks'] as Array<Record<string, unknown>>)[0]?.[
        'createdAt'
      ],
    ).toBe(T2);
  });

  it('aligns multi-byte UTF-8 disk tails and refuses symlinked output files through QwenAcpServer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qwen-acp-w3-runtime-'));
    tempDirs.push(dir);
    const utf8Path = join(dir, 'utf8.output');
    const secretPath = join(dir, 'secret.txt');
    const linkPath = join(dir, 'link.output');
    await writeFile(utf8Path, '你好世界', 'utf8');
    await writeFile(secretPath, 'top-secret', 'utf8');
    await symlink(secretPath, linkPath);

    const registry = new TaskRegistry();
    registry.register({
      id: 'b-utf8',
      publicId: 'shell-utf8',
      sessionId: SID,
      type: 'local_bash',
      kind: 'bash',
      status: 'running',
      description: 'UTF-8 output',
      command: 'echo utf8',
      startTime: Date.now(),
      notified: false,
      executionId: 10,
      completionBehavior: 'notify',
      isBackgrounded: true,
      output: '',
      outputPath: utf8Path,
    });
    registry.register({
      id: 'b-link',
      publicId: 'shell-link',
      sessionId: SID,
      type: 'local_bash',
      kind: 'bash',
      status: 'running',
      description: 'Symlink output',
      command: 'echo link',
      startTime: Date.now(),
      notified: false,
      executionId: 11,
      completionBehavior: 'notify',
      isBackgrounded: true,
      output: '',
      outputPath: linkPath,
    });

    const config = {
      getWorkingDir: () => dir,
      getTargetDir: () => dir,
      getSessionArtifactProjectRoot: () => dir,
    };
    const { server, live, manager } = setupQwenAcpServer();
    live.add(SID);
    manager['get'] = (id: string) =>
      id === SID
        ? { taskRegistry: registry, requireConfig: () => config }
        : undefined;

    const utf8Res = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
      { sessionId: SID, taskId: 'b-utf8', tailBytes: 5 },
    );
    expect(utf8Res['runtime']).toMatchObject({
      outputBytes: 12,
      outputTail: '界',
      outputTailTruncated: true,
    });
    expect(
      String((utf8Res['runtime'] as Record<string, unknown>)['outputTail']),
    ).not.toContain('\uFFFD');

    const linkRes = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
      { sessionId: SID, taskId: 'b-link' },
    );
    expect(linkRes['runtime']).toEqual({});

    // Explicitly pass null to exercise the Windows no-O_NOFOLLOW lstat -> open -> fstat fallback
    expect(() => openReadOnlyNoFollow(linkPath, null)).toThrow(
      expect.objectContaining({ code: 'ELOOP' }),
    );
    const fd = openReadOnlyNoFollow(secretPath, null);
    closeSync(fd);
  });
});
