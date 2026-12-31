/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectedChatRecord } from '@qwen-code/acp-protocol/transcript/index.js';
import type { BashUnifiedTask } from '@qwen-code/core';
import {
  collectInterruptedShells,
  createRecoveredShellController,
  markInterruptedShellReported,
  MAX_SHELL_STATUS_SIDECAR_BYTES,
  readInterruptedShellSidecar,
  serializeBoundedShellSidecar,
  writeInterruptedShellSidecar,
} from './recovered-shells.js';

const SID = '22222222-2222-4222-8222-222222222222';
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qwen-recovered-shells-'));
  tempDirs.push(dir);
  return dir;
}

function makeBashTask(
  overrides: Partial<BashUnifiedTask> = {},
): BashUnifiedTask {
  return {
    id: 'b-shell-1',
    publicId: 'shell-1',
    sessionId: SID,
    type: 'local_bash',
    kind: 'bash',
    status: 'running',
    description: 'Long running server',
    command: 'sleep 60',
    startTime: 1_000,
    notified: false,
    executionId: 1,
    isBackgrounded: true,
    output: '',
    toolUseId: 'call-shell-1',
    completionBehavior: 'notify',
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('serializeBoundedShellSidecar', () => {
  it('bounds multibyte payloads within 64 KiB while keeping identity fields intact', () => {
    const payload = {
      id: 'b-shell-1',
      status: 'cancelled',
      interruptedBy: 'daemon_shutdown',
      command: '中'.repeat(30_000),
      description: 'desc',
      cwd: '/work',
      startTime: 100,
      endTime: 200,
      toolUseId: 'call-exact-id',
      ownerAgentId: 'agent-exact-id',
    };
    const serialized = serializeBoundedShellSidecar(payload);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
      MAX_SHELL_STATUS_SIDECAR_BYTES,
    );
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed['toolUseId']).toBe('call-exact-id');
    expect(parsed['ownerAgentId']).toBe('agent-exact-id');
    expect(parsed['truncatedIds']).toBeUndefined();
  });

  it('truncates oversized identity fields as a fallback and records truncatedIds', () => {
    const payload = {
      id: 'b-shell-1',
      status: 'cancelled',
      interruptedBy: 'daemon_shutdown',
      command: 'sleep 60',
      description: 'short desc',
      cwd: '/work',
      startTime: 100,
      endTime: 200,
      toolUseId: 'x'.repeat(80_000),
    };
    const serialized = serializeBoundedShellSidecar(payload);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
      MAX_SHELL_STATUS_SIDECAR_BYTES,
    );
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed['truncatedIds']).toEqual(['toolUseId']);
    expect(parsed['command']).toBe('sleep 60');
  });

  it('bounds an oversized outputFile within 64 KiB without truncating toolUseId', () => {
    const payload = {
      id: 'b-shell-1',
      status: 'cancelled',
      interruptedBy: 'daemon_shutdown',
      command: 'sleep 60',
      description: 'short',
      cwd: '/work',
      outputFile: `/tmp/${'a'.repeat(80_000)}.output`,
      startTime: 100,
      endTime: 200,
      toolUseId: 'call-keep-me',
    };
    const serialized = serializeBoundedShellSidecar(payload);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
      MAX_SHELL_STATUS_SIDECAR_BYTES,
    );
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed['toolUseId']).toBe('call-keep-me');
    expect(parsed['truncatedIds']).toBeUndefined();
  });
});

