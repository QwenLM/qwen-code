/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportInterruptedShells } from './interrupted-shells.js';
import {
  mockChat,
  mockChatRecordingService as recorder,
  mockConfig,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('interrupted shell restore', () => {
  setupSessionTests();
  let temp: string;
  let dir: string;
  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'shell-restore-'));
    mockConfig.storage.getProjectTempDir = () => temp;
    dir = join(temp, 'background-shells', mockConfig.getSessionId());
    await mkdir(dir, { recursive: true });
  });
  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  async function seed(
    id: string,
    status: string,
    interruptedBy?: string,
    extra: Record<string, unknown> = {},
  ) {
    await writeFile(
      join(dir, `shell-${id}.status`),
      JSON.stringify({
        id,
        status,
        interruptedBy,
        command: 'build',
        cwd: temp,
        startTime: 100,
        endTime: 200,
        ...extra,
      }),
    );
  }

  function launchReceipt(id: string, callId = 'call-launch') {
    return {
      type: 'tool_result',
      toolCallResult: { callId },
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: callId,
              name: 'run_shell_command',
              response: { output: `Background shell started.\nid: ${id}` },
            },
          },
        ],
      },
    };
  }

  it('does not infer interruptions from unmarked, invalid or failed records', async () => {
    await seed('bg_aaaa0000', 'cancelled');
    await seed('bg_aaaa0001', 'failed', 'daemon_shutdown');
    await seed('bg_aaaa0002', 'cancelled', 'other');
    await seed('bg_aaaa0003', 'running');
    await writeFile(join(dir, 'shell-bg_aaaa0004.status'), '{');
    await reportInterruptedShells(mockConfig, session);
    expect(recorder.readActiveTranscriptChain).not.toHaveBeenCalled();
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });

  it('reports only new interruptions once without enqueueing a model turn', async () => {
    const id = 'bg_aaaa0001';
    await seed(id, 'cancelled', 'session_dispose');
    await seed('bg_aaaa0002', 'cancelled', 'daemon_shutdown');
    const updates = vi.spyOn(session, 'sendUpdate');
    const prior = {
      subtype: 'notification',
      systemPayload: {
        backgroundTask: { kind: 'shell', taskId: 'bg_aaaa0002' },
      },
    };
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      prior,
      launchReceipt(id),
    ]);
    await reportInterruptedShells(mockConfig, session);
    const payload = recorder.recordBackgroundTaskCompleted.mock.calls[0][0];
    expect(payload).toMatchObject({
      displayText: expect.stringContaining('session close'),
      backgroundTask: {
        kind: 'shell',
        status: 'cancelled',
        taskId: id,
        displayOnly: true,
      },
    });
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({
        _meta: expect.objectContaining({
          backgroundTask: expect.objectContaining({ displayOnly: true }),
        }),
      }),
    );
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      prior,
      launchReceipt(id),
      { subtype: 'background_task_completed', systemPayload: payload },
    ]);
    await reportInterruptedShells(mockConfig, session);
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(recorder.recordNotification).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('skips interruptions rewound before launch while keeping anchored siblings', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown');
    await seed('bg_aaaa0002', 'cancelled', 'session_dispose');
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      launchReceipt('bg_aaaa0002'),
    ]);
    await reportInterruptedShells(mockConfig, session);
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
    expect(
      recorder.recordBackgroundTaskCompleted.mock.calls[0][0].backgroundTask,
    ).toMatchObject({ taskId: 'bg_aaaa0002', displayOnly: true });

    recorder.recordBackgroundTaskCompleted.mockClear();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      { type: 'assistant', message: { parts: [{ text: 'After rewind' }] } },
      {
        type: 'tool_result',
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call-echo',
                name: 'run_shell_command',
                response: { output: 'bg_aaaa0001\n' },
              },
            },
          ],
        },
      },
    ]);
    await reportInterruptedShells(mockConfig, session);
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });

  it('anchors a launch without receipt text through its toolUseId', async () => {
    await seed('bg_aaaa0001', 'cancelled', 'daemon_shutdown', {
      toolUseId: 'call-1',
    });
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([
      {
        type: 'assistant',
        message: { parts: [{ functionCall: { id: 'call-1' } }] },
      },
    ]);
    await reportInterruptedShells(mockConfig, session);
    expect(recorder.recordBackgroundTaskCompleted).toHaveBeenCalledTimes(1);
    recorder.recordBackgroundTaskCompleted.mockClear();
    recorder.readActiveTranscriptChain.mockResolvedValueOnce([]);
    await reportInterruptedShells(mockConfig, session);
    expect(recorder.recordBackgroundTaskCompleted).not.toHaveBeenCalled();
  });
});