describe('sidecar persistence and collection', () => {
  it('writes and reads interrupted shell sidecars safely and skips symlinks', async () => {
    const temp = await makeTempDir();
    const written = await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask(),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
      endTime: 2_000,
    });
    expect(written).toBe(true);

    const shellDir = path.join(temp, 'background-shells', SID);
    const parsed = readInterruptedShellSidecar(shellDir, 'b-shell-1');
    expect(parsed).toMatchObject({
      id: 'b-shell-1',
      status: 'cancelled',
      interruptedBy: 'daemon_shutdown',
      command: 'sleep 60',
      toolUseId: 'call-shell-1',
    });

    // Reject path traversal IDs.
    expect(
      await writeInterruptedShellSidecar({
        projectTempDir: temp,
        sessionId: SID,
        task: makeBashTask({ id: '../escape' }),
        cwd: '/work',
        interruptedBy: 'daemon_shutdown',
      }),
    ).toBe(false);

    // Reject symlinks planted over a status file.
    const secretFile = path.join(temp, 'secret.json');
    await writeFile(
      secretFile,
      JSON.stringify({
        id: 'b-sym',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
      }),
    );
    await symlink(secretFile, path.join(shellDir, 'shell-b-sym.status'));
    expect(readInterruptedShellSidecar(shellDir, 'b-sym')).toBeNull();
  });

  it('anchors recovered shells against active transcript records and omits reported shells', async () => {
    const temp = await makeTempDir();
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-kept', toolUseId: 'call-kept' }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-rewound', toolUseId: 'call-rewound' }),
      cwd: '/work',
      interruptedBy: 'session_close',
    });
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({
        id: 'b-subagent-kept',
        toolUseId: 'subagent-inner-call-1',
        ownerAgentId: 'agent-1',
      }),
      ownerCallId: 'call-agent-kept',
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({
        id: 'b-subagent-rewound',
        toolUseId: 'subagent-inner-call-2',
        ownerAgentId: 'agent-2',
      }),
      ownerCallId: 'call-agent-rewound',
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({
        id: 'b-subagent-legacy',
        toolUseId: 'subagent-inner-call-3',
        ownerAgentId: 'agent-3',
      }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });

    const activeRecords: ProjectedChatRecord[] = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId: SID,
        version: '1.0.0',
        timestamp: '2026-12-30T00:00:00.000Z',
        type: 'assistant',
        cwd: '/work',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-kept',
                name: 'Bash',
                args: { command: 'sleep 60', run_in_background: true },
              },
            },
            {
              functionCall: {
                id: 'call-agent-kept',
                name: 'Agent',
                args: { prompt: 'run bg shell' },
              },
            },
          ],
        },
      },
    ];

    const notices = await collectInterruptedShells({
      projectTempDir: temp,
      sessionId: SID,
      activeTranscriptRecords: activeRecords,
    });
    expect(notices.map((n) => n.taskId)).toEqual([
      'b-kept',
      'b-subagent-kept',
      'b-subagent-legacy',
    ]);
    expect(notices[0]).toMatchObject({
      taskId: 'b-kept',
      displayText:
        'Background shell b-kept was interrupted by daemon shutdown.',
      backgroundTask: {
        taskId: 'b-kept',
        kind: 'shell',
        status: 'cancelled',
        toolUseId: 'call-kept',
        displayOnly: true,
      },
    });

    expect(await markInterruptedShellReported(temp, SID, 'b-kept')).toBe(true);
    // Marking a second time is idempotent.
    expect(await markInterruptedShellReported(temp, SID, 'b-kept')).toBe(true);
    expect(
      await markInterruptedShellReported(temp, SID, 'b-subagent-kept'),
    ).toBe(true);
    expect(
      await markInterruptedShellReported(temp, SID, 'b-subagent-legacy'),
    ).toBe(true);

    const reportedStat = await lstat(
      path.join(temp, 'background-shells', SID, 'shell-b-kept.reported'),
    );
    expect(reportedStat.isFile()).toBe(true);

    const afterMark = await collectInterruptedShells({
      projectTempDir: temp,
      sessionId: SID,
      activeTranscriptRecords: activeRecords,
    });
    expect(afterMark).toEqual([]);
  });

  it('skips loading active transcript records when no sidecar requires rewind filtering', async () => {
    const temp = await makeTempDir();
    const loadActiveTranscriptRecords = vi.fn(async () => []);

    expect(
      await collectInterruptedShells({
        projectTempDir: temp,
        sessionId: SID,
        loadActiveTranscriptRecords,
      }),
    ).toEqual([]);
    expect(loadActiveTranscriptRecords).not.toHaveBeenCalled();

    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-no-tool', toolUseId: undefined }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    const noToolNotices = await collectInterruptedShells({
      projectTempDir: temp,
      sessionId: SID,
      loadActiveTranscriptRecords,
    });
    expect(noToolNotices.map((n) => n.taskId)).toEqual(['b-no-tool']);
    expect(loadActiveTranscriptRecords).not.toHaveBeenCalled();

    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-with-tool-1', toolUseId: 'call-1' }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-with-tool-2', toolUseId: 'call-2' }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    const emptyTranscriptNotices = await collectInterruptedShells({
      projectTempDir: temp,
      sessionId: SID,
      loadActiveTranscriptRecords,
    });
    expect(loadActiveTranscriptRecords).toHaveBeenCalledTimes(1);
    // Empty active transcript fails open rather than suppressing real interruptions.
    expect(emptyTranscriptNotices.map((n) => n.taskId)).toEqual([
      'b-no-tool',
      'b-with-tool-1',
      'b-with-tool-2',
    ]);
  });

  it('anchors on tool_result callId and rejects non-cancelled sidecar status', async () => {
    const temp = await makeTempDir();
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-res-anchored', toolUseId: 'call-tr-1' }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    const shellDir = path.join(temp, 'background-shells', SID);
    await writeFile(
      path.join(shellDir, 'shell-b-not-cancelled.status'),
      JSON.stringify({
        id: 'b-not-cancelled',
        status: 'completed',
        interruptedBy: 'daemon_shutdown',
        command: 'echo hi',
        description: 'echo',
        cwd: '/work',
        startTime: 100,
        endTime: 200,
      }),
      'utf8',
    );
    expect(readInterruptedShellSidecar(shellDir, 'b-not-cancelled')).toBeNull();

    const toolResultOnlyRecords: ProjectedChatRecord[] = [
      {
        uuid: 'tr-1',
        parentUuid: null,
        sessionId: SID,
        version: '1.0.0',
        timestamp: '2026-12-30T00:00:00.000Z',
        type: 'tool_result',
        cwd: '/work',
        toolCallResult: {
          callId: 'call-tr-1',
          status: 'success',
          resultDisplay: 'started',
        },
      },
    ];
    const notices = await collectInterruptedShells({
      projectTempDir: temp,
      sessionId: SID,
      activeTranscriptRecords: toolResultOnlyRecords,
    });
    expect(notices.map((n) => n.taskId)).toEqual(['b-res-anchored']);
  });

  it('omits truncated toolUseId and fails open on rewind check when identity fields were truncated', async () => {
    const temp = await makeTempDir();
    const shellDir = path.join(temp, 'background-shells', SID);
    await mkdir(shellDir, { recursive: true });
    await writeFile(
      path.join(shellDir, 'shell-b-trunc.status'),
      JSON.stringify({
        id: 'b-trunc',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 60',
        description: 'sleep',
        cwd: '/work',
        startTime: 100,
        endTime: 200,
        toolUseId: 'partial...',
        truncatedIds: ['toolUseId'],
      }),
    );
    await writeFile(
      path.join(shellDir, 'shell-b-trunc-owner.status'),
      JSON.stringify({
        id: 'b-trunc-owner',
        status: 'cancelled',
        interruptedBy: 'daemon_shutdown',
        command: 'sleep 60',
        description: 'sleep',
        cwd: '/work',
        startTime: 100,
        endTime: 200,
        ownerAgentId: 'agent-1',
        ownerCallId: 'call-owner-trunc...',
        truncatedIds: ['ownerCallId'],
      }),
    );

    const unrelatedActiveRecords: ProjectedChatRecord[] = [
      {
        uuid: 'u-unrelated',
        parentUuid: null,
        sessionId: SID,
        version: '1.0.0',
        timestamp: '2026-12-30T00:00:00.000Z',
        type: 'assistant',
        cwd: '/work',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-unrelated',
                name: 'Bash',
                args: { command: 'echo ok' },
              },
            },
          ],
        },
      },
    ];

    const notices = await collectInterruptedShells({
      projectTempDir: temp,
      sessionId: SID,
      activeTranscriptRecords: unrelatedActiveRecords,
    });
    expect(notices.map((n) => n.taskId)).toEqual(['b-trunc', 'b-trunc-owner']);
    expect(notices[0]!.backgroundTask).toEqual({
      taskId: 'b-trunc',
      kind: 'shell',
      status: 'cancelled',
      displayOnly: true,
    });
  });
});

describe('createRecoveredShellController', () => {
  it('validates params, gates untrusted parents, and flushes deferred markers', async () => {
    const temp = await makeTempDir();
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-1' }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeBashTask({ id: 'b-2' }),
      cwd: '/work',
      interruptedBy: 'daemon_shutdown',
    });

    let trusted = false;
    const live = new Set([SID]);
    const controller = createRecoveredShellController({
      isTrustedParent: () => trusted,
      isLive: (id) => live.has(id),
      getProjectTempDir: (id) => (live.has(id) ? temp : undefined),
    });

    await expect(controller.flushDelivered({ sessionId: SID })).rejects.toThrow(
      'trusted private ACP parent',
    );

    trusted = true;
    for (const invalid of [
      {},
      { sessionId: '' },
      { sessionId: SID, taskIds: 'b-1' },
      { sessionId: SID, taskIds: [''] },
    ]) {
      await expect(controller.flushDelivered(invalid)).rejects.toMatchObject({
        code: -32602,
      });
    }

    // Non-live session returns flushed: 0.
    expect(
      await controller.flushDelivered({ sessionId: 'other-session' }),
    ).toEqual({ flushed: 0 });

    controller.deferReported(SID, 'b-1');
    controller.deferReported(SID, 'b-2');

    expect(
      await controller.flushDelivered({ sessionId: SID, taskIds: ['none'] }),
    ).toEqual({ flushed: 0 });
    expect(
      await controller.flushDelivered({ sessionId: SID, taskIds: ['b-1'] }),
    ).toEqual({ flushed: 1 });
    expect(
      await controller.flushDelivered({ sessionId: SID, taskIds: ['b-1'] }),
    ).toEqual({ flushed: 0 });

    // Omitting taskIds flushes all remaining pending tasks.
    expect(await controller.flushDelivered({ sessionId: SID })).toEqual({
      flushed: 1,
    });
    expect(await controller.flushDelivered({ sessionId: SID })).toEqual({
      flushed: 0,
    });

    const marker = await readFile(
      path.join(temp, 'background-shells', SID, 'shell-b-2.reported'),
      'utf8',
    );
    expect(marker).toBe('1\n');
  });
});
